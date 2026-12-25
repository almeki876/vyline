/**
 * utils/videoMetadata.ts — 送信動画の尺（duration）とプレビュー画像の取得。
 *
 * tqmane PR #96 の移植。5分超の動画でも尺とプレビューを送れるよう、
 * メタデータ取得のタイムアウトを長めに取り、高画質送信時はプレビューを
 * 大きく・高品質にする。取得失敗時は空を返し、送信自体は止めない
 * （尺・プレビュー無しでも OBS 送信は成立する）。
 */

export const VIDEO_PREVIEW_MAX_DIMENSION = 480;
export const VIDEO_PREVIEW_QUALITY = 0.8;
export const VIDEO_PREVIEW_HQ_MAX_DIMENSION = 1280;
export const VIDEO_PREVIEW_HQ_QUALITY = 0.92;
const VIDEO_METADATA_TIMEOUT_MS = 15_000;

export interface ExtractedVideoMetadata {
  durationMs?: number;
  preview?: Blob;
}

export async function extractVideoMetadata(
  file: File,
  opts?: { highQuality?: boolean },
): Promise<ExtractedVideoMetadata> {
  const maxDimension = opts?.highQuality
    ? VIDEO_PREVIEW_HQ_MAX_DIMENSION
    : VIDEO_PREVIEW_MAX_DIMENSION;
  const previewQuality = opts?.highQuality ? VIDEO_PREVIEW_HQ_QUALITY : VIDEO_PREVIEW_QUALITY;
  if (typeof document === "undefined" || typeof URL === "undefined" || !URL.createObjectURL) {
    return {};
  }
  return new Promise<ExtractedVideoMetadata>((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    let settled = false;
    const cleanup = (result: ExtractedVideoMetadata) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
      resolve(result);
    };
    const timer = setTimeout(() => cleanup(durationResult()), VIDEO_METADATA_TIMEOUT_MS);
    const durationResult = (): ExtractedVideoMetadata => {
      const seconds = video.duration;
      return Number.isFinite(seconds) && seconds > 0
        ? { durationMs: Math.round(seconds * 1000) }
        : {};
    };

    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;
    video.onerror = () => cleanup({});
    video.onloadedmetadata = () => {
      const { durationMs } = durationResult();
      // 先頭フレームが真っ黒な動画が多いため、少し進んだ位置を狙う。
      const target =
        Number.isFinite(video.duration) && video.duration > 0 ? Math.min(1, video.duration / 2) : 0;
      try {
        video.currentTime = target;
      } catch {
        cleanup(durationMs != null ? { durationMs } : {});
      }
    };
    video.onseeked = () => {
      const { durationMs } = durationResult();
      try {
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        if (!vw || !vh) {
          cleanup(durationMs != null ? { durationMs } : {});
          return;
        }
        const scale = Math.min(1, maxDimension / Math.max(vw, vh));
        const width = Math.max(1, Math.round(vw * scale));
        const height = Math.max(1, Math.round(vh * scale));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          cleanup(durationMs != null ? { durationMs } : {});
          return;
        }
        ctx.drawImage(video, 0, 0, width, height);
        canvas.toBlob(
          (blob) => {
            cleanup({
              ...(durationMs != null ? { durationMs } : {}),
              ...(blob && blob.size > 0 ? { preview: blob } : {}),
            });
          },
          "image/jpeg",
          previewQuality,
        );
      } catch {
        cleanup(durationMs != null ? { durationMs } : {});
      }
    };
    video.src = url;
  });
}
