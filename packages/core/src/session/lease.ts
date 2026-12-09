import { randomUUID } from "node:crypto";

import {
  isNonEmptyString,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import type { SessionId } from "@ludensagent/core/session/types.ts";

/**
 * Runtime ownership lease for one Session. It is not a second Session state
 * machine: SessionManager remains the authority for Turns, Runs, and
 * transcripts. A lease only answers which Runtime instance may perform
 * lifecycle operations for a Session.
 */
export interface SessionLease {
  sessionId: SessionId;
  ownerId: string;
  /** Monotonic per Session; a newer acquisition always has a higher token. */
  fencingToken: number;
  acquiredAt: number;
  expiresAt: number;
}

export interface AcquireSessionLeaseInput {
  sessionId: SessionId;
  ownerId: string;
  ttlMs: number;
}

export interface AcquireSessionLeaseResult {
  acquired: boolean;
  lease: SessionLease;
}

export interface RenewSessionLeaseInput {
  sessionId: SessionId;
  ownerId: string;
  fencingToken: number;
  ttlMs: number;
}

export interface RenewSessionLeaseResult {
  renewed: boolean;
  lease?: SessionLease;
  reason?: string;
}

export interface ReleaseSessionLeaseInput {
  sessionId: SessionId;
  ownerId: string;
  fencingToken: number;
}

export interface ReleaseSessionLeaseResult {
  released: boolean;
  reason?: string;
}

export type SessionLeaseErrorCode =
  | "lease_lost"
  | "lease_expired"
  | "lease_store_unavailable";

export class SessionLeaseError extends Error {
  readonly code: SessionLeaseErrorCode;

  constructor(
    code: SessionLeaseErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "SessionLeaseError";
    this.code = code;
  }
}

export interface SessionLeaseFenceInput {
  sessionId: SessionId;
  ownerId: string;
  fencingToken: number;
  ttlMs: number;
}

export interface SessionLeaseStore {
  /** Atomic acquire: at most one owner is valid at a time. */
  acquire(
    input: AcquireSessionLeaseInput
  ): Promise<AcquireSessionLeaseResult>;

  /**
   * Runs a Session write while holding the same per-Session ownership lock
   * used by acquire/renew/release. A takeover cannot interleave between the
   * token check and the write. The store also renews near expiry inside the
   * fence. `task` errors propagate unchanged; ownership failures throw
   * `SessionLeaseError`.
   *
   * A write that never settles holds the lock, so a takeover waits for it;
   * TTL cannot cancel an in-progress storage transaction. A wedged write is
   * therefore a stuck-runtime condition, not a takeover opportunity.
   *
   * Store implementations must throw `SessionLeaseError` with
   * `lease_store_unavailable` for their own I/O faults; task errors propagate
   * unchanged so SessionManager error codes are preserved.
   */
  withFence<T>(
    input: SessionLeaseFenceInput,
    task: () => Promise<T>
  ): Promise<T>;

  /** Renew only the matching owner and fencing token. */
  renew(
    input: RenewSessionLeaseInput
  ): Promise<RenewSessionLeaseResult>;

  /** Idempotent release; never releases another owner's lease. */
  release(
    input: ReleaseSessionLeaseInput
  ): Promise<ReleaseSessionLeaseResult>;

  /** Read-only inspection. */
  inspect(sessionId: SessionId): Promise<SessionLease | null>;

  /** Diagnostics/test cleanup. */
  clear?(): Promise<void>;
}

const DEFAULT_TTL_MS = 60_000;

function invalidLeaseInput(message: string): SessionError {
  return new SessionError("invalid_input", message);
}

function requireSessionId(value: unknown): SessionId {
  if (!isNonEmptyString(value)) {
    throw invalidLeaseInput(
      "lease sessionId must be a non-empty string"
    );
  }
  return value;
}

function requireOwnerId(value: unknown): string {
  if (!isNonEmptyString(value)) {
    throw invalidLeaseInput(
      "lease ownerId must be a non-empty string"
    );
  }
  return value;
}

function requireTtl(value: unknown): number {
  if (!isPositiveInteger(value)) {
    throw invalidLeaseInput(
      "lease ttlMs must be a positive integer"
    );
  }
  return value;
}

function requireToken(value: unknown): number {
  if (!isPositiveInteger(value)) {
    throw invalidLeaseInput(
      "lease fencingToken must be a positive integer"
    );
  }
  return value;
}

function cloneLease(lease: SessionLease): SessionLease {
  return { ...lease };
}

/**
 * Single-process lease store. Acquire/renew/release are serialized per
 * Session, so concurrent calls cannot both acquire. This is not a
 * multi-process mutex; cross-process deployment needs a shared atomic store.
 */
export function createInMemorySessionLeaseStore(options?: {
  clock?: () => number;
}): SessionLeaseStore {
  if (
    options !== undefined &&
    (!isRecord(options) ||
      (options.clock !== undefined &&
        typeof options.clock !== "function"))
  ) {
    throw invalidLeaseInput(
      "in-memory lease store options are invalid"
    );
  }
  const clock = options?.clock ?? Date.now;
  const leases = new Map<SessionId, SessionLease>();
  /** Highest token ever issued, retained after expiry/release. */
  const tokens = new Map<SessionId, number>();
  const locks = new Map<SessionId, Promise<unknown>>();

  const withLock = <T>(
    sessionId: SessionId,
    task: () => Promise<T>
  ): Promise<T> => {
    const previous = locks.get(sessionId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    locks.set(sessionId, tail);
    void tail.finally(() => {
      if (locks.get(sessionId) === tail) {
        locks.delete(sessionId);
      }
    });
    return run;
  };

  return {
    async acquire(input) {
      const sessionId = requireSessionId(input?.sessionId);
      const ownerId = requireOwnerId(input?.ownerId);
      const ttlMs = requireTtl(input?.ttlMs);
      return withLock(sessionId, async () => {
        const now = clock();
        const existing = leases.get(sessionId);
        if (
          existing !== undefined &&
          existing.ownerId !== ownerId &&
          now < existing.expiresAt
        ) {
          return { acquired: false, lease: cloneLease(existing) };
        }
        // Every acquisition rotates the fencing token, including a same-owner
        // re-acquire. That invalidates an older handle instead of letting two
        // instances that share an ownerId write concurrently.
        const fencingToken = (tokens.get(sessionId) ?? 0) + 1;
        tokens.set(sessionId, fencingToken);
        const lease: SessionLease = {
          sessionId,
          ownerId,
          fencingToken,
          acquiredAt: now,
          expiresAt: now + ttlMs,
        };
        leases.set(sessionId, lease);
        return { acquired: true, lease: cloneLease(lease) };
      });
    },

    async withFence(input, task) {
      const sessionId = requireSessionId(input?.sessionId);
      const ownerId = requireOwnerId(input?.ownerId);
      const fencingToken = requireToken(input?.fencingToken);
      const ttlMs = requireTtl(input?.ttlMs);
      if (typeof task !== "function") {
        throw invalidLeaseInput(
          "lease fence task must be a function"
        );
      }
      return withLock(sessionId, async () => {
        const existing = leases.get(sessionId);
        const now = clock();
        if (
          existing === undefined ||
          existing.ownerId !== ownerId ||
          existing.fencingToken !== fencingToken
        ) {
          throw new SessionLeaseError(
            "lease_lost",
            `session ${sessionId} lease is not owned by this runtime`
          );
        }
        if (now >= existing.expiresAt) {
          throw new SessionLeaseError(
            "lease_expired",
            `session ${sessionId} lease expired`
          );
        }
        if (existing.expiresAt - now < Math.floor(ttlMs / 2)) {
          leases.set(sessionId, {
            ...existing,
            expiresAt: now + ttlMs,
          });
        }
        return task();
      });
    },

    async renew(input) {
      const sessionId = requireSessionId(input?.sessionId);
      const ownerId = requireOwnerId(input?.ownerId);
      const fencingToken = requireToken(input?.fencingToken);
      const ttlMs = requireTtl(input?.ttlMs);
      return withLock(sessionId, async () => {
        const existing = leases.get(sessionId);
        if (existing === undefined) {
          return { renewed: false, reason: "lease does not exist" };
        }
        if (
          existing.ownerId !== ownerId ||
          existing.fencingToken !== fencingToken
        ) {
          return {
            renewed: false,
            reason: "lease is owned by another runtime",
          };
        }
        const now = clock();
        if (now >= existing.expiresAt) {
          return { renewed: false, reason: "lease expired" };
        }
        const lease: SessionLease = {
          ...existing,
          expiresAt: now + ttlMs,
        };
        leases.set(sessionId, lease);
        return { renewed: true, lease: cloneLease(lease) };
      });
    },

    async release(input) {
      const sessionId = requireSessionId(input?.sessionId);
      const ownerId = requireOwnerId(input?.ownerId);
      const fencingToken = requireToken(input?.fencingToken);
      return withLock(sessionId, async () => {
        const existing = leases.get(sessionId);
        if (existing === undefined) {
          return { released: true };
        }
        if (
          existing.ownerId !== ownerId ||
          existing.fencingToken !== fencingToken
        ) {
          return {
            released: false,
            reason: "lease is owned by another runtime",
          };
        }
        leases.delete(sessionId);
        return { released: true };
      });
    },

    async inspect(sessionId) {
      const id = requireSessionId(sessionId);
      return withLock(id, async () => {
        const lease = leases.get(id);
        return lease === undefined ? null : cloneLease(lease);
      });
    },

    async clear() {
      leases.clear();
      tokens.clear();
    },
  };
}

/**
 * Default owner id for a Runtime instance. The caller may supply a stable id
 * when it needs to recognize its own leases across restarts.
 */
export function createSessionLeaseOwnerId(): string {
  return `runtime_${randomUUID()}`;
}

export const DEFAULT_SESSION_LEASE_TTL_MS = DEFAULT_TTL_MS;
