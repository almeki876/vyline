import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";

if (process.env.VYLINE_ACCOUNT_SETTINGS_TEST_CHILD !== "1") {
  test("account settings persistence runs in an isolated process", async () => {
    const root = await fs.mkdtemp(join(tmpdir(), "vyline-account-settings-test-"));
    try {
      const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
        env: {
          ...process.env,
          VYLINE_ACCOUNT_SETTINGS_TEST_CHILD: "1",
          VYLINE_ACCOUNT_SETTINGS_TEST_ROOT: root,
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
      expect(`${stdout}\n${stderr}`).toContain("0 fail");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
} else {
  process.env.VYLINE_DATA_DIR = process.env.VYLINE_ACCOUNT_SETTINGS_TEST_ROOT!;
  const settings = await import("./accountSettingsService.js");

  describe("account settings persistence", () => {
    test("concurrent patches for one account preserve both changes", async () => {
      const defaults = settings.defaultAccountSettings();

      await Promise.all([
        settings.saveAccountSettings("account-a", { displayName: "Alice" }),
        settings.saveAccountSettings("account-a", {
          layout: { ...defaults.layout, compact: true },
        }),
      ]);

      const saved = await settings.loadAccountSettings("account-a");
      expect(saved.displayName).toBe("Alice");
      expect(saved.layout.compact).toBe(true);
    });

    test("UI settings sync round-trips and stale updates do not overwrite (stage 3)", async () => {
      const mid = "u00000000000000000000000000000001";
      await settings.saveAccountSettings(mid, {
        ui: {
          updatedAt: 2000,
          theme: { id: "dark", accent: "#000" },
          settings: { uiLanguage: "en", fontScale: 1.2 },
        },
      });
      let saved = await settings.loadAccountSettings(mid);
      expect(saved.ui?.updatedAt).toBe(2000);
      expect(saved.ui?.settings?.uiLanguage).toBe("en");

      // 古い更新では上書きしない。
      await settings.saveAccountSettings(mid, {
        ui: { updatedAt: 1000, settings: { uiLanguage: "ja" } },
      });
      saved = await settings.loadAccountSettings(mid);
      expect(saved.ui?.updatedAt).toBe(2000);
      expect(saved.ui?.settings?.uiLanguage).toBe("en");

      // 新しい更新は採用する。他フィールドの部分マージでUIは消えない。
      await settings.saveAccountSettings(mid, {
        ui: { updatedAt: 3000, settings: { uiLanguage: "th" } },
      });
      await settings.saveAccountSettings(mid, { displayName: "Bob" });
      saved = await settings.loadAccountSettings(mid);
      expect(saved.ui?.updatedAt).toBe(3000);
      expect(saved.ui?.settings?.uiLanguage).toBe("th");
      expect(saved.displayName).toBe("Bob");
    });

    test("invalid UI sync payloads are dropped (fail-closed)", async () => {
      const mid = "u00000000000000000000000000000002";
      expect(settings.sanitizeUiSettingsSync(null)).toBeUndefined();
      expect(settings.sanitizeUiSettingsSync({ settings: {} })).toBeUndefined();
      expect(
        settings.sanitizeUiSettingsSync({ updatedAt: -1, settings: { uiLanguage: "en" } }),
      ).toBeUndefined();
      expect(
        settings.sanitizeUiSettingsSync({
          updatedAt: 10,
          settings: { blob: "x".repeat(70_000) },
        }),
      ).toBeUndefined();
      const cleaned = settings.sanitizeUiSettingsSync({
        updatedAt: 10.9,
        settings: { uiLanguage: "en" },
        evil: true,
      });
      expect(cleaned).toEqual({ updatedAt: 10, settings: { uiLanguage: "en" } });

      await settings.saveAccountSettings(mid, {
        // @ts-expect-error 不正ペイロードの実行時拒否を確認する
        ui: { updatedAt: "now", settings: { uiLanguage: "en" } },
      });
      expect((await settings.loadAccountSettings(mid)).ui).toBeUndefined();
    });

    test("far-future UI updatedAt cannot poison later legitimate updates", async () => {
      const mid = "u00000000000000000000000000000003";
      const now = Date.now();
      await settings.saveAccountSettings(mid, {
        ui: { updatedAt: now + 10 * 365 * 24 * 60 * 60 * 1000, settings: { uiLanguage: "en" } },
      });
      const poisoned = await settings.loadAccountSettings(mid);
      // 未来時刻は現在付近へ丸められ、以後の正規更新を永久に弾かない。
      expect(poisoned.ui?.updatedAt).toBeLessThanOrEqual(now + 5 * 60 * 1000);

      await settings.saveAccountSettings(mid, {
        ui: { updatedAt: now + 60 * 1000, settings: { uiLanguage: "ja" } },
      });
      const saved = await settings.loadAccountSettings(mid);
      expect(saved.ui?.settings?.uiLanguage).toBe("ja");
    });

    test("corrupt settings file is preserved aside instead of silently wiped", async () => {
      const mid = "u00000000000000000000000000000004";
      const dir = join(process.env.VYLINE_ACCOUNT_SETTINGS_TEST_ROOT!, "accounts", mid);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(join(dir, "settings.json"), "{corrupt-json", "utf8");

      const loaded = await settings.loadAccountSettings(mid);
      expect(loaded.displayName).toBe("");
      await settings.saveAccountSettings(mid, { displayName: "Recovered" });

      const entries = await fs.readdir(dir);
      const preserved = entries.filter((name) => name.startsWith("settings.json.corrupt-"));
      expect(preserved.length).toBe(1);
      expect(await fs.readFile(join(dir, preserved[0]!), "utf8")).toBe("{corrupt-json");
      expect((await settings.loadAccountSettings(mid)).displayName).toBe("Recovered");
    });
  });
}
