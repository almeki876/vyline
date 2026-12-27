import { beforeEach, describe, expect, test } from "bun:test";
import { clearCallWsTickets, consumeCallWsTicket, issueCallWsTicket } from "./callWsTicket.js";

describe("callWsTicket", () => {
  beforeEach(() => {
    clearCallWsTickets();
  });

  test("issued ticket is consumed exactly once with matching binding", () => {
    const { ticket, expiresInSeconds } = issueCallWsTicket({
      accountId: "acc1",
      sessionId: "sess1",
      media: "audio",
    });
    expect(expiresInSeconds).toBe(60);
    expect(
      consumeCallWsTicket(ticket, { accountId: "acc1", sessionId: "sess1", media: "audio" }),
    ).toBe(true);
    // 単回使用: 2 回目は失敗する
    expect(
      consumeCallWsTicket(ticket, { accountId: "acc1", sessionId: "sess1", media: "audio" }),
    ).toBe(false);
  });

  test("ticket bound to another account / session / media is rejected and consumed", () => {
    const a = issueCallWsTicket({ accountId: "acc1", sessionId: "sess1", media: "video" });
    expect(
      consumeCallWsTicket(a.ticket, { accountId: "acc2", sessionId: "sess1", media: "video" }),
    ).toBe(false);

    const b = issueCallWsTicket({ accountId: "acc1", sessionId: "sess1", media: "video" });
    expect(
      consumeCallWsTicket(b.ticket, { accountId: "acc1", sessionId: "sess2", media: "video" }),
    ).toBe(false);

    const c = issueCallWsTicket({ accountId: "acc1", sessionId: "sess1", media: "video" });
    expect(
      consumeCallWsTicket(c.ticket, { accountId: "acc1", sessionId: "sess1", media: "audio" }),
    ).toBe(false);
  });

  test("ticket store is bounded under issuance flooding", () => {
    const issued = Array.from({ length: 300 }, (_, i) =>
      issueCallWsTicket({ accountId: "acc1", sessionId: `sess-${i}`, media: "audio" }),
    );
    // 上限を超えた分は古いものから失効し、メモリが無制限に増えない。
    expect(
      consumeCallWsTicket(issued[0]!.ticket, {
        accountId: "acc1",
        sessionId: "sess-0",
        media: "audio",
      }),
    ).toBe(false);
    expect(
      consumeCallWsTicket(issued[299]!.ticket, {
        accountId: "acc1",
        sessionId: "sess-299",
        media: "audio",
      }),
    ).toBe(true);
  });

  test("unknown ticket is rejected", () => {
    expect(
      consumeCallWsTicket("no-such-ticket", {
        accountId: "acc1",
        sessionId: "sess1",
        media: "audio",
      }),
    ).toBe(false);
  });
});
