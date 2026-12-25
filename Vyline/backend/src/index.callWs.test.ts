import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";

/**
 * ローカル実動確認（2026-12-26）で見つけた退行の再発防止。
 *
 * 1. 通話 WebSocket が常に 500 で接続できなかった。原因は、Bun の
 *    server.upgrade にヘッダー差し替え用に複製した Request を渡していた
 *    こと（複製では upgrade が false になる）。音声・映像とも同じ経路。
 * 2. 未知の API パス（末尾スラッシュ違い等）が SPA の HTML 200 で
 *    隠され、JSON を期待する呼び出し側が原因不明の失敗になっていた。
 * 3. 存在しない着信への応答が 500 "internal server error" になり、
 *    利用者に原因が伝わらなかった。
 *
 * サーバー全体を隔離プロセスで起動して実測する
 * （index.lanCdnAuth.test.ts と同じ方式）。
 */

const CHILD_ENV = "VYLINE_CALL_WS_TEST_CHILD";
const ROOT_ENV = "VYLINE_CALL_WS_TEST_ROOT";

if (process.env[CHILD_ENV] !== "1") {
  test("call WS upgrade and API 404 handling run in an isolated process", async () => {
    const root = await mkdtemp(join(tmpdir(), "vyline-call-ws-"));
    try {
      const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
        env: {
          ...process.env,
          [CHILD_ENV]: "1",
          [ROOT_ENV]: root,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (code !== 0) throw new Error(`${stdout}\n${stderr}`);
      expect(code).toBe(0);
      expect(`${stdout}\n${stderr}`).toContain("0 fail");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
} else {
  const root = process.env[ROOT_ENV]!;
  const staticDir = join(root, "static");
  await mkdir(staticDir, { recursive: true });
  await writeFile(join(staticDir, "index.html"), "<!doctype html><title>Vyline</title>");
  process.env.VYLINE_DATA_DIR = join(root, "data");
  process.env.VYLINE_STORAGE_DIR = join(root, "storage");
  process.env.VYLINE_STATIC_DIR = staticDir;
  process.env.PORT = "0";

  const { default: serverOptions } = await import("./index.js");

  async function withServer(run: (base: string, port: number) => Promise<void>) {
    const server = Bun.serve({ ...serverOptions, port: 0 });
    try {
      const port = server.port!;
      const base = `http://127.0.0.1:${port}`;
      let healthy = false;
      for (let i = 0; i < 100 && !healthy; i++) {
        healthy = await fetch(`${base}/healthz`)
          .then((res) => res.ok)
          .catch(() => false);
        if (!healthy) await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(healthy).toBe(true);
      await run(base, port);
    } finally {
      server.stop(true);
    }
  }

  function connectWs(url: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => reject(new Error(`WS connect timeout: ${url}`)), 10_000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(ws);
      };
      ws.onerror = (event) => {
        clearTimeout(timer);
        reject(new Error(`WS connect failed: ${(event as ErrorEvent).message ?? url}`));
      };
    });
  }

  test("call WebSocket upgrades (audio and video)", async () => {
    await withServer(async (_base, port) => {
      for (const media of ["", "&media=video"]) {
        // 実セッションが無い接続は upgrade 成功後に 4403 で閉じられる。
        // upgrade 自体が 500 で失敗していた退行では open に到達しない。
        const ws = await connectWs(
          `ws://127.0.0.1:${port}/line/account-1/call/ws?sessionId=sess-1${media}`,
        );
        const closeCode = await new Promise<number>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("close timeout")), 10_000);
          ws.onclose = (event) => {
            clearTimeout(timer);
            resolve(event.code);
          };
        });
        expect(closeCode).toBe(4403);
      }
    });
  }, 60_000);

  test("unknown API paths return 404 JSON, SPA routes still serve index.html", async () => {
    await withServer(async (base) => {
      for (const path of [
        "/api/nonexistent",
        "/api/auth/subdevices/",
        "/api/cdn/avatar/test",
        "/v1/nonexistent",
        "/line/account-1/call/ws",
      ]) {
        const res = await fetch(`${base}${path}`);
        expect(res.status).toBe(404);
        expect(res.headers.get("content-type")).toContain("application/json");
        expect(await res.json()).toEqual({ ok: false, error: "not found" });
      }
      const spa = await fetch(`${base}/chat`);
      expect(spa.status).toBe(200);
      expect(await spa.text()).toContain("<title>Vyline</title>");
    });
  }, 60_000);

  test("answering a missing incoming call returns 409 with the reason", async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/line/account-1/call/answer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callMid: `u${"0".repeat(32)}` }),
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { ok: boolean; error: string; code: string };
      expect(body.ok).toBe(false);
      expect(body.code).toBe("INCOMING_CALL_UNAVAILABLE");
      expect(body.error).toContain("着信");
    });
  }, 60_000);
}
