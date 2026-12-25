/**
 * service/mediaSendStaging.ts — メディア送信のストリーミング・ステージング。
 *
 * tqmane PR #96 の移植。従来の base64 一括送信（11MB 上限・全量メモリ保持）を
 * 置き換え、リクエストボディをそのまま一時ファイルへ流し込む。ファイルサイズの
 * 人工的な上限は無く、実効上限はディスク空き容量（下限 512MiB を残す）。
 * 運用者が必要な場合だけ VYLINE_MEDIA_SEND_MAX_BYTES で任意上限を付けられる。
 *
 * セッション形式（バッチ）:
 *   createMediaBatchUpload → stageMediaBatchItem（×n、任意で preview）
 *   → takeMediaBatchUpload（送信側へ引き渡し）→ removeMediaBatchUpload
 */

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readdir, rm, stat, statfs, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const _dir = dirname(fileURLToPath(import.meta.url));

function mediaSendRoot(): string {
  const dataDir = process.env.VYLINE_DATA_DIR ?? join(_dir, "..", "..", "data");
  return resolve(dataDir, "tmp", "media-send");
}

function parseOptionalByteLimit(raw: string | undefined): number | null {
  if (!raw || !raw.trim()) return null;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return parsed;
}

/**
 * Optional per-item upload limit configured via VYLINE_MEDIA_SEND_MAX_BYTES.
 * Unset (null) means no artificial file-size cap; staging is bounded by real
 * disk free space (the free-space floor below).
 */
export function mediaSendMaxBytes(): number | null {
  return parseOptionalByteLimit(process.env.VYLINE_MEDIA_SEND_MAX_BYTES);
}

/** Snapshot at module load, for callers that only need a display value. */
export const MEDIA_SEND_MAX_BYTES: number | null = mediaSendMaxBytes();

export const MEDIA_SEND_MAX_PREVIEW_BYTES = 4 * 1024 * 1024;
export const MEDIA_SEND_MAX_BATCH_ITEMS = 64;

// 送信タイムアウト最大2時間より長く取る（送信中のファイルを掃除で消さない）。
const STALE_UPLOAD_MS = 3 * 60 * 60 * 1000;
const MEDIA_SEND_MAX_WORK_DIRS = 16;
const DEFAULT_FREE_SPACE_FLOOR = 512 * 1024 * 1024;
const FREE_SPACE_CHECK_INTERVAL_BYTES = 16 * 1024 * 1024;

export function mediaSendFreeSpaceFloorBytes(): number {
  const parsed = parseOptionalByteLimit(process.env.VYLINE_MEDIA_SEND_FREE_SPACE_FLOOR_BYTES);
  return parsed ?? DEFAULT_FREE_SPACE_FLOOR;
}

export type StagedMediaType = "image" | "video" | "audio" | "file" | "gif";

export interface MediaUploadMetadata {
  mimeType?: string | undefined;
  filename?: string | undefined;
  mediaType?: StagedMediaType | undefined;
  durationMs?: number | undefined;
}

export interface StagedMediaItem extends MediaUploadMetadata {
  path: string;
  sizeBytes: number;
  previewPath?: string | undefined;
  previewSize?: number | undefined;
}

export interface StandaloneMediaUpload extends StagedMediaItem {
  workDir: string;
}

export class MediaSendUploadError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "MediaSendUploadError";
    this.status = status;
  }
}

interface BatchSession {
  accountId: string;
  chatMid: string;
  expectedItems: number;
  mute: boolean;
  workDir: string;
  items: Map<number, StagedMediaItem>;
  writing: Set<number>;
  stagedBytes: number;
  reservedBytes: number;
  state: "open" | "completing";
  createdAt: number;
  updatedAt: number;
}

const sessions = new Map<string, BatchSession>();
const standaloneUploads = new Map<string, { bytes: number; createdAt: number }>();
let totalStagedBytes = 0;
let totalReservedBytes = 0;

// Directory creation/pruning is serialized so concurrent uploads cannot race
// the work-dir count check.
let directoryChain: Promise<unknown> = Promise.resolve();
function withStagingDirectories<T>(work: () => Promise<T>): Promise<T> {
  const run = directoryChain.catch(() => undefined).then(work);
  directoryChain = run;
  return run;
}

function reserveStagingBytes(bytes: number): void {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new MediaSendUploadError("invalid staging reservation", 400);
  }
  totalReservedBytes += bytes;
}

function releaseReservedBytes(bytes: number): void {
  totalReservedBytes = Math.max(0, totalReservedBytes - bytes);
}

function commitStagedBytes(reservedBytes: number, stagedBytes: number): void {
  releaseReservedBytes(reservedBytes);
  totalStagedBytes += stagedBytes;
}

function releaseStagedBytes(bytes: number): void {
  totalStagedBytes = Math.max(0, totalStagedBytes - bytes);
}

/**
 * Refuse staging when the disk would drop below the free-space floor.
 * `additionalBytes` lets a caller pre-check a declared Content-Length.
 */
export async function assertMediaStagingFreeSpace(additionalBytes = 0): Promise<void> {
  const root = mediaSendRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await statfs(root);
  const available = Number(info.bavail) * Number(info.bsize);
  if (
    !Number.isFinite(available) ||
    available - totalReservedBytes - additionalBytes < mediaSendFreeSpaceFloorBytes()
  ) {
    throw new MediaSendUploadError("media staging disk capacity exceeded", 413);
  }
}

async function pruneStaleMediaUploads(now = Date.now()): Promise<void> {
  for (const [uploadId, session] of sessions) {
    if (
      session.state === "open" &&
      now - session.updatedAt > STALE_UPLOAD_MS &&
      session.writing.size === 0
    ) {
      sessions.delete(uploadId);
      releaseStagedBytes(session.stagedBytes);
      releaseReservedBytes(session.reservedBytes);
      await rm(session.workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  for (const [workDir, entry] of standaloneUploads) {
    if (now - entry.createdAt > STALE_UPLOAD_MS) {
      standaloneUploads.delete(workDir);
      releaseStagedBytes(entry.bytes);
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  // Orphaned work dirs from a previous process: remove anything stale.
  const root = mediaSendRoot();
  const entries = await readdir(root).catch(() => [] as string[]);
  for (const entry of entries) {
    const path = join(root, entry);
    const known =
      standaloneUploads.has(resolve(path)) ||
      [...sessions.values()].some((session) => resolve(session.workDir) === resolve(path));
    if (known) continue;
    const info = await stat(path).catch(() => null);
    if (info && now - info.mtimeMs > STALE_UPLOAD_MS) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function createWorkDir(): Promise<string> {
  return withStagingDirectories(async () => {
    await pruneStaleMediaUploads().catch(() => undefined);
    const root = mediaSendRoot();
    await mkdir(root, { recursive: true, mode: 0o700 });
    const entries = await readdir(root).catch(() => [] as string[]);
    if (entries.length >= MEDIA_SEND_MAX_WORK_DIRS) {
      throw new MediaSendUploadError("too many media uploads in progress", 429);
    }
    return mkdtemp(join(root, "upload-"));
  });
}

const MEDIA_TYPES = new Set<string>(["image", "video", "audio", "file", "gif"]);

function normalizeMetadata(metadata: MediaUploadMetadata): MediaUploadMetadata {
  const result: MediaUploadMetadata = {};
  if (metadata.mimeType != null) {
    const mime = String(metadata.mimeType).trim().toLowerCase();
    if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime)) {
      throw new MediaSendUploadError("invalid mimeType", 400);
    }
    result.mimeType = mime;
  }
  if (metadata.filename != null) {
    // Keep only a display name; never let it become a path.
    const name = String(metadata.filename).split(/[\\/]/).pop()?.trim() ?? "";
    if (name) result.filename = name.slice(0, 255);
  }
  if (metadata.mediaType != null) {
    if (!MEDIA_TYPES.has(metadata.mediaType)) {
      throw new MediaSendUploadError("invalid mediaType", 400);
    }
    result.mediaType = metadata.mediaType;
  }
  if (metadata.durationMs != null) {
    const duration = Number(metadata.durationMs);
    if (!Number.isFinite(duration) || duration < 0) {
      throw new MediaSendUploadError("invalid durationMs", 400);
    }
    result.durationMs = Math.round(duration);
  }
  return result;
}

function declaredContentLength(request: Request, maxBytes: number | null): number | null {
  const raw = request.headers.get("content-length");
  if (raw == null) return null;
  if (!/^\d+$/.test(raw)) throw new MediaSendUploadError("invalid Content-Length", 400);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) throw new MediaSendUploadError("invalid Content-Length", 400);
  if (maxBytes != null && parsed > maxBytes) throw new MediaSendUploadError("file too large", 413);
  return parsed;
}

async function writeChunk(
  handle: Awaited<ReturnType<typeof open>>,
  chunk: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk.subarray(offset));
    if (bytesWritten <= 0) throw new Error("media staging write made no progress");
    offset += bytesWritten;
  }
}

async function streamRequestBody(
  request: Request,
  path: string,
  maxBytes: number | null,
): Promise<number> {
  if (!request.body) throw new MediaSendUploadError("media body required", 400);
  const contentEncoding = request.headers.get("content-encoding");
  if (contentEncoding && contentEncoding.toLowerCase() !== "identity") {
    throw new MediaSendUploadError("encoded media bodies are not supported", 400);
  }
  if (maxBytes != null && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
    throw new Error("invalid media upload byte limit");
  }
  const declaredBytes = declaredContentLength(request, maxBytes);
  // 宣言サイズは呼び出し側で予約済み（totalReservedBytes に含まれる）ため、
  // ここでは追加分なしで下限だけ確認する（二重計上を避ける）。
  if (declaredBytes != null) await assertMediaStagingFreeSpace();
  const handle = await open(path, "wx", 0o600);
  const reader = request.body.getReader();
  let total = 0;
  let nextSpaceCheckAt = FREE_SPACE_CHECK_INTERVAL_BYTES;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (maxBytes != null && total + value.byteLength > maxBytes) {
        throw new MediaSendUploadError("file too large", 413);
      }
      await writeChunk(handle, value);
      total += value.byteLength;
      if (total >= nextSpaceCheckAt) {
        await assertMediaStagingFreeSpace();
        nextSpaceCheckAt = total + FREE_SPACE_CHECK_INTERVAL_BYTES;
      }
    }
    if (total === 0) throw new MediaSendUploadError("media body required", 400);
    if (declaredBytes != null && declaredBytes !== total) {
      throw new MediaSendUploadError("media body size does not match Content-Length", 400);
    }
    return total;
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
    await handle.close().catch(() => undefined);
  }
}

/** Stage one raw request body (single-media streaming upload). */
export async function stageStandaloneMediaUpload(
  request: Request,
  metadata: MediaUploadMetadata,
  maxBytes: number | null = mediaSendMaxBytes(),
): Promise<StandaloneMediaUpload> {
  const normalized = normalizeMetadata(metadata);
  if (maxBytes != null && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
    throw new Error("invalid standalone media byte limit");
  }
  const declaredBytes = declaredContentLength(request, maxBytes);
  const reservedBytes = declaredBytes ?? 0;
  reserveStagingBytes(reservedBytes);
  let reservationHeld = true;
  let workDir: string | undefined;
  let committed = false;
  try {
    workDir = await createWorkDir();
  } catch (error) {
    releaseReservedBytes(reservedBytes);
    throw error;
  }
  const path = join(workDir, "media.bin");
  try {
    await assertMediaStagingFreeSpace();
    const sizeBytes = await streamRequestBody(request, path, maxBytes);
    commitStagedBytes(reservedBytes, sizeBytes);
    reservationHeld = false;
    committed = true;
    standaloneUploads.set(resolve(workDir), { bytes: sizeBytes, createdAt: Date.now() });
    return { workDir, path, sizeBytes, ...normalized };
  } catch (error) {
    if (reservationHeld) releaseReservedBytes(reservedBytes);
    if (committed) releaseStagedBytes(standaloneUploads.get(resolve(workDir))?.bytes ?? 0);
    standaloneUploads.delete(resolve(workDir));
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Stage already-decoded bytes (legacy base64 JSON endpoints). The bytes are
 * written to disk so the send path is identical to streaming uploads.
 */
export async function stageMediaBytes(
  bytes: Uint8Array,
  metadata: MediaUploadMetadata,
): Promise<StandaloneMediaUpload> {
  const normalized = normalizeMetadata(metadata);
  const maxBytes = mediaSendMaxBytes();
  if (bytes.byteLength === 0) throw new MediaSendUploadError("media body required", 400);
  if (maxBytes != null && bytes.byteLength > maxBytes) {
    throw new MediaSendUploadError("file too large", 413);
  }
  await assertMediaStagingFreeSpace(bytes.byteLength);
  const workDir = await createWorkDir();
  const path = join(workDir, "media.bin");
  try {
    await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
    totalStagedBytes += bytes.byteLength;
    standaloneUploads.set(resolve(workDir), { bytes: bytes.byteLength, createdAt: Date.now() });
    return { workDir, path, sizeBytes: bytes.byteLength, ...normalized };
  } catch (error) {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function removeStandaloneMediaUpload(
  upload: Pick<StandaloneMediaUpload, "workDir">,
): Promise<void> {
  const key = resolve(upload.workDir);
  const entry = standaloneUploads.get(key);
  if (entry) {
    standaloneUploads.delete(key);
    releaseStagedBytes(entry.bytes);
  }
  // Only ever delete inside the staging root.
  const root = mediaSendRoot();
  const rel = relative(root, key);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    await rm(key, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function createMediaBatchUpload(
  accountId: string,
  chatMid: string,
  expectedItems: number,
  mute = false,
): Promise<{ uploadId: string; maxItemBytes: number | null }> {
  if (!chatMid) throw new MediaSendUploadError("chatMid required", 400);
  if (typeof mute !== "boolean") throw new MediaSendUploadError("mute must be a boolean", 400);
  if (
    !Number.isSafeInteger(expectedItems) ||
    expectedItems < 1 ||
    expectedItems > MEDIA_SEND_MAX_BATCH_ITEMS
  ) {
    throw new MediaSendUploadError("invalid expectedItems", 400);
  }
  await assertMediaStagingFreeSpace();
  const workDir = await createWorkDir();
  const uploadId = randomUUID();
  const now = Date.now();
  sessions.set(uploadId, {
    accountId,
    chatMid,
    expectedItems,
    mute,
    workDir,
    items: new Map(),
    writing: new Set(),
    stagedBytes: 0,
    reservedBytes: 0,
    state: "open",
    createdAt: now,
    updatedAt: now,
  });
  return { uploadId, maxItemBytes: mediaSendMaxBytes() };
}

function getSession(accountId: string, uploadId: string): BatchSession {
  const session = sessions.get(uploadId);
  // Account mismatch is indistinguishable from a missing upload.
  if (!session || session.accountId !== accountId) {
    throw new MediaSendUploadError("media batch upload not found", 404);
  }
  return session;
}

function assertItemIndex(session: BatchSession, index: number): void {
  if (!Number.isSafeInteger(index) || index < 0 || index >= session.expectedItems) {
    throw new MediaSendUploadError("invalid media batch item index", 400);
  }
}

export async function stageMediaBatchItem(
  accountId: string,
  uploadId: string,
  index: number,
  request: Request,
  metadata: MediaUploadMetadata,
  maxBytes: number | null = mediaSendMaxBytes(),
): Promise<{ receivedBytes: number; receivedItems: number; expectedItems: number }> {
  const session = getSession(accountId, uploadId);
  if (session.state !== "open") throw new MediaSendUploadError("media batch is completing", 409);
  assertItemIndex(session, index);
  if (session.items.has(index) || session.writing.has(index)) {
    throw new MediaSendUploadError("media batch item already uploaded", 409);
  }
  const normalized = normalizeMetadata(metadata);
  const path = join(session.workDir, `item-${String(index).padStart(4, "0")}.bin`);
  const declaredBytes = declaredContentLength(request, maxBytes);
  const reservedBytes = declaredBytes ?? 0;
  // Reserve synchronously before the first await so concurrent PUTs observe
  // each other's reservations immediately.
  reserveStagingBytes(reservedBytes);
  session.reservedBytes += reservedBytes;
  session.updatedAt = Date.now();
  let reservationHeld = true;
  session.writing.add(index);
  try {
    await assertMediaStagingFreeSpace();
    const sizeBytes = await streamRequestBody(request, path, maxBytes);
    commitStagedBytes(reservedBytes, sizeBytes);
    reservationHeld = false;
    session.reservedBytes = Math.max(0, session.reservedBytes - reservedBytes);
    session.stagedBytes += sizeBytes;
    session.updatedAt = Date.now();
    session.items.set(index, { path, sizeBytes, ...normalized });
    return {
      receivedBytes: sizeBytes,
      receivedItems: session.items.size,
      expectedItems: session.expectedItems,
    };
  } catch (error) {
    if (reservationHeld) {
      releaseReservedBytes(reservedBytes);
      session.reservedBytes = Math.max(0, session.reservedBytes - reservedBytes);
    }
    await rm(path, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    session.writing.delete(index);
  }
}

export async function stageMediaBatchItemPreview(
  accountId: string,
  uploadId: string,
  index: number,
  request: Request,
): Promise<{ previewBytes: number }> {
  const session = getSession(accountId, uploadId);
  if (session.state !== "open") throw new MediaSendUploadError("media batch is completing", 409);
  assertItemIndex(session, index);
  const item = session.items.get(index);
  if (!item) throw new MediaSendUploadError("media batch item not uploaded yet", 409);
  if (item.previewPath || session.writing.has(index)) {
    throw new MediaSendUploadError("media batch item preview already uploaded", 409);
  }
  const path = join(session.workDir, `item-${String(index).padStart(4, "0")}-preview.jpg`);
  const previewLimit = MEDIA_SEND_MAX_PREVIEW_BYTES;
  const declaredBytes = declaredContentLength(request, previewLimit);
  const reservedBytes = declaredBytes ?? previewLimit;
  reserveStagingBytes(reservedBytes);
  session.reservedBytes += reservedBytes;
  session.updatedAt = Date.now();
  let reservationHeld = true;
  session.writing.add(index);
  try {
    await assertMediaStagingFreeSpace();
    const previewBytes = await streamRequestBody(request, path, previewLimit);
    commitStagedBytes(reservedBytes, previewBytes);
    reservationHeld = false;
    session.reservedBytes = Math.max(0, session.reservedBytes - reservedBytes);
    session.stagedBytes += previewBytes;
    session.updatedAt = Date.now();
    item.previewPath = path;
    item.previewSize = previewBytes;
    return { previewBytes };
  } catch (error) {
    if (reservationHeld) {
      releaseReservedBytes(reservedBytes);
      session.reservedBytes = Math.max(0, session.reservedBytes - reservedBytes);
    }
    await rm(path, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    session.writing.delete(index);
  }
}

export interface TakenMediaBatchUpload {
  chatMid: string;
  mute: boolean;
  items: StagedMediaItem[];
}

/**
 * Hand a completed batch to the send path. The session is closed for further
 * uploads; the caller must call removeMediaBatchUpload once sending settles
 * (including after a response timeout, so files are not deleted mid-send).
 */
export function takeMediaBatchUpload(accountId: string, uploadId: string): TakenMediaBatchUpload {
  const session = getSession(accountId, uploadId);
  if (session.state !== "open") throw new MediaSendUploadError("media batch is completing", 409);
  if (session.writing.size > 0 || session.items.size !== session.expectedItems) {
    throw new MediaSendUploadError("media batch upload is incomplete", 409);
  }
  session.state = "completing";
  session.updatedAt = Date.now();
  const items: StagedMediaItem[] = [];
  for (let index = 0; index < session.expectedItems; index++) {
    const item = session.items.get(index);
    if (!item) throw new MediaSendUploadError("media batch upload is incomplete", 409);
    items.push(item);
  }
  return { chatMid: session.chatMid, mute: session.mute, items };
}

export async function removeMediaBatchUpload(
  accountId: string,
  uploadId: string,
  force = false,
): Promise<void> {
  const session = sessions.get(uploadId);
  if (!session || session.accountId !== accountId) return;
  if (!force && session.state === "completing" && session.writing.size > 0) return;
  sessions.delete(uploadId);
  releaseStagedBytes(session.stagedBytes);
  releaseReservedBytes(session.reservedBytes);
  await rm(session.workDir, { recursive: true, force: true }).catch(() => undefined);
}

/** Test/ops visibility into staging accounting. */
export function mediaStagingStats(): {
  stagedBytes: number;
  reservedBytes: number;
  sessions: number;
} {
  return {
    stagedBytes: totalStagedBytes,
    reservedBytes: totalReservedBytes,
    sessions: sessions.size,
  };
}
