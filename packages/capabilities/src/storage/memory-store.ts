/**
 * In-memory store used by unit tests and by callers that explicitly choose a
 * non-durable Registry. It is not evidence of restart recovery.
 *
 * Commits are serialized, validate the complete next state, and apply the
 * same per-aggregate optimistic revision checks as the file backend so the
 * Registry facade sees one persistence contract.
 */

import { RegistryError } from "@ludensagent/capabilities/registry/errors";
import {
  assertCommitAllowed,
  createEmptyState,
  mutationKey,
} from "@ludensagent/capabilities/storage/store";
import type {
  MutationReceipt,
  RegistryStore,
} from "@ludensagent/capabilities/storage/store";
import { parseRegistryState } from "@ludensagent/capabilities/storage/validate-state";

export function createMemoryRegistryStore(): RegistryStore {
  let state = createEmptyState();
  let opened = false;
  let writeQueue: Promise<void> = Promise.resolve();

  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const next = writeQueue.then(task, task);
    writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  return {
    async open() {
      if (opened) {
        throw new RegistryError(
          "storage_busy",
          "registry memory store is already open",
        );
      }
      opened = true;
      return state;
    },

    commit(next, options) {
      return serialize(async () => {
        if (!opened) {
          throw new RegistryError(
            "storage_io_error",
            "registry memory store is not open",
            { retryable: true, commitState: "not_committed" },
          );
        }
        const validated = parseRegistryState(next);
        assertCommitAllowed(state, validated, options);
        state = validated;
      });
    },

    async readMutation(actorId, mutationId) {
      if (!opened) {
        throw new RegistryError(
          "storage_io_error",
          "registry memory store is not open",
          { retryable: true, commitState: "not_committed" },
        );
      }
      if (
        typeof actorId !== "string" ||
        typeof mutationId !== "string" ||
        actorId.length === 0 ||
        mutationId.length === 0
      ) {
        throw new RegistryError(
          "invalid_input",
          "actorId and mutationId must be non-empty",
        );
      }
      const receipt: MutationReceipt | null =
        state.mutations[mutationKey(actorId, mutationId)] ?? null;
      return receipt;
    },

    close() {
      return serialize(async () => {
        opened = false;
      });
    },
  };
}
