/**
 * service/lineService.ts
 *
 * Vyline protocol client を直接触る Service 層。
 * HTTP の概念を持たない純粋なビジネスロジック。
 * BFF (api/) はここを呼ぶだけ。
 *
 * 実装はドメインごとに lineService/ 以下のモジュールへ分割されている。
 * このファイルは公開インターフェースを変えない facade として全て re-export する。
 */

export { restoreRevokedMessage, getMessageHistory } from "../storage/chatStore.js";

import {
  CallNotAllowedError,
  callAllowlistHint,
  isAllowedCallTarget,
  isGroupCallTarget,
} from "../call/allowlist.js";
import {
  findIncomingCall,
  finishIncomingCall,
  IncomingCallUnavailableError,
} from "../call/incomingCallRegistry.js";

export { IncomingCallUnavailableError };
import { assertChatUnlocked, requireClient } from "./lineService/runtime.js";

export { CallNotAllowedError, callAllowlistHint };

import { loadLockedChats, setChatLocked } from "../storage/chatLockStore.js";

export { loadLockedChats, setChatLocked };

export { ChatLockedError, NotLoggedInError } from "./lineService/runtime.js";
// 自フォーク互換: 旧 lineService.ts が公開していた assertChatUnlocked を維持する
export { assertChatUnlocked };
export {
  incomingWatermarkHead,
  incomingIdFromRawMessages,
  incomingWatermarkPageResult,
  incomingWatermarkCursorReachedTarget,
} from "./lineService/chatCache.js";
export {
  fetchProfile,
  fetchContactsBatch,
  loadVylineProfileCache,
  fetchChatMembersDetailed,
  getCommonGroupsForUser,
  fetchContactProfile,
  addFriendByMid,
  fetchChatMemberMids,
  updateMyProfile,
  updateMyProfileImage,
  updateMyProfileBackground,
  renameContact,
  deleteContactMid,
} from "./lineService/contacts.js";
export {
  markAsRead,
  rethrowReadReceiptFailure,
  readTargetsFromMessageBoxes,
  markAsReadBatch,
  markAllAsRead,
  fetchReadRanges,
  normalizeMessageReadRanges,
  peerReadUpToMessageId,
  memberReadWatermarks,
  attachGroupReadReceipts,
  getReadReceiptsForChat,
} from "./lineService/readReceipts.js";
export {
  boxMeta,
  reconcileChatUnreadWithLocalRead,
  fetchBootstrap,
  fetchChats,
} from "./lineService/chats.js";
export { fetchMessagesSince, fetchMessages } from "./lineService/messages.js";
export { pollTalkEvents, runAccountIndex } from "./lineService/sync.js";
export { subscribeTalkEventSeqs, talkEventBufferSeq } from "./lineService/sync.js";
export {
  sendMessage,
  sendMediaFile,
  sendMediaBatchFiles,
  sendSticker,
  canCreateCombinationSticker,
  isStickerAvailableForCombinationSticker,
  createCombinationSticker,
  sendCombinationSticker,
  sendLineEmoji,
  unsendMessage,
  editMessage,
  getMessageEditNotice,
  reactToMessage,
} from "./lineService/send.js";
export {
  updateChatName,
  updateGroupNotifications,
  updateGroupJoinTicket,
  updateChatPicture,
  leaveChat,
  getBlockedContactIds,
  verifyFriendBlockStatus,
  createGroupChat,
  inviteToGroupChat,
  blockContactMid,
  unblockContactMid,
  setNotificationsEnabled,
  getChatRoomAnnouncements,
  createChatRoomAnnouncement,
  removeChatRoomAnnouncement,
} from "./lineService/groups.js";
export { fetchMessageMedia } from "./lineService/media.js";
export {
  stopDirectCall,
  getDirectCallStatus,
  listDirectCalls,
  acquireCallRoute,
  acquireGroupCallRoute,
  getGroupCallStatus,
} from "./lineService/calls.js";

// ─── Call（自フォーク保全: グループ発信/参加 + 着信応答） ──────────────────
// 上流 calls.ts の startDirectCall は 1:1 専用で joinOnly/グループ・着信応答を
// 持たないため、自フォーク版を facade に置く。calls.ts へ移す場合はこの2関数と
// isBotMid/assertDirectCallAllowed をそのまま移し、ここを re-export に戻すこと。

async function isBotMid(accountId: string, mid: string): Promise<boolean> {
  try {
    const client = requireClient(accountId);
    const contact = await client.base.talk.getContact({ mid });
    const t = String((contact as { type?: string | number })?.type ?? "");
    const u = t.toUpperCase();
    return (
      u.includes("BOT") ||
      u === "8" ||
      u === "PROMOTION_BOT" ||
      Boolean((contact as { buddyDetail?: unknown })?.buddyDetail)
    );
  } catch {
    return false;
  }
}

function assertDirectCallAllowed(to: string): void {
  if (!isAllowedCallTarget(to)) {
    throw new CallNotAllowedError(callAllowlistHint());
  }
}

/** 通話開始（1:1 は DM のみ。グループは発信／既存ルームへの参加） */
export async function startDirectCall(
  accountId: string,
  to: string,
  callType: "AUDIO" | "VIDEO" = "AUDIO",
  joinOnly = false,
): Promise<import("../call/callManager.js").CallSessionSnapshot> {
  if (joinOnly && !isGroupCallTarget(to))
    throw new CallNotAllowedError("参加はグループ通話のみ対応しています");
  if (!isGroupCallTarget(to)) assertDirectCallAllowed(to);
  await assertChatUnlocked(accountId, to);
  if (to.startsWith("u") && (await isBotMid(accountId, to))) {
    throw new CallNotAllowedError("BOT / 公式アカウントには通話できません");
  }
  const client = requireClient(accountId);
  const { startManagedCall } = await import("../call/callManager.js");
  const { getVylineProfile } = await import("../vyline/profileBridge.js");
  try {
    return await startManagedCall({
      accountId,
      client,
      to,
      kind: callType,
      joinOnly,
      desktopProfile: getVylineProfile(),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("bot") || msg.includes("INVALID_MID")) {
      throw new CallNotAllowedError("BOT / 公式アカウントには通話できません");
    }
    throw err;
  }
}

/** Talk Operation で通知された 1:1 着信へ応答する。 */
export async function answerDirectCall(
  accountId: string,
  callMid: string,
): Promise<import("../call/callManager.js").CallSessionSnapshot> {
  const incoming = findIncomingCall(accountId, callMid);
  if (!incoming)
    throw new IncomingCallUnavailableError("着信が見つからないか、すでに終了しています");
  // 実機ログで CANCEL が届かず残存した着信への応答試行（77分後）が PLANET タイムアウトに
  // なった。stale な着信は即時エラーにして 10s の無駄なシグナリングをしない。
  if (Date.now() - incoming.receivedAt > 120_000) {
    finishIncomingCall(accountId, callMid);
    throw new IncomingCallUnavailableError("着信はすでに終了しています");
  }
  if (!incoming.route)
    throw new IncomingCallUnavailableError("この着信には応答用の通話ルートがありません");
  if (!incoming.communicationId)
    throw new IncomingCallUnavailableError("この着信には応答用の communicationId がありません");
  if (!incoming.callerMid.startsWith("u"))
    throw new IncomingCallUnavailableError("1:1 着信のみ応答できます");

  await assertChatUnlocked(accountId, incoming.chatMid);
  const client = requireClient(accountId);
  const { startManagedIncomingCall } = await import("../call/callManager.js");
  const { getVylineProfile } = await import("../vyline/profileBridge.js");
  const session = await startManagedIncomingCall({
    accountId,
    client,
    callerMid: incoming.callerMid,
    callId: incoming.communicationId,
    route: incoming.route,
    kind: incoming.callType === "video" ? "VIDEO" : "AUDIO",
    desktopProfile: getVylineProfile(),
  });
  // Keep the notification retryable until signaling has actually reached in-call.
  finishIncomingCall(accountId, callMid);
  return session;
}
export { fetchStickersCatalog } from "./lineService/stickers.js";

import { registerSessionServiceHooks } from "../line/clientManager.js";
import { vylineReleaseCache } from "../storage/vylineCache.js";
import { clearRegisteredAccountCaches } from "./lineService/cache.js";
import { warmLineCache } from "./lineService/chatCache.js";
import { detachFetchOps, processFetchedOperations } from "./lineService/sync.js";

/**
 * アカウント切替・ログアウト時に揮発キャッシュをまとめて解放する。
 * 各モジュールのキャッシュは cache.ts の registry に登録済みなので列挙不要
 * （新しいキャッシュの追加忘れによるリークを防ぐ）。永続ストレージの解放だけ個別に行う。
 */
async function clearAccountRuntimeCaches(accountId: string): Promise<void> {
  clearRegisteredAccountCaches(accountId);
  await vylineReleaseCache(accountId);
}

registerSessionServiceHooks({
  processOperations: processFetchedOperations,
  warmCache: warmLineCache,
  detachFetchOps,
  clearRuntimeCaches: clearAccountRuntimeCaches,
});
