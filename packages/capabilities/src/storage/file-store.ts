/**
 * Durable single-file Registry store.
 *
 * Commit validates the complete next state, checks the caller's declared
 * per-aggregate expected revisions, writes the envelope to a unique temporary
 * file in the same directory, flushes it, and atomically renames it over the
 * official snapshot. Loading verifies the envelope schema, state hash, and all record
 * references; every failure is fail-closed.
 *
 * Single-writer contract: the store holds `<file>.lock` for the lifetime of
 * an open instance. An existing lock always fails closed with `storage_busy`;
 * stale locks are not reclaimed automatically because plain file operations
 * cannot delete a specific lock inode without a read-then-delete race. An
 * operator removes the lock only after confirming that no writer is alive.
 * Multi-process concurrent writes are not supported.
 *
 * Durability note: file contents are flushed with `handle.sync()` before the
 * rename. Parent-directory metadata flushing is not performed because
 * Node/Windows does not expose a reliable directory fsync; the official
 * snapshot is still replaced atomically.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import { dirname } from "node:path";

import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import { RegistryError } from "@ludensagent/capabilities/registry/errors";
import { CONTENT_HASH_PATTERN } from "@ludensagent/capabilities/registry/identity";
import {
  assertCommitAllowed,
  createEmptyState,
  mutationKey,
  STORE_SCHEMA_VERSION,
} from "@ludensagent/capabilities/storage/store";
import type {
  MutationReceipt,
  RegistryState,
  RegistryStore,
} from "@ludensagent/capabilities/storage/store";
import { parseRegistryState } from "@ludensagent/capabilities/storage/validate-state";

const ENVELOPE_FIELDS = ["schemaVersion", "stateHash", "state"] as const;
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export interface FileRegistryStoreOptions {
  readonly filePath: string;
  /** Test seam for atomic rename retry behavior. */
  readonly rename?: (from: string, to: string) => Promise<void>;
}

async function renameWithRetry(
  renameFn: (from: string, to: string) => Promise<void>,
  from: string,
  to: string,
): Promise<void> {
  const maxAttempts = 9;
  let delayMs = 2;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await renameFn(from, to);
      return;
    } catch (error) {
      const code = (error as { readonly code?: unknown } | null)?.code;
      if (
        attempt >= maxAttempts ||
        typeof code !== "string" ||
        !RENAME_RETRY_CODES.has(code)
      ) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 50);
    }
  }
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}

function hashState(state: RegistryState): string {
  const canonical = canonicalizeJson(state, "state");
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return `sha256:${digest}`;
}

function decodeEnvelope(raw: string): RegistryState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new RegistryError(
      "storage_corrupt",
      "registry snapshot is not valid JSON",
      { objectType: "state" },
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RegistryError(
      "storage_corrupt",
      "registry snapshot envelope must be an object",
      { objectType: "state" },
    );
  }

  const envelope = parsed as Record<string, unknown>;

  // Check the schema version before unknown fields so a newer snapshot is
  // diagnosed as unsupported rather than corrupt. A missing or malformed
  // version is corruption, not an unsupported future schema.
  const schemaVersion = envelope.schemaVersion;
  if (
    typeof schemaVersion !== "number" ||
    !Number.isInteger(schemaVersion) ||
    schemaVersion < 1
  ) {
    throw new RegistryError(
      "storage_corrupt",
      "registry snapshot schemaVersion must be a positive integer",
      { objectType: "state", field: "schemaVersion" },
    );
  }
  if (schemaVersion !== STORE_SCHEMA_VERSION) {
    throw new RegistryError(
      "unsupported_schema",
      `registry snapshot schema ${schemaVersion} is not supported`,
      { objectType: "state" },
    );
  }

  const unknown = Object.keys(envelope).find(
    (key) => !ENVELOPE_FIELDS.includes(key as (typeof ENVELOPE_FIELDS)[number]),
  );
  if (unknown !== undefined) {
    throw new RegistryError(
      "storage_corrupt",
      `registry snapshot envelope has unsupported field ${unknown}`,
      { objectType: "state", field: unknown },
    );
  }

  if (
    typeof envelope.stateHash !== "string" ||
    !CONTENT_HASH_PATTERN.test(envelope.stateHash)
  ) {
    throw new RegistryError(
      "storage_corrupt",
      "registry snapshot stateHash is malformed",
      { objectType: "state", field: "stateHash" },
    );
  }

  let actualHash: string;
  try {
    actualHash = hashState(envelope.state as RegistryState);
  } catch (error) {
    throw new RegistryError(
      "storage_corrupt",
      `registry snapshot state is not canonical JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { objectType: "state", field: "state" },
    );
  }
  if (actualHash !== envelope.stateHash) {
    throw new RegistryError(
      "storage_corrupt",
      "registry snapshot stateHash does not match its state",
      { objectType: "state", field: "stateHash" },
    );
  }

  return parseRegistryState(envelope.state);
}

export function createFileRegistryStore(
  options: FileRegistryStoreOptions,
): RegistryStore {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.filePath !== "string" ||
    options.filePath.length === 0
  ) {
    throw new RegistryError(
      "invalid_input",
      "file registry store requires a non-empty filePath",
      { field: "filePath" },
    );
  }

  const filePath = options.filePath;
  const renameFn = options.rename ?? rename;
  const lockPath = `${filePath}.lock`;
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

  const acquireLock = async (): Promise<void> => {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(lockPath, "wx");
    } catch (error) {
      if (!isErrno(error, "EEXIST")) {
        throw new RegistryError(
          "storage_io_error",
          `registry lock file is not writable: ${
            error instanceof Error ? error.message : String(error)
          }`,
          { retryable: true, commitState: "not_committed" },
        );
      }
      throw new RegistryError(
        "storage_busy",
        `registry lock file ${lockPath} exists; remove it only after confirming no writer is alive`,
        { retryable: false },
      );
    }

    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid }), "utf8");
      await handle.sync();
      await handle.close();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(lockPath).catch(() => undefined);
      throw new RegistryError(
        "storage_io_error",
        `registry lock file could not be initialized: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { retryable: true, commitState: "not_committed" },
      );
    }
  };

  const releaseLock = async (): Promise<void> => {
    try {
      await rm(lockPath, { force: true });
    } catch (error) {
      throw new RegistryError(
        "storage_io_error",
        `registry lock file could not be released: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { retryable: true, commitState: "unknown" },
      );
    }
  };

  return {
    async open() {
      if (opened) {
        throw new RegistryError(
          "storage_busy",
          "registry file store is already open",
        );
      }

      try {
        await mkdir(dirname(filePath), { recursive: true });
        await acquireLock();
      } catch (error) {
        if (error instanceof RegistryError) {
          throw error;
        }
        throw new RegistryError(
          "storage_io_error",
          `registry store could not be opened: ${
            error instanceof Error ? error.message : String(error)
          }`,
          { retryable: true, commitState: "not_committed" },
        );
      }

      let raw: string | null;
      try {
        raw = await readFile(filePath, "utf8");
      } catch (error) {
        if (!isErrno(error, "ENOENT")) {
          await releaseLock();
          throw new RegistryError(
            "storage_io_error",
            `registry snapshot is unreadable: ${
              error instanceof Error ? error.message : String(error)
            }`,
            { retryable: true, commitState: "not_committed" },
          );
        }
        raw = null;
      }

      try {
        state = raw === null ? createEmptyState() : decodeEnvelope(raw);
      } catch (error) {
        await releaseLock();
        throw error;
      }

      opened = true;
      return state;
    },

    commit(next, options) {
      return serialize(async () => {
        if (!opened) {
          throw new RegistryError(
            "storage_io_error",
            "registry file store is not open",
            { retryable: true, commitState: "not_committed" },
          );
        }
        const validated = parseRegistryState(next);
        assertCommitAllowed(state, validated, options);

        const serialized = JSON.stringify({
          schemaVersion: STORE_SCHEMA_VERSION,
          stateHash: hashState(validated),
          state: validated,
        });

        const temporary = `${filePath}.${randomUUID()}.tmp`;
        let handle: Awaited<ReturnType<typeof open>> | undefined;

        try {
          handle = await open(temporary, "w");
          await handle.writeFile(serialized, "utf8");
          await handle.sync();
          await handle.close();
          handle = undefined;
        } catch (error) {
          if (handle !== undefined) {
            await handle.close().catch(() => undefined);
          }
          await unlink(temporary).catch(() => undefined);
          throw new RegistryError(
            "storage_io_error",
            `registry snapshot staging failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
            { retryable: true, commitState: "not_committed" },
          );
        }

        try {
          await renameWithRetry(renameFn, temporary, filePath);
        } catch (error) {
          await unlink(temporary).catch(() => undefined);
          // The official snapshot may or may not have been replaced. Fail
          // closed: the caller must reopen and reconcile by mutation id.
          opened = false;
          await releaseLock().catch(() => undefined);
          throw new RegistryError(
            "storage_io_error",
            `registry snapshot replace outcome is unknown: ${
              error instanceof Error ? error.message : String(error)
            }`,
            { retryable: false, commitState: "unknown" },
          );
        }

        state = validated;
      });
    },

    async readMutation(actorId, mutationId) {
      if (!opened) {
        throw new RegistryError(
          "storage_io_error",
          "registry file store is not open",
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
        if (!opened) {
          return;
        }
        opened = false;
        await releaseLock();
      });
    },
  };
}
