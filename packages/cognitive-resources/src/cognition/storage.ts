/**
 * Cognitive asset persistence seam.
 *
 * The in-memory asset store stays the composition primitive. This module adds
 * an explicit storage port plus a single-process JSON-file candidate so exact
 * refs, revision chains and project scopes survive a restart. Production
 * deployment is Deferred (ADR 0027); this is a runnable reference backend, not
 * a claim of production readiness.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { DomainProviderError } from "@ludens/cognitive-resources/contracts/errors";
import { parseResourceRef } from "@ludens/cognitive-resources/contracts/validation";
import {
  createInMemoryCognitiveAssetStore,
  type CognitiveAssetSnapshot,
  type CognitiveAssetStore,
} from "@ludens/cognitive-resources/cognition/store";
import {
  assertKnownKeys,
  deepFreeze,
  readBoundedArray,
  readBoundedString,
  readNonNegativeInteger,
  readRecord,
  invalid,
} from "@ludens/cognitive-resources/cognition/validation-support";

const MAX_ID_CHARS = 200;
const MAX_SNAPSHOT_ENTRIES = 10_000;
const DEFAULT_MAX_SNAPSHOT_CHARS = 5_000_000;

export interface StoredCognitiveAssets {
  readonly snapshot: CognitiveAssetSnapshot;
  readonly generation: number;
}

export interface SaveCognitiveAssetsOptions {
  /** Compare-and-swap guard; the first save uses generation 0. */
  readonly expectedGeneration: number;
}

/**
 * Load returns the last complete snapshot or undefined when no save exists.
 * Save is compare-and-swap and returns the next generation.
 */
export interface CognitiveAssetStorage {
  readonly providerId: string;
  load(): StoredCognitiveAssets | undefined;
  save(
    snapshot: CognitiveAssetSnapshot,
    options: SaveCognitiveAssetsOptions,
  ): number;
}

export interface JsonFileCognitiveAssetStorageOptions {
  readonly path: string;
  readonly providerId: string;
  readonly maxSnapshotChars?: number;
  readonly clock?: () => number;
}

const STORED_FILE_KEYS = [
  "version",
  "generation",
  "providerId",
  "savedAt",
  "snapshot",
] as const;

const SNAPSHOT_KEYS = ["version", "providerId", "snapshots"] as const;

function storageError(message: string, retryable = false): DomainProviderError {
  return new DomainProviderError("storage_error", message, {
    retryable,
  });
}

function parseSnapshot(
  value: unknown,
  providerId: string,
): CognitiveAssetSnapshot {
  const object = readRecord(value, "storage.snapshot");
  assertKnownKeys(object, SNAPSHOT_KEYS, "storage.snapshot");
  if (object.version !== 1 && object.version !== 2) {
    throw storageError("snapshot version is unsupported");
  }
  const version = object.version as 1 | 2;
  const snapshotProviderId = readBoundedString(
    object.providerId,
    "storage.snapshot.providerId",
    MAX_ID_CHARS,
  );
  if (snapshotProviderId !== providerId) {
    throw storageError("snapshot provider id does not match the storage");
  }
  const snapshots = readBoundedArray(
    object.snapshots,
    "storage.snapshot.snapshots",
    MAX_SNAPSHOT_ENTRIES,
  ).map((entry, index) => {
    const path = `storage.snapshot.snapshots[${index}]`;
    const record = readRecord(entry, path);
    assertKnownKeys(record, ["ref", "asset", "storedAt"] as const, path);
    readNonNegativeInteger(record.storedAt, `${path}.storedAt`);
    parseResourceRef(record.ref, `${path}.ref`);
    return record;
  });
  const candidate = {
    version,
    providerId: snapshotProviderId,
    snapshots: snapshots as unknown as CognitiveAssetSnapshot["snapshots"],
  };
  // Clone before validating so the returned snapshot never aliases caller
  // records, then freeze it deeply so a later mutation cannot rewrite a
  // generation already reported as saved.
  const isolated = deepFreeze(structuredClone(candidate));
  // The store constructor deep-validates every asset, ref and scope. Reusing
  // it keeps one restore implementation instead of a second asset parser.
  createInMemoryCognitiveAssetStore({
    providerId,
    snapshot: isolated,
  });
  return isolated;
}

function assertGeneration(value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw invalid("expectedGeneration", "must be a non-negative integer");
  }
}

export function createInMemoryCognitiveAssetStorage(options: {
  readonly providerId: string;
  readonly initial?: StoredCognitiveAssets;
}): CognitiveAssetStorage {
  let state =
    options.initial === undefined
      ? undefined
      : Object.freeze({
          snapshot: parseSnapshot(options.initial.snapshot, options.providerId),
          generation: assertInitialGeneration(options.initial.generation),
        });
  return {
    providerId: options.providerId,
    load: () => state,
    save: (snapshot, saveOptions) => {
      assertGeneration(saveOptions.expectedGeneration);
      const current = state?.generation ?? 0;
      if (saveOptions.expectedGeneration !== current) {
        throw storageError(
          `generation conflict: expected ${saveOptions.expectedGeneration}, current ${current}`,
          true,
        );
      }
      const parsed = parseSnapshot(snapshot, options.providerId);
      const generation = current + 1;
      state = Object.freeze({ snapshot: parsed, generation });
      return generation;
    },
  };
}

function assertInitialGeneration(value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw invalid("generation", "must be a positive integer");
  }
  return value;
}

function readStoredFile(
  path: string,
  providerId: string,
): StoredCognitiveAssets | undefined {
  if (!existsSync(path)) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw storageError("stored cognitive assets are not valid JSON");
  }
  const object = readRecord(parsed, "stored");
  assertKnownKeys(object, STORED_FILE_KEYS, "stored");
  if (object.version !== 1) {
    throw storageError("stored version is unsupported");
  }
  if (object.providerId !== providerId) {
    throw storageError("stored provider id does not match the storage");
  }
  readNonNegativeInteger(object.savedAt, "stored.savedAt");
  return {
    snapshot: parseSnapshot(object.snapshot, providerId),
    generation: readNonNegativeInteger(
      object.generation,
      "stored.generation",
    ),
  };
}

/**
 * Single-process JSON-file backend. Writes go to a sibling temp file and are
 * renamed into place, so a crash leaves either the previous generation or the
 * new one, never a partial document.
 */
export function createJsonFileCognitiveAssetStorage(
  options: JsonFileCognitiveAssetStorageOptions,
): CognitiveAssetStorage {
  const maxSnapshotChars =
    options.maxSnapshotChars ?? DEFAULT_MAX_SNAPSHOT_CHARS;
  if (!Number.isInteger(maxSnapshotChars) || maxSnapshotChars < 1) {
    throw invalid("maxSnapshotChars", "must be a positive integer");
  }
  const clock = options.clock ?? Date.now;
  const currentGeneration = (): number =>
    readStoredFile(options.path, options.providerId)?.generation ?? 0;
  return {
    providerId: options.providerId,
    load: () => readStoredFile(options.path, options.providerId),
    save: (snapshot, saveOptions) => {
      assertGeneration(saveOptions.expectedGeneration);
      const current = currentGeneration();
      if (saveOptions.expectedGeneration !== current) {
        throw storageError(
          `generation conflict: expected ${saveOptions.expectedGeneration}, current ${current}`,
          true,
        );
      }
      const parsed = parseSnapshot(snapshot, options.providerId);
      const generation = current + 1;
      const content = JSON.stringify({
        version: 1,
        generation,
        providerId: options.providerId,
        savedAt: clock(),
        snapshot: parsed,
      });
      if (content.length > maxSnapshotChars) {
        throw storageError(
          `snapshot exceeds the ${maxSnapshotChars}-character limit`,
        );
      }
      mkdirSync(dirname(options.path), { recursive: true });
      const temp = `${options.path}.${process.pid}.${Date.now()}.tmp`;
      try {
        writeFileSync(temp, content, "utf8");
        renameSync(temp, options.path);
      } catch {
        rmSync(temp, { force: true });
        throw storageError("failed to persist cognitive assets");
      }
      return generation;
    },
  };
}

export interface OpenedCognitiveAssetStore {
  readonly store: CognitiveAssetStore;
  readonly generation: number;
}

/**
 * Restores the store from the last complete snapshot. Missing data opens an
 * empty store at generation 0; callers must not treat that as recovered data.
 */
export function openCognitiveAssetStore(
  storage: CognitiveAssetStorage,
  options: {
    readonly maxSnapshots?: number;
    readonly clock?: () => number;
  } = {},
): OpenedCognitiveAssetStore {
  const stored = storage.load();
  const store = createInMemoryCognitiveAssetStore({
    providerId: storage.providerId,
    ...(stored === undefined ? {} : { snapshot: stored.snapshot }),
    ...(options.maxSnapshots === undefined
      ? {}
      : { maxSnapshots: options.maxSnapshots }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  return {
    store,
    generation: stored?.generation ?? 0,
  };
}

/** Saves the store snapshot with an explicit compare-and-swap generation. */
export function saveCognitiveAssetStore(
  store: CognitiveAssetStore,
  storage: CognitiveAssetStorage,
  expectedGeneration: number,
): number {
  return storage.save(store.snapshot(), { expectedGeneration });
}
