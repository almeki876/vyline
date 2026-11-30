/**
 * mcp/tools.ts — MCP ツールの唯一の定義（正本）。
 *
 * 6つの読み取り専用ツールの名前・説明・入力スキーマ（zod）・ハンドラを
 * ここで一元定義し、2つのトランスポートが共有する。
 * - stdio (../mcp.ts): VYLINE_TOOL_DEFINITIONS の zod スキーマでツールを登録し、
 *   実行は executeVylineTool（全アカウント許可）に委譲する。
 * - HTTP (./router.ts): tools/list には VYLINE_TOOLS（同じ zod スキーマから
 *   導出した JSON Schema）を返し、実行は executeVylineTool（トークンの
 *   アカウント範囲つき）に委譲する。
 *
 * セッションはこのモジュールの所有物として一元管理する。HTTP 側はホスト
 * プロセスが生存し続けるため後片付けを呼ばず、stdio 側だけが終了時に
 * closeMcpSessions() を呼ぶ。
 */

import type { Message } from "@vyline/types";
import * as z from "zod/v4";
import * as lineClient from "../line/clientManager.js";
import * as lineService from "../service/lineService.js";
import * as chatStore from "../storage/chatStore.js";
import { closeSqlite } from "../storage/sqlite.js";
import * as tokenStore from "../storage/tokenStore.js";

export type McpToolResult = {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
};

const sessionInflight = new Map<string, Promise<void>>();
const connectedAccounts = new Set<string>();
let cleanupTask: Promise<void> | undefined;

function json(value: unknown): string {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? String(item) : item), 2);
}

function toResult(value: unknown): McpToolResult {
  return { content: [{ type: "text", text: json(value) }] };
}

function toErrorResult(): McpToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: "Vylineの要求に失敗しました。アカウント状態とVylineログを確認してください。",
      },
    ],
  };
}

async function run<T>(operation: () => Promise<T>): Promise<McpToolResult> {
  try {
    return toResult(await operation());
  } catch (error) {
    console.error(
      "Vyline MCP tool failed:",
      error instanceof Error ? error.message : "unknown error",
    );
    return toErrorResult();
  }
}

async function requireAccount(accountId: string): Promise<void> {
  const accounts = await tokenStore.loadTokens();
  if (!Object.hasOwn(accounts, accountId)) throw new Error("saved account not found");
}

async function ensureSession(accountId: string): Promise<void> {
  await requireAccount(accountId);
  if (connectedAccounts.has(accountId) && lineClient.getAuthToken(accountId)) return;
  const existing = sessionInflight.get(accountId);
  if (existing) return existing;

  const task = (async () => {
    await lineClient.loginWithToken(accountId);
    connectedAccounts.add(accountId);
  })();
  sessionInflight.set(accountId, task);
  try {
    await task;
  } catch (error) {
    connectedAccounts.delete(accountId);
    throw error;
  } finally {
    sessionInflight.delete(accountId);
  }
}

function validMid(value: string): boolean {
  return /^[ucr][A-Za-z0-9_-]{8,127}$/i.test(value);
}

function safeProfile(profile: Awaited<ReturnType<typeof lineService.fetchProfile>>) {
  return {
    mid: profile.mid,
    userid: profile.userid,
    displayName: profile.displayName,
    statusMessage: profile.statusMessage,
    thumbnailUrl: profile.thumbnailUrl,
    backgroundUrl: profile.backgroundUrl,
    birthday: profile.birthday,
    userType: profile.userType,
    premium: profile.premium,
  };
}

function safeMessage(message: Message & { chatMid?: string }, fallbackChatMid: string) {
  return {
    id: message.id,
    chatMid: message.chatMid ?? fallbackChatMid,
    from: message.from,
    isMyMessage: message.isMyMessage,
    text: message.text,
    contentType: message.contentType,
    createdTime: message.createdTime,
    seen: message.seen,
    reactions: message.reactions,
    relatedMessageId: message.relatedMessageId,
    messageState: message.messageState,
  };
}

/**
 * stdio プロセス終了時の後片付け。接続中アカウントのトークンを保存し、
 * クライアントと SQLite を閉じる。HTTP 側（ホストプロセス所有）では呼ばない。
 */
export async function closeMcpSessions(): Promise<void> {
  if (cleanupTask) return cleanupTask;
  cleanupTask = (async () => {
    await Promise.allSettled([...sessionInflight.values()]);
    const accounts = [...connectedAccounts];
    await Promise.all(
      accounts.map(async (accountId) => {
        const refreshedToken = lineClient.getAuthToken(accountId);
        try {
          if (refreshedToken) await tokenStore.saveToken(accountId, refreshedToken);
        } catch (error) {
          console.error("Vyline MCP token update failed for an account.");
        } finally {
          lineClient.removeClient(accountId);
        }
      }),
    );
    closeSqlite();
  })();
  return cleanupTask;
}

// ─── ツール定義（正本） ──────────────────────────────────────────────

const accountIdSchema = z.string().min(1).max(128);
const midSchema = z
  .string()
  .min(9)
  .max(128)
  .regex(/^[ucr][A-Za-z0-9_-]+$/i);

type ToolAnnotations = { readOnlyHint: boolean; openWorldHint: boolean };

export type VylineToolDefinition = {
  name: string;
  description: string;
  annotations: ToolAnnotations;
  schema: z.ZodObject<z.ZodRawShape>;
  handle: (allowedAccountIds: string[], args: Record<string, unknown>) => Promise<unknown>;
};

function defineTool<Shape extends z.ZodRawShape>(definition: {
  name: string;
  description: string;
  annotations: ToolAnnotations;
  shape: Shape;
  handle: (allowedAccountIds: string[], args: z.infer<z.ZodObject<Shape>>) => Promise<unknown>;
}): VylineToolDefinition {
  return {
    name: definition.name,
    description: definition.description,
    annotations: definition.annotations,
    schema: z.object(definition.shape),
    handle: definition.handle as VylineToolDefinition["handle"],
  };
}

export const VYLINE_TOOL_DEFINITIONS: VylineToolDefinition[] = [
  defineTool({
    name: "list_accounts",
    description:
      "List locally saved Vyline accounts. Select an accountId explicitly for every other tool.",
    shape: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
    handle: async (allowedAccountIds) => {
      const allowAll = allowedAccountIds.includes("*");
      const accounts = await tokenStore.loadTokens();
      return Object.entries(accounts)
        .filter(([accountId]) => allowAll || allowedAccountIds.includes(accountId))
        .map(([accountId, entry]) => ({
          accountId,
          displayName: entry.displayName ?? "",
          mid: entry.mid ?? "",
        }));
    },
  }),
  defineTool({
    name: "get_profile",
    description:
      "Get the current user's LINE profile for a selected saved account. Connects to LINE if its session is not active.",
    shape: { accountId: accountIdSchema },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handle: async (_allowedAccountIds, { accountId }) => {
      await ensureSession(accountId);
      return safeProfile(await lineService.fetchProfile(accountId));
    },
  }),
  defineTool({
    name: "get_contact_profile",
    description: "Get a LINE contact profile by MID for an explicitly selected saved account.",
    shape: { accountId: accountIdSchema, mid: midSchema },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handle: async (_allowedAccountIds, { accountId, mid }) => {
      await ensureSession(accountId);
      const profile = await lineService.fetchContactProfile(accountId, mid);
      return profile ? safeProfile(profile) : null;
    },
  }),
  defineTool({
    name: "list_chats",
    description:
      "Fetch the chat list from LINE for a selected account. This is read-only and makes a network request.",
    shape: {
      accountId: accountIdSchema,
      limit: z.number().int().min(1).max(200).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handle: async (_allowedAccountIds, { accountId, limit }) => {
      await ensureSession(accountId);
      const chats = await lineService.fetchChats(accountId, { force: true, light: true });
      return chats.slice(0, limit ?? 100).map((chat) => ({
        mid: chat.mid,
        name: chat.name,
        kind: chat.kind,
        hasMessages: chat.hasMessages,
        lastMessageTime: chat.lastMessageTime,
        unreadCount: chat.unreadCount,
        isOfficial: chat.isOfficial,
      }));
    },
  }),
  defineTool({
    name: "get_chat_history",
    description:
      "Read cached messages from local SQLite, or refresh one selected chat from LINE. Raw contentMetadata and encryption keys are never returned.",
    shape: {
      accountId: accountIdSchema,
      chatMid: midSchema,
      limit: z.number().int().min(1).max(100).optional(),
      beforeMessageId: z
        .string()
        .regex(/^\d{1,40}$/)
        .optional(),
      refresh: z.boolean().optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handle: async (_allowedAccountIds, { accountId, chatMid, limit, beforeMessageId, refresh }) => {
      await requireAccount(accountId);
      if (!validMid(chatMid)) throw new Error("invalid chat MID");
      const pageLimit = limit ?? 30;
      const before = beforeMessageId
        ? await chatStore.findStoredMessageById(accountId, beforeMessageId)
        : null;
      if (beforeMessageId && before?.chatMid !== chatMid)
        throw new Error("cursor is not in this chat");
      const cursor = beforeMessageId
        ? {
            beforeMessageId,
            beforeDeliveredTime: before!.message.createdTime,
          }
        : undefined;
      const messages = refresh
        ? await (async () => {
            await ensureSession(accountId);
            return lineService.fetchMessages(accountId, chatMid, pageLimit, {
              force: true,
              ...cursor,
            });
          })()
        : await chatStore.getStoredMessages(accountId, chatMid, pageLimit, cursor);
      return messages.map((message) => safeMessage(message, chatMid));
    },
  }),
  defineTool({
    name: "get_read_receipts",
    description:
      "Fetch read status for the latest locally cached outgoing messages in one chat. Network access is used.",
    shape: {
      accountId: accountIdSchema,
      chatMid: midSchema,
      limit: z.number().int().min(1).max(100).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handle: async (_allowedAccountIds, { accountId, chatMid, limit }) => {
      await requireAccount(accountId);
      if (!validMid(chatMid)) throw new Error("invalid chat MID");
      const local = await chatStore.getStoredMessages(accountId, chatMid, limit ?? 50);
      const outgoing = local.filter((message) => message.isMyMessage);
      if (outgoing.length === 0) return { messages: [], receipts: {} };
      await ensureSession(accountId);
      const receipts = await lineService.getReadReceiptsForChat(
        accountId,
        chatMid,
        outgoing.map((message) => message.id),
      );
      return { messages: outgoing.map((message) => safeMessage(message, chatMid)), ...receipts };
    },
  }),
];

// ─── JSON Schema ビュー（HTTP tools/list 用） ────────────────────────

type McpToolInputSchema = {
  type: "object";
  properties: Record<string, object>;
  required?: string[];
};

function toInputJsonSchema(schema: z.ZodObject<z.ZodRawShape>): McpToolInputSchema {
  // zod の生成結果には $schema と additionalProperties:false が付くが、
  // 従来の公開スキーマには無いため取り除き、公開形を変えない。
  const generated = z.toJSONSchema(schema) as Record<string, unknown>;
  const { $schema: _schema, additionalProperties: _additionalProperties, ...rest } = generated;
  return rest as McpToolInputSchema;
}

export const VYLINE_TOOLS = VYLINE_TOOL_DEFINITIONS.map((definition) => ({
  name: definition.name,
  description: definition.description,
  inputSchema: toInputJsonSchema(definition.schema),
  annotations: definition.annotations,
}));

// ─── ツール実行 ──────────────────────────────────────────────────────

export async function executeVylineTool(
  allowedAccountIds: string[],
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  const definition = VYLINE_TOOL_DEFINITIONS.find((tool) => tool.name === name);
  if (!definition) {
    return {
      isError: true,
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
    };
  }

  const allowAll = allowedAccountIds.includes("*");
  return run(async () => {
    const parsed = definition.schema.parse(args) as Record<string, unknown>;
    if (definition.name !== "list_accounts") {
      const accountId = parsed.accountId as string;
      if (!allowAll && !allowedAccountIds.includes(accountId)) {
        throw new Error("account not allowed for this token");
      }
    }
    return definition.handle(allowedAccountIds, parsed);
  });
}
