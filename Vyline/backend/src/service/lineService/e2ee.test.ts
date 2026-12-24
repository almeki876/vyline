/**
 * lineService/e2ee.test.ts — decryptE2EEMessageSafe の回帰テスト。
 *
 * 自分が送ったグループ履歴の復号で、共有ストレージの `e2eeKeys:<mid>` を
 * 復号中に一時書き換えないことを固定する。従来の swap は同時復号で競合し、
 * restore が他方の中間値を上書きする問題があった。プロトコルスタックが
 * envelope の senderKeyId で自己鍵をピン留めするようになったため不要。
 *
 * 実際の Curve25519 鍵・AES-256-GCM で encrypt → decrypt の往復を検証する
 * (ネットワークは使わず、talk/storage はスタブ)。
 */

import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { letterSealingAAD, letterSealingSharedSecret } from "@vyline/protocol";
import {
  canRetryPlainSend,
  decryptE2EEMessageSafe,
  e2eeChatCacheKey,
  isGroupKeyRecreateError,
  isMissingGroupKeyError,
  isRetryPlainError,
  isSenderKeyError,
  markNoE2eePeer,
  noE2eePeers,
} from "./e2ee.js";

const MY_MID = "u-self00000000000000000000000000000";

// テスト用に生成した Curve25519 鍵ペア (テストベクタ。秘密情報ではない)
const KEY7 = {
  keyId: 7,
  privKey: "35RFIMrxl4hABha0D+invyX2OYhy231w50nuPe9zLZI=",
  pubKey: "k68xwWimMqMvClOAkk6nbxISWtojGIpzyT71BLZvmzE=",
};
const KEY8 = {
  keyId: 8,
  privKey: "u35CKg5N/46aojCd3scfwwJs6Xcte79YzIqrEwnF9CM=",
  pubKey: "bfSDhyWzaq+AvkCpySj23FCbLKl/4CljdJr4BB68K3E=",
};
const KEY11 = {
  keyId: 11,
  privKey: "HlJm1Q+trl6HEx7RY82jofDeHxftEZN+mscuS/hkF5Y=",
  pubKey: "ZnyCsxqMxoqgCcADRo40EKERq8rSvM6c2rPez+y4amg=",
};
const GROUP_PRIV_55 = "JdnznOIgN6tTLayw4h3kwIaMyhMEGCb+r+qTq9wyL3I=";
const GROUP_KEY_ID = 55;

type SelfKey = typeof KEY7;

function sha256Concat(...parts: (string | Buffer)[]): Buffer {
  const hash = createHash("sha256");
  for (const p of parts) hash.update(typeof p === "string" ? Buffer.from(p) : p);
  return hash.digest();
}

function int4(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32BE(v, 0);
  return b;
}

/** letterSealing.ts と同じ手順でグループ向け chunks を組み立てる (specVersion=2, text) */
function encryptGroupText(chatMid: string, senderKey: SelfKey, text: string): Buffer[] {
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const shared = letterSealingSharedSecret(
    Buffer.from(GROUP_PRIV_55, "base64"),
    Buffer.from(senderKey.pubKey, "base64"),
  );
  const gcmKey = sha256Concat(Buffer.from(shared), salt, "Key");
  const aad = letterSealingAAD(chatMid, MY_MID, senderKey.keyId, GROUP_KEY_ID, 2, 0);
  const cipher = createCipheriv("aes-256-gcm", gcmKey, nonce);
  cipher.setAAD(aad);
  const enc = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify({ text }))),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return [salt, enc, nonce, int4(senderKey.keyId), int4(GROUP_KEY_ID)];
}

function makeClient() {
  const store = new Map<string, string>();
  const writes: string[] = [];
  const client = {
    base: {
      profile: { mid: MY_MID },
      storage: {
        get: (k: string) => Promise.resolve(store.get(k) ?? null),
        set: (k: string, v: string) => {
          writes.push(k);
          store.set(k, v);
          return Promise.resolve();
        },
        delete: (k: string) => {
          writes.push(`del:${k}`);
          store.delete(k);
          return Promise.resolve();
        },
      },
      talk: {
        getLastE2EEGroupSharedKey: () => Promise.resolve({ groupKeyId: GROUP_KEY_ID }),
        getE2EEPublicKeys: () => Promise.resolve([]),
      },
      e2ee: {
        decryptE2EEMessage: () =>
          Promise.reject(new Error("protocol fallback must not run in this test")),
      },
      log: () => {},
    },
  };
  return { client: client as never, store, writes };
}

function seedGroupSelfKeys(store: Map<string, string>, chatMid: string, keys: SelfKey[]): void {
  // e2eeKeys:<mid> にはローテ後の最新鍵が載っている状態
  store.set(`e2eeKeys:${MY_MID}`, JSON.stringify(KEY11));
  for (const k of [...keys, KEY11]) {
    store.set(`e2eeKeys:${k.keyId}`, JSON.stringify(k));
  }
  store.set(
    `e2eeGroupKeys:${chatMid}:${GROUP_KEY_ID}`,
    JSON.stringify({ privKey: GROUP_PRIV_55, keyId: GROUP_KEY_ID }),
  );
}

describe("decryptE2EEMessageSafe — group self history", () => {
  test("rotated-key message decrypts without rewriting e2eeKeys:<mid>", async () => {
    const { client, store, writes } = makeClient();
    const chatMid = "ce2eetestselfhistory0000000000001";
    seedGroupSelfKeys(store, chatMid, [KEY7]);
    const msg = {
      id: "m1",
      from: MY_MID,
      to: chatMid,
      contentType: "NONE",
      contentMetadata: {},
      chunks: encryptGroupText(chatMid, KEY7, "rotated hello"),
    };
    const out = await decryptE2EEMessageSafe(client, "acct1", chatMid, msg);
    expect(out.text).toBe("rotated hello");
    // 復号中に mid 鍵を書き換えない (swap 廃止の回帰ピン)
    expect(writes.filter((k) => k.includes(`e2eeKeys:${MY_MID}`))).toEqual([]);
    expect(store.get(`e2eeKeys:${MY_MID}`)).toBe(JSON.stringify(KEY11));
  });

  test("concurrent decrypts of messages under different rotated keyIds both succeed", async () => {
    const { client, store, writes } = makeClient();
    const chatMid = "ce2eetestselfhistory0000000000002";
    seedGroupSelfKeys(store, chatMid, [KEY7, KEY8]);
    const msgA = {
      id: "mA",
      from: MY_MID,
      to: chatMid,
      contentType: "NONE",
      contentMetadata: {},
      chunks: encryptGroupText(chatMid, KEY7, "first"),
    };
    const msgB = {
      id: "mB",
      from: MY_MID,
      to: chatMid,
      contentType: "NONE",
      contentMetadata: {},
      chunks: encryptGroupText(chatMid, KEY8, "second"),
    };
    const [a, b] = await Promise.all([
      decryptE2EEMessageSafe(client, "acct1", chatMid, msgA),
      decryptE2EEMessageSafe(client, "acct1", chatMid, msgB),
    ]);
    expect(a.text).toBe("first");
    expect(b.text).toBe("second");
    expect(writes.filter((k) => k.includes(`e2eeKeys:${MY_MID}`))).toEqual([]);
    expect(store.get(`e2eeKeys:${MY_MID}`)).toBe(JSON.stringify(KEY11));
  });

  test("message without chunks passes through untouched", async () => {
    const { client } = makeClient();
    const msg = {
      id: "m0",
      from: "u-other",
      to: "ce2eetest000000000000000000000003",
      text: "plain",
    };
    const out = await decryptE2EEMessageSafe(
      client,
      "acct1",
      "ce2eetest000000000000000000000003",
      msg,
    );
    expect(out).toBe(msg);
  });
});

/**
 * 平文フォールバック制限（自フォーク tqmane 由来）の再適用ピン。
 * 平文が許されるのはサーバー指示（E2EE_RETRY_PLAIN / member settings off）か
 * 1:1 の相手非対応（Not support E2EE）のみ。それ以外はグループ・1:1 とも不可。
 * LINE が復旧コードを数値（data.code）で返しても同じ判定になること。
 */
describe("canRetryPlainSend — plain fallback gate", () => {
  const DM = "u0123456789abcdef0123456789abcdef";
  const GROUP = "c0123456789abcdef0123456789abcdef";
  const ROOM = "r0123456789abcdef0123456789abcdef";

  const errWithCode = (message: string, code: number | string, reason?: string) =>
    Object.assign(new Error(message), { data: { code, ...(reason ? { reason } : {}) } });

  test("server instruction allows plain in DM and group (string code)", () => {
    const err = errWithCode("send failed", "E2EE_RETRY_PLAIN");
    expect(canRetryPlainSend(DM, err)).toBe(true);
    expect(canRetryPlainSend(GROUP, err)).toBe(true);
    expect(canRetryPlainSend(ROOM, err)).toBe(true);
    expect(isRetryPlainError(new Error("member settings off"))).toBe(true);
    expect(canRetryPlainSend(GROUP, new Error("member settings off"))).toBe(true);
  });

  test("numeric code 98 is E2EE_RETRY_PLAIN", () => {
    const err = errWithCode("InternalError", 98);
    expect(isRetryPlainError(err)).toBe(true);
    expect(canRetryPlainSend(GROUP, err)).toBe(true);
    expect(canRetryPlainSend(DM, err)).toBe(true);
  });

  test("Not support E2EE allows plain only for 1:1, never for group/room", () => {
    const err = new Error("Not support E2EE");
    expect(canRetryPlainSend(DM, err)).toBe(true);
    expect(canRetryPlainSend(GROUP, err)).toBe(false);
    expect(canRetryPlainSend(ROOM, err)).toBe(false);
  });

  test("other E2EE / transport errors never allow plain", () => {
    for (const err of [
      new Error("E2EE encrypt failed"),
      new Error("BAD_DECRYPT"),
      new Error("NoE2EEKey"),
      new Error("request timeout"),
      new Error("invalid sender key"),
      errWithCode("InternalError", 83), // E2EE_UPDATE_SENDER_KEY: rotate, not plain
      errWithCode("InternalError", 99), // E2EE_RECREATE_GROUP_KEY: recreate, not plain
      errWithCode("InternalError", 5), // NOT_FOUND alone
      errWithCode("InternalError", 12345), // unknown numeric code
      "Not support E2EE (string, not Error) still counts for DM only",
    ]) {
      expect(canRetryPlainSend(GROUP, err)).toBe(false);
    }
    // 文字列エラーでも判定は同じ（protocolErrorText が String 化する）
    expect(canRetryPlainSend(DM, "request timeout")).toBe(false);
    expect(canRetryPlainSend(DM, new Error("E2EE encrypt failed"))).toBe(false);
    expect(canRetryPlainSend(DM, errWithCode("InternalError", 83))).toBe(false);
  });

  test("numeric recovery codes map to their predicates", () => {
    expect(isSenderKeyError(errWithCode("InternalError", 83))).toBe(true);
    expect(isGroupKeyRecreateError(errWithCode("InternalError", 99))).toBe(true);
    // 5 = NOT_FOUND は group key 文脈があるときだけ missing group key
    expect(isMissingGroupKeyError(errWithCode("no group key", 5))).toBe(true);
    expect(isMissingGroupKeyError(errWithCode("InternalError", 5, "groupSharedKey"))).toBe(true);
    expect(isMissingGroupKeyError(errWithCode("InternalError", 5))).toBe(false);
    // 文字列コードの従来判定も維持
    expect(isSenderKeyError(errWithCode("x", "E2EE_UPDATE_SENDER_KEY"))).toBe(true);
    expect(isGroupKeyRecreateError(errWithCode("x", "E2EE_RECREATE_GROUP_KEY"))).toBe(true);
  });

  test("markNoE2eePeer only pins plain where canRetryPlainSend allows (plus NoE2EEKey)", () => {
    const cases: Array<[string, unknown, boolean]> = [
      // [chatMid, error, pinned]
      ["u-mark00000000000000000000000001", new Error("Not support E2EE"), true],
      ["c-mark00000000000000000000000002", new Error("Not support E2EE"), false],
      ["c-mark00000000000000000000000003", errWithCode("InternalError", 98), true],
      ["c-mark00000000000000000000000004", new Error("NoE2EEKey"), true],
      ["c-mark00000000000000000000000005", new Error("E2EE encrypt failed"), false],
      ["u-mark00000000000000000000000006", new Error("request timeout"), false],
    ];
    for (const [chatMid, err, pinned] of cases) {
      markNoE2eePeer("acct-plain-gate", chatMid, err);
      expect(noE2eePeers.has(e2eeChatCacheKey("acct-plain-gate", chatMid))).toBe(pinned);
    }
  });
});
