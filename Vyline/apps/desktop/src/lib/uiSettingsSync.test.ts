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
