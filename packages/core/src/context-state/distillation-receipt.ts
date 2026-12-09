import {
  isNonEmptyString,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { DistillationReceipt } from "@ludensagent/core/context-state/distillation-types.ts";

/**
 * Parses only the receipt fields the runtime itself wrote on the successful
 * context__commit Tool Result. A failed or malformed result returns null.
 * The store's `publishCandidate` re-validates the receipt against the pending
 * candidate, so publication is gated at the store interface rather than by a
 * caller convention.
 */
export function parseDistillationReceipt(
  value: unknown
): DistillationReceipt | null {
  if (!isRecord(value)) {
    return null;
  }
  if (value.status === "already_published") {
    return { status: value.status };
  }
  if (
    value.status !== "accepted_pending_commit" ||
    !isNonEmptyString(value.candidateId) ||
    !isNonEmptyString(value.workspaceId) ||
    !isPositiveInteger(value.revision)
  ) {
    return null;
  }
  return {
    status: value.status,
    candidateId: value.candidateId,
    workspaceId: value.workspaceId,
    revision: value.revision,
  };
}
