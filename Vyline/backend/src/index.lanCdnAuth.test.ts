import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";

/** 送信元アドレスを指定して GET し、ステータスだけを返す（プロキシを介さない）。 */
function rawGetStatus(
  url: string,
  headers: Record<string, string>,
  localAddress?: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: "GET", headers, localAddress }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * LAN モードでサブデバイス接続したブラウザは、アバター / スタンプを
 * <img> で読み込むため認証ヘッダーを付けられず、/api/cdn/* が 401 に
 * なっていた。CDN 画像の GET に限って Cookie のセッションでも認証が
 * 通ること、および Cookie が CDN 以外の API を開けないことを、実際に
 * サーバーを起動して非 loopback アドレス経由で確認する。
 */

const CHILD_ENV = "VYLINE_LAN_CDN_AUTH_TEST_CHILD";
const ROOT_ENV = "VYLINE_LAN_CDN_AUTH_TEST_ROOT";

if (process.env[CHILD_ENV] !== "1") {
  test("LAN mode CDN cookie auth runs in an isolated process", async () => {
    const root = await mkdtemp(join(tmpdir(), "vyline-lan-cdn-auth-"));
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
  process.env.VYLINE_DATA_DIR = join(root, "data");
  process.env.VYLINE_STORAGE_DIR = join(root, "storage");
  process.env.VYLINE_LAN_ACCESS = "true";
  process.env.PORT = "0";

  const { default: serverOptions } = await import("./index.js");

  test("subdevice session cookie authenticates CDN image GETs only", async () => {
    const server = Bun.serve({ ...serverOptions, port: 0 });
    try {
      const port = server.port;
      const loopback = `http://127.0.0.1:${port}`;

      // 起動待ち
      let healthy = false;
      for (let i = 0; i < 100 && !healthy; i++) {
        healthy = await fetch(`${loopback}/healthz`)
          .then((res) => res.ok)
          .catch(() => false);
        if (!healthy) await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(healthy).toBe(true);

      // ペアリングは所有者（loopback）から作成し、完了まで HTTP で通す。
      const pairingRes = await fetch(`${loopback}/api/auth/subdevices/pairing`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: "account-1" }),
      });
      expect(pairingRes.status).toBe(200);
      const pairing = (await pairingRes.json()) as { token: string };

      const installationId = crypto.randomUUID();
      const completeRes = await fetch(
        `${loopback}/api/auth/subdevices/pairing/${pairing.token}/complete`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Vyline-Installation-Id": installationId,
          },
          body: JSON.stringify({ name: "test", platform: "web" }),
        },
      );
      expect(completeRes.status).toBe(200);
      const completed = (await completeRes.json()) as { sessionToken: string };
      expect(completed.sessionToken).toBeTruthy();

      // 「遠隔」側の通信: サーバーから見た接続元が 127.0.0.1 にならない
      // 経路で叩く。第一候補は送信元 127.0.0.2（loopback 内だがサーバーの
      // local 判定は 127.0.0.1 / ::1 の完全一致のため遠隔扱いになる）。
      // 使えない環境では NIC の IPv4 アドレス経由に切り替える。
      let remoteStatus: (path: string, headers?: Record<string, string>) => Promise<number>;
      try {
        await rawGetStatus(`${loopback}/healthz`, {}, "127.0.0.2");
        remoteStatus = (path, headers = {}) =>
          rawGetStatus(`http://127.0.0.1:${port}${path}`, headers, "127.0.0.2");
      } catch {
        const lanIp = Object.values(networkInterfaces())
          .flatMap((entries) => entries ?? [])
          .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;
        if (!lanIp) {
          console.warn("no remote-capable address; remote assertions skipped");
          return;
        }
        remoteStatus = async (path, headers = {}) =>
          (await fetch(`http://${lanIp}:${port}${path}`, { headers })).status;
      }

      // 許可リスト外の URL はルーターが 400 を返す。認証で 401 になるか、
      // ルーターまで到達して 400 になるかで認証の成否を判定する。
      const cdnPath = `/api/cdn/line?u=${encodeURIComponent("https://example.com/x.png")}`;
      const cookie = `vyline-subdevice-session=${encodeURIComponent(completed.sessionToken)}; vyline-subdevice-installation-id=${installationId}`;

      // 資格情報なし → 401
      expect(await remoteStatus(cdnPath)).toBe(401);

      // Cookie のセッション → 認証を通過しルーターへ到達（400）
      expect(await remoteStatus(cdnPath, { Cookie: cookie })).toBe(400);

      // 誤った Cookie トークン → 401
      expect(
        await remoteStatus(cdnPath, {
          Cookie: `vyline-subdevice-session=invalid-token; vyline-subdevice-installation-id=${installationId}`,
        }),
      ).toBe(401);

      // 従来の Bearer ヘッダー → 400（従来経路が壊れていないこと）
      expect(
        await remoteStatus(cdnPath, {
          Authorization: `Bearer ${completed.sessionToken}`,
          "X-Vyline-Installation-Id": installationId,
        }),
      ).toBe(400);

      // Cookie は CDN 以外の API を開けない → 401
      expect(await remoteStatus("/api/auth/accounts", { Cookie: cookie })).toBe(401);
    } finally {
      server.stop(true);
    }
  }, 120_000);
}
