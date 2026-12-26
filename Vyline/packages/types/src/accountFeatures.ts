export const ACCOUNT_SCHEMA_VERSION = 1 as const;
export const HANDOFF_FORMAT = "vyline-handoff" as const;
export const HANDOFF_VERSION = 1 as const;
export type Platform = "desktop" | "web";
export type LogLevel = "error" | "warn" | "info" | "debug";

/**
 * UI設定同期サブセット (第3段階、フォーク独自)。
 * テーマと言語・表示設定だけをアカウント単位でサーバー保存し、
 * 別ブラウザでも揃うようにする。端末固有の設定 (サイドバー幅・
 * 下書き・プロキシ等) は含めない。競合は updatedAt の新しい方を採用する。
 */
export interface UiSettingsSync {
  /** 最終更新時刻 (epoch ms)。古い更新では上書きしない。 */
  updatedAt: number;
  theme?: Record<string, unknown>;
  settings?: Record<string, unknown>;
}

export interface AccountSettings {
  schemaVersion: typeof ACCOUNT_SCHEMA_VERSION;
  setup: { completed: boolean; step: number; completedAt?: string };
  displayName: string;
  theme: { preset: string; mode: "system" | "light" | "dark" };
  notifications: { enabled: boolean; sounds: boolean };
  storage: { mediaPath?: string; cachePath?: string; autoDownload: boolean };
  privacy: { showReadReceipts: boolean; includeMessageTextInLogs: false };
  debug: { enabled: boolean; retentionDays: number; level: LogLevel; allowAutoShare: boolean };
  handoff: { lastImportedAt?: string; lastExportedAt?: string };
  performance: { reducedMotion: boolean; maxCachedMessages: number };
  layout: { initialTab: "home" | "chat" | "settings"; compact: boolean };
  auth: { tokenRefreshLeadSeconds: number };
  ui?: UiSettingsSync | undefined;
  tosAcceptedAt?: string;
}

export interface HandoffManifest {
  format: typeof HANDOFF_FORMAT;
  version: typeof HANDOFF_VERSION;
  handoffId: string;
  source: { platform: Platform; appVersion: string; schemaVersion: number };
  createdAt: string;
  account: { midHash: string };
  files: Array<{ path: string; sha256: string; size: number }>;
  encryption: { mode: "none" | "password" | "os-keychain" };
}

export interface DebugContext {
  appVersion: string;
  buildNumber: string;
  platform: Platform;
  runtime: string;
  os: string;
  error?: { name: string; message: string; stack?: string };
  http?: { status: number; method: string; route: string };
  connection?: { state: string; latencyMs?: number };
  performance?: { memoryMb?: number; cpuPercent?: number; durationMs?: number };
  account?: { count: number; midHash?: string };
  screen?: string;
}
