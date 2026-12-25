/**
 * backend/src/api/gateAssertion.ts — 入口 Worker ゲートの署名付き証明を検証する。
 *
 * フォーク独自機能 (PORTING.md 参照)。外出先の入口 Worker が、合言葉 +
 * 信頼端末を通ったブラウザのリクエストにだけ、短命 (5分) の Ed25519 JWT を
 * `x-vyline-gate-assertion` ヘッダーで付けて中継する。ここで検証できた
 * 場合に限り、そのブラウザ自身のサブデバイス・セルフペアリングを許可する
 * (api/subdevices.ts)。アカウント追加・削除、他端末の管理などの危険操作は
 * 開けない。Cloudflare Access JWT 検証 (api/cfAccess.ts) と同じ位置づけ。
 *
 * 公開鍵は既定で自フォークの入口 Worker 用のものを埋め込む (公開鍵なので
 * 秘密ではない)。別の入口を使う場合は環境変数
 * VYLINE_GATE_ASSERTION_PUBLIC_KEY に JWK JSON を設定して差し替える。
 * "off" を設定するとセルフペアリング経路自体を無効化する。
 * 秘密鍵は Worker secret にのみ置く。漏洩時は鍵ペアを差し替えれば
 * この経路だけ即時に無効化できる (既存セッションは影響を受けない)。
 */
import { importJWK, jwtVerify, type JWK } from "jose";
import { createHash } from "node:crypto";
import { childLogger } from "../logger.js";
import { verifyCfAccessAssertion } from "./cfAccess.js";

const log = childLogger("api:gate-assertion");

export const GATE_ASSERTION_HEADER = "x-vyline-gate-assertion";

const DEFAULT_PUBLIC_JWK: JWK = {
  kty: "OKP",
  crv: "Ed25519",
  x: "5uBjKMCxZC948DUPRve2LubN2BIDg7Pv7cQ3_eitLPo",
  kid: "gate-20261226",
  alg: "EdDSA",
};

const MAX_ASSERTION_AGE_SECONDS = 5 * 60;
const SELF_PAIRING_LIMIT = 10;
const SELF_PAIRING_WINDOW_MS = 60 * 60 * 1000;

// 使用済み jti (証明の再利用防止) と、端末ごとのセルフペアリング回数。
// プロセス内メモリで十分: 証明自体が5分で切れるため、再起動で記録が
// 消えても再利用できる窓は最大5分に限られる。
const usedJti = new Map<string, number>();
const attemptsByDevice = new Map<string, number[]>();

function loadPublicJwk(): JWK | null {
  const raw = process.env.VYLINE_GATE_ASSERTION_PUBLIC_KEY?.trim();
  if (!raw) return DEFAULT_PUBLIC_JWK;
  if (raw === "off") return null;
  try {
    return JSON.parse(raw) as JWK;
  } catch {
    log.error("VYLINE_GATE_ASSERTION_PUBLIC_KEY is not valid JWK JSON; self-pairing disabled");
    return null;
  }
}

function prune(now: number): void {
  for (const [jti, expiresAt] of usedJti) {
    if (expiresAt <= now) usedJti.delete(jti);
  }
  for (const [device, attempts] of attemptsByDevice) {
    const kept = attempts.filter((at) => now - at < SELF_PAIRING_WINDOW_MS);
    if (kept.length) attemptsByDevice.set(device, kept);
    else attemptsByDevice.delete(device);
  }
}

/**
 * 証明を検証し、信頼端末の識別子 (sub) を返す。証明なし・期限切れ・
 * 改ざん・信頼端末でない・再利用・回数超過はすべて null (拒否)。
 * 検証は jose ライブラリに任せ、自前で署名検証を書かない。
 */
export async function verifyGateAssertion(
  headerValue: string | undefined,
  accessHeaderValue?: string | undefined,
): Promise<{ deviceId: string } | null> {
  // 本線 (2026-12-26 決定): Cloudflare Access JWT を証明として使う。
  // VYLINE_CF_ACCESS_TEAM_DOMAIN / VYLINE_CF_ACCESS_AUD 設定時のみ有効。
  // ポリシーで本人だけに絞られた Access アプリの AUD を検証するため、
  // 通過した本人であることが根拠になる。メールアドレス自体は記録しない。
  const access = await verifyCfAccessAssertion(accessHeaderValue);
  if (access && (access.email || access.sub)) {
    const deviceId = createHash("sha256")
      .update(String(access.sub || access.email))
      .digest("hex")
      .slice(0, 32);
    const now = Date.now();
    prune(now);
    const attempts = attemptsByDevice.get(deviceId) ?? [];
    if (attempts.length >= SELF_PAIRING_LIMIT) {
      log.warn({ deviceId }, "gate self-pairing rate limit exceeded");
      return null;
    }
    attemptsByDevice.set(deviceId, [...attempts, now]);
    return { deviceId };
  }
  // 併存期間: 入口 Worker の署名付き証明も受け付ける。
  // Access 切替完了後はこの経路を削除する。
  if (!headerValue) return null;
  const jwk = loadPublicJwk();
  if (!jwk) return null;
  let payload: Record<string, unknown>;
  try {
    const key = await importJWK(jwk, "EdDSA");
    const verified = await jwtVerify(headerValue, key, {
      algorithms: ["EdDSA"],
      issuer: "vyline-gate",
      audience: "vyline",
      maxTokenAge: MAX_ASSERTION_AGE_SECONDS,
      clockTolerance: 30,
    });
    payload = verified.payload as Record<string, unknown>;
  } catch {
    return null;
  }
  if (payload.trusted !== true) return null;
  const deviceId = typeof payload.sub === "string" ? payload.sub : "";
  const jti = typeof payload.jti === "string" ? payload.jti : "";
  if (!deviceId || !jti) return null;

  const now = Date.now();
  prune(now);
  if (usedJti.has(jti)) {
    log.warn({ deviceId }, "gate assertion jti replay rejected");
    return null;
  }
  const attempts = attemptsByDevice.get(deviceId) ?? [];
  if (attempts.length >= SELF_PAIRING_LIMIT) {
    log.warn({ deviceId }, "gate self-pairing rate limit exceeded");
    return null;
  }
  usedJti.set(jti, now + (MAX_ASSERTION_AGE_SECONDS + 60) * 1000);
  attemptsByDevice.set(deviceId, [...attempts, now]);
  return { deviceId };
}
