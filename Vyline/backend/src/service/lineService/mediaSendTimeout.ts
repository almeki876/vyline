/**
 * lineService/mediaSendTimeout.ts — メディア送信タイムアウト計算。
 *
 * tqmane PR #96 の移植: 既定 10 分、アイテム数と総バイト数（256KiB/s 想定の
 * 持続アップロード帯域）に連動して最大 2 時間まで緩和する。
 */

export const MEDIA_SEND_MAX_TIMEOUT_MS = 2 * 60 * 60_000;
const DEFAULT_MEDIA_SEND_TIMEOUT_MS = 10 * 60_000;

export function mediaSendBaseTimeoutMs(): number {
  const configured = Number(
    process.env.VYLINE_MEDIA_SEND_TIMEOUT_MS ?? DEFAULT_MEDIA_SEND_TIMEOUT_MS,
  );
  if (!Number.isFinite(configured) || configured < 1_000) return DEFAULT_MEDIA_SEND_TIMEOUT_MS;
  return Math.min(MEDIA_SEND_MAX_TIMEOUT_MS, Math.floor(configured));
}

export function computeMediaSendTimeoutMs(totalBytes: number, itemCount = 1): number {
  const base = mediaSendBaseTimeoutMs();
  const byItems = base * Math.max(1, itemCount);
  // Allow at least ~256 KiB/s sustained upload throughput for large videos.
  const byBytes = Math.ceil(Math.max(0, totalBytes) / (256 * 1024)) * 1000;
  return Math.min(MEDIA_SEND_MAX_TIMEOUT_MS, Math.max(base, byItems, byBytes));
}
