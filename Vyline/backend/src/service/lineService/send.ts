/**
 * lineService/send.ts — 送信系。
 * テキスト/メディア/スタンプ/emoji の送信、unsend/edit、reaction、combination sticker。
 */

import type { Message } from "@vyline/types";
import { canUnsendMessage } from "@vyline/types";
import { runTalkFetchUrgent, runSendRpc } from "../../line/clientManager.js";
import {
  ensureValidE2EEIdentity,
  recreateE2EEGroupKey,
  encryptLetterSealingMessage,
  invalidateSelfKeyCache,
  LETTER_SEALING_CONTENT_TYPE,
} from "@vyline/protocol";
import {
  upsertMessages,
  markMessageRevoked,
  findStoredMessageById,
} from "../../storage/chatStore.js";
import { importMediaStorageFile } from "../../storage/mediaStorage.js";
import { MediaSendUploadError } from "../mediaSendStaging.js";
import { computeMediaSendTimeoutMs } from "./mediaSendTimeout.js";
import { assertChatUnlocked, log, requireClient, resolveMyMid, withTimeout } from "./runtime.js";
import { TtlCache } from "./cache.js";
import {
  canRetryPlainSend,
  e2eeChatCacheKey,
  ensureE2EEIdentityCached,
  ensureGroupE2EEKey,
  ensureGroupKeyReadyForSend,
  groupKeyWarm,
  groupKeyWarmFailed,
  isE2EESendError,
  isGroupKeyRecreateError,
  isMissingGroupKeyError,
  isRetryPlainError,
  isSenderKeyError,
  markNoE2eePeer,
  noE2eePeers,
} from "./e2ee.js";
import { chatsCache, invalidateBoxCursorCache, invalidateMessageBoxesCache } from "./chatCache.js";
import { fetchPremiumStatus } from "./contacts.js";
import { fetchMessagesInner, logMessageAsync, mapDecodedRawToMessage } from "./messages.js";
import { getBlockedContactIdsForSend } from "./groups.js";

type CombinationStickerLayoutInfo = {
  width: number;
  height: number;
  rotation: number;
  x: number;
  y: number;
};

type CombinationStickerStickerInfo = {
  stickerId: number;
  productId: number;
  stickerHash: string;
  stickerOptions: string;
  stickerVersion: number;
};

type CombinationStickerLayout = {
  layoutInfo: CombinationStickerLayoutInfo;
  stickerInfo: CombinationStickerStickerInfo;
};

type CombinationStickerMetadata = {
  version: number;
  canvasWidth: number;
  canvasHeight: number;
  stickerLayouts: CombinationStickerLayout[];
};

type CombinationStickerStickerData = {
  packageId: string;
  stickerId: string;
  version: number;
};

interface SendMessageOptions {
  /** 返信先メッセージ ID。指定すると LINE の「返信」機能として送られる (見た目だけの引用ではない) */
  relatedMessageId?: string;
  /** REPLACE（絵文字）等の本文置換メタデータ */
  contentMetadata?: Record<string, string>;
  /** ミュート（サイレント）送信: contentMetadata に NOTIFICATION_DISABLED="true" を付与 */
  mute?: boolean;
}

async function rememberSentRaw(
  accountId: string,
  chatMid: string,
  myMid: string,
  sent: any,
): Promise<Message | null> {
  if (!sent || typeof sent !== "object") return null;
  try {
    const raw = sent as Record<string, unknown>;
    const message = mapDecodedRawToMessage(raw, myMid);
    await upsertMessages(accountId, chatMid, [
      { ...message, chatMid, savedAt: new Date().toISOString() },
    ]);
    logMessageAsync(accountId, chatMid, message);
    return message;
  } catch (err) {
    log.debug({ accountId, chatMid, err }, "rememberSentRaw failed");
    return null;
  }
}

/**
 * 送信前のブロックチェックに使う RPC タイムアウト。
 * 通常の取得（8s）と同じだと、回線混雑時にチェックだけで送信全体の
 * 待ち時間を食い潰す（実測: blocked 8s + 送信 race 15s = 23s で 504）。
 * チェックは失敗しても stale/空リストで送信を続行できるため、送信パスでは
 * 短く打ち切り、本体の送信 RPC に予算を残す。
 */
const SEND_BLOCKED_CHECK_TIMEOUT_MS = Number(process.env.VYLINE_SEND_BLOCKED_TIMEOUT_MS ?? 2_000);

/**
 * メッセージ送信 (Letter Sealing E2EE 対応)。
 *
 * @vyline/protocol の encryptLetterSealingMessage で自前に暗号化した chunks を
 * 直接 sendMessage に渡す (プロトコルスタック標準の「e2ee:true を渡して内部で再帰的に
 * encrypt-then-resend する」実装には依存しない)。鍵更新は LINE の復旧コードに従い、
 * 平文は相手側の非対応またはサーバー指示が確認できた場合に限る。
 */
export async function sendMessage(
  accountId: string,
  chatMid: string,
  text: string,
  opts: SendMessageOptions = {},
): Promise<Message | null> {
  await assertChatUnlocked(accountId, chatMid);
  // ブロック中の友だちには送信しない（サーバ側でも防ぐ）
  if (chatMid.startsWith("u")) {
    const blocked = await getBlockedContactIdsForSend(accountId, {
      timeoutMs: SEND_BLOCKED_CHECK_TIMEOUT_MS,
    });
    if (blocked.includes(chatMid)) {
      log.info({ accountId, chatMid }, "send blocked: user is blocked");
      return null;
    }
  }
  return runSendRpc(accountId, async () => {
    const client = requireClient(accountId);

    const myMid = await resolveMyMid(client, accountId);
    const isGroupLike = chatMid.startsWith("c") || chatMid.startsWith("r");
    const e2eeKey = e2eeChatCacheKey(accountId, chatMid);
    let skipE2ee = noE2eePeers.has(e2eeKey);
    // 既知の非 E2EE 相手（公式アカウント等）では identity の ensure を待たない。
    // ensure は失敗しても握りつぶされるが、回線混雑時はプロトコル RPC の
    // タイムアウト（最大 30s）を送信のたびに払うことになるため。
    if (!skipE2ee) {
      try {
        await ensureE2EEIdentityCached(client, accountId);
      } catch (err) {
        log.warn({ accountId, err }, "E2EE ensure before send failed");
      }
    }

    if (isGroupLike && !skipE2ee) {
      try {
        // キャッシュを活かす: 既に warm 済みなら API をスキップ
        await ensureGroupE2EEKey(client, accountId, chatMid);
        // ensureGroupKeyReadyForSend は内部で groupKeyWarm をクリアするため、
        // warm 失敗時のみ（＝鍵不在時のみ）新規 register する
        if (groupKeyWarmFailed.has(e2eeKey)) {
          groupKeyWarmFailed.delete(e2eeKey);
          await ensureGroupKeyReadyForSend(client, accountId, chatMid);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isRetryPlainError(err)) {
          // サーバーが「このグループは E2EE 無効なので平文で送れ」と指示している。
          // ensureGroupKeyReadyForSend 内の register で例外になるため、ここで受けて
          // 平文パスへ落とす（以降このグループは noE2eePeers で E2EE をスキップ）。
          log.info(
            { accountId, chatMid, err: msg },
            "group E2EE disabled by server — sending plain",
          );
          skipE2ee = true;
        } else {
          throw err;
        }
      }
    }

    const relatedMessageId = opts.relatedMessageId;
    const relatedOpt = relatedMessageId ? { relatedMessageId } : {};

    // ミュート送信: NOTIFICATION_DISABLED="true" を contentMetadata に付与 (HAR 実値確認: 21 bytes)
    const baseContentMetadata: Record<string, string> = { ...opts.contentMetadata };
    if (opts.mute) {
      baseContentMetadata.NOTIFICATION_DISABLED = "true";
    }

    // 暗号化段（相手の鍵取得＋封緘）まで完了したか。送信 RPC のタイムアウトは
    // 結果不明（二重送信の恐れ）なので平文フォールバックしない。暗号化段の
    // 失敗は未送信が確定しているが、それでも平文へ落とすのは
    // canRetryPlainSend（サーバー指示か 1:1 の非対応）の場合のみ。
    let encryptCompleted = false;
    const tryE2eeSend = async () => {
      encryptCompleted = false;
      const envelope = await encryptLetterSealingMessage(client, {
        to: chatMid,
        from: myMid,
        contentType: LETTER_SEALING_CONTENT_TYPE.TEXT,
        payload: { text },
      });
      encryptCompleted = true;
      return client.base.talk.sendMessage({
        to: chatMid,
        contentType: "NONE",
        // REPLACE（絵文字）等のメタデータを E2EE エンベロープと併せて渡す（本文は暗号化済み、置換情報は平文）
        contentMetadata: { ...envelope.contentMetadata, ...baseContentMetadata },
        chunks: envelope.chunks,
        e2ee: true,
        ...relatedOpt,
      });
    };

    const finish = async (sent: unknown, e2ee: boolean): Promise<Message | null> => {
      invalidateMessageBoxesCache(accountId);
      invalidateBoxCursorCache(accountId, chatMid);
      chatsCache.delete(accountId);
      // plain 送信時 text が thrift 戻りに無いことがあるので補完
      if (sent && typeof sent === "object") {
        const raw = sent as Record<string, unknown>;
        if (raw.text == null && text) raw.text = text;
        if (relatedMessageId && !raw.relatedMessageId) raw.relatedMessageId = relatedMessageId;
      }
      const remembered = await rememberSentRaw(accountId, chatMid, myMid, sent);
      log.info(
        { accountId, chatMid, e2ee, relatedMessageId },
        e2ee ? "message sent" : "message sent (plain)",
      );
      return remembered;
    };

    if (skipE2ee) {
      const sent = await client.base.talk.sendMessage({
        to: chatMid,
        text,
        ...(Object.keys(baseContentMetadata).length > 0
          ? { contentMetadata: baseContentMetadata }
          : {}),
        e2ee: false,
        ...relatedOpt,
      });
      return await finish(sent, false);
    }

    try {
      const sent = await tryE2eeSend();
      return await finish(sent, true);
    } catch (err) {
      let errMsg = err instanceof Error ? err.message : String(err);
      markNoE2eePeer(accountId, chatMid, err);

      if (isSenderKeyError(err)) {
        log.warn(
          { accountId, chatMid, errMsg },
          "invalid sender key — rotating E2EE sender key and retrying",
        );
        try {
          const status = await ensureValidE2EEIdentity(client, {
            forceNewSenderKey: true,
          });
          invalidateSelfKeyCache(client);
          log.info({ accountId, ...status }, "E2EE sender key rotated");
          const sent = await tryE2eeSend();
          return await finish(sent, true);
        } catch (retryErr) {
          log.warn(
            {
              accountId,
              chatMid,
              retryErr: retryErr instanceof Error ? retryErr.message : String(retryErr),
            },
            "e2ee send after sender-key rotate failed",
          );
          err = retryErr;
          errMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          markNoE2eePeer(accountId, chatMid, retryErr);
        }
      }

      if (
        (isGroupKeyRecreateError(err) || isMissingGroupKeyError(err)) &&
        (chatMid.startsWith("c") || chatMid.startsWith("r"))
      ) {
        log.warn(
          { accountId, chatMid, errMsg },
          "old/missing group key — recreating E2EE group shared key and retrying",
        );
        try {
          await recreateE2EEGroupKey(client, chatMid);
          groupKeyWarm.delete(e2eeKey);
          groupKeyWarmFailed.delete(e2eeKey);
          const sent = await tryE2eeSend();
          return await finish(sent, true);
        } catch (retryErr) {
          log.warn(
            {
              accountId,
              chatMid,
              retryErr: retryErr instanceof Error ? retryErr.message : String(retryErr),
            },
            "e2ee send after group-key recreate failed",
          );
          err = retryErr;
          errMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        }
      }

      const finalMsg = err instanceof Error ? err.message : String(err);
      markNoE2eePeer(accountId, chatMid, err);
      // 送信 RPC 段の失敗は E2EE 系エラーだけをフォールバック対象にする
      // （タイムアウトは結果不明として throw し、呼び出し側が
      // deliveryStatus=unknown で扱う）。暗号化段の失敗は未送信が確定して
      // いるが、下の canRetryPlainSend ゲートはどちらの段でも通す。
      if (encryptCompleted && !isE2EESendError(err) && !isSenderKeyError(err)) {
        throw err;
      }

      // グループ鍵再作成が必要なのに失敗した場合は plain に落とさない（暗号化ポリシー）
      if (isGroupKeyRecreateError(err) || isMissingGroupKeyError(err)) {
        throw err;
      }

      // 平文フォールバックはサーバー指示か 1:1 の非対応が確認できた場合のみ
      if (!canRetryPlainSend(chatMid, err)) {
        throw err;
      }

      log.warn({ accountId, chatMid, errMsg: finalMsg }, "e2ee send failed, retrying without e2ee");
      try {
        const sent = await client.base.talk.sendMessage({
          to: chatMid,
          text,
          ...(Object.keys(baseContentMetadata).length > 0
            ? { contentMetadata: baseContentMetadata }
            : {}),
          e2ee: false,
          ...relatedOpt,
        });
        return await finish(sent, false);
      } catch (plainErr) {
        log.error({ accountId, chatMid, plainErr, errMsg: finalMsg }, "plain send also failed");
        throw plainErr;
      }
    }
  });
}

export type MediaSendType = "image" | "video" | "audio" | "file" | "gif";

/** ステージング済みメディアファイル（mediaSendStaging が実体を持つ）。 */
export type MediaSendSource = {
  path: string;
  sizeBytes: number;
  previewPath?: string | undefined;
  previewSize?: number | undefined;
};

export type MediaBatchItem = MediaSendSource & {
  mimeType?: string | undefined;
  filename?: string | undefined;
  mediaType?: MediaSendType | undefined;
  durationMs?: number | undefined;
};

/** 旧 base64 経路のアイテム（互換用。API 層でステージングしてから送る）。 */
export type LegacyMediaBatchItem = {
  dataBase64: string;
  mimeType?: string;
  filename?: string;
  mediaType?: MediaSendType;
  durationMs?: number;
};

const MEDIA_FLOW_REQSEQ = 1;

const MEDIA_FLOW_CACHE_MAX_SIZE = 512;

/** determineMediaMessageFlow の結果。TTL はサーバー指定値（60s–6h に clamp）をエントリごとに持つ */
const mediaFlowCache = new TtlCache<Record<string, number>>({
  ttlMs: null,
  maxSize: MEDIA_FLOW_CACHE_MAX_SIZE,
});

// 大容量アップロードが OBS / ディスクを圧迫しないよう、メディア送信全体の
// 同時実行を制限する（tqmane PR #96）。アカウント内の直列化は runSendRpc が担う。
const configuredMediaSendConcurrency = Number(process.env.VYLINE_MEDIA_SEND_CONCURRENCY ?? 1);
const MEDIA_SEND_CONCURRENCY = Number.isSafeInteger(configuredMediaSendConcurrency)
  ? Math.min(4, Math.max(1, configuredMediaSendConcurrency))
  : 1;
const MEDIA_SEND_QUEUE_MAX = 16;
const mediaSendQueue: Array<{
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}> = [];
let activeMediaSends = 0;

function drainMediaSendQueue(): void {
  while (activeMediaSends < MEDIA_SEND_CONCURRENCY) {
    const next = mediaSendQueue.shift();
    if (!next) return;
    activeMediaSends++;
    void next
      .run()
      .then(next.resolve, next.reject)
      .finally(() => {
        activeMediaSends--;
        drainMediaSendQueue();
      });
  }
}

function withMediaSendSlot<T>(run: () => Promise<T>): Promise<T> {
  if (mediaSendQueue.length >= MEDIA_SEND_QUEUE_MAX) {
    throw new MediaSendUploadError("media send queue is full; retry later", 409);
  }
  return new Promise<T>((resolve, reject) => {
    mediaSendQueue.push({
      run,
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    drainMediaSendQueue();
  });
}

function openMediaSource(source: MediaSendSource, mimeType: string) {
  const file = Bun.file(source.path, { type: mimeType });
  if (file.size <= 0 || file.size !== source.sizeBytes) {
    throw new Error("staged media size changed before send");
  }
  return file;
}

function resolveMediaType(mime: string, explicit?: MediaSendType): MediaSendType {
  return (
    explicit ??
    (mime.startsWith("video/")
      ? "video"
      : mime.startsWith("audio/")
        ? "audio"
        : mime === "image/gif"
          ? "gif"
          : mime.startsWith("image/")
            ? "image"
            : "file")
  );
}

function mediaContentTypeNumber(mediaType: MediaSendType): number {
  if (mediaType === "video") return 2;
  if (mediaType === "audio") return 3;
  if (mediaType === "file") return 14;
  return 1;
}

async function determinePlainMediaFlow(
  client: ReturnType<typeof requireClient>,
  accountId: string,
  chatMid: string,
  mediaTypes: MediaSendType[],
): Promise<boolean> {
  const key = `${accountId}:${chatMid}`;
  let flowMap = mediaFlowCache.get(key);
  if (!flowMap) {
    try {
      const res = await client.base.talk.determineMediaMessageFlow({
        request: { chatMid },
      });
      flowMap = Object.fromEntries(
        Object.entries(res.flowMap ?? {}).map(([key, value]) => [String(key), Number(value)]),
      );
      const ttl =
        typeof res.cacheTtlMillis === "bigint"
          ? Number(res.cacheTtlMillis)
          : Number(res.cacheTtlMillis ?? 0);
      mediaFlowCache.set(key, flowMap, {
        ttlMs: Math.max(60_000, Math.min(ttl || 0, 6 * 60 * 60 * 1000)),
      });
      log.info({ accountId, chatMid, flowMap }, "media message flow determined");
    } catch (err) {
      log.warn(
        { accountId, chatMid, err: err instanceof Error ? err.message : String(err) },
        "determineMediaMessageFlow failed",
      );
      return false;
    }
  }
  return mediaTypes.every(
    (type) => flowMap[String(mediaContentTypeNumber(type))] === MEDIA_FLOW_REQSEQ,
  );
}

/**
 * グループ E2EE 鍵の事前整備。鍵が無いグループは E2EE 未使用として plain が
 * 従来仕様。それ以外の失敗は平文で握り潰さない（canRetryPlainSend ゲート）。
 * 戻り値は plainMode の更新値。
 */
async function prepareGroupMediaKey(
  client: ReturnType<typeof requireClient>,
  accountId: string,
  chatMid: string,
  plainMode: boolean,
): Promise<boolean> {
  const e2eeKey = e2eeChatCacheKey(accountId, chatMid);
  let result = plainMode;
  if (!((chatMid.startsWith("c") || chatMid.startsWith("r")) && !result)) {
    return result;
  }
  try {
    await ensureGroupE2EEKey(client, accountId, chatMid);
    if (groupKeyWarmFailed.has(e2eeKey)) {
      groupKeyWarmFailed.delete(e2eeKey);
      await ensureGroupKeyReadyForSend(client, accountId, chatMid);
    }
  } catch (err) {
    if (!canRetryPlainSend(chatMid, err) && !isMissingGroupKeyError(err)) throw err;
    markNoE2eePeer(accountId, chatMid, err);
    log.warn(
      { accountId, chatMid, err: err instanceof Error ? err.message : String(err) },
      "group E2EE key setup failed — sending media as plain",
    );
    result = true;
  }
  return result || noE2eePeers.has(e2eeKey);
}

async function assertMediaSendAllowed(accountId: string, chatMid: string): Promise<boolean> {
  await assertChatUnlocked(accountId, chatMid);
  if (chatMid.startsWith("u")) {
    const blocked = await getBlockedContactIdsForSend(accountId, {
      timeoutMs: SEND_BLOCKED_CHECK_TIMEOUT_MS,
    });
    if (blocked.includes(chatMid)) {
      log.info({ accountId, chatMid }, "media send blocked: user is blocked");
      return false;
    }
  }
  return true;
}

/** スクショ／画像／動画など E2EE メディア送信（ファイルベース、大容量対応） */
export async function sendMediaFile(
  accountId: string,
  chatMid: string,
  source: MediaSendSource,
  opts?: {
    mimeType?: string | undefined;
    filename?: string | undefined;
    mediaType?: MediaSendType | undefined;
    durationMs?: number | undefined;
    mute?: boolean;
  },
): Promise<void> {
  if (!(await assertMediaSendAllowed(accountId, chatMid))) return;
  return withMediaSendSlot(() =>
    runSendRpc(
      accountId,
      async (signal) => {
        signal.throwIfAborted();
        const client = requireClient(accountId);
        const e2eeKey = e2eeChatCacheKey(accountId, chatMid);
        await resolveMyMid(client, accountId);
        // テキスト送信と同じキャッシュ版を使い、送信ごとの E2EE 鍵再取得を避ける
        try {
          await ensureE2EEIdentityCached(client, accountId);
        } catch (err) {
          log.warn({ accountId, err }, "E2EE ensure before media send failed");
        }

        const mime = opts?.mimeType ?? "image/png";
        const mediaType = resolveMediaType(mime, opts?.mediaType);
        const blob = openMediaSource(source, mime);
        const sourceSize = blob.size;
        const filename =
          opts?.filename ??
          (mediaType === "image" || mediaType === "gif"
            ? `screenshot.${mime.includes("jpeg") ? "jpg" : "png"}`
            : "file.bin");

        // Desktop 準拠: REFRESH_MEDIA_FLOW を待たず、送信前にメディア flow を確認する。
        // flow=1 は OBS /r/talk/m/reqseq でサーバー側に message を作らせる。
        let plainMode =
          noE2eePeers.has(e2eeKey) ||
          (await determinePlainMediaFlow(client, accountId, chatMid, [mediaType]));
        plainMode = await prepareGroupMediaKey(client, accountId, chatMid, plainMode);

        const tryUpload = async () => {
          signal.throwIfAborted();
          await client.base.obs.uploadMediaByE2EEFromFile({
            dataPath: source.path,
            size: source.sizeBytes,
            mimeType: mime,
            oType: mediaType,
            ...(opts?.durationMs != null ? { durationMs: opts.durationMs } : {}),
            ...(source.previewPath && source.previewSize != null
              ? { previewPath: source.previewPath, previewSize: source.previewSize }
              : {}),
            to: chatMid,
            filename,
            signal,
            mute: opts?.mute === true,
          });
        };

        const uploadPlain = async () => {
          signal.throwIfAborted();
          // uploadObjTalk が talk 側のメッセージ作成まで面倒を見るため、sendMessage は呼ばない。
          const { objId, objHash } = await client.base.obs.uploadObjTalk(
            chatMid,
            mediaType,
            blob,
            undefined,
            filename,
            opts?.durationMs,
            undefined,
            signal,
            undefined,
            opts?.mute,
          );
          // uploadObjTalk の成功後に、送信元ファイルを永続保存する。
          // OBS の保持期限や 404 に依存せず、自分が送ったメディアを再表示できるようにする。
          await importMediaStorageFile(accountId, chatMid, objId, source.path, mime);
          log.info(
            { accountId, chatMid, mediaType, size: sourceSize, plain: true, objId, objHash },
            "media sent",
          );
        };

        try {
          if (plainMode) {
            // 平文チャットは E2EE メディアメッセージではなく raw OBS upload で送る。
            await uploadPlain();
            return;
          }
          await tryUpload();
          log.info({ accountId, chatMid, mediaType, size: sourceSize }, "media sent");
          return;
        } catch (err) {
          let currentErr: unknown = err;
          let errMsg = currentErr instanceof Error ? currentErr.message : String(currentErr);

          if (isSenderKeyError(currentErr)) {
            log.warn(
              { accountId, chatMid, errMsg },
              "media send: invalid sender key — rotating and retrying",
            );
            try {
              await ensureValidE2EEIdentity(client, { forceNewSenderKey: true });
              invalidateSelfKeyCache(client);
              await tryUpload();
              log.info(
                { accountId, chatMid, mediaType, size: sourceSize, rotated: true },
                "media sent",
              );
              return;
            } catch (retryErr) {
              currentErr = retryErr;
              errMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
            }
          }

          if (
            (isGroupKeyRecreateError(currentErr) || isMissingGroupKeyError(currentErr)) &&
            (chatMid.startsWith("c") || chatMid.startsWith("r"))
          ) {
            log.warn(
              { accountId, chatMid, errMsg },
              "media send: old/missing group key — recreating and retrying",
            );
            try {
              await recreateE2EEGroupKey(client, chatMid);
              groupKeyWarm.delete(e2eeKey);
              groupKeyWarmFailed.delete(e2eeKey);
              await tryUpload();
              log.info(
                { accountId, chatMid, mediaType, size: sourceSize, groupKeyRecreated: true },
                "media sent",
              );
              return;
            } catch (retryErr) {
              currentErr = retryErr;
              errMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
            }
          }

          // 平文フォールバックは canRetryPlainSend ゲートを通る場合のみ。
          // 暗号化失敗の無条件平文送信はしない。
          if (canRetryPlainSend(chatMid, currentErr)) {
            markNoE2eePeer(accountId, chatMid, currentErr);
            log.info({ accountId, chatMid, errMsg }, "media E2EE unsupported — using raw OBS");
            await uploadPlain();
            return;
          }

          throw currentErr;
        }
      },
      { timeoutMs: computeMediaSendTimeoutMs(source.sizeBytes, 1), abortOnTimeout: true },
    ),
  );
}

export async function sendMediaBatchFiles(
  accountId: string,
  chatMid: string,
  items: MediaBatchItem[],
  opts?: { mute?: boolean },
): Promise<{ count: number; messageIds: Array<string | null>; error?: string }> {
  if (!(await assertMediaSendAllowed(accountId, chatMid))) {
    return { count: 0, messageIds: items.map(() => null) };
  }
  return withMediaSendSlot(() =>
    runSendRpc(
      accountId,
      async (signal) => {
        signal.throwIfAborted();
        const client = requireClient(accountId);
        const e2eeKey = e2eeChatCacheKey(accountId, chatMid);
        await resolveMyMid(client, accountId);
        try {
          await ensureE2EEIdentityCached(client, accountId);
        } catch (err) {
          log.warn({ accountId, err }, "E2EE ensure before media batch send failed");
        }

        const batchMediaTypes = items.map((item) =>
          resolveMediaType(item.mimeType ?? "image/png", item.mediaType),
        );
        const groupedImageBatch =
          items.length > 1 && batchMediaTypes.every((type) => type === "image" || type === "gif");
        let plainMode =
          noE2eePeers.has(e2eeKey) ||
          (await determinePlainMediaFlow(client, accountId, chatMid, batchMediaTypes));
        plainMode = await prepareGroupMediaKey(client, accountId, chatMid, plainMode);

        const messageIds: Array<string | null> = items.map(() => null);
        const uploadPlainBatch = async () => {
          signal.throwIfAborted();
          // Desktop/iOS 準拠: 複数画像は OBS /r/talk/m/reqseq へ順次アップロードし、
          // 1枚目の応答で発行された GID を X-Talk-Meta で2枚目以降へ引き継ぐ。
          // 画像以外の plain media batch は従来どおり連番 reqseq のみで送る。
          // thrift sendMessage を併用すると flow=1 チャットでは履歴に載らないため
          // 失敗時のフォールバック送信も行わない（二重送信になる）。
          const uploaded = await client.base.obs.uploadObjTalkBatch(
            chatMid,
            items.map((item, idx) => ({
              type: (batchMediaTypes[idx] ?? "image") as Parameters<
                typeof client.base.obs.uploadObjTalk
              >[1],
              data: openMediaSource(item, item.mimeType ?? "image/png"),
              filename:
                item.filename ??
                ((batchMediaTypes[idx] ?? "image") === "image" || batchMediaTypes[idx] === "gif"
                  ? "screenshot.png"
                  : "file.bin"),
              ...(item.durationMs != null ? { durationMs: item.durationMs } : {}),
            })),
            signal,
            opts?.mute,
          );

          // OBS 201 だけでは LINE 履歴への生成を保証できない。
          // x-obs-oid (objId) が実際の LINE メッセージ ID として履歴に現れたものだけ
          // 成功扱いにする。reqseq に必要な header が欠けた場合の false positive を防ぐ。
          const uploadedIds = uploaded.flatMap((result) =>
            result && !("error" in result) && result.objId ? [result.objId] : [],
          );
          const confirmedIds = new Set<string>();
          for (let attempt = 0; attempt < 5 && confirmedIds.size < uploadedIds.length; attempt++) {
            signal.throwIfAborted();
            try {
              const history = await runTalkFetchUrgent(accountId, () =>
                fetchMessagesInner(accountId, chatMid, Math.max(30, uploadedIds.length * 4), {
                  lite: true,
                  delta: true,
                  deltaAfterId: uploadedIds[0] ?? "0",
                }),
              );
              const historyIds = new Set(history.map((message) => message.id));
              for (const id of uploadedIds) {
                if (historyIds.has(id)) confirmedIds.add(id);
              }
            } catch (err) {
              log.warn(
                {
                  accountId,
                  chatMid,
                  attempt: attempt + 1,
                  err: err instanceof Error ? err.message : String(err),
                },
                "media batch history verification failed",
              );
            }
            if (confirmedIds.size < uploadedIds.length && attempt < 4) {
              await new Promise<void>((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
            }
          }

          let count = 0;
          for (let i = 0; i < uploaded.length; i++) {
            const result = uploaded[i];
            if (!result || "error" in result) {
              log.warn(
                {
                  accountId,
                  chatMid,
                  index: i,
                  err: result && "error" in result ? String(result.error) : "no result",
                },
                "media batch item failed (partial success kept)",
              );
              continue;
            }
            if (!confirmedIds.has(result.objId)) {
              log.warn(
                { accountId, chatMid, index: i, objId: result.objId },
                "media batch item was accepted by OBS but not confirmed in LINE history",
              );
              continue;
            }
            count++;
            messageIds[i] = result.objId;
            await importMediaStorageFile(
              accountId,
              chatMid,
              result.objId,
              items[i]!.path,
              items[i]!.mimeType ?? "image/png",
            );
          }
          log.info(
            {
              accountId,
              chatMid,
              count,
              total: items.length,
              batch: true,
              plain: plainMode,
              reqseq: true,
              grouped: groupedImageBatch,
            },
            "media batch sent via OBS reqseq",
          );
          return { count, messageIds };
        };

        if (plainMode || groupedImageBatch) return await uploadPlainBatch();

        let count = 0;
        let previousMessageId: string | undefined;
        for (const [index, item] of items.entries()) {
          signal.throwIfAborted();
          const mime = item.mimeType ?? "image/png";
          const mediaType = resolveMediaType(mime, item.mediaType);
          const sourceSize = openMediaSource(item, mime).size;
          const filename =
            item.filename ??
            (mediaType === "image" || mediaType === "gif"
              ? `screenshot.${mime.includes("jpeg") ? "jpg" : "png"}`
              : "file.bin");

          const tryUpload = async () => {
            signal.throwIfAborted();
            const message = await client.base.obs.uploadMediaByE2EEFromFile({
              dataPath: item.path,
              size: item.sizeBytes,
              mimeType: mime,
              oType: mediaType,
              ...(item.durationMs != null ? { durationMs: item.durationMs } : {}),
              ...(item.previewPath && item.previewSize != null
                ? { previewPath: item.previewPath, previewSize: item.previewSize }
                : {}),
              to: chatMid,
              filename,
              signal,
              mute: opts?.mute === true,
              ...(previousMessageId
                ? {
                    relatedMessageId: previousMessageId,
                    messageRelationType: "SUBORDINATE" as const,
                  }
                : {}),
            });
            previousMessageId = message.id;
            messageIds[index] = message.id ?? null;
            return message;
          };

          try {
            const message = await tryUpload();
            log.info(
              {
                accountId,
                chatMid,
                mediaType,
                size: sourceSize,
                batch: true,
                messageId: message.id,
                relatedMessageId: message.relatedMessageId,
                messageRelationType: message.messageRelationType,
              },
              "media batch item sent",
            );
            count++;
          } catch (err) {
            let currentErr: unknown = err;
            let errMsg = currentErr instanceof Error ? currentErr.message : String(currentErr);

            if (isSenderKeyError(currentErr)) {
              log.warn(
                { accountId, chatMid, errMsg },
                "media batch send: invalid sender key — rotating and retrying",
              );
              try {
                await ensureValidE2EEIdentity(client, { forceNewSenderKey: true });
                invalidateSelfKeyCache(client);
                await tryUpload();
                count++;
                continue;
              } catch (retryErr) {
                currentErr = retryErr;
                errMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
              }
            }

            if (
              (isGroupKeyRecreateError(currentErr) || isMissingGroupKeyError(currentErr)) &&
              (chatMid.startsWith("c") || chatMid.startsWith("r"))
            ) {
              log.warn(
                { accountId, chatMid, errMsg },
                "media batch send: old/missing group key — recreating and retrying",
              );
              try {
                await recreateE2EEGroupKey(client, chatMid);
                groupKeyWarm.delete(e2eeKey);
                groupKeyWarmFailed.delete(e2eeKey);
                await tryUpload();
                count++;
                continue;
              } catch (retryErr) {
                currentErr = retryErr;
                errMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
              }
            }

            // 平文フォールバックは canRetryPlainSend ゲートを通る場合のみ。
            // 1件でも E2EE で送れている場合は二重送信になるため切り替えない。
            if (count === 0 && canRetryPlainSend(chatMid, currentErr)) {
              markNoE2eePeer(accountId, chatMid, currentErr);
              log.info(
                { accountId, chatMid, errMsg },
                "media batch E2EE unsupported — using raw OBS",
              );
              return await uploadPlainBatch();
            }

            // 部分成功をエラーメッセージに含める（リトライ時の二重送信防止のヒント）
            return {
              count,
              messageIds,
              error: `media send failed after ${count} items: ${errMsg}`,
            };
          }
        }

        return { count, messageIds };
      },
      {
        timeoutMs: computeMediaSendTimeoutMs(
          items.reduce((sum, item) => sum + item.sizeBytes, 0),
          items.length,
        ),
        abortOnTimeout: true,
      },
    ),
  );
}

/** スタンプ送信（所持パック / Premium）。E2EE 非対応相手は最初から plain */
export async function sendSticker(
  accountId: string,
  chatMid: string,
  opts?: { packageId?: string; stickerId?: string; isPremium?: boolean },
): Promise<Message | null> {
  await assertChatUnlocked(accountId, chatMid);
  if (chatMid.startsWith("u")) {
    const blocked = await getBlockedContactIdsForSend(accountId, {
      timeoutMs: SEND_BLOCKED_CHECK_TIMEOUT_MS,
    });
    if (blocked.includes(chatMid)) {
      log.info({ accountId, chatMid }, "sendSticker blocked: user is blocked");
      return null;
    }
  }
  return runSendRpc(accountId, async () =>
    sendStickerMessage(accountId, chatMid, async () => {
      const packageId = String(opts?.packageId ?? "11537");
      const stickerId = String(opts?.stickerId ?? "52002734");
      // Premium sticker: STKVER=100, 所持チェック不要
      const premium = Boolean(opts?.isPremium);
      const stkver = premium ? "100" : "1";
      const contentMetadata: Record<string, string> = {
        STKPKGID: packageId,
        STKID: stickerId,
        STKVER: stkver,
        STKTXT: "[スタンプ]",
      };
      if (premium) {
        contentMetadata.STKOPT = "A";
      }
      return {
        contentMetadata,
      };
    }),
  );
}

type CombinationStickerInput = {
  packageId: string;
  stickerId: string;
  x?: number;
  y?: number;
  size?: number;
};

/** frontend sticker-emoji-panel の正規座標空間 (COMBO_EDITOR_SIZE) と同期 */
const COMBO_EDITOR_SPACE = 240;

function buildCombinationStickerLayouts(items: CombinationStickerInput[]): {
  metadata: CombinationStickerMetadata;
  stickers: CombinationStickerStickerData[];
} {
  const canvasWidth = 512;
  const canvasHeight = 512;
  const count = Math.max(1, items.length);

  const toLayoutInfo = (index: number): CombinationStickerLayoutInfo => {
    const item = items[index];
    if (item?.x != null && item?.y != null && item?.size != null) {
      const scale = canvasWidth / COMBO_EDITOR_SPACE;
      const size = Math.max(40, Math.min(canvasWidth, Math.round(item.size * scale)));
      return {
        width: size,
        height: size,
        rotation: 0,
        x: Math.max(0, Math.min(canvasWidth - size, Math.round(item.x * scale))),
        y: Math.max(0, Math.min(canvasHeight - size, Math.round(item.y * scale))),
      };
    }
    switch (count) {
      case 1:
        return { width: 352, height: 352, rotation: 0, x: 80, y: 80 };
      case 2:
        return {
          width: 216,
          height: 216,
          rotation: 0,
          x: index === 0 ? 40 : 256,
          y: 148,
        };
      case 3:
        return index === 0
          ? { width: 240, height: 240, rotation: 0, x: 136, y: 20 }
          : {
              width: 200,
              height: 200,
              rotation: 0,
              x: index === 1 ? 44 : 268,
              y: 248,
            };
      case 4: {
        const col = index % 2;
        const row = Math.floor(index / 2);
        return { width: 192, height: 192, rotation: 0, x: 48 + col * 224, y: 48 + row * 224 };
      }
      case 5:
        if (index < 2) {
          return { width: 176, height: 176, rotation: 0, x: 68 + index * 204, y: 56 };
        }
        return { width: 160, height: 160, rotation: 0, x: 48 + (index - 2) * 148, y: 292 };
      case 6: {
        const col = index % 3;
        const row = Math.floor(index / 3);
        return {
          width: 140,
          height: 140,
          rotation: 0,
          x: 38 + col * 158,
          y: 86 + row * 168,
        };
      }
      default: {
        const cols = count <= 8 ? 3 : 4;
        const rows = Math.ceil(count / cols);
        const cellW = Math.floor((canvasWidth - 72) / cols);
        const cellH = Math.floor((canvasHeight - 72) / rows);
        const col = index % cols;
        const row = Math.floor(index / cols);
        const size = Math.min(cellW, cellH) - 10;
        return {
          width: size,
          height: size,
          rotation: 0,
          x: 36 + col * cellW + Math.floor((cellW - size) / 2),
          y: 36 + row * cellH + Math.floor((cellH - size) / 2),
        };
      }
    }
  };

  const metadata: CombinationStickerMetadata = {
    version: 1,
    canvasWidth,
    canvasHeight,
    stickerLayouts: items.map((item, index) => ({
      layoutInfo: toLayoutInfo(index),
      stickerInfo: {
        stickerId: Number(item.stickerId),
        productId: Number(item.packageId),
        stickerHash: "",
        stickerOptions: "",
        stickerVersion: 1,
      },
    })),
  };

  return {
    metadata,
    stickers: items.map((item) => ({
      packageId: item.packageId,
      stickerId: item.stickerId,
      version: 1,
    })),
  };
}

export async function canCreateCombinationSticker(
  accountId: string,
  packageIds: string[],
): Promise<{ canCreate: boolean; usablePackageIds: string[] }> {
  const client = requireClient(accountId);
  const shop = (
    client.base as unknown as {
      shop: {
        canCreateCombinationSticker: (input: {
          request: { packageIds: string[] };
        }) => Promise<{ canCreate: boolean; usablePackageIds: string[] }>;
      };
    }
  ).shop;
  return await shop.canCreateCombinationSticker({
    request: {
      packageIds,
    },
  });
}

export async function isStickerAvailableForCombinationSticker(
  accountId: string,
  packageId: string,
): Promise<{ availableForCombinationSticker: boolean }> {
  const client = requireClient(accountId);
  const shop = (
    client.base as unknown as {
      shop: {
        isStickerAvailableForCombinationSticker: (input: {
          request: { packageId: string };
        }) => Promise<{ availableForCombinationSticker: boolean }>;
      };
    }
  ).shop;
  return await shop.isStickerAvailableForCombinationSticker({
    request: {
      packageId,
    },
  });
}

export async function createCombinationSticker(
  accountId: string,
  items: CombinationStickerInput[],
  opts?: { idOfPreviousVersionOfCombinationSticker?: string },
): Promise<{ id: string }> {
  if (items.length === 0) {
    throw new Error("at least one sticker is required");
  }
  return await runSendRpc(accountId, async () => {
    return await createCombinationStickerCore(accountId, items, opts);
  });
}

async function createCombinationStickerCore(
  accountId: string,
  items: CombinationStickerInput[],
  opts?: { idOfPreviousVersionOfCombinationSticker?: string },
): Promise<{ id: string }> {
  const client = requireClient(accountId);
  const payload = buildCombinationStickerLayouts(items);
  const shop = (
    client.base as unknown as {
      shop: {
        createCombinationSticker: (input: {
          request: typeof payload & { idOfPreviousVersionOfCombinationSticker: string };
        }) => Promise<{ id: string | number | null | undefined }>;
      };
    }
  ).shop;
  const result = await shop.createCombinationSticker({
    request: {
      ...payload,
      idOfPreviousVersionOfCombinationSticker: opts?.idOfPreviousVersionOfCombinationSticker ?? "",
    },
  });
  return { id: String(result?.id ?? "") };
}

async function sendStickerMessage(
  accountId: string,
  chatMid: string,
  build: (
    client: ReturnType<typeof requireClient>,
    myMid: string,
  ) => Promise<{
    contentMetadata: Record<string, string>;
  }>,
): Promise<Message | null> {
  const client = requireClient(accountId);
  const e2eeKey = e2eeChatCacheKey(accountId, chatMid);
  const myMid = await resolveMyMid(client, accountId);
  const built = await build(client, myMid);

  const sendPlain = async () =>
    client.base.talk.sendMessage({
      to: chatMid,
      contentType: "STICKER",
      contentMetadata: built.contentMetadata,
      e2ee: false,
    });

  let sent: unknown;
  if (noE2eePeers.has(e2eeKey)) {
    sent = await sendPlain();
  } else {
    try {
      await ensureE2EEIdentityCached(client, accountId);
      const envelope = await encryptLetterSealingMessage(client, {
        to: chatMid,
        from: myMid,
        contentType: 7, // STICKER
        payload: {},
      });
      sent = await client.base.talk.sendMessage({
        to: chatMid,
        contentType: "STICKER",
        contentMetadata: { ...built.contentMetadata, ...envelope.contentMetadata },
        chunks: envelope.chunks,
        e2ee: true,
      });
    } catch (err) {
      // 平文フォールバックはサーバー指示か1:1非対応時のみ（canRetryPlainSend）。
      // それ以外は暗号化ポリシーを破るため投げ直す。
      if (!canRetryPlainSend(chatMid, err)) throw err;
      const errMsg = err instanceof Error ? err.message : String(err);
      markNoE2eePeer(accountId, chatMid, err);
      log.warn({ accountId, chatMid, errMsg }, "e2ee sticker send failed, trying plain");
      sent = await sendPlain();
    }
  }

  invalidateMessageBoxesCache(accountId);
  invalidateBoxCursorCache(accountId, chatMid);
  if (sent && typeof sent === "object") {
    const raw = sent as Record<string, unknown>;
    const meta = (raw.contentMetadata ?? {}) as Record<string, string>;
    raw.contentMetadata = { ...built.contentMetadata, ...meta };
    raw.contentType = raw.contentType ?? "STICKER";
  }
  const remembered = await rememberSentRaw(accountId, chatMid, myMid, sent);
  return remembered;
}

export async function sendCombinationSticker(
  accountId: string,
  chatMid: string,
  items: CombinationStickerInput[],
  opts?: { idOfPreviousVersionOfCombinationSticker?: string },
): Promise<Message | null> {
  await assertChatUnlocked(accountId, chatMid);
  if (chatMid.startsWith("u")) {
    const blocked = await getBlockedContactIdsForSend(accountId, {
      timeoutMs: SEND_BLOCKED_CHECK_TIMEOUT_MS,
    });
    if (blocked.includes(chatMid)) {
      log.info({ accountId, chatMid }, "sendCombinationSticker blocked: user is blocked");
      return null;
    }
  }
  if (!items.length) {
    throw new Error("at least one sticker is required");
  }
  return runSendRpc(accountId, async () => {
    const created = await createCombinationStickerCore(accountId, items, opts);
    const remembered = await sendStickerMessage(accountId, chatMid, async () => ({
      contentMetadata: { CSSTKID: created.id },
    }));
    const sentMeta = (remembered?.contentMetadata ?? null) as Record<string, unknown> | null;
    log.info(
      {
        accountId,
        chatMid,
        combinationStickerId: created.id,
        count: items.length,
        sentMetaKeys: sentMeta ? Object.keys(sentMeta) : null,
        sentMetaHasCsstk: typeof sentMeta?.CSSTKID === "string" && sentMeta.CSSTKID.length > 0,
      },
      "combination sticker sent",
    );
    return remembered;
  });
}

/** LINE 絵文字 (sticon) 送信 */
export async function sendLineEmoji(
  accountId: string,
  chatMid: string,
  opts: { packageId: string; sticonId: string },
): Promise<void> {
  await assertChatUnlocked(accountId, chatMid);
  if (chatMid.startsWith("u")) {
    const blocked = await getBlockedContactIdsForSend(accountId, {
      timeoutMs: SEND_BLOCKED_CHECK_TIMEOUT_MS,
    });
    if (blocked.includes(chatMid)) {
      log.info({ accountId, chatMid }, "sendLineEmoji blocked: user is blocked");
      return;
    }
  }
  return runSendRpc(accountId, async () => {
    const client = requireClient(accountId);
    const myMid = await resolveMyMid(client, accountId);
    const text = "\uFFFC";
    const replace = JSON.stringify({
      sticon: {
        resources: [
          {
            S: 0,
            E: 1,
            productId: opts.packageId,
            sticonId: opts.sticonId,
            version: 1,
            resourceType: "STATIC",
          },
        ],
      },
    });
    const contentMetadata: Record<string, string> = {
      REPLACE: replace,
      STICON_OWNERSHIP: JSON.stringify([opts.packageId]),
    };

    try {
      await ensureE2EEIdentityCached(client, accountId);
      const envelope = await encryptLetterSealingMessage(client, {
        to: chatMid,
        from: myMid,
        contentType: LETTER_SEALING_CONTENT_TYPE.TEXT,
        payload: { text },
      });
      await client.base.talk.sendMessage({
        to: chatMid,
        contentType: "NONE",
        text,
        contentMetadata: { ...contentMetadata, ...envelope.contentMetadata },
        chunks: envelope.chunks,
        e2ee: true,
      });
    } catch (err) {
      if (!canRetryPlainSend(chatMid, err)) throw err;
      const errMsg = err instanceof Error ? err.message : String(err);
      markNoE2eePeer(accountId, chatMid, err);
      log.warn({ accountId, chatMid, errMsg }, "e2ee emoji send failed, trying plain");
      await client.base.talk.sendMessage({
        to: chatMid,
        text,
        contentMetadata,
        e2ee: false,
      });
    }
    log.info(
      { accountId, chatMid, packageId: opts.packageId, sticonId: opts.sticonId },
      "line emoji sent",
    );
  });
}

/** メッセージ送信取り消し */
export async function unsendMessage(accountId: string, messageId: string): Promise<void> {
  // 送信と同じキューで直列化（送信中と同時に H2 セッションを使うと取り消しが落ちることがある）
  return runSendRpc(accountId, async () => {
    const found = await findStoredMessageById(accountId, messageId);
    if (!found) {
      throw new Error("MESSAGE_NOT_DESTRUCTIBLE: message timestamp unavailable");
    }
    const chatMid = found.chatMid;
    if (chatMid) await assertChatUnlocked(accountId, chatMid);
    if (found) {
      const stored = found.message;
      if (!stored.isMyMessage) {
        throw new Error("MESSAGE_NOT_OWNED: cannot unsend another user's message");
      }
      if (
        stored.revokedSnapshot ||
        stored.messageState?.startsWith("revoked") ||
        stored.contentType === "UNSENT" ||
        stored.contentType === "UNSEND"
      ) {
        throw new Error("MESSAGE_ALREADY_REVOKED: this message was already unsent once");
      }
      const premium = await fetchPremiumStatus(accountId);
      if (!canUnsendMessage(stored.createdTime, premium.active)) {
        throw new Error("MESSAGE_NOT_DESTRUCTIBLE: message too old");
      }
    }
    const client = requireClient(accountId);
    await client.base.talk.unsendMessage({
      seq: await client.base.getReqseq(),
      messageId,
    });
    if (chatMid) {
      await markMessageRevoked(accountId, chatMid, messageId);
    }
    log.info({ accountId, messageId }, "message unsent");
  });
}

/** メッセージ編集（Desktop: editMessage） */
export async function editMessage(
  accountId: string,
  chatMid: string,
  messageId: string,
  text: string,
): Promise<{ message: Message }> {
  await assertChatUnlocked(accountId, chatMid);
  return runSendRpc(accountId, async () => {
    const client = requireClient(accountId);
    const myMid = await resolveMyMid(client, accountId);
    let res: { message: unknown };
    try {
      res = await client.base.talk.editMessage({
        from: myMid,
        to: chatMid,
        messageId,
        text,
      });
    } catch (err: unknown) {
      const errStr = String(err);
      if (errStr.includes("NOT_PREMIUM") || errStr.includes("non-LYP subscriber")) {
        throw new Error(
          "メッセージ編集はLYPプレミアム会員限定の機能です（LINE仕様により副端末からの編集はLYP会員のみ許可されています）",
        );
      }
      if (errStr.includes("TOO_OLD") || errStr.includes("too old")) {
        throw new Error("メッセージの編集可能時間を過ぎています");
      }
      throw err;
    }
    const mapped = mapDecodedRawToMessage(res.message as unknown as Record<string, unknown>, myMid);
    await upsertMessages(accountId, chatMid, [
      { ...mapped, chatMid, savedAt: new Date().toISOString() },
    ]);
    try {
      logMessageAsync(accountId, chatMid, mapped);
    } catch (err) {
      log.debug({ err }, "logMessageAsync failed during editMessage");
    }
    log.info({ accountId, chatMid, messageId }, "message edited");
    return { message: mapped };
  });
}

/** 編集通知（Desktop: getMessageEditNotice） */
export async function getMessageEditNotice(
  accountId: string,
  chatMid: string,
): Promise<{ count: number; updatedTime: string }> {
  const client = requireClient(accountId);
  const res = await client.base.talk.getMessageEditNotice(chatMid);
  log.info({ accountId, chatMid, res }, "message edit notice");

  // Unix timestamp (ミリ秒想定) を ISO 文字列に変換
  const updatedTime =
    typeof res.updatedTime === "number"
      ? new Date(res.updatedTime).toISOString()
      : String(res.updatedTime);

  return {
    count: res.count,
    updatedTime,
  };
}

/** react RPC は稀に 8s を超えるため専用タイムアウト（通常 15s） */
const REACT_RPC_TIMEOUT_MS = Number(process.env.VYLINE_REACT_RPC_TIMEOUT_MS ?? 15_000);

/** メッセージリアクション — Desktop: TalkService_react */
export async function reactToMessage(
  accountId: string,
  messageId: string,
  reaction: "NICE" | "LOVE" | "FUN" | "AMAZING" | "SAD" | "OMG" | "UNDO",
): Promise<void> {
  const found = await findStoredMessageById(accountId, messageId);
  if (found) await assertChatUnlocked(accountId, found.chatMid);
  const client = requireClient(accountId);
  // react RPC は稀に 8s 超えるため send キュー + 専用タイムアウトで待つ
  await runSendRpc(
    accountId,
    () =>
      withTimeout(
        client.base.talk.react({
          id: BigInt(messageId),
          reaction,
        }),
        REACT_RPC_TIMEOUT_MS,
        "talk.react",
      ),
    { timeoutMs: REACT_RPC_TIMEOUT_MS + 5_000 },
  );
  log.info({ accountId, messageId, reaction }, "reacted");
}
