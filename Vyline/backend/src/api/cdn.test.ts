import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";

// 認証済みサブデバイス向けのアバター画像を共有キャッシュへ載せないこと、
// 一時的な404（透過PNG）を長期キャッシュしてアイコンを消し続けないことを固定する。
let cacheDir: string;
let router: typeof import("./cdn.js").cdnRouter;
const realFetch = globalThis.fetch;
let upstreamStatus = 200;

beforeAll(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "vyline-cdn-test-"));
  process.env.VYLINE_CDN_CACHE_DIR = join(cacheDir, "cdn");
  process.env.VYLINE_ICON_CACHE_DIR = join(cacheDir, "icons");
  globalThis.fetch = (async () =>
    new Response(upstreamStatus === 200 ? new Uint8Array([137, 80, 78, 71]) : "missing", {
      status: upstreamStatus,
      headers: { "content-type": "image/png" },
    })) as unknown as typeof fetch;
  ({ cdnRouter: router } = await import("./cdn.js"));
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await rm(cacheDir, { recursive: true, force: true });
});

test("cdn avatar response is private, not shared-cacheable", async () => {
  upstreamStatus = 200;
  const url = encodeURIComponent(
    `https://profile.line-scdn.net/avatar-${Date.now()}-${Math.random()}.png`,
  );
  const res = await router.request(`/line?u=${url}`);
  expect(res.status).toBe(200);
  const cacheControl = res.headers.get("cache-control") ?? "";
  expect(cacheControl).toContain("private");
  expect(cacheControl).not.toContain("public");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
});

test("cdn 404 fallback is not long-cached", async () => {
  upstreamStatus = 404;
  const url = encodeURIComponent(
    `https://profile.line-scdn.net/missing-${Date.now()}-${Math.random()}.png`,
  );
  const res = await router.request(`/line?u=${url}`);
  expect(res.status).toBe(200);
  const cacheControl = res.headers.get("cache-control") ?? "";
  expect(cacheControl).toContain("no-store");
  expect(cacheControl).not.toContain("immutable");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
});
