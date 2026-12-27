/**
 * backend/src/index.ts — Hono + Bun WebSocket（通話 PCM ブリッジ）
 *
 * 通話モジュールは遅延 import（ログイン等の基本機能を通話スタック障害から切り離す）
 */

import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";

import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./logger.js";
import { consumeCallWsTicket } from "./service/callWsTicket.js";
import { authRouter } from "./api/auth.js";
import { lineRouter } from "./api/lineMediaCompat.js";
import { agentIRouter } from "./api/agentI.js";
import { debugRouter } from "./api/debug.js";
import { cdnRouter } from "./api/cdn.js";
import { publicRouter } from "./api/public.js";
import { mcpRouter } from "./api/mcp.js";
import { checkCfAccess, requireCfAccess } from "./api/cfAccess.js";
import { lineOpenApiSpec } from "./api/openapi.line.js";
import { getClient, restoreAllSessions } from "./line/clientManager.js";
import { initVylineProfile } from "./vyline/profileBridge.js";
import type { CallWsData } from "./call/callManager.js";
import { ensureCdnCacheDir } from "./storage/cdnAssetCache.js";
import { ensureMediaStorageDir } from "./storage/mediaStorage.js";
import { subdeviceRouter } from "./api/subdevices.js";
import { tailscaleApi } from "./api/tailscale.js";
import {
  isGateSelfPairingRequest,
  isPublicPairingRequest,
  authorizeSubdeviceRoute,
} from "./security/policies.js";
import { isSubdeviceAuthRequest, scopedAccount } from "./security/requestScope.js";
import { getSubdeviceSession } from "./storage/subdeviceStore.js";
import {
  LAN_ACCESS,
  subdeviceBearer as lanSubdeviceBearer,
  subdeviceInstallationId as lanSubdeviceInstallationId,
} from "./api/lanSubdeviceAuth.js";
import { accountSettingsRouter } from "./api/accountSettings.js";
import { handoffRouter } from "./api/handoff.js";
import { diagnosticsRouter } from "./api/diagnostics.js";
import { pushRouter } from "./api/push.js";
import { pluginsApi } from "./api/plugins.js";
import { initPlugins } from "./line/pluginPlatform.js";
import { updaterRouter } from "./api/updater.js";
import {
  appendDiagnosticToKnownAccounts,
  initializeDiagnostics,
} from "./service/diagnosticsService.js";
import { redactError } from "./service/redaction.js";
import { isMalformedJsonError, legacyMediaBase64BodyLimit } from "./api/requestLimits.js";
import { resolveCorsOrigin } from "./api/corsPolicy.js";
import { maintainCallRecordings } from "./service/callRecordingService.js";
import { CALL_VIDEO_MAX_BYTES } from "@vyline/types";
import { requestDiagnostics } from "./service/requestDiagnostics.js";
import { isAllowedWebSocketOrigin } from "./remoteAccess.js";

void maintainCallRecordings().catch(() => undefined);
setInterval(() => {
  void maintainCallRecordings().catch(() => undefined);
}, 60_000).unref();

const PORT = Number(process.env.PORT ?? 3001);
const MAX_REQUEST_BODY_BYTES = Number(
  process.env.VYLINE_MAX_REQUEST_BODY_BYTES ??
    process.env.VYLINE_ANDROID_BACKUP_MAX_BYTES ??
    2 * 1024 * 1024 * 1024,
);
const HOST = LAN_ACCESS ? "0.0.0.0" : (process.env.VYLINE_HOST ?? "127.0.0.1");
if (LAN_ACCESS) {
  logger.warn(
    "VYLINE_LAN_ACCESS=true: Vyline listens on all interfaces over plaintext HTTP. " +
      "Session tokens and message content can be read by anyone on the same network. " +
      "Prefer Tailscale or a TLS-terminating reverse proxy for remote access.",
  );
}
const CORS_ORIGIN = process.env.VYLINE_CORS_ORIGIN ?? "http://localhost:5173";
const CORS_ORIGINS = new Set(
  CORS_ORIGIN.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
);
const STATIC_DIR =
  process.env.VYLINE_STATIC_DIR ??
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "apps", "desktop", "dist");

const app = new Hono();

function allowedCorsOrigin(origin: string | undefined) {
  return resolveCorsOrigin(origin, CORS_ORIGINS, CORS_ORIGIN);
}

const SUBDEVICE_SESSION_COOKIE = "vyline-subdevice-session";
const SUBDEVICE_INSTALLATION_COOKIE = "vyline-subdevice-installation-id";

/**
 * CDN 画像の GET かどうか。アバター / スタンプは <img> で読み込まれ、
 * <img> は Authorization / X-Vyline-Installation-Id ヘッダーを付けられない。
 * そのため、この経路に限って Cookie に複写されたセッションも受け付ける
 * （検証は従来どおり getSubdeviceSession で行い、対象は読み取り専用の
 * CDN キャッシュプロキシのみに限定する）。
 * 上流の lanSubdeviceAuth はヘッダーと events/stream 用 Cookie だけを見るため、
 * ここで CDN 画像 GET の場合だけ自フォークの Cookie へフォールバックする。
 */
function isCdnImageRequest(c: Context): boolean {
  return c.req.method === "GET" && /^\/(?:api\/)?cdn(?:\/|$)/.test(c.req.path);
}

function subdeviceCookieValue(c: Context, name: string): string {
  const header = c.req.header("cookie");
  if (!header) return "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return "";
}

function subdeviceInstallationId(c: Context) {
  const fromLanAuth = lanSubdeviceInstallationId(c);
  if (fromLanAuth) return fromLanAuth;
  if (!isCdnImageRequest(c)) return undefined;
  return subdeviceCookieValue(c, SUBDEVICE_INSTALLATION_COOKIE) || undefined;
}

function subdeviceBearer(c: Context) {
  const fromLanAuth = lanSubdeviceBearer(c);
  if (fromLanAuth) return fromLanAuth;
  if (!isCdnImageRequest(c)) return "";
  return subdeviceCookieValue(c, SUBDEVICE_SESSION_COOKIE);
}

app.use(
  "*",
  cors({
    origin: allowedCorsOrigin,
    credentials: true,
  }),
);

// Cloudflare Access の JWT をバックエンドでも検証する (VYLINE_CF_ACCESS_* 設定時のみ有効)。
app.use("*", requireCfAccess);

// 旧JSONメディア（base64互換経路）は人工的なサイズ上限を持たない。
// 任意上限 VYLINE_MEDIA_SEND_MAX_BYTES が設定された場合だけ、解析前に
// Content-Length で弾く。ストリーミング・ステージング経路
// （send-media-stream / send-media-batch/*）はこの制限対象にしない。
app.use("*", async (c, next) => {
  const path = c.req.path.replace(/^\/api/, "");
  const length = Number(c.req.header("content-length") ?? "");
  if (Number.isSafeInteger(length) && length >= 0) {
    const limit = path.endsWith("/send-media")
      ? legacyMediaBase64BodyLimit(1)
      : path.endsWith("/send-media-batch")
        ? legacyMediaBase64BodyLimit(64)
        : null;
    if (limit !== null && length > limit) {
      return c.json({ ok: false, error: "request body too large" }, 413);
    }
  }
  return next();
});

// LANモードでは、PCのloopback以外からのAPI利用をサブデバイスセッションに限定する。
// QRの確認・完了だけは、まだセッションを持たない端末のため公開する。

async function requireLanSubdevice(c: Context, next: () => Promise<void>) {
  if (!LAN_ACCESS || c.req.header("x-vyline-local-request") === "1") return next();
  const device = await getSubdeviceSession(subdeviceBearer(c), subdeviceInstallationId(c));
  if (!device) {
    return c.json({ ok: false, error: "subdevice authentication required" }, 401);
  }
  const scope = scopedAccount(c.req.path);
  if (scope?.kind === "accountId" && !device.accountIds.includes(scope.value)) {
    return c.json({ ok: false, error: "subdevice account mismatch" }, 403);
  }
  if (scope?.kind === "mid") {
    // 許可アカウント集合のいずれかの MID であればよい (第2段階)。
    const ownMids = new Set(
      device.accountIds.flatMap((accountId) => {
        const clientMid = String(getClient(accountId)?.base.profile?.mid ?? "");
        const ownMid = clientMid || (/^u[0-9a-f]{32}$/i.test(accountId) ? accountId : "");
        return ownMid ? [ownMid] : [];
      }),
    );
    if (!ownMids.has(scope.value)) {
      return c.json({ ok: false, error: "subdevice account mismatch" }, 403);
    }
  }
  // /auth・/line 配下は authorizeSubdeviceRoute で経路ごとの可否も見る。
  // それ以外の /api/* は各ルーターの守り（plugins・updater・subdevice 管理の
  // local-only、diagnostics/handoff/settings の mid-scope、/v1 独自 Bearer）に任せる。
  // /api/cdn はサブデバイス側のメディア表示が使うため、ここでは弾かない。
  if (/^\/(?:api\/)?(?:auth|line)(?:\/|$)/.test(c.req.path)) {
    const verdict = authorizeSubdeviceRoute(c.req.path, c.req.method, device.accountIds);
    if (verdict === "unauthorized") {
      return c.json({ ok: false, error: "subdevice authentication required" }, 401);
    }
    if (verdict === "forbidden") {
      return c.json({ ok: false, error: "subdevice route forbidden" }, 403);
    }
  }
  return next();
}

async function requireLocalOnLan(c: Context, next: () => Promise<void>) {
  if (!LAN_ACCESS || c.req.header("x-vyline-local-request") === "1") return next();
  return c.json({ ok: false, error: "local request required" }, 403);
}

app.use("/metrics", requireLocalOnLan);
app.use("/openapi.yaml", requireLocalOnLan);
app.use("/openapi.json", requireLocalOnLan);
app.use("/openapi/*", requireLocalOnLan);
app.use("/docs", requireLocalOnLan);
app.use("/swagger", requireLocalOnLan);
app.use("/api/line/:accountId/proxy", requireLocalOnLan);
app.use("/api/tailscale/*", requireLocalOnLan);

app.use("/api/*", async (c, next) => {
  if (!LAN_ACCESS || c.req.header("x-vyline-local-request") === "1") return next();
  if (isPublicPairingRequest(c.req.path, c.req.method)) return next();
  // セルフペアリングは証明検証をルーター側で行うため、ここでは通すだけ。
  // 証明なし・改ざんはルーターが 403 を返す (危険操作は開けない)。
  if (isGateSelfPairingRequest(c.req.path, c.req.method)) return next();
  if (/^\/api\/debug(?:\/|$)/.test(c.req.path)) return requireLocalOnLan(c, next);
  if (/^\/api\/auth(?:\/|$)/.test(c.req.path)) {
    if (!isSubdeviceAuthRequest(c.req.path, c.req.method)) return requireLocalOnLan(c, next);
    return requireLanSubdevice(c, next);
  }
  return requireLanSubdevice(c, next);
});

app.use(
  "*",
  requestDiagnostics((c) => {
    const scope = scopedAccount(c.req.path);
    if (scope?.kind === "mid") return scope.value;
    if (scope?.kind === "accountId") return getClient(scope.value)?.base.profile?.mid;
    return undefined;
  }),
);

app.get("/healthz", (c) =>
  c.json({
    ok: true,
    status: "ready",
    lanAccess: LAN_ACCESS,
    localRequest: c.req.header("x-vyline-local-request") === "1",
  }),
);
app.get("/api/v1/status", (c) =>
  c.json({
    ok: true,
    status: "ready",
    uptimeSec: Math.floor(performance.now() / 1000),
    version: process.env.npm_package_version ?? "dev",
  }),
);

// 軽量メトリクス: リクエストカウンタ + プロセス統計のみ（重い集計は行わない）
const metricsState = { requests: 0, errors: 0 };
const cpuBaseline = process.cpuUsage();
app.use("*", async (c, next) => {
  // Hono v5 では下流で throw されると next() が reject する。エラー応答も数えるため
  // 例外を捕まえて集計してから再 throw する。
  let thrown: unknown;
  try {
    await next();
  } catch (err) {
    thrown = err;
  }
  if (c.req.path !== "/metrics") {
    metricsState.requests++;
    const status = thrown ? (thrown instanceof HTTPException ? thrown.status : 500) : c.res.status;
    if (status >= 500) metricsState.errors++;
  }
  if (thrown) throw thrown;
});
app.get("/metrics", (_c) => {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage(cpuBaseline);
  const body = [
    "# TYPE vyline_requests_total counter",
    `vyline_requests_total ${metricsState.requests}`,
    "# TYPE vyline_errors_total counter",
    `vyline_errors_total ${metricsState.errors}`,
    "# TYPE vyline_process_uptime_seconds gauge",
    `vyline_process_uptime_seconds ${Math.floor(performance.now() / 1000)}`,
    "# TYPE vyline_memory_rss_bytes gauge",
    `vyline_memory_rss_bytes ${mem.rss}`,
    "# TYPE vyline_memory_heap_used_bytes gauge",
    `vyline_memory_heap_used_bytes ${mem.heapUsed}`,
    "# TYPE vyline_memory_external_bytes gauge",
    `vyline_memory_external_bytes ${mem.external}`,
    "# TYPE vyline_memory_array_buffers_bytes gauge",
    `vyline_memory_array_buffers_bytes ${mem.arrayBuffers}`,
    "# TYPE vyline_process_cpu_user_seconds_total counter",
    `vyline_process_cpu_user_seconds_total ${cpu.user / 1_000_000}`,
    "# TYPE vyline_process_cpu_system_seconds_total counter",
    `vyline_process_cpu_system_seconds_total ${cpu.system / 1_000_000}`,
  ].join("\n");
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" },
  });
});
// BFF・管理系は /api プレフィックスのみで提供する（フロントは BASE="/api"）。
// 素の /auth・/line・/beta/agent-i・/debug・/cdn マウントは廃止した。
// 通話 WebSocket だけは例外で、Hono の外で /line/:accountId/call/ws を受ける。
app.route("/api/auth", authRouter);
app.route("/api/auth/subdevices", subdeviceRouter);
app.route("/api/line", lineRouter);
app.route("/api/beta/agent-i", agentIRouter);
app.route("/api/debug", debugRouter);
app.route("/api/cdn", cdnRouter);
app.route("/api/settings/accounts", accountSettingsRouter);
app.route("/api/handoff", handoffRouter);
app.route("/api/diagnostics", diagnosticsRouter);
app.route("/api/updater", updaterRouter);
app.route("/api/tailscale", tailscaleApi);
app.route("/api/push", pushRouter);
app.route("/api/plugins", pluginsApi);

// 公開 REST API（Bearer トークン認証）
app.route("/v1", publicRouter);
// 標準 MCP（HTTP /mcp、上流実装。Bearer トークン認証。VYLINE_CF_ACCESS_*
// 設定時は requireCfAccess が Cloudflare Access JWT も検証する）
app.route("/mcp", mcpRouter);
app.route("/api/v1", publicRouter);

// OpenAPI 仕様
// /openapi.yaml      — 公開 REST API (/v1) の YAML
// /openapi.json      — BFF (/line) API の JSON
// /openapi/v1.yaml   — 公開 REST API (/v1) の YAML（Swagger UI 用エイリアス）
// /docs, /swagger    — Swagger UI（CDN）
app.get("/openapi.yaml", async (c) => {
  try {
    const yamlPath =
      process.env.VYLINE_OPENAPI_PATH ??
      join(dirname(fileURLToPath(import.meta.url)), "../../../openapi.yaml");
    const yaml = await readFile(yamlPath, "utf8");
    return new Response(yaml, {
      status: 200,
      headers: { "Content-Type": "text/yaml; charset=utf-8" },
    });
  } catch {
    return c.json({ ok: false, error: "openapi.yaml not found" }, 404);
  }
});
app.get("/openapi/v1.yaml", (c) => c.redirect("/openapi.yaml"));
app.get("/openapi.json", (c) => c.json(lineOpenApiSpec));
app.get("/docs", (c) => docsHtml(c));
app.get("/swagger", (c) => docsHtml(c));

function docsHtml(_c: Context): Response {
  const html = `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8" />
    <title>Vyline API Docs</title>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
    <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js" crossorigin></script>
    <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-standalone-preset.js" crossorigin></script>
  </head>
  <body>
    <div id="swagger"></div>
    <script>
      window.onload = () =>
        SwaggerUIBundle({
          urls: [
            { name: "BFF API (/api/line)", url: "/openapi.json" },
            { name: "Public API (/v1)", url: "/openapi.yaml" },
          ],
          "urls.primaryName": "BFF API (/api/line)",
          dom_id: "#swagger",
          deepLinking: true,
          presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
          plugins: [SwaggerUIBundle.plugins.DownloadUrl],
          layout: "StandaloneLayout",
        });
    </script>
  </body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const SPA_PATHS = new Set(["", "/", "/chat", "/settings", "/login", "/hub", "/subdevice"]);

async function serveStaticFile(path: string) {
  const normalized = normalize(path).replace(/\\/g, "/");
  if (normalized.includes("..")) {
    return new Response("forbidden", { status: 403 });
  }
  const file = join(STATIC_DIR, normalized === "/" ? "index.html" : normalized);
  let fileInfo;
  try {
    fileInfo = await stat(file);
  } catch {
    return null;
  }
  if (!fileInfo.isFile()) return null;
  const ext = file.slice(file.lastIndexOf(".")).toLowerCase();
  return new Response(Bun.file(file), {
    status: 200,
    headers: {
      "Content-Type": MIME[ext] ?? "application/octet-stream",
      "Cache-Control":
        ext === ".html" || ext === ".webmanifest"
          ? "no-cache"
          : "public, max-age=31536000, immutable",
    },
  });
}

if (existsSync(STATIC_DIR)) {
  app.get("*", async (c) => {
    const path = c.req.path || "/";
    const res = await serveStaticFile(path);
    if (res) return res;
    // API 経路の未知パス（末尾スラッシュ違い等）を SPA の HTML 200 で
    // 隠さない。JSON を期待する呼び出し側が原因不明の失敗になるため、
    // ここでは 404 JSON を返す。
    const isApiPath =
      path === "/api" ||
      path.startsWith("/api/") ||
      path === "/v1" ||
      path.startsWith("/v1/") ||
      path === "/mcp" ||
      path.startsWith("/mcp/") ||
      path.startsWith("/line/");
    // SPA フォールバック（拡張子なし・既知ルートは index.html）
    if (!isApiPath && (!/\.[a-z0-9]+$/i.test(path) || SPA_PATHS.has(path))) {
      const idx = await serveStaticFile("/index.html");
      if (idx) return idx;
    }
    return c.json({ ok: false, error: "not found" }, 404);
  });
}

app.notFound((c) => c.json({ ok: false, error: "not found" }, 404));

app.onError((err, c) => {
  if (isMalformedJsonError(err)) {
    return c.json({ ok: false, error: "invalid JSON body" }, 400);
  }
  logger.error({ err }, "unhandled error");
  void appendDiagnosticToKnownAccounts(
    {
      appVersion: process.env.npm_package_version ?? "dev",
      buildNumber: process.env.VYLINE_BUILD_NUMBER ?? "dev",
      platform: "desktop",
      runtime: `Bun ${Bun.version}`,
      os: process.platform,
      error: redactError(err),
      http: { status: 500, method: c.req.method, route: new URL(c.req.url).pathname },
    },
    { event: "http_unhandled_error" },
    "error",
  ).catch(() => undefined);
  // 内部の MID・パス・プロトコル詳細をクライアントに返さない
  return c.json({ ok: false, error: "internal server error" }, 500);
});

logger.info(
  { port: PORT, host: HOST, staticDir: STATIC_DIR, cors: CORS_ORIGIN },
  "starting Vyline backend",
);

// 有効なプラグインを起動時に読み込む (個別の失敗は initPlugins 側で隔離される)。
void initPlugins();

process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  const code = reason instanceof Error ? ((reason as NodeJS.ErrnoException).code ?? "") : "";
  if (
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    msg.includes("ECONNRESET") ||
    msg.includes("socket connection was closed") ||
    (typeof reason === "object" &&
      reason !== null &&
      "path" in reason &&
      String((reason as { path?: string }).path ?? "").includes("/PUSH/"))
  ) {
    logger.debug({ reason, code, msg }, "push/listen connection reset (ignored)");
    return;
  }
  logger.error({ reason }, "unhandled rejection");
  void appendDiagnosticToKnownAccounts(
    {
      appVersion: process.env.npm_package_version ?? "dev",
      buildNumber: process.env.VYLINE_BUILD_NUMBER ?? "dev",
      platform: "desktop",
      runtime: `Bun ${Bun.version}`,
      os: process.platform,
      error: redactError(reason),
    },
    { event: "unhandled_rejection" },
    "error",
  ).catch(() => undefined);
});

await initVylineProfile();
await initializeDiagnostics().catch((err) => logger.warn({ err }, "diagnostics startup failed"));
void ensureCdnCacheDir().catch(() => undefined);
void ensureMediaStorageDir().catch(() => undefined);
void import("./tailscale.js").then((m) => m.startTailscaleWatcher(PORT)).catch(() => undefined);
void import("./tailscaleSidecar.js")
  .then((m) => m.startTailscaleSidecar(PORT))
  .catch(() => undefined);

restoreAllSessions().catch((err) => {
  logger.warn({ err }, "session restore had errors");
});

type CallWsHandlers = typeof import("./call/callManager.js").callWebSocketHandler;
let callWsHandlers: CallWsHandlers | null = null;

async function getCallWsHandlers(): Promise<CallWsHandlers> {
  if (!callWsHandlers) {
    const mod = await import("./call/callManager.js");
    callWsHandlers = mod.callWebSocketHandler;
  }
  return callWsHandlers;
}

export default {
  port: PORT,
  hostname: HOST,
  /** AndroidバックアップZIPは数百MBになるため、ストリーム受信前のBun上限も合わせる。 */
  maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
  /** 既読取得など LINE RPC が 10s を超えることがある */
  idleTimeout: 120,
  async fetch(req: Request, server: Bun.Server<CallWsData>) {
    const address = server.requestIP(req)?.address ?? "";
    const local = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
    const headers = new Headers(req.headers);
    headers.set("x-vyline-local-request", local ? "1" : "0");
    const request = new Request(req, { headers });
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/line\/([^/]+)\/call\/ws$/);
    if (m && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (!isAllowedWebSocketOrigin(request, CORS_ORIGINS)) {
        return new Response("websocket origin not allowed", { status: 403 });
      }
      // 通話 WebSocket は Hono の外で受けるため、Access 検証もここで行う。
      const cfRejection = await checkCfAccess(request);
      if (cfRejection) return cfRejection;
      let accountId: string;
      try {
        accountId = decodeURIComponent(m[1]!);
      } catch {
        return new Response("invalid accountId", { status: 400 });
      }
      if (LAN_ACCESS && !local) {
        const device = await getSubdeviceSession(
          (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""),
          request.headers.get("x-vyline-installation-id") ?? undefined,
        );
        if (device) {
          if (!device.accountIds.includes(accountId)) {
            return new Response("subdevice account mismatch", { status: 403 });
          }
        } else {
          // ブラウザ WS はヘッダーを付けられないため、認証済み API で発行した
          // ワンタイムチケット（クエリ）でも接続を許可する。
          const ticketParam = url.searchParams.get("ticket");
          const ticketSessionId = url.searchParams.get("sessionId");
          const ticketMedia = url.searchParams.get("media");
          const ticketOk =
            ticketParam !== null &&
            ticketSessionId !== null &&
            (ticketMedia === null || ticketMedia === "video") &&
            consumeCallWsTicket(ticketParam, {
              accountId,
              sessionId: ticketSessionId,
              media: ticketMedia === "video" ? "video" : "audio",
            });
          if (!ticketOk) {
            return new Response("subdevice authentication required", { status: 401 });
          }
        }
      }
      const sessionId = url.searchParams.get("sessionId");
      if (!sessionId) {
        return new Response("sessionId required", { status: 400 });
      }
      const mediaParam = url.searchParams.get("media");
      if (mediaParam !== null && mediaParam !== "video") {
        return new Response("invalid call media", { status: 400 });
      }
      const media = mediaParam === "video" ? "video" : "audio";
      // Bun の server.upgrade は元の Request でしか成功しない。
      // ヘッダー差し替え用に複製した request を渡すと常に false になり、
      // 通話 WebSocket（音声・映像とも）が 500 で接続できない。
      const ok = server.upgrade(req, { data: { accountId, sessionId, media } });
      if (ok) return undefined as unknown as Response;
      return new Response("WebSocket upgrade failed", { status: 500 });
    }
    return app.fetch(request, server);
  },
  websocket: {
    maxPayloadLength: CALL_VIDEO_MAX_BYTES + 41,
    backpressureLimit: 2 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    open(ws: Bun.ServerWebSocket<CallWsData>) {
      void getCallWsHandlers().then((h) => h.open(ws));
    },
    message(ws: Bun.ServerWebSocket<CallWsData>, message: string | Buffer) {
      void getCallWsHandlers().then((h) => h.message(ws, message));
    },
    close(ws: Bun.ServerWebSocket<CallWsData>) {
      void getCallWsHandlers().then((h) => h.close(ws));
    },
  },
};
