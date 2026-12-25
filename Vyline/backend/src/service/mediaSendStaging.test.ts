import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// mediaSendStaging は VYLINE_DATA_DIR / 上限 env を呼び出しごとに読むため、
// import 前に一時ディレクトリへ向けておく。
const dataDir = await mkdtemp(join(tmpdir(), "vyline-media-staging-"));
const previousEnv = {
  dataDir: process.env.VYLINE_DATA_DIR,
  maxBytes: process.env.VYLINE_MEDIA_SEND_MAX_BYTES,
  floor: process.env.VYLINE_MEDIA_SEND_FREE_SPACE_FLOOR_BYTES,
};
process.env.VYLINE_DATA_DIR = dataDir;
// biome-ignore lint/performance/noDelete: env var must be absent, not stringified.
delete process.env.VYLINE_MEDIA_SEND_MAX_BYTES;
// テスト用 tmpfs は空きが 512MiB 下限未満のことがあるため、下限自体の検証
// テスト以外では小さな下限で実走する（既定値 512MiB は別途 assert する）。
process.env.VYLINE_MEDIA_SEND_FREE_SPACE_FLOOR_BYTES = String(16 * 1024 * 1024);

const staging = await import("./mediaSendStaging.js");

afterAll(async () => {
  // biome-ignore lint/performance/noDelete: env var must be absent, not stringified.
  if (previousEnv.dataDir == null) delete process.env.VYLINE_DATA_DIR;
  else process.env.VYLINE_DATA_DIR = previousEnv.dataDir;
  // biome-ignore lint/performance/noDelete: env var must be absent, not stringified.
  if (previousEnv.maxBytes == null) delete process.env.VYLINE_MEDIA_SEND_MAX_BYTES;
  else process.env.VYLINE_MEDIA_SEND_MAX_BYTES = previousEnv.maxBytes;
  // biome-ignore lint/performance/noDelete: env var must be absent, not stringified.
  if (previousEnv.floor == null) delete process.env.VYLINE_MEDIA_SEND_FREE_SPACE_FLOOR_BYTES;
  else process.env.VYLINE_MEDIA_SEND_FREE_SPACE_FLOOR_BYTES = previousEnv.floor;
  await rm(dataDir, { recursive: true, force: true });
});

function streamedBody(totalBytes: number, chunkSize = 1024 * 1024): ReadableStream<Uint8Array> {
  let emitted = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (emitted >= totalBytes) {
        controller.close();
        return;
      }
      const size = Math.min(chunkSize, totalBytes - emitted);
      controller.enqueue(new Uint8Array(size));
      emitted += size;
    },
  });
}

describe("mediaSendStaging (tqmane PR #96)", () => {
  test("accepts large streamed videos (30 MiB+) without an artificial 11 MB cap", async () => {
    const targetBytes = 32 * 1024 * 1024;
    const upload = await staging.stageStandaloneMediaUpload(
      new Request("http://localhost/upload", {
        method: "POST",
        body: streamedBody(targetBytes),
        // @ts-expect-error Bun/undici streaming body requires duplex in types
        duplex: "half",
      }),
      {
        mimeType: "video/mp4",
        filename: "large-32mb.mp4",
        mediaType: "video",
        durationMs: 360_000,
      },
    );
    expect(upload.sizeBytes).toBe(targetBytes);
    expect(upload.durationMs).toBe(360_000);
    expect((await stat(upload.path)).size).toBe(targetBytes);
    await staging.removeStandaloneMediaUpload(upload);
    expect(await stat(upload.path).catch(() => null)).toBeNull();
  });

  test("explicit maxBytes limit is still enforced with HTTP 413", async () => {
    await expect(
      staging.stageStandaloneMediaUpload(
        new Request("http://localhost/upload", {
          method: "POST",
          body: streamedBody(8192, 2048),
          // @ts-expect-error Bun/undici streaming body requires duplex in types
          duplex: "half",
        }),
        {},
        3000,
      ),
    ).rejects.toMatchObject({ status: 413 });
  });

  test("VYLINE_MEDIA_SEND_MAX_BYTES caps staging when configured", async () => {
    process.env.VYLINE_MEDIA_SEND_MAX_BYTES = "4096";
    try {
      expect(staging.mediaSendMaxBytes()).toBe(4096);
      await expect(
        staging.stageMediaBytes(new Uint8Array(8192), { mimeType: "video/mp4" }),
      ).rejects.toMatchObject({ status: 413 });
      const ok = await staging.stageMediaBytes(new Uint8Array(4096), {
        mimeType: "video/mp4",
      });
      expect(ok.sizeBytes).toBe(4096);
      await staging.removeStandaloneMediaUpload(ok);
    } finally {
      // biome-ignore lint/performance/noDelete: env var must be absent, not stringified.
      delete process.env.VYLINE_MEDIA_SEND_MAX_BYTES;
    }
    expect(staging.mediaSendMaxBytes()).toBeNull();
  });

  test("rejects staging when free space would drop below the floor", async () => {
    // あり得ないほど大きな下限で空き容量不足を再現する。
    process.env.VYLINE_MEDIA_SEND_FREE_SPACE_FLOOR_BYTES = String(1024 ** 5);
    try {
      await expect(staging.assertMediaStagingFreeSpace()).rejects.toMatchObject({
        status: 413,
      });
      await expect(staging.createMediaBatchUpload("acct-floor", "u-chat", 1)).rejects.toMatchObject(
        { status: 413 },
      );
      await expect(staging.stageMediaBytes(new Uint8Array(1024), {})).rejects.toMatchObject({
        status: 413,
      });
    } finally {
      process.env.VYLINE_MEDIA_SEND_FREE_SPACE_FLOOR_BYTES = String(16 * 1024 * 1024);
    }
  });

  test("default free-space floor is 512 MiB", () => {
    // biome-ignore lint/performance/noDelete: env var must be absent, not stringified.
    delete process.env.VYLINE_MEDIA_SEND_FREE_SPACE_FLOOR_BYTES;
    try {
      expect(staging.mediaSendFreeSpaceFloorBytes()).toBe(512 * 1024 * 1024);
    } finally {
      process.env.VYLINE_MEDIA_SEND_FREE_SPACE_FLOOR_BYTES = String(16 * 1024 * 1024);
    }
  });

  test("batch session: stage items + preview, take, remove", async () => {
    const batch = await staging.createMediaBatchUpload("acct-1", "c-chat", 2, true);
    expect(batch.maxItemBytes).toBeNull();
    const first = await staging.stageMediaBatchItem(
      "acct-1",
      batch.uploadId,
      0,
      new Request("http://localhost/item", {
        method: "PUT",
        body: streamedBody(12 * 1024 * 1024),
        // @ts-expect-error Bun/undici streaming body requires duplex in types
        duplex: "half",
      }),
      { mimeType: "video/mp4", filename: "clip.mp4", mediaType: "video", durationMs: 420_000 },
    );
    expect(first.receivedBytes).toBe(12 * 1024 * 1024);
    const preview = await staging.stageMediaBatchItemPreview(
      "acct-1",
      batch.uploadId,
      0,
      new Request("http://localhost/preview", {
        method: "PUT",
        body: new Uint8Array(2048),
      }),
    );
    expect(preview.previewBytes).toBe(2048);
    await staging.stageMediaBatchItem(
      "acct-1",
      batch.uploadId,
      1,
      new Request("http://localhost/item", { method: "PUT", body: new Uint8Array(1024) }),
      { mimeType: "image/jpeg", mediaType: "image" },
    );

    // 他アカウントからは見えない（404）。
    expect(() => staging.takeMediaBatchUpload("acct-other", batch.uploadId)).toThrow(
      expect.objectContaining({ status: 404 }),
    );

    const taken = staging.takeMediaBatchUpload("acct-1", batch.uploadId);
    expect(taken.chatMid).toBe("c-chat");
    expect(taken.mute).toBe(true);
    expect(taken.items).toHaveLength(2);
    expect(taken.items[0]!.durationMs).toBe(420_000);
    expect(taken.items[0]!.previewSize).toBe(2048);
    // 完了後は追加アップロードできない。
    await expect(
      staging.stageMediaBatchItem(
        "acct-1",
        batch.uploadId,
        1,
        new Request("http://localhost/item", { method: "PUT", body: new Uint8Array(8) }),
        {},
      ),
    ).rejects.toMatchObject({ status: 409 });
    await staging.removeMediaBatchUpload("acct-1", batch.uploadId, true);
    expect(await stat(taken.items[0]!.path).catch(() => null)).toBeNull();
  });

  test("preview larger than 4 MiB is rejected", async () => {
    const batch = await staging.createMediaBatchUpload("acct-2", "u-chat", 1);
    await staging.stageMediaBatchItem(
      "acct-2",
      batch.uploadId,
      0,
      new Request("http://localhost/item", { method: "PUT", body: new Uint8Array(1024) }),
      { mimeType: "video/mp4", mediaType: "video" },
    );
    await expect(
      staging.stageMediaBatchItemPreview(
        "acct-2",
        batch.uploadId,
        0,
        new Request("http://localhost/preview", {
          method: "PUT",
          body: streamedBody(staging.MEDIA_SEND_MAX_PREVIEW_BYTES + 1024),
          // @ts-expect-error Bun/undici streaming body requires duplex in types
          duplex: "half",
        }),
      ),
    ).rejects.toMatchObject({ status: 413 });
    await staging.removeMediaBatchUpload("acct-2", batch.uploadId, true);
  });

  test("incomplete batch cannot be taken; invalid metadata is rejected", async () => {
    const batch = await staging.createMediaBatchUpload("acct-3", "u-chat", 2);
    expect(() => staging.takeMediaBatchUpload("acct-3", batch.uploadId)).toThrow(
      expect.objectContaining({ status: 409 }),
    );
    await expect(
      staging.stageMediaBatchItem(
        "acct-3",
        batch.uploadId,
        0,
        new Request("http://localhost/item", { method: "PUT", body: new Uint8Array(8) }),
        { mediaType: "bogus" as never },
      ),
    ).rejects.toMatchObject({ status: 400 });
    await staging.removeMediaBatchUpload("acct-3", batch.uploadId, true);
  });
});
