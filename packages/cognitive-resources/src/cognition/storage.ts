/**
 * Cognitive asset persistence seam.
 *
 * The in-memory asset store stays the composition primitive. This module adds
 * an explicit storage port plus a single-process JSON-file candidate so exact
 * refs, revision chains and project scopes survive a restart. Production
 * deployment is Deferred (ADR 0027); this is a runnable reference backend, not
 * a claim of production readiness.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync,
  statSync, writeFileSync, type BigIntStats,
} from "node:fs";
import fs from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DomainProviderError, isDomainProviderError } from "@ludensagent/cognitive-resources/contracts/errors";
import { parseResourceRef } from "@ludensagent/cognitive-resources/contracts/validation";
import {
  createInMemoryCognitiveAssetStore,
  isValidatedStoreSnapshot,
  type CognitiveAssetSnapshot,
  type CognitiveAssetStore,
} from "@ludensagent/cognitive-resources/cognition/store";
import {
  assertKnownKeys,
  deepFreeze,
  readBoundedArray,
  readBoundedString,
  readNonNegativeInteger,
  readRecord,
  invalid,
} from "@ludensagent/cognitive-resources/cognition/validation-support";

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

interface AsyncCognitiveAssetAccess {
  loadAsync(): Promise<StoredCognitiveAssets | undefined>;
  saveAsync(
    snapshot: CognitiveAssetSnapshot,
    options: SaveCognitiveAssetsOptions,
  ): Promise<number>;
}

/**
 * Load returns the last complete snapshot or undefined when no save exists.
 * Save is compare-and-swap and returns the next generation. File-backed
 * callers with an async entry point can await loadAsync/saveAsync. A sync
 * save overlapping an async writer on the same file reports a retryable conflict.
 */
export interface CognitiveAssetStorage extends Partial<AsyncCognitiveAssetAccess> {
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

const validatedSnapshots = new WeakSet<CognitiveAssetSnapshot>();
const jsonSnapshots = new WeakSet<CognitiveAssetSnapshot>();
// Single-process CAS is shared by every handle opened on the same file.
const fileWrites = new Map<string, Promise<number>>();

function storageError(message: string, retryable = false): DomainProviderError {
  return new DomainProviderError("storage_error", message, {
    retryable,
  });
}

function parseSnapshot(
  value: unknown,
  providerId: string,
  owned = false,
): CognitiveAssetSnapshot {
  const object = readRecord(value, "storage.snapshot");
  assertKnownKeys(object, SNAPSHOT_KEYS, "storage.snapshot");
  if (object.version !== 1 && object.version !== 2) {
    throw storageError("snapshot version is unsupported");
  }
  const snapshotProviderId = readBoundedString(
    object.providerId,
    "storage.snapshot.providerId",
    MAX_ID_CHARS,
  );
  if (snapshotProviderId !== providerId) {
    throw storageError("snapshot provider id does not match the storage");
  }
  const entries = readBoundedArray(
    object.snapshots,
    "storage.snapshot.snapshots",
    MAX_SNAPSHOT_ENTRIES,
  );
  const snapshot = object as unknown as CognitiveAssetSnapshot;
  if (validatedSnapshots.has(snapshot) || isValidatedStoreSnapshot(snapshot)) {
    return snapshot;
  }
  entries.forEach((entry, index) => {
    const path = `storage.snapshot.snapshots[${index}]`;
    const record = readRecord(entry, path);
    assertKnownKeys(record, ["ref", "asset", "storedAt"] as const, path);
    readNonNegativeInteger(record.storedAt, `${path}.storedAt`);
    parseResourceRef(record.ref, `${path}.ref`);
  });
  const isolated = deepFreeze(owned ? snapshot : structuredClone(snapshot));
  // The store constructor deep-validates every asset, ref and scope. Reusing
  // it keeps one restore implementation instead of a second asset parser.
  createInMemoryCognitiveAssetStore({
    providerId,
    snapshot: isolated,
  });
  validatedSnapshots.add(isolated);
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

function parseStoredFile(content: string, providerId: string): StoredCognitiveAssets {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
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
  const snapshot = parseSnapshot(object.snapshot, providerId, true);
  jsonSnapshots.add(snapshot);
  return {
    snapshot,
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
): CognitiveAssetStorage & AsyncCognitiveAssetAccess {
  const maxSnapshotChars = options.maxSnapshotChars ?? DEFAULT_MAX_SNAPSHOT_CHARS;
  if (!Number.isInteger(maxSnapshotChars) || maxSnapshotChars < 1) {
    throw invalid("maxSnapshotChars", "must be a positive integer");
  }
  const { providerId } = options;
  const path = resolve(options.path);
  const writeKey = process.platform === "win32" ? path.toLowerCase() : path;
  const clock = options.clock ?? Date.now;
  let cache: { stat: BigIntStats; state: StoredCognitiveAssets } | undefined;

  function cached(stat: BigIntStats) {
    if (cache === undefined) return undefined;
    const previous = cache.stat;
    if (
      previous.dev === stat.dev && previous.ino === stat.ino &&
      previous.size === stat.size && previous.mtimeNs === stat.mtimeNs &&
      previous.ctimeNs === stat.ctimeNs
    ) return cache.state;
    return undefined;
  }

  function readError(error: NodeJS.ErrnoException): undefined {
    if (["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(error.code ?? "")) {
      cache = undefined;
      return undefined;
    }
    throw storageError("stored cognitive assets are not valid JSON");
  }

  function readState(): StoredCognitiveAssets | undefined {
    let stat: BigIntStats;
    let content: string;
    try {
      stat = statSync(path, { bigint: true });
      const hit = cached(stat);
      if (hit !== undefined) return hit;
      const fd = openSync(path, "r");
      try {
        stat = fstatSync(fd, { bigint: true });
        content = readFileSync(fd, "utf8");
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      return readError(error as NodeJS.ErrnoException);
    }
    const state = parseStoredFile(content, providerId);
    cache = { stat, state };
    return state;
  }

  async function readStateAsync(): Promise<StoredCognitiveAssets | undefined> {
    let stat: BigIntStats;
    let content: string;
    try {
      stat = await fs.stat(path, { bigint: true });
      const hit = cached(stat);
      if (hit !== undefined) return hit;
      const handle = await fs.open(path, "r");
      try {
        stat = await handle.stat({ bigint: true });
        content = await handle.readFile("utf8");
      } finally {
        await handle.close();
      }
    } catch (error) {
      return readError(error as NodeJS.ErrnoException);
    }
    const state = parseStoredFile(content, providerId);
    cache = { stat, state };
    return state;
  }

  function checkGeneration(state: StoredCognitiveAssets | undefined, expected: number): void {
    const current = state?.generation ?? 0;
    if (expected !== current) {
      throw storageError(`generation conflict: expected ${expected}, current ${current}`, true);
    }
  }

  function prepare(snapshot: CognitiveAssetSnapshot, expected: number) {
    const parsed = parseSnapshot(snapshot, providerId);
    const generation = expected + 1;
    const savedAt = clock();
    const content = JSON.stringify({
      version: 1, generation, providerId, savedAt, snapshot: parsed,
    });
    if (content.length > maxSnapshotChars) {
      throw storageError(`snapshot exceeds the ${maxSnapshotChars}-character limit`);
    }
    let wireSnapshot: CognitiveAssetSnapshot | undefined;
    const state: StoredCognitiveAssets = isValidatedStoreSnapshot(parsed) || jsonSnapshots.has(parsed)
      ? { generation, snapshot: parsed }
      : {
          generation,
          get snapshot() {
            // Arbitrary inputs may include explicit undefined properties.
            // Decode their actual wire representation on the first public read.
            return wireSnapshot ??= parseStoredFile(content, providerId).snapshot;
          },
        };
    const cacheable = Number.isSafeInteger(generation) && Number.isSafeInteger(savedAt) && savedAt >= 0;
    return { state, content, cacheable };
  }

  return {
    providerId,
    load() {
      const state = readState();
      return state === undefined ? undefined : { ...state };
    },
    async loadAsync() {
      const state = await readStateAsync();
      return state === undefined ? undefined : { ...state };
    },
    save(snapshot, { expectedGeneration }) {
      assertGeneration(expectedGeneration);
      checkGeneration(readState(), expectedGeneration);
      if (fileWrites.has(writeKey)) {
        throw storageError("generation conflict: file write in progress", true);
      }
      const { state, content, cacheable } = prepare(snapshot, expectedGeneration);
      mkdirSync(dirname(path), { recursive: true });
      const temp = `${path}.${randomUUID()}.tmp`;
      let fd: number | undefined;
      let renamed = false;
      try {
        fd = openSync(temp, "wx");
        writeFileSync(fd, content, "utf8");
        renameSync(temp, path);
        renamed = true;
        cache = undefined;
        if (cacheable) cache = { stat: fstatSync(fd, { bigint: true }), state };
      } catch {
        // Failure to fingerprint an already published file only invalidates the cache.
        if (!renamed) throw storageError("failed to persist cognitive assets");
      } finally {
        if (fd !== undefined) {
          closeSync(fd);
          if (!renamed) rmSync(temp, { force: true });
        }
      }
      return state.generation;
    },

    async saveAsync(snapshot, { expectedGeneration }) {
      assertGeneration(expectedGeneration);
      const write = async () => {
        checkGeneration(await readStateAsync(), expectedGeneration);
        const { state, content, cacheable } = prepare(snapshot, expectedGeneration);
        const temp = `${path}.${randomUUID()}.tmp`;
        let handle: fs.FileHandle | undefined;
        let renamed = false;
        try {
          await fs.mkdir(dirname(path), { recursive: true });
          handle = await fs.open(temp, "wx");
          await handle.writeFile(content, "utf8");
          for (let attempt = 0; ; attempt++) {
            // A different writer may have published during the write or a rename retry.
            checkGeneration(await readStateAsync(), expectedGeneration);
            try {
              await fs.rename(temp, path);
              renamed = true;
              break;
            } catch (error) {
              const code = (error as NodeJS.ErrnoException).code;
              if (attempt >= 8 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) {
                throw error;
              }
              await delay(Math.min(2 ** (attempt + 1), 50));
            }
          }
          // Stat our own file handle: another writer can replace the path after rename.
          cache = undefined;
          if (cacheable) cache = { stat: await handle.stat({ bigint: true }), state };
        } catch (error) {
          if (isDomainProviderError(error)) throw error;
          if (!renamed) throw storageError("failed to persist cognitive assets");
        } finally {
          if (handle !== undefined) {
            await handle.close();
            if (!renamed) await fs.rm(temp, { force: true });
          }
        }
        return state.generation;
      };
      const prior = fileWrites.get(writeKey);
      const run = prior === undefined ? write() : prior.then(write, write);
      fileWrites.set(writeKey, run);
      try {
        return await run;
      } finally {
        if (fileWrites.get(writeKey) === run) fileWrites.delete(writeKey);
      }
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
  return storage.save(store.snapshot({ immutable: true }), { expectedGeneration });
}
