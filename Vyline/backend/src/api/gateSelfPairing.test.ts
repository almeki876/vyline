import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";

// サブデバイスストアが import 時にデータディレクトリを読むため、
// subdeviceStore.test.ts と同じく隔離プロセスで実行する。
if (process.env.VYLINE_GATE_SELF_PAIRING_TEST_CHILD !== "1") {
  test("gate self-pairing integration runs in an isolated process", async () => {
    const root = await mkdtemp(join(tmpdir(), "vyline-gate-self-pairing-test-"));
    try {
      const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
        env: {
          ...process.env,
          VYLINE_GATE_SELF_PAIRING_TEST_CHILD: "1",
          VYLINE_DATA_DIR: root,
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
  });
} else {
  const { SignJWT, generateKeyPair, exportJWK } = await import("jose");
  const { subdeviceRouter, setSelfPairingAccountProviderForTest } = await import("./subdevices.js");
  const { isGateSelfPairingRequest } = await import("../security/policies.js");

  process.env.VYLINE_LAN_ACCESS = "true";
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
  process.env.VYLINE_GATE_ASSERTION_PUBLIC_KEY = JSON.stringify(await exportJWK(publicKey));

  let jtiSeq = 0;
  async function assertion(
    overrides: {
      trusted?: boolean;
      expiresInSeconds?: number;
      issuer?: string;
    } = {},
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ trusted: overrides.trusted ?? true })
      .setProtectedHeader({ alg: "EdDSA" })
      .setIssuer(overrides.issuer ?? "vyline-gate")
      .setAudience("vyline")
      .setSubject("test-trusted-device")
      .setIssuedAt(now)
      .setExpirationTime(now + (overrides.expiresInSeconds ?? 300))
      .setJti(`test-jti-${++jtiSeq}`)
      .sign(privateKey);
  }

  function selfPairingRequest(headers: Record<string, string>, body: unknown = {}) {
    return subdeviceRouter.request("/self-pairing", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-vyline-installation-id": crypto.randomUUID(),
        "x-vyline-local-request": "0",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  describe("gate self-pairing authorization", () => {
    test("middleware exception matches only the exact self-pairing POST", () => {
      expect(isGateSelfPairingRequest("/api/auth/subdevices/self-pairing", "POST")).toBe(true);
      expect(isGateSelfPairingRequest("/api/auth/subdevices/self-pairing", "GET")).toBe(false);
      expect(isGateSelfPairingRequest("/api/auth/subdevices/pairing", "POST")).toBe(false);
      expect(isGateSelfPairingRequest("/api/auth/subdevices/self-pairing/extra", "POST")).toBe(
        false,
      );
    });

    test("rejects missing, expired, tampered, and untrusted assertions", async () => {
      setSelfPairingAccountProviderForTest(async () => [{ accountId: "account-1" }]);
      expect((await selfPairingRequest({})).status).toBe(403);
      expect(
        (
          await selfPairingRequest({
            "x-vyline-gate-assertion": await assertion({ expiresInSeconds: -60 }),
          })
        ).status,
      ).toBe(403);
      const valid = await assertion();
      const tampered = `${valid.slice(0, -2)}${valid.endsWith("aa") ? "bb" : "aa"}`;
      expect((await selfPairingRequest({ "x-vyline-gate-assertion": tampered })).status).toBe(403);
      expect(
        (
          await selfPairingRequest({
            "x-vyline-gate-assertion": await assertion({ trusted: false }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await selfPairingRequest({
            "x-vyline-gate-assertion": await assertion({ issuer: "evil" }),
          })
        ).status,
      ).toBe(403);
    });

    test("valid assertion self-pairs only that browser; replay is rejected", async () => {
      setSelfPairingAccountProviderForTest(async () => [{ accountId: "account-1" }]);
      const token = await assertion();
      const response = await selfPairingRequest(
        { "x-vyline-gate-assertion": token },
        { name: "外出先ブラウザ", platform: "web" },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        ok: boolean;
        sessionToken?: string;
        device?: { accountId: string };
      };
      expect(body.ok).toBe(true);
      expect(body.sessionToken).toBeTruthy();
      expect(body.device?.accountId).toBe("account-1");
      // 同じ証明 (jti) の再利用は拒否する。
      expect((await selfPairingRequest({ "x-vyline-gate-assertion": token })).status).toBe(403);
    });

    test("multiple accounts are all granted; explicit subset narrows, unknown is 403", async () => {
      setSelfPairingAccountProviderForTest(async () => [
        { accountId: "account-1", displayName: "一郎" },
        { accountId: "account-2", displayName: "二郎" },
      ]);
      // 第2段階: 指定なしならログイン中全アカウントで切替できる。
      const all = await selfPairingRequest({
        "x-vyline-gate-assertion": await assertion(),
      });
      expect(all.status).toBe(200);
      const allBody = (await all.json()) as {
        device?: { accountId: string; accountIds: string[] };
      };
      expect(allBody.device?.accountIds).toEqual(["account-1", "account-2"]);
      expect(allBody.device?.accountId).toBe("account-1");

      const unknown = await selfPairingRequest(
        { "x-vyline-gate-assertion": await assertion() },
        { accountId: "account-unknown" },
      );
      expect(unknown.status).toBe(403);

      const unknownInSet = await selfPairingRequest(
        { "x-vyline-gate-assertion": await assertion() },
        { accountIds: ["account-1", "account-unknown"] },
      );
      expect(unknownInSet.status).toBe(403);

      const chosen = await selfPairingRequest(
        { "x-vyline-gate-assertion": await assertion() },
        { accountId: "account-2" },
      );
      expect(chosen.status).toBe(200);
      const chosenBody = (await chosen.json()) as { device?: { accountIds: string[] } };
      expect(chosenBody.device?.accountIds).toEqual(["account-2"]);
    });

    test("Cloudflare Access JWT alone self-pairs; wrong audience is rejected", async () => {
      setSelfPairingAccountProviderForTest(async () => [{ accountId: "account-1" }]);
      const rsa = await generateKeyPair("RS256", { extractable: true });
      const publicJwk = await exportJWK(rsa.publicKey);
      publicJwk.kid = "access-test-key";
      publicJwk.alg = "RS256";
      const team = "https://example.cloudflareaccess.com";
      process.env.VYLINE_CF_ACCESS_TEAM_DOMAIN = team;
      process.env.VYLINE_CF_ACCESS_AUD = "test-aud";
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (String(input) === `${team}/cdn-cgi/access/certs`) {
          return Response.json({ keys: [publicJwk] });
        }
        throw new Error(`unexpected fetch: ${String(input)}`);
      }) as typeof fetch;
      try {
        const makeToken = (aud: string) =>
          new SignJWT({ email: "owner@example.com" })
            .setProtectedHeader({ alg: "RS256", kid: "access-test-key" })
            .setIssuer(team)
            .setAudience(aud)
            .setSubject("user-1")
            .setIssuedAt()
            .setExpirationTime("1h")
            .sign(rsa.privateKey);
        const ok = await selfPairingRequest({
          "cf-access-jwt-assertion": await makeToken("test-aud"),
        });
        expect(ok.status).toBe(200);
        const wrong = await selfPairingRequest({
          "cf-access-jwt-assertion": await makeToken("other-aud"),
        });
        expect(wrong.status).toBe(403);
      } finally {
        globalThis.fetch = originalFetch;
        Reflect.deleteProperty(process.env, "VYLINE_CF_ACCESS_TEAM_DOMAIN");
        Reflect.deleteProperty(process.env, "VYLINE_CF_ACCESS_AUD");
      }
    });

    test("assertion does not open management operations", async () => {
      setSelfPairingAccountProviderForTest(async () => [{ accountId: "account-1" }]);
      const headers = {
        "x-vyline-gate-assertion": await assertion(),
        "x-vyline-local-request": "0",
        "content-type": "application/json",
      };
      const pairing = await subdeviceRouter.request("/pairing", {
        method: "POST",
        headers,
        body: JSON.stringify({ accountId: "account-1" }),
      });
      expect(pairing.status).toBe(403);
      const list = await subdeviceRouter.request("/", { headers });
      expect(list.status).toBe(403);
      const remove = await subdeviceRouter.request("/some-device", {
        method: "DELETE",
        headers,
      });
      expect(remove.status).toBe(403);
      const block = await subdeviceRouter.request("/some-device/block", {
        method: "POST",
        headers,
      });
      expect(block.status).toBe(403);
    });
  });
}
