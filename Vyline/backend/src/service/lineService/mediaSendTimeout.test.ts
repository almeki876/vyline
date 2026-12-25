import { afterEach, describe, expect, test } from "bun:test";
import {
  computeMediaSendTimeoutMs,
  MEDIA_SEND_MAX_TIMEOUT_MS,
  mediaSendBaseTimeoutMs,
} from "./mediaSendTimeout.js";

const previous = process.env.VYLINE_MEDIA_SEND_TIMEOUT_MS;
afterEach(() => {
  // biome-ignore lint/performance/noDelete: env var must be absent, not stringified.
  if (previous == null) delete process.env.VYLINE_MEDIA_SEND_TIMEOUT_MS;
  else process.env.VYLINE_MEDIA_SEND_TIMEOUT_MS = previous;
});

describe("computeMediaSendTimeoutMs (tqmane PR #96)", () => {
  test("defaults to 10 minutes for small media", () => {
    // biome-ignore lint/performance/noDelete: env var must be absent, not stringified.
    delete process.env.VYLINE_MEDIA_SEND_TIMEOUT_MS;
    expect(mediaSendBaseTimeoutMs()).toBe(10 * 60_000);
    expect(computeMediaSendTimeoutMs(1024)).toBe(10 * 60_000);
    expect(computeMediaSendTimeoutMs(11 * 1024 * 1024)).toBe(10 * 60_000);
  });

  test("scales with item count and total bytes, capped at 2 hours", () => {
    // biome-ignore lint/performance/noDelete: env var must be absent, not stringified.
    delete process.env.VYLINE_MEDIA_SEND_TIMEOUT_MS;
    // 3 items → 30 minutes by item count.
    expect(computeMediaSendTimeoutMs(1024, 3)).toBe(30 * 60_000);
    // 512 MiB at 256 KiB/s → 2048 s.
    expect(computeMediaSendTimeoutMs(512 * 1024 * 1024)).toBe(2048_000);
    // Huge media never exceeds the 2-hour cap.
    expect(computeMediaSendTimeoutMs(64 * 1024 * 1024 * 1024, 64)).toBe(MEDIA_SEND_MAX_TIMEOUT_MS);
    expect(MEDIA_SEND_MAX_TIMEOUT_MS).toBe(2 * 60 * 60_000);
  });

  test("env override is honoured and clamped; invalid values fall back", () => {
    process.env.VYLINE_MEDIA_SEND_TIMEOUT_MS = "60000";
    expect(mediaSendBaseTimeoutMs()).toBe(60_000);
    expect(computeMediaSendTimeoutMs(0)).toBe(60_000);
    process.env.VYLINE_MEDIA_SEND_TIMEOUT_MS = String(10 * 60 * 60_000);
    expect(mediaSendBaseTimeoutMs()).toBe(MEDIA_SEND_MAX_TIMEOUT_MS);
    process.env.VYLINE_MEDIA_SEND_TIMEOUT_MS = "bogus";
    expect(mediaSendBaseTimeoutMs()).toBe(10 * 60_000);
    process.env.VYLINE_MEDIA_SEND_TIMEOUT_MS = "10";
    expect(mediaSendBaseTimeoutMs()).toBe(10 * 60_000);
  });
});
