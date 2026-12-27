/**
 * 通話 WebSocket 用のワンタイムチケット。
 *
 * ブラウザの WebSocket は Authorization ヘッダーを付けられないため、
 * サブデバイス（LAN / リモート）からの通話 WS 接続では、認証済み API で
 * 短命・単回使用のチケットを発行し、WS のクエリで渡す。
 * チケットは accountId / sessionId / media に束縛され、60 秒で失効する。
 * 長期セッショントークン自体は URL に載せない。
 */

export type CallWsMedia = "audio" | "video";

interface TicketRecord {
  accountId: string;
  sessionId: string;
  media: CallWsMedia;
  expiresAt: number;
}

const TICKET_TTL_MS = 60_000;
// 発行 flooding でメモリが無制限に増えないよう保持上限を置く (古い順に失効)。
const MAX_TICKETS = 256;
const tickets = new Map<string, TicketRecord>();

function pruneExpired(now: number): void {
  for (const [ticket, record] of tickets) {
    if (record.expiresAt <= now) tickets.delete(ticket);
  }
}

export function issueCallWsTicket(input: {
  accountId: string;
  sessionId: string;
  media: CallWsMedia;
}): { ticket: string; expiresInSeconds: number } {
  const now = Date.now();
  pruneExpired(now);
  while (tickets.size >= MAX_TICKETS) {
    const oldest = tickets.keys().next().value;
    if (oldest === undefined) break;
    tickets.delete(oldest);
  }
  const ticket = crypto.randomUUID();
  tickets.set(ticket, {
    accountId: input.accountId,
    sessionId: input.sessionId,
    media: input.media,
    expiresAt: now + TICKET_TTL_MS,
  });
  return { ticket, expiresInSeconds: TICKET_TTL_MS / 1000 };
}

/** チケットを検証し、成功したら消費する（単回使用）。 */
export function consumeCallWsTicket(
  ticket: string,
  expected: { accountId: string; sessionId: string; media: CallWsMedia },
): boolean {
  const record = tickets.get(ticket);
  if (!record) return false;
  tickets.delete(ticket);
  if (record.expiresAt <= Date.now()) return false;
  return (
    record.accountId === expected.accountId &&
    record.sessionId === expected.sessionId &&
    record.media === expected.media
  );
}

/** テスト用: 全チケットを破棄する。 */
export function clearCallWsTickets(): void {
  tickets.clear();
}
