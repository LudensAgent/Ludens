/**
 * One-time, short-lived SSE tickets.
 *
 * The console token never appears in a URL. A bearer-authenticated request
 * exchanges it for a ticket bound to the selected Session keys; the ticket is
 * redeemed once when the stream is opened.
 */

import { randomBytes } from "node:crypto";

export interface StreamTicket {
  readonly ticket: string;
  readonly sessions: readonly string[];
  readonly expiresAt: number;
}

export interface StreamTicketStore {
  issue(sessions: readonly string[]): StreamTicket;
  redeem(ticket: string): readonly string[] | null;
  size(): number;
}

export interface StreamTicketStoreOptions {
  readonly ttlMs?: number;
  readonly maxTickets?: number;
  readonly clock?: () => number;
  readonly generateId?: () => string;
}

export function createStreamTicketStore(
  options: StreamTicketStoreOptions = {}
): StreamTicketStore {
  const ttlMs = options.ttlMs ?? 30_000;
  const maxTickets = options.maxTickets ?? 1_000;
  const clock = options.clock ?? Date.now;
  const generateId = options.generateId ?? (() => randomBytes(24).toString("hex"));
  const tickets = new Map<
    string,
    { readonly sessions: readonly string[]; readonly expiresAt: number }
  >();

  const prune = (now: number): void => {
    for (const [ticket, entry] of tickets) {
      if (entry.expiresAt <= now) {
        tickets.delete(ticket);
      }
    }
    while (tickets.size >= maxTickets) {
      const oldest = tickets.keys().next();
      if (oldest.done === true) {
        return;
      }
      tickets.delete(oldest.value);
    }
  };

  return {
    issue(sessions) {
      const now = clock();
      prune(now);
      const ticket = generateId();
      const expiresAt = now + ttlMs;
      tickets.set(ticket, { sessions: [...sessions], expiresAt });
      return { ticket, sessions: [...sessions], expiresAt };
    },
    redeem(ticket) {
      const now = clock();
      prune(now);
      const entry = tickets.get(ticket);
      if (entry === undefined) {
        return null;
      }
      tickets.delete(ticket);
      return entry.expiresAt <= now ? null : entry.sessions;
    },
    size() {
      return tickets.size;
    },
  };
}
