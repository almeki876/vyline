/**
 * mcp/tools.ts — HTTP /mcp 用の読み取り専用ツール定義と実行。
 *
 * stdio 版 (../mcp.ts) と同じ6ツールを、JSON Schema ベースで公開する。
 * セッションはホストプロセスが所有するため、ここでは終了時の後片付けをしない。
 */

import type { Message } from "@vyline/types";
import * as lineClient from "../line/clientManager.js";
import * as lineService from "../service/lineService.js";
import * as chatStore from "../storage/chatStore.js";
import * as tokenStore from "../storage/tokenStore.js";

export type McpToolResult = {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
};

const sessionInflight = new Map<string, Promise<void>>();
const connectedAccounts = new Set<string>();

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

// ─── 引数バリデーション（JSON Schema と同じ制約） ─────────────────────

const ACCOUNT_ID_SCHEMA = { type: "string", minLength: 1, maxLength: 128 } as const;
const MID_SCHEMA = {
  type: "string",
  minLength: 9,
  maxLength: 128,
  pattern: "^[ucr][A-Za-z0-9_-]+$",
} as const;
const MID_PATTERN = /^[ucr][A-Za-z0-9_-]+$/i;

function stringArg(
  args: Record<string, unknown>,
  key: string,
  required: boolean,
): string | undefined {
  const value = args[key];
  if (value === undefined) {
    if (required) throw new Error(`missing required argument: ${key}`);
    return undefined;
  }
  if (typeof value !== "string") throw new Error(`invalid argument: ${key}`);
  return value;
}

function accountIdArg(args: Record<string, unknown>): string {
  const accountId = stringArg(args, "accountId", true)!;
  if (accountId.length < 1 || accountId.length > 128)
    throw new Error("invalid argument: accountId");
  return accountId;
}

function midArg(args: Record<string, unknown>, key: string): string {
  const mid = stringArg(args, key, true)!;
  if (mid.length < 9 || mid.length > 128 || !MID_PATTERN.test(mid))
    throw new Error(`invalid argument: ${key}`);
  return mid;
}

function limitArg(args: Record<string, unknown>, max: number): number | undefined {
  const value = args.limit;
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max)
    throw new Error("invalid argument: limit");
  return value;
}

function booleanArg(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`invalid argument: ${key}`);
  return value;
}

// ─── ツール定義 ──────────────────────────────────────────────────────

export const VYLINE_TOOLS = [
  {
    name: "list_accounts",
    description:
      "List locally saved Vyline accounts. Select an accountId explicitly for every other tool.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "get_profile",
    description:
      "Get the current user's LINE profile for a selected saved account. Connects to LINE if its session is not active.",
    inputSchema: {
      type: "object",
      properties: { accountId: ACCOUNT_ID_SCHEMA },
      required: ["accountId"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_contact_profile",
    description: "Get a LINE contact profile by MID for an explicitly selected saved account.",
    inputSchema: {
      type: "object",
      properties: { accountId: ACCOUNT_ID_SCHEMA, mid: MID_SCHEMA },
      required: ["accountId", "mid"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "list_chats",
    description:
      "Fetch the chat list from LINE for a selected account. This is read-only and makes a network request.",
    inputSchema: {
      type: "object",
      properties: {
        accountId: ACCOUNT_ID_SCHEMA,
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      required: ["accountId"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_chat_history",
    description:
      "Read cached messages from local SQLite, or refresh one selected chat from LINE. Raw contentMetadata and encryption keys are never returned.",
    inputSchema: {
      type: "object",
      properties: {
        accountId: ACCOUNT_ID_SCHEMA,
        chatMid: MID_SCHEMA,
        limit: { type: "integer", minimum: 1, maximum: 100 },
        beforeMessageId: { type: "string", pattern: "^\\d{1,40}$" },
        refresh: { type: "boolean" },
      },
      required: ["accountId", "chatMid"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "get_read_receipts",
    description:
      "Fetch read status for the latest locally cached outgoing messages in one chat. Network access is used.",
    inputSchema: {
      type: "object",
      properties: {
        accountId: ACCOUNT_ID_SCHEMA,
        chatMid: MID_SCHEMA,
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      required: ["accountId", "chatMid"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
] as const;

// ─── ツール実行 ──────────────────────────────────────────────────────

export async function executeVylineTool(
  allowedAccountIds: string[],
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  const allowAll = allowedAccountIds.includes("*");

  if (name === "list_accounts") {
    return run(async () => {
      const accounts = await tokenStore.loadTokens();
      return Object.entries(accounts)
        .filter(([accountId]) => allowAll || allowedAccountIds.includes(accountId))
        .map(([accountId, entry]) => ({
          accountId,
          displayName: entry.displayName ?? "",
          mid: entry.mid ?? "",
        }));
    });
  }

  const known = VYLINE_TOOLS.some((tool) => tool.name === name);
  if (!known) {
    return {
      isError: true,
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
    };
  }

  return run(async () => {
    const accountId = accountIdArg(args);
    if (!allowAll && !allowedAccountIds.includes(accountId)) {
      throw new Error("account not allowed for this token");
    }

    switch (name) {
      case "get_profile": {
        await ensureSession(accountId);
        return safeProfile(await lineService.fetchProfile(accountId));
      }
      case "get_contact_profile": {
        const mid = midArg(args, "mid");
        await ensureSession(accountId);
        const profile = await lineService.fetchContactProfile(accountId, mid);
        return profile ? safeProfile(profile) : null;
      }
      case "list_chats": {
        const limit = limitArg(args, 200);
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
      }
      case "get_chat_history": {
        const chatMid = midArg(args, "chatMid");
        const limit = limitArg(args, 100);
        const beforeMessageIdRaw = stringArg(args, "beforeMessageId", false);
        if (beforeMessageIdRaw !== undefined && !/^\d{1,40}$/.test(beforeMessageIdRaw))
          throw new Error("invalid argument: beforeMessageId");
        const beforeMessageId = beforeMessageIdRaw;
        const refresh = booleanArg(args, "refresh");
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
      }
      case "get_read_receipts": {
        const chatMid = midArg(args, "chatMid");
        const limit = limitArg(args, 100);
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
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  });
}
