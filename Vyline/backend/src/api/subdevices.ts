import { Hono } from "hono";
import type { Context } from "hono";
import { networkInterfaces } from "node:os";
import {
  authenticateSubdevice,
  completePairing,
  createPairing,
  findSubdeviceById,
  getPairing,
  isValidInstallationId,
  listSubdevices,
  removeSubdevice,
  setSubdeviceBlocked,
  type Subdevice,
} from "../storage/subdeviceStore.js";
import { removeSubscriptionsByInstallationHash } from "../push/pushStore.js";
import { GATE_ASSERTION_HEADER, verifyGateAssertion } from "./gateAssertion.js";
import { childLogger } from "../logger.js";

const log = childLogger("api:subdevices");

export const subdeviceRouter = new Hono();

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function isLanAccessEnabled() {
  return process.env.VYLINE_LAN_ACCESS === "true";
}

function canManageSubdevices(c: Context) {
  // A paired browser must not gain owner permissions by combining a bearer
  // session with the local-request marker.
  if (bearer(c)) return false;
  return !isLanAccessEnabled() || c.req.header("x-vyline-local-request") === "1";
}

function getLanHost(): string | null {
  const configured = process.env.VYLINE_PUBLIC_HOST?.trim();
  if (configured) return configured;

  const addresses = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address);
  return (
    addresses.find((address) => /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address)) ??
    addresses[0] ??
    null
  );
}

/** localhost で開いたPC画面からでも、LAN上で開けるQR URLを作る。 */
export function buildPairingUrl(origin: string | undefined, token: string): string | undefined {
  if (!origin) return undefined;

  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (LOOPBACK_HOSTS.has(url.hostname)) {
      // Vite/backend が loopback 待受のままでは、LAN IP の QR を発行しても
      // スマホからページ/APIへ到達できない。壊れたQRを返さずUI側で案内する。
      if (!isLanAccessEnabled()) return undefined;
      const lanHost = getLanHost();
      if (!lanHost) return undefined;
      url.hostname = lanHost;
    }
    url.pathname = "/subdevice";
    url.search = `?pairing=${encodeURIComponent(token)}`;
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

function bearer(c: { req: { header(name: string): string | undefined } }) {
  const value = c.req.header("authorization") ?? "";
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}

function installationId(c: { req: { header(name: string): string | undefined } }) {
  return c.req.header("x-vyline-installation-id");
}

subdeviceRouter.post("/pairing", async (c) => {
  if (!canManageSubdevices(c)) {
    return c.json({ ok: false, error: "local request required" }, 403);
  }

  const body = await c.req
    .json<{ accountId?: string; accountIds?: string[]; origin?: string }>()
    .catch((): { accountId?: string; accountIds?: string[]; origin?: string } => ({}));
  // QRペアリングは従来どおり1件選択も、複数アカウント指定もできる。
  const accountIds = [
    ...new Set(
      [...(Array.isArray(body.accountIds) ? body.accountIds : []), body.accountId].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  ];
  if (accountIds.length === 0) return c.json({ ok: false, error: "accountId required" }, 400);
  const pairing = await createPairing(accountIds);
  const pairingUrl = buildPairingUrl(body.origin, pairing.token);
  return c.json({
    ok: true,
    ...pairing,
    pairingUrl,
    lanAccessRequired:
      Boolean(body.origin) &&
      (() => {
        try {
          return LOOPBACK_HOSTS.has(new URL(body.origin!).hostname) && !isLanAccessEnabled();
        } catch {
          return false;
        }
      })(),
  });
});

// ---------------------------------------------------------------------------
// セルフペアリング (フォーク独自、PORTING.md 参照)。
//
// 入口 Worker ゲート + 信頼端末を通ったブラウザだけが、署名付き短命証明
// (gateAssertion.ts) を付けて自分の接続を発行できる。証明なし・期限切れ・
// 改ざん・信頼端末なしはすべて 403。ここで開けるのは「そのブラウザ自身の
// 接続登録」だけで、一覧・削除・ブロック・ペアリング発行 (QR用) などの
// 管理操作は従来どおり local-only のまま。
// ---------------------------------------------------------------------------
export type SelfPairingAccount = { accountId: string; displayName?: string | undefined };
type SelfPairingAccountProvider = () => Promise<SelfPairingAccount[]>;

let selfPairingAccountProvider: SelfPairingAccountProvider | null = null;

/** テスト用: ログイン中アカウント一覧の取得元を差し替える。 */
export function setSelfPairingAccountProviderForTest(
  provider: SelfPairingAccountProvider | null,
): void {
  selfPairingAccountProvider = provider;
}

async function listSelfPairingAccounts(): Promise<SelfPairingAccount[]> {
  if (selfPairingAccountProvider) return selfPairingAccountProvider();
  const { listAccounts, getClient } = await import("../line/clientManager.js");
  return listAccounts().map((accountId) => ({
    accountId,
    displayName: getClient(accountId)?.base.profile?.displayName
      ? String(getClient(accountId)?.base.profile?.displayName)
      : undefined,
  }));
}

subdeviceRouter.post("/self-pairing", async (c) => {
  // 形式不正で単回証明 (jti) と回数予算を消費しないよう、先に形式だけ弾く。
  const deviceId = installationId(c);
  if (!isValidInstallationId(deviceId)) {
    return c.json({ ok: false, error: "valid device installation ID required" }, 400);
  }
  const assertion = await verifyGateAssertion(
    c.req.header(GATE_ASSERTION_HEADER),
    c.req.header("cf-access-jwt-assertion"),
  );
  if (!assertion) {
    return c.json({ ok: false, error: "gate assertion required" }, 403);
  }
  const body = await c.req
    .json<{
      accountId?: string;
      accountIds?: string[];
      name?: string;
      platform?: Subdevice["platform"];
    }>()
    .catch(
      (): {
        accountId?: string;
        accountIds?: string[];
        name?: string;
        platform?: Subdevice["platform"];
      } => ({}),
    );
  const accounts = await listSelfPairingAccounts();
  if (accounts.length === 0) {
    return c.json({ ok: false, error: "no logged-in account" }, 409);
  }
  // 第2段階: セルフペアリングではログイン中全アカウントを許可する。
  // 明示指定がある場合だけ、その部分集合に絞る (指定外・未ログインは403)。
  const requested = [
    ...new Set(
      [...(Array.isArray(body.accountIds) ? body.accountIds : []), body.accountId].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  ];
  const accountIds = requested.length > 0 ? requested : accounts.map((a) => a.accountId);
  if (!accountIds.every((id) => accounts.some((account) => account.accountId === id))) {
    return c.json({ ok: false, error: "account not logged in" }, 403);
  }
  const platform = ["ios", "android", "web", "unknown"].includes(body.platform ?? "")
    ? body.platform!
    : "unknown";
  const pairing = await createPairing(accountIds);
  const result = await completePairing(pairing.token, body.name ?? "", platform, deviceId);
  if (!result) {
    return c.json({ ok: false, error: "pairing expired or already used" }, 410);
  }
  log.info(
    { gateDeviceId: assertion.deviceId, accountIds, deviceId: result.device.id },
    "gate self-pairing completed",
  );
  return c.json({ ok: true, ...result });
});

subdeviceRouter.get("/pairing/:token", async (c) => {
  const pairing = await getPairing(c.req.param("token"));
  return pairing
    ? c.json({ ok: true, expiresAt: pairing.expiresAt })
    : c.json({ ok: false, error: "pairing expired" }, 410);
});

subdeviceRouter.post("/pairing/:token/complete", async (c) => {
  const body = await c.req
    .json<{ name?: string; platform?: Subdevice["platform"] }>()
    .catch((): { name?: string; platform?: Subdevice["platform"] } => ({}));
  const platform = ["ios", "android", "web", "unknown"].includes(body.platform ?? "")
    ? body.platform!
    : "unknown";
  const deviceId = installationId(c);
  if (!isValidInstallationId(deviceId)) {
    return c.json({ ok: false, error: "valid device installation ID required" }, 400);
  }
  const result = await completePairing(c.req.param("token"), body.name ?? "", platform, deviceId);
  return result
    ? c.json({ ok: true, ...result })
    : c.json({ ok: false, error: "pairing expired or already used" }, 410);
});

subdeviceRouter.get("/", async (c) => {
  if (!canManageSubdevices(c)) {
    return c.json({ ok: false, error: "local request required" }, 403);
  }
  return c.json({ ok: true, devices: await listSubdevices() });
});

subdeviceRouter.post("/heartbeat", async (c) => {
  const device = await authenticateSubdevice(bearer(c), installationId(c));
  return device ? c.json({ ok: true, device }) : c.json({ ok: false, error: "unauthorized" }, 401);
});

subdeviceRouter.delete("/:id", async (c) => {
  if (!canManageSubdevices(c)) {
    return c.json({ ok: false, error: "local request required" }, 403);
  }
  const device = await findSubdeviceById(c.req.param("id"));
  const ok = await removeSubdevice(c.req.param("id"));
  if (ok && device?.installationIdHash) {
    // 削除した端末に新着通知が届き続けないよう購読も掃除する。
    await removeSubscriptionsByInstallationHash(device.installationIdHash);
  }
  return c.json({ ok, error: ok ? undefined : "device not found" }, ok ? 200 : 404);
});

subdeviceRouter.post("/:id/block", async (c) => {
  if (!canManageSubdevices(c)) {
    return c.json({ ok: false, error: "local request required" }, 403);
  }
  const ok = await setSubdeviceBlocked(c.req.param("id"), true);
  return c.json({ ok, error: ok ? undefined : "device not found" }, ok ? 200 : 404);
});

subdeviceRouter.delete("/:id/block", async (c) => {
  if (!canManageSubdevices(c)) {
    return c.json({ ok: false, error: "local request required" }, 403);
  }
  const ok = await setSubdeviceBlocked(c.req.param("id"), false);
  return c.json({ ok, error: ok ? undefined : "device not found" }, ok ? 200 : 404);
});
