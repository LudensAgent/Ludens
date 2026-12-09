import { randomUUID } from "node:crypto";

import {
  isNonEmptyString,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import {
  validateDelegationAdmissionPolicy,
  validateResearchBudget,
} from "@ludensagent/core/subagents/delegation.ts";
import {
  SubagentError,
  type AdmissionBlocker,
  type AcquireReadLeaseResult,
  type DelegationAdmissionPolicy,
  type DelegationLedger,
  type DelegationLedgerSnapshot,
  type DelegationReservation,
  type ReadLease,
  type SharedAdmissionSnapshot,
  type SharedAdmissionWindow,
  type StructuralChangeResult,
} from "@ludensagent/core/subagents/types.ts";

const DEFAULT_MAX_READ_LEASES = 1_024;
const MAX_HISTORY = 4_096;

export interface DelegationLedgerOptions {
  policy: DelegationAdmissionPolicy;
  clock?: () => number;
  generateReservationId?: () => string;
  /** Lifetime cap on retained admission history records. */
  maxHistory?: number;
}

interface HistoryEntry {
  taskId: string;
  reservationId: string;
  ownerSessionId: string;
  parentRunId: string;
  modelCalls: number;
  toolCalls: number;
  admittedAt: number;
  active: boolean;
}

function incrementKey(
  record: Record<string, number>,
  key: string
): void {
  const current = Object.hasOwn(record, key) ? record[key] : 0;
  Object.defineProperty(record, key, {
    value: current + 1,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function sameBudget(
  left: DelegationReservation["budget"],
  right: DelegationReservation["budget"]
): boolean {
  return (
    left.maxModelCalls === right.maxModelCalls &&
    left.maxToolCalls === right.maxToolCalls &&
    left.maxDurationMs === right.maxDurationMs &&
    left.maxInputTokensPerCall === right.maxInputTokensPerCall &&
    left.maxOutputTokensPerCall === right.maxOutputTokensPerCall &&
    left.maxTotalInputTokens === right.maxTotalInputTokens &&
    left.maxTotalOutputTokens === right.maxTotalOutputTokens &&
    left.maxResultBytes === right.maxResultBytes &&
    left.maxEvidenceItems === right.maxEvidenceItems
  );
}

function copyBudget(
  budget: DelegationReservation["budget"]
): DelegationReservation["budget"] {
  return { ...budget };
}

function copyReservation(
  reservation: DelegationReservation
): DelegationReservation {
  return { ...reservation, budget: copyBudget(reservation.budget) };
}

function admissionError(message: string): SubagentError {
  return new SubagentError("invalid_admission", message);
}

/**
 * Atomic single-process admission and shared window budgeting for research
 * tasks. It stores only reservations and counters; it never records prompts,
 * documents, or metric facts, and it does not depend on Hooks or Metrics.
 */
export function createDelegationLedger(
  options: DelegationLedgerOptions
): DelegationLedger {
  if (!isRecord(options)) {
    throw new SubagentError(
      "invalid_policy",
      "ledger options must be an object"
    );
  }
  const policy = validateDelegationAdmissionPolicy(options.policy);
  const clock = options.clock ?? (() => Date.now());
  if (typeof clock !== "function") {
    throw new SubagentError("invalid_policy", "clock must be a function");
  }
  if (
    options.generateReservationId !== undefined &&
    typeof options.generateReservationId !== "function"
  ) {
    throw new SubagentError(
      "invalid_policy",
      "generateReservationId must be a function"
    );
  }
  const generateReservationId =
    options.generateReservationId ?? (() => `dlg_${randomUUID()}`);
  const maxHistory =
    options.maxHistory === undefined ? MAX_HISTORY : options.maxHistory;
  if (!isPositiveInteger(maxHistory)) {
    throw new SubagentError(
      "invalid_policy",
      "maxHistory must be a positive integer"
    );
  }

  const active = new Map<string, DelegationReservation>();
  const history: HistoryEntry[] = [];

  const pruneHistory = (now: number): void => {
    const cutoff = now - policy.budgetWindowMs;
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const entry = history[index];
      if (!entry.active && entry.admittedAt < cutoff) {
        history.splice(index, 1);
      }
    }
  };

  const ownerWindowUsage = (
    ownerSessionId: string,
    parentRunId: string,
    now: number
  ): { modelCalls: number; toolCalls: number; starts: number } => {
    const cutoff = now - policy.budgetWindowMs;
    let modelCalls = 0;
    let toolCalls = 0;
    let starts = 0;
    // pruneHistory has already removed expired inactive records, so every
    // retained entry belongs to the window or is still active.
    for (const entry of history) {
      if (entry.parentRunId === parentRunId) {
        starts += 1;
      }
      if (entry.ownerSessionId !== ownerSessionId) {
        continue;
      }
      modelCalls += entry.modelCalls;
      toolCalls += entry.toolCalls;
    }
    return { modelCalls, toolCalls, starts };
  };

  const countByOwner = (): Record<string, number> => {
    const byOwner: Record<string, number> = {};
    for (const reservation of active.values()) {
      incrementKey(byOwner, reservation.ownerSessionId);
    }
    return byOwner;
  };

  return {
    admit(input) {
      if (!isRecord(input)) {
        throw admissionError("admission input must be an object");
      }
      if (!isNonEmptyString(input.taskId)) {
        throw admissionError("taskId must be a non-empty string");
      }
      if (!isNonEmptyString(input.ownerSessionId)) {
        throw admissionError("ownerSessionId must be a non-empty string");
      }
      if (!isNonEmptyString(input.parentRunId)) {
        throw admissionError("parentRunId must be a non-empty string");
      }
      if (!isNonEmptyString(input.fingerprint)) {
        throw admissionError("fingerprint must be a non-empty string");
      }
      const budget = validateResearchBudget(input.budget);
      const now = clock();
      pruneHistory(now);

      const existing = active.get(input.taskId);
      if (existing !== undefined) {
        if (
          existing.fingerprint === input.fingerprint &&
          existing.ownerSessionId === input.ownerSessionId &&
          existing.parentRunId === input.parentRunId &&
          sameBudget(existing.budget, budget)
        ) {
          return {
            kind: "admitted",
            reservation: copyReservation(existing),
            reused: true,
          };
        }
        return {
          kind: "conflict",
          reason: "the same taskId is already admitted with another fingerprint",
        };
      }
      if (history.length >= maxHistory) {
        return {
          kind: "rejected",
          code: "admission_busy",
          reason: "delegation ledger capacity reached",
        };
      }

      if (active.size >= policy.maxActiveGlobal) {
        return {
          kind: "rejected",
          code: "admission_busy",
          reason: "global active delegation limit reached",
        };
      }
      const ownerActive = [...active.values()].filter(
        (reservation) =>
          reservation.ownerSessionId === input.ownerSessionId
      ).length;
      if (ownerActive >= policy.maxActivePerOwner) {
        return {
          kind: "rejected",
          code: "admission_busy",
          reason: "owner active delegation limit reached",
        };
      }
      const usage = ownerWindowUsage(
        input.ownerSessionId,
        input.parentRunId,
        now
      );
      if (
        usage.starts >= policy.maxStartsPerParentRun
      ) {
        return {
          kind: "rejected",
          code: "admission_busy",
          reason: "parent run start limit reached",
        };
      }
      if (
        usage.modelCalls + budget.maxModelCalls >
          policy.maxModelCallsPerOwnerWindow ||
        usage.toolCalls + budget.maxToolCalls >
          policy.maxToolCallsPerOwnerWindow
      ) {
        return {
          kind: "rejected",
          code: "budget_exhausted",
          reason: "shared owner window budget would be exceeded",
        };
      }

      const reservation: DelegationReservation = {
        reservationId: generateReservationId(),
        taskId: input.taskId,
        ownerSessionId: input.ownerSessionId,
        parentRunId: input.parentRunId,
        fingerprint: input.fingerprint,
        budget,
        admittedAt: now,
      };
      active.set(reservation.taskId, reservation);
      history.push({
        taskId: reservation.taskId,
        reservationId: reservation.reservationId,
        ownerSessionId: reservation.ownerSessionId,
        parentRunId: reservation.parentRunId,
        modelCalls: budget.maxModelCalls,
        toolCalls: budget.maxToolCalls,
        admittedAt: now,
        active: true,
      });
      return {
        kind: "admitted",
        reservation: copyReservation(reservation),
        reused: false,
      };
    },

    release(taskId, reservationId) {
      const reservation = active.get(taskId);
      if (
        reservation === undefined ||
        reservation.reservationId !== reservationId
      ) {
        return "not_found";
      }
      active.delete(taskId);
      const entry = history.find(
        (item) =>
          item.taskId === taskId &&
          item.reservationId === reservationId
      );
      if (entry !== undefined) {
        entry.active = false;
      }
      return "released";
    },

    get(taskId) {
      const reservation = active.get(taskId);
      return reservation === undefined
        ? undefined
        : copyReservation(reservation);
    },

    snapshot(): DelegationLedgerSnapshot {
      return {
        active: active.size,
        byOwner: countByOwner(),
        reservations: [...active.values()].map(copyReservation),
      };
    },
  };
}

export interface SharedAdmissionWindowOptions {
  maxReadLeases?: number;
  generateLeaseId?: (prefix: string) => string;
}

interface InternalLease extends ReadLease {
  released: boolean;
}

function publicLease(lease: InternalLease): ReadLease {
  return Object.freeze({
    id: lease.id,
    ownerSessionId: lease.ownerSessionId,
    kind: lease.kind,
  });
}

/**
 * Single-process admission window for starting work and committing structural
 * updates. It never waits on an LLM or external execution while holding a
 * mutex: blockers are reported, not awaited as a commit.
 */
export function createSharedAdmissionWindow(
  options: SharedAdmissionWindowOptions = {}
): SharedAdmissionWindow {
  if (!isRecord(options)) {
    throw new SubagentError(
      "invalid_policy",
      "admission window options must be an object"
    );
  }
  const maxReadLeases =
    options.maxReadLeases === undefined
      ? DEFAULT_MAX_READ_LEASES
      : options.maxReadLeases;
  if (!isPositiveInteger(maxReadLeases)) {
    throw new SubagentError(
      "invalid_policy",
      "maxReadLeases must be a positive integer"
    );
  }
  if (
    options.generateLeaseId !== undefined &&
    typeof options.generateLeaseId !== "function"
  ) {
    throw new SubagentError(
      "invalid_policy",
      "generateLeaseId must be a function"
    );
  }
  const generateLeaseId =
    options.generateLeaseId ??
    ((prefix: string) => `${prefix}_${randomUUID()}`);

  const leases = new Map<string, InternalLease>();
  let committing = false;

  const structuralBlockers = async (
    blockers?: () => readonly AdmissionBlocker[] | Promise<readonly AdmissionBlocker[]>
  ): Promise<AdmissionBlocker[]> => {
    const found: AdmissionBlocker[] = [];
    for (const lease of leases.values()) {
      if (!lease.released) {
        found.push({
          kind: "read_lease",
          id: lease.id,
          reason: `${lease.kind} lease is active for ${lease.ownerSessionId}`,
        });
      }
    }
    if (blockers !== undefined) {
      try {
        found.push(...(await blockers()));
      } catch {
        found.push({
          kind: "blocker_unavailable",
          id: "external",
          reason: "blocker inspection failed",
        });
      }
    }
    return found;
  };

  return {
    acquireReadLease(input): AcquireReadLeaseResult {
      if (!isRecord(input)) {
        throw new SubagentError(
          "invalid_policy",
          "lease input must be an object"
        );
      }
      if (!isNonEmptyString(input.ownerSessionId)) {
        throw admissionError("ownerSessionId must be a non-empty string");
      }
      if (input.kind !== "run" && input.kind !== "query" && input.kind !== "subagent" && input.kind !== "handoff") {
        throw admissionError("lease kind is invalid");
      }
      const inherited = input.lease;
      if (inherited !== undefined) {
        if (
          !isRecord(inherited as unknown) ||
          !isNonEmptyString(inherited.id) ||
          !isNonEmptyString(inherited.ownerSessionId) ||
          (inherited.kind !== "run" &&
            inherited.kind !== "query" &&
            inherited.kind !== "subagent" &&
            inherited.kind !== "handoff")
        ) {
          throw admissionError("inherited lease is invalid");
        }
        const lease = leases.get(inherited.id);
        if (
          lease !== undefined &&
          !lease.released &&
          lease.ownerSessionId === input.ownerSessionId
        ) {
          return {
            kind: "acquired",
            lease: publicLease(lease),
            nested: true,
          };
        }
        return {
          kind: "blocked",
          blockers: [
            {
              kind: "read_lease",
              id: inherited.id,
              reason: "inherited lease is not active for this call",
            },
          ],
        };
      }
      if (committing) {
        return {
          kind: "blocked",
          blockers: [
            {
              kind: "structural_update",
              id: "commit",
              reason: "a structural update is committing",
            },
          ],
        };
      }
      if (leases.size >= maxReadLeases) {
        return {
          kind: "blocked",
          blockers: [
            {
              kind: "lease_capacity",
              id: "read_leases",
              reason: `at most ${maxReadLeases} read leases are supported`,
            },
          ],
        };
      }
      const lease: InternalLease = {
        id: generateLeaseId("lease"),
        ownerSessionId: input.ownerSessionId,
        kind: input.kind,
        released: false,
      };
      leases.set(lease.id, lease);
      return {
        kind: "acquired",
        lease: publicLease(lease),
        nested: false,
      };
    },

    releaseReadLease(lease) {
      if (
        !isRecord(lease as unknown) ||
        !isNonEmptyString(lease.id) ||
        !isNonEmptyString(lease.ownerSessionId)
      ) {
        throw admissionError("lease is not a valid read lease");
      }
      const stored = leases.get(lease.id);
      if (
        stored === undefined ||
        stored.released ||
        stored.ownerSessionId !== lease.ownerSessionId
      ) {
        return false;
      }
      stored.released = true;
      leases.delete(lease.id);
      return true;
    },

    async submitStructuralChange<T>(input: {
      id: string;
      commit: () => T | Promise<T>;
      blockers?: () => readonly AdmissionBlocker[] | Promise<readonly AdmissionBlocker[]>;
    }): Promise<StructuralChangeResult<T>> {
      if (!isRecord(input)) {
        throw admissionError("structural change input must be an object");
      }
      if (!isNonEmptyString(input.id) || typeof input.commit !== "function") {
        throw admissionError(
          "structural change id and commit function are required"
        );
      }
      if (committing) {
        return {
          kind: "blocked",
          blockers: [
            {
              kind: "structural_update",
              id: "commit",
              reason: "another structural update is committing",
            },
          ],
        };
      }
      committing = true;
      try {
        const blockers = await structuralBlockers(input.blockers);
        if (blockers.length > 0) {
          return { kind: "blocked", blockers };
        }
        return { kind: "committed", value: await input.commit() };
      } finally {
        committing = false;
      }
    },

    snapshot(): SharedAdmissionSnapshot {
      const byOwner: Record<string, number> = {};
      for (const lease of leases.values()) {
        incrementKey(byOwner, lease.ownerSessionId);
      }
      return {
        readLeases: leases.size,
        committing,
        byOwner,
      };
    },
  };
}
