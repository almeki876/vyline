import { describe, expect, test } from "bun:test";
import type { Settings } from "./store-types.js";
import { createDefaultSettings } from "./store/initialState.js";
import {
  pickUiSyncSettings,
  sanitizeRemoteUiSync,
  shouldApplyRemoteUiSync,
  UI_SYNC_SETTING_KEYS,
} from "./uiSettingsSync.js";

describe("UI settings sync subset (stage 3)", () => {
  test("picks only language/display settings, never device-local ones", () => {
    const settings: Settings = {
      ...createDefaultSettings(),
      uiLanguage: "en",
      proxyUrl: "http://127.0.0.1:7890",
      proxyEnabled: true,
    };
    const picked = pickUiSyncSettings(settings);
    expect(picked.uiLanguage).toBe("en");
    expect(picked.highQualityImages).toBe(true);
    expect(picked).not.toHaveProperty("proxyUrl");
    expect(picked).not.toHaveProperty("proxyEnabled");
    expect(picked).not.toHaveProperty("betaAgentI");
    expect(picked).not.toHaveProperty("receiveBetaUpdates");
    expect(Object.keys(picked).sort()).toEqual([...UI_SYNC_SETTING_KEYS].sort());
  });

  test("sanitizes remote payloads to known keys and primitive values", () => {
    const remote = sanitizeRemoteUiSync({
      updatedAt: 1234,
      theme: { id: "dark" },
      settings: {
        uiLanguage: "th",
        fontScale: 1.1,
        proxyUrl: "http://evil.example",
        nested: { x: 1 },
        compactDensity: "yes",
      },
      evil: true,
    });
    expect(remote?.updatedAt).toBe(1234);
    expect(remote?.theme).toEqual({ id: "dark" });
    // 型が合わない値 (compactDensity: "yes") は落とす。
    expect(remote?.settings).toEqual({
      uiLanguage: "th",
      fontScale: 1.1,
    });
    expect(sanitizeRemoteUiSync(null)).toBeNull();
    expect(sanitizeRemoteUiSync({ updatedAt: 0, settings: { uiLanguage: "en" } })).toBeNull();
    expect(sanitizeRemoteUiSync({ updatedAt: 5 })).toBeNull();
  });

  test("applies remote only when newer than the local sync point", () => {
    expect(shouldApplyRemoteUiSync(100, { updatedAt: 200 })).toBe(true);
    expect(shouldApplyRemoteUiSync(200, { updatedAt: 200 })).toBe(false);
    expect(shouldApplyRemoteUiSync(300, { updatedAt: 200 })).toBe(false);
    expect(shouldApplyRemoteUiSync(0, null)).toBe(false);
  });
});

describe("attachUiSettingsSync remote apply", () => {
  test("applies a synced language immediately, not only to the store", async () => {
    const { attachUiSettingsSync } = await import("./uiSettingsSync.js");
    const mid = "u00000000000000000000000000000001";
    let state = {
      accountId: "audit-dummy-a",
      demoMode: false,
      theme: {} as never,
      settings: createDefaultSettings(),
      self: { mid },
    };
    type Listener = (s: typeof state, p: typeof state) => void;
    let listener: Listener | null = null;
    const appliedLanguages: string[] = [];
    const detach = attachUiSettingsSync(
      {
        getState: () => state,
        setState: (partial) => {
          state = { ...state, ...partial };
        },
        subscribe: (fn) => {
          listener = fn as Listener;
          return () => undefined;
        },
      },
      {
        fetchAccountSettings: async () => ({
          ok: true,
          settings: {
            ui: {
              updatedAt: Date.now() + 60_000,
              settings: { uiLanguage: "en", compactDensity: true, fontScale: 1.25 },
            },
          },
        }),
        applyLanguage: async (language) => {
          appliedLanguages.push(language);
        },
      },
    );
    try {
      (listener as Listener | null)?.(state, state);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(state.settings.uiLanguage).toBe("en");
      expect(state.settings.compactDensity).toBe(true);
      expect(state.settings.fontScale).toBe(1.25);
      // Regression: store-only apply left the UI in the old language until reload.
      expect(appliedLanguages).toEqual(["en"]);
    } finally {
      detach();
    }
  });

  test("drops out-of-range fontScale and unknown enum values", () => {
    const remote = sanitizeRemoteUiSync({
      updatedAt: 1234,
      settings: {
        fontScale: 1000,
        animationMode: "evil-mode",
        chatSort: "evil-sort",
        compactDensity: true,
      },
    });
    expect(remote?.settings).toEqual({ compactDensity: true });
    const ok = sanitizeRemoteUiSync({
      updatedAt: 1234,
      settings: { fontScale: 1.25, animationMode: "feather", chatSort: "unread" },
    });
    expect(ok?.settings).toEqual({
      fontScale: 1.25,
      animationMode: "feather",
      chatSort: "unread",
    });
  });

  test("drops an unsupported synced language", () => {
    const remote = sanitizeRemoteUiSync({
      updatedAt: 1234,
      settings: { uiLanguage: "xx-invalid", compactDensity: true },
    });
    expect(remote?.settings).toEqual({ compactDensity: true });
  });
});
