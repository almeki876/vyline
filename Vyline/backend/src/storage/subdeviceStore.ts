import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic } from "./safeFile.js";
import { getDataDir } from "./dataDir.js";

const DATA_DIR = getDataDir();
const FILE = join(DATA_DIR, "subdevices.json");
const PAIRING_TTL_MS = 2 * 60_000;
const INSTALLATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type Subdevice = {
  id: string;
  /**
   * この端末が利用できるアカウント集合 (第2段階: 複数アカウント切替)。
   * 旧形式の単数 `accountId` は読み込み時にこの配列へ移行する。
   * 先頭が既定アカウント (互換用 `accountId` として API にも返す)。
   */
  accountIds: string[];
  name: string;
  platform: "ios" | "android" | "web" | "unknown";
  createdAt: string;
  lastSeenAt: string | null;
  blocked: boolean;
  tokenHash: string;
  /** Browser installation ID; hashed so the persisted registry is not fingerprint data. */
  installationIdHash?: string;
};

type Pairing = { id: string; tokenHash: string; expiresAt: number; accountIds: string[] };
type State = { devices: Subdevice[]; pairings: Pairing[] };

/** 旧形式 (`accountId` 単数) を含む保存レコードの読み込み用型。 */
type StoredSubdevice = Omit<Subdevice, "accountIds"> & {
  accountIds?: unknown;
  accountId?: unknown;
};
type StoredPairing = Omit<Pairing, "accountIds"> & { accountIds?: unknown; accountId?: unknown };

/** アカウント集合を正規化する (文字列のみ・空除去・重複除去・順序維持)。 */
export function normalizeAccountIds(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return [...new Set(list.filter((v): v is string => typeof v === "string" && v.length > 0))];
}

function migrateDevice(device: StoredSubdevice): Subdevice {
  const { accountId: _legacy, ...rest } = device;
  return { ...rest, accountIds: normalizeAccountIds(device.accountIds ?? device.accountId) };
}

function migratePairing(pairing: StoredPairing): Pairing {
  const { accountId: _legacy, ...rest } = pairing;
  return { ...rest, accountIds: normalizeAccountIds(pairing.accountIds ?? pairing.accountId) };
}

let cache: State | null = null;
let loadInflight: Promise<State> | null = null;
let mutationQueue: Promise<void> = Promise.resolve();
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const token = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;

export function isValidInstallationId(value: string | undefined): value is string {
  return Boolean(value && INSTALLATION_ID_RE.test(value));
}

function toSafeDevice({
  tokenHash: _tokenHash,
  installationIdHash: _installationIdHash,
  ...device
}: Subdevice) {
  // `accountId` は既定アカウントとして互換維持する (旧クライアント向け)。
  return { ...device, accountId: device.accountIds[0] ?? "" };
}

function legacyDeviceKey(device: Subdevice): string {
  return `${device.accountIds.join(",")}|${device.platform}|${device.name.trim().toLocaleLowerCase("ja-JP")}`;
}

function mergeDuplicateDevices(devices: Subdevice[]): Subdevice[] {
  const result: Subdevice[] = [];
  const byInstallation = new Map<string, Subdevice>();
  const byLegacy = new Map<string, Subdevice>();
  for (const device of devices) {
    const key = device.installationIdHash ?? legacyDeviceKey(device);
    const map = device.installationIdHash ? byInstallation : byLegacy;
    const previous = map.get(key);
    if (!previous) {
      map.set(key, device);
      result.push(device);
      continue;
    }
    // 旧形式で同じ端末が複数登録された場合は最新レコードへ統合する。
    const keep =
      (previous.lastSeenAt ?? previous.createdAt) >= (device.lastSeenAt ?? device.createdAt)
        ? previous
        : device;
    const drop = keep === previous ? device : previous;
    keep.blocked ||= drop.blocked;
    // 同一インストールの重複登録は、どちらの許可も正規に発行されたもの
    // なので集合を統合する (旧形式でアカウントごとに登録された端末の移行)。
    keep.accountIds = normalizeAccountIds([...keep.accountIds, ...drop.accountIds]);
    keep.lastSeenAt = keep.lastSeenAt ?? drop.lastSeenAt;
    const index = result.indexOf(previous);
    if (index >= 0) result[index] = keep;
    map.set(key, keep);
  }
  return result;
}

async function load(): Promise<State> {
  if (cache) return cache;
  if (!loadInflight) {
    const pending = (async () => {
      if (!existsSync(FILE)) return (cache = { devices: [], pairings: [] });
      try {
        const loaded = JSON.parse(await readFile(FILE, "utf8")) as {
          devices?: StoredSubdevice[];
          pairings?: StoredPairing[];
        };
        return (cache = {
          devices: (loaded.devices ?? []).map(migrateDevice),
          pairings: (loaded.pairings ?? []).map(migratePairing),
        });
      } catch {
        // 破損レジストリを空で上書きして全端末登録を消さない。退避してから続ける。
        await rename(FILE, `${FILE}.corrupt-${Date.now()}`).catch(() => undefined);
        return (cache = { devices: [], pairings: [] });
      }
    })();
    loadInflight = pending;
    void pending.finally(() => {
      if (loadInflight === pending) loadInflight = null;
    });
  }
  return loadInflight;
}

function mutate<T>(work: (draft: State) => { result: T; changed: boolean }): Promise<T> {
  const next = mutationQueue
    .catch(() => undefined)
    .then(async () => {
      const draft = structuredClone(await load());
      const { result, changed } = work(draft);
      if (!changed) return result;
      await writeJsonAtomic(FILE, draft);
      cache = draft;
      return result;
    });
  mutationQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export async function createPairing(accountIds: string | string[]) {
  const normalized = normalizeAccountIds(accountIds);
  return mutate((state) => {
    const now = Date.now();
    state.pairings = state.pairings.filter((p) => p.expiresAt > now);
    const raw = token("vyp");
    const expiresAt = now + PAIRING_TTL_MS;
    state.pairings.push({
      id: randomBytes(12).toString("hex"),
      tokenHash: hash(raw),
      expiresAt,
      accountIds: normalized,
    });
    return { result: { token: raw, expiresAt }, changed: true };
  });
}

export async function getPairing(raw: string) {
  const state = await load();
  const pairing = state.pairings.find((p) => p.tokenHash === hash(raw) && p.expiresAt > Date.now());
  return pairing ? { expiresAt: pairing.expiresAt } : null;
}

export async function completePairing(
  raw: string,
  name: string,
  platform: Subdevice["platform"],
  installationId: string,
) {
  if (!isValidInstallationId(installationId)) return null;
  return mutate<{ device: ReturnType<typeof toSafeDevice>; sessionToken: string } | null>(
    (state) => {
      const index = state.pairings.findIndex(
        (p) => p.tokenHash === hash(raw) && p.expiresAt > Date.now(),
      );
      if (index < 0) return { result: null, changed: false };
      const accountIds = state.pairings[index]!.accountIds;
      state.pairings.splice(index, 1);
      const rawSession = token("vys");
      const installationIdHash = hash(installationId);
      const normalizedName = name.trim().toLocaleLowerCase("ja-JP");
      const existing = state.devices.find(
        (device) =>
          device.installationIdHash === installationIdHash ||
          (!device.installationIdHash &&
            device.accountIds.some((id) => accountIds.includes(id)) &&
            device.platform === platform &&
            device.name.trim().toLocaleLowerCase("ja-JP") === normalizedName),
      );
      if (existing) {
        if (existing.blocked) return { result: null, changed: true };
        // 再ペアリングでは発行時に指定された集合へ置き換える (旧集合との
        // 和集合にしない)。これにより再ペアリングで許可が意図せず広がらない。
        existing.accountIds = [...accountIds];
        existing.name = name.trim().slice(0, 80) || "サブデバイス";
        existing.platform = platform;
        existing.tokenHash = hash(rawSession);
        existing.lastSeenAt = new Date().toISOString();
        return {
          result: { device: toSafeDevice(existing), sessionToken: rawSession },
          changed: true,
        };
      }
      const device: Subdevice = {
        id: randomBytes(12).toString("hex"),
        name: name.trim().slice(0, 80) || "サブデバイス",
        platform,
        createdAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        blocked: false,
        tokenHash: hash(rawSession),
        installationIdHash,
        accountIds: [...accountIds],
      };
      state.devices.push(device);
      return {
        result: { device: toSafeDevice(device), sessionToken: rawSession },
        changed: true,
      };
    },
  );
}

export async function findSubdeviceById(id: string): Promise<Subdevice | undefined> {
  const state = await load();
  return state.devices.find((device) => device.id === id);
}

export async function findSubdeviceByInstallationHash(
  installationIdHash: string,
): Promise<Subdevice | undefined> {
  const state = await load();
  return state.devices.find((device) => device.installationIdHash === installationIdHash);
}

export async function listSubdevices() {
  return mutate((state) => {
    const devices = mergeDuplicateDevices(state.devices);
    const changed = devices.length !== state.devices.length;
    if (changed) state.devices = devices;
    return { result: devices.map(toSafeDevice), changed };
  });
}

function findSessionDevice(
  state: State,
  raw: string,
  installationId?: string,
): { device: Subdevice; installationIdHash?: string } | null {
  const device = state.devices.find((item) => item.tokenHash === hash(raw));
  if (!device || device.blocked) return null;
  if (!device.installationIdHash) {
    if (!isValidInstallationId(installationId)) return null;
    return { device, installationIdHash: hash(installationId) };
  }
  if (
    !isValidInstallationId(installationId) ||
    device.installationIdHash !== hash(installationId)
  ) {
    return null;
  }
  return { device };
}

async function resolveSubdeviceSession(
  raw: string,
  installationId?: string,
): Promise<Subdevice | null> {
  return mutate((state) => {
    const resolved = findSessionDevice(state, raw, installationId);
    if (!resolved) return { result: null, changed: false };
    if (resolved.installationIdHash) {
      resolved.device.installationIdHash = resolved.installationIdHash;
    }
    return { result: resolved.device, changed: Boolean(resolved.installationIdHash) };
  });
}

/** Validates a subdevice session without updating lastSeenAt, and returns its account scope. */
export async function getSubdeviceSession(raw: string, installationId?: string) {
  const device = await resolveSubdeviceSession(raw, installationId);
  return device ? toSafeDevice(device) : null;
}

export async function authenticateSubdevice(raw: string, installationId?: string) {
  return mutate((state) => {
    const resolved = findSessionDevice(state, raw, installationId);
    if (!resolved) return { result: null, changed: false };
    if (resolved.installationIdHash) {
      resolved.device.installationIdHash = resolved.installationIdHash;
    }
    resolved.device.lastSeenAt = new Date().toISOString();
    return { result: toSafeDevice(resolved.device), changed: true };
  });
}

export async function isSubdeviceSessionValid(raw: string, installationId?: string) {
  return Boolean(await resolveSubdeviceSession(raw, installationId));
}

export async function removeSubdevice(id: string) {
  return mutate((state) => {
    const before = state.devices.length;
    state.devices = state.devices.filter((device) => device.id !== id);
    const removed = state.devices.length !== before;
    return { result: removed, changed: removed };
  });
}

export async function setSubdeviceBlocked(id: string, blocked: boolean) {
  return mutate((state) => {
    const device = state.devices.find((item) => item.id === id);
    if (!device) return { result: false, changed: false };
    const changed = device.blocked !== blocked;
    device.blocked = blocked;
    return { result: true, changed };
  });
}
