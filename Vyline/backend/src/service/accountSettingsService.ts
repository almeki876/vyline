import { existsSync } from "node:fs";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { AccountSettings, LogLevel, UiSettingsSync } from "@vyline/types";
import { safePathComponent, writeJsonAtomic } from "../storage/safeFile.js";
import { getDataDir } from "../storage/dataDir.js";

export const SETUP_TOTAL_STEPS = 5;
const writes = new Map<string, Promise<unknown>>();

function serialize<T>(mid: string, work: () => Promise<T>): Promise<T> {
  const next = (writes.get(mid) ?? Promise.resolve()).catch(() => undefined).then(work);
  writes.set(mid, next);
  return next.finally(() => {
    if (writes.get(mid) === next) writes.delete(mid);
  });
}

/** Run a settings-file transaction without racing normal account updates. */
export function withAccountSettingsWrite<T>(mid: string, work: () => Promise<T>): Promise<T> {
  return serialize(mid, work);
}

export function defaultAccountSettings(): AccountSettings {
  return {
    schemaVersion: 1,
    setup: { completed: false, step: 0 },
    displayName: "",
    theme: { preset: "default", mode: "system" },
    notifications: { enabled: true, sounds: true },
    storage: { autoDownload: false },
    privacy: { showReadReceipts: true, includeMessageTextInLogs: false },
    debug: { enabled: true, retentionDays: 14, level: "info", allowAutoShare: false },
    handoff: {},
    performance: { reducedMotion: false, maxCachedMessages: 120 },
    layout: { initialTab: "home", compact: false },
    auth: { tokenRefreshLeadSeconds: 7 * 24 * 60 * 60 },
  };
}

function pathFor(mid: string): string {
  return join(getDataDir(), "accounts", safePathComponent(mid), "settings.json");
}

const UI_SYNC_MAX_BYTES = 64 * 1024;
// 未来時刻をそのまま保存すると、以後の正規更新がすべて「古い」として
// 弾かれ同期が永久に止まる。サーバー現在時刻へ丸めて汚染を防ぐ。

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * UI同期サブセットの検証。不正・過大なものは捨てる (fail-closed)。
 * 許可するのは updatedAt / theme / settings だけで、未知キーは落とす。
 */
export function sanitizeUiSettingsSync(value: unknown): UiSettingsSync | undefined {
  if (!isPlainObject(value)) return undefined;
  const updatedAt = value.updatedAt;
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || updatedAt <= 0) {
    return undefined;
  }
  const ui: UiSettingsSync = {
    updatedAt: Math.min(Math.floor(updatedAt), Date.now()),
  };
  if (isPlainObject(value.theme)) ui.theme = value.theme;
  if (isPlainObject(value.settings)) ui.settings = value.settings;
  if (!ui.theme && !ui.settings) return undefined;
  if (JSON.stringify(ui).length > UI_SYNC_MAX_BYTES) return undefined;
  return ui;
}

function migrate(value: Partial<AccountSettings>): AccountSettings {
  const base = defaultAccountSettings();
  return {
    ...base,
    ...value,
    schemaVersion: 1,
    setup: { ...base.setup, ...(value.setup ?? {}) },
    theme: { ...base.theme, ...(value.theme ?? {}) },
    notifications: { ...base.notifications, ...(value.notifications ?? {}) },
    storage: { ...base.storage, ...(value.storage ?? {}) },
    privacy: { ...base.privacy, ...(value.privacy ?? {}), includeMessageTextInLogs: false },
    debug: { ...base.debug, ...(value.debug ?? {}) },
    handoff: { ...base.handoff, ...(value.handoff ?? {}) },
    performance: { ...base.performance, ...(value.performance ?? {}) },
    layout: { ...base.layout, ...(value.layout ?? {}) },
    auth: { ...base.auth, ...(value.auth ?? {}) },
    ui: sanitizeUiSettingsSync(value.ui),
  };
}

export async function loadAccountSettings(mid: string): Promise<AccountSettings> {
  const path = pathFor(mid);
  if (!existsSync(path)) return defaultAccountSettings();
  try {
    return migrate(JSON.parse(await readFile(path, "utf8")) as Partial<AccountSettings>);
  } catch {
    // 破損ファイルを既定値で上書きして証拠ごと消さない。退避してから既定値で続ける。
    await rename(path, `${path}.corrupt-${Date.now()}`).catch(() => undefined);
    return defaultAccountSettings();
  }
}

async function saveAccountSettingsUnlocked(
  mid: string,
  patch: Partial<AccountSettings>,
): Promise<AccountSettings> {
  const current = await loadAccountSettings(mid);
  const next = migrate({ ...current, ...patch });
  // UI同期の競合解決: 最終更新時刻が古い (または不正な) 更新では
  // 同時刻は到着順を優先する (丸め・同時編集で正規更新を落とさない)。
  // 既存のUI設定を上書きしない。他フィールドの部分マージは従来どおり。
  const incomingUi = sanitizeUiSettingsSync(patch.ui);
  if (!incomingUi || (current.ui && incomingUi.updatedAt < current.ui.updatedAt)) {
    next.ui = current.ui;
  }
  await writeJsonAtomic(pathFor(mid), next);
  return next;
}

export function saveAccountSettings(
  mid: string,
  patch: Partial<AccountSettings>,
): Promise<AccountSettings> {
  return serialize(mid, () => saveAccountSettingsUnlocked(mid, patch));
}

export async function updateSetup(
  mid: string,
  step: number,
  patch: Partial<AccountSettings>,
): Promise<AccountSettings> {
  return serialize(mid, async () => {
    const current = await loadAccountSettings(mid);
    const completed = step >= SETUP_TOTAL_STEPS;
    return saveAccountSettingsUnlocked(mid, {
      ...patch,
      setup: {
        ...current.setup,
        step: Math.max(0, Math.min(step, SETUP_TOTAL_STEPS)),
        completed,
        ...(completed ? { completedAt: new Date().toISOString() } : {}),
      },
    });
  });
}

export function isLogLevel(value: unknown): value is LogLevel {
  return value === "error" || value === "warn" || value === "info" || value === "debug";
}
