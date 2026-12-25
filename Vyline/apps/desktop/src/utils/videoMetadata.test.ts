import { describe, expect, test } from "bun:test";
import { IMAGE_MAX_DIMENSION, IMAGE_QUALITY } from "./compressImage.js";
import {
  extractVideoMetadata,
  VIDEO_PREVIEW_HQ_MAX_DIMENSION,
  VIDEO_PREVIEW_HQ_QUALITY,
  VIDEO_PREVIEW_MAX_DIMENSION,
  VIDEO_PREVIEW_QUALITY,
} from "./videoMetadata.js";
import { createDefaultSettings } from "../lib/store/initialState.js";

describe("media send quality defaults (tqmane PR #96)", () => {
  test("high-quality images are on by default", () => {
    expect(createDefaultSettings().highQualityImages).toBe(true);
  });

  test("compression keeps higher quality (4096px / JPEG 0.92)", () => {
    expect(IMAGE_MAX_DIMENSION).toBe(4096);
    expect(IMAGE_QUALITY).toBe(0.92);
  });

  test("video preview is larger and higher quality in HQ mode", () => {
    expect(VIDEO_PREVIEW_MAX_DIMENSION).toBe(480);
    expect(VIDEO_PREVIEW_QUALITY).toBe(0.8);
    expect(VIDEO_PREVIEW_HQ_MAX_DIMENSION).toBe(1280);
    expect(VIDEO_PREVIEW_HQ_QUALITY).toBe(0.92);
    expect(VIDEO_PREVIEW_HQ_MAX_DIMENSION).toBeGreaterThan(VIDEO_PREVIEW_MAX_DIMENSION);
  });

  test("extractVideoMetadata resolves empty without a DOM instead of throwing", async () => {
    const file = new File([new Uint8Array(16)], "clip.mp4", { type: "video/mp4" });
    await expect(extractVideoMetadata(file, { highQuality: true })).resolves.toEqual({});
  });
});
