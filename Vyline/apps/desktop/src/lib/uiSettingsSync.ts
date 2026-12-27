/**
 * UI設定同期 (第3段階、フォーク独自)。
 *
 * テーマと言語・表示設定のサブセットだけをアカウント設定API
 * (MID単位サーバー保存) へ同期し、別ブラウザでも環境が揃うようにする。
 * 端末固有のもの (サイドバー幅・下書き・プロキシ・ベータ機能・
 * 更新通知など) は同期しない。競合は最終更新時刻の新しい方を採用する。
 */
import type { UiSettingsSync } from "@vyline/types";
import { api } from "../api/client.js";
import { changeUiLanguage, UI_LANGUAGES, type UiLanguage } from "../i18n/index.js";
import type { Settings, VyTheme } from "./store-types.js";

/** 同期対象の設定キー (言語・表示まわりだけ)。 */
export const UI_SYNC_SETTING_KEYS = [
  "uiLanguage",
  "animationMode",
  "readReceipts",
  "showReaderList",
  "streamerMode",
  "streamerMaskNames",
  "streamerMaskAvatars",
  "streamerMaskUrls",
  "compactDensity",
  "fontScale",
  "enterToSend",
  "chatSort",
  "bubbleTail",
  "showStatusMessage",
  "showBackground",
  "highQualityImages",
  "hideNotificationContent",
] as const satisfies ReadonlyArray<keyof Settings>;

export type UiSyncSettings = Partial<Pick<Settings, (typeof UI_SYNC_SETTING_KEYS)[number]>>;

export function pickUiSyncSettings(settings: Settings): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of UI_SYNC_SETTING_KEYS) {
    const value = settings[key];
    if (value !== undefined) picked[key] = value;
  }
  return picked;
}

/** サーバーから来たUI同期データを、適用してよい形だけに絞る。 */
export function sanitizeRemoteUiSync(value: unknown): {
  updatedAt: number;
  theme?: Record<string, unknown>;
  settings?: UiSyncSettings;
} | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const updatedAt = record.updatedAt;
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || updatedAt <= 0) return null;
  const result: ReturnType<typeof sanitizeRemoteUiSync> = { updatedAt };
  if (typeof record.theme === "object" && record.theme !== null && !Array.isArray(record.theme)) {
    const theme: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(record.theme as Record<string, unknown>)) {
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        theme[key] = v;
      }
    }
    if (Object.keys(theme).length > 0) result.theme = theme;
  }
  if (
    typeof record.settings === "object" &&
    record.settings !== null &&
    !Array.isArray(record.settings)
  ) {
    const source = record.settings as Record<string, unknown>;
    const settings: Record<string, unknown> = {};
    const enumValues: Record<string, ReadonlySet<string>> = {
      animationMode: new Set(["vyline", "feather", "none"]),
      chatSort: new Set(["recent", "unread", "custom"]),
    };
    const languageCodes = new Set<string>(UI_LANGUAGES.map((language) => language.code));
    for (const key of UI_SYNC_SETTING_KEYS) {
      const v = source[key];
      const ok =
        key === "uiLanguage"
          ? typeof v === "string" && languageCodes.has(v)
          : enumValues[key]
            ? typeof v === "string" && enumValues[key].has(v)
            : key === "fontScale"
              ? typeof v === "number" && Number.isFinite(v) && v >= 0.85 && v <= 1.25
              : typeof v === "boolean";
      if (ok) settings[key] = v;
    }
    if (Object.keys(settings).length > 0) result.settings = settings as UiSyncSettings;
  }
  return result.theme || result.settings ? result : null;
}

/** リモートがローカルの最終同期より新しいときだけ適用する。 */
export function shouldApplyRemoteUiSync(
  localUpdatedAt: number,
  remote: { updatedAt: number } | null,
): boolean {
  return remote !== null && remote.updatedAt > localUpdatedAt;
}

type SyncStoreState = {
  accountId: string | null;
  demoMode: boolean;
  theme: VyTheme;
  settings: Settings;
  self: { mid?: string };
};

type SyncStore<S extends SyncStoreState> = {
  getState: () => S;
  setState: (partial: Partial<S>) => void;
  subscribe: (listener: (state: S, prev: S) => void) => () => void;
};

const MID_RE = /^u[0-9a-f]{32}$/i;
const storageKey = (mid: string) => `vyline:ui-sync-updated-at:${mid}`;

function readLocalUpdatedAt(mid: string): number {
  try {
    return Number(localStorage.getItem(storageKey(mid)) ?? 0) || 0;
  } catch {
    return 0;
  }
}

function writeLocalUpdatedAt(mid: string, updatedAt: number): void {
  try {
    localStorage.setItem(storageKey(mid), String(updatedAt));
  } catch {
    // 保存できなくても同期自体は続ける (次回起動時に再取得する)。
  }
}

/**
 * ストアへUI設定同期を接続する。
 * - 自分のMIDが分かった時点でサーバー設定を取得し、新しければ適用する。
 * - テーマ/同期対象設定が変わったら、少し待ってからサーバーへ保存する。
 * 失敗 (オフライン等) は静かに諦め、次の変更・MID確定時に再試行する。
 */
export type UiSettingsSyncDeps = {
  fetchAccountSettings?: (mid: string) => Promise<{ ok: boolean; settings: { ui?: unknown } }>;
  applyLanguage?: (language: UiLanguage) => Promise<void>;
};

export function attachUiSettingsSync<S extends SyncStoreState>(
  store: SyncStore<S>,
  deps: UiSettingsSyncDeps = {},
): () => void {
  const fetchAccountSettings =
    deps.fetchAccountSettings ?? ((mid: string) => api.settings.account(mid));
  const applyLanguage = deps.applyLanguage ?? changeUiLanguage;
  let applyingRemote = false;
  let fetchedForMid: string | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  const currentMid = (): string | null => {
    const st = store.getState();
    if (st.demoMode || !st.accountId) return null;
    const mid = st.self.mid;
    return mid && MID_RE.test(mid) ? mid : null;
  };

  const fetchRemote = async (mid: string) => {
    try {
      const res = await fetchAccountSettings(mid);
      if (!res.ok || currentMid() !== mid) return;
      const remote = sanitizeRemoteUiSync(res.settings.ui);
      if (!shouldApplyRemoteUiSync(readLocalUpdatedAt(mid), remote) || !remote) return;
      applyingRemote = true;
      try {
        const st = store.getState();
        store.setState({
          ...(remote.theme ? { theme: { ...st.theme, ...remote.theme } as VyTheme } : {}),
          ...(remote.settings ? { settings: { ...st.settings, ...remote.settings } } : {}),
        } as Partial<S>);
      } finally {
        applyingRemote = false;
      }
      // 言語はストアへ入れるだけでは表示が変わらない (i18next の切替が要る)。
      // 同期で受け取った言語をその場で適用し、再読み込み待ちにしない。
      if (remote.settings?.uiLanguage) {
        await applyLanguage(remote.settings.uiLanguage).catch(() => undefined);
      }
      writeLocalUpdatedAt(mid, remote.updatedAt);
    } catch {
      // オフライン等。次のMID確定・変更時に再試行する。
    }
  };

  const scheduleSave = () => {
    const mid = currentMid();
    if (!mid || applyingRemote) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (currentMid() !== mid) return;
      const st = store.getState();
      const updatedAt = Date.now();
      const ui: UiSettingsSync = {
        updatedAt,
        theme: { ...st.theme },
        settings: pickUiSyncSettings(st.settings),
      };
      writeLocalUpdatedAt(mid, updatedAt);
      void api.settings.saveAccount(mid, { ui }).catch(() => undefined);
    }, 800);
  };

  const unsubscribe = store.subscribe((state, prev) => {
    const mid = currentMid();
    if (mid && fetchedForMid !== mid) {
      fetchedForMid = mid;
      void fetchRemote(mid);
    }
    if (state.theme !== prev.theme) scheduleSave();
    else if (UI_SYNC_SETTING_KEYS.some((key) => state.settings[key] !== prev.settings[key])) {
      scheduleSave();
    }
  });

  return () => {
    if (saveTimer) clearTimeout(saveTimer);
    unsubscribe();
  };
}
