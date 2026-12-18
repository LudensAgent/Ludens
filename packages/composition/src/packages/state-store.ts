/**
 * Package State Store.
 *
 * Persists per-package lifecycle records in one deployment file. Writes are
 * atomic (temporary file -> fsync -> rename) and revision-checked (CAS).
 * A corrupt file fails closed; it is never silently replaced.
 *
 * On open, `installing` and `uninstalling` are normalized to their failed
 * states so a crash mid-saga is recoverable through an explicit `retry`.
 */

import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import { deepFreeze } from "@ludensagent/capabilities/registry/identity";
import { renameWithRetry } from "@ludensagent/core/fs";
import { createSerialQueue } from "@ludensagent/composition/packages/serialize";
import {
  INSTALL_STEPS,
  PACKAGE_STATES,
  parsePackageSlotKey,
  type InstallStep,
  type PackageAllowlistEntry,
  type PackageHistoryEntry,
  type PackageRecord,
  type PackageState,
  type PackageStateSnapshot,
  type PackageStepRecord,
} from "@ludensagent/composition/packages/types";

export type PackageStateErrorCode =
  | "state_corrupt"
  | "state_conflict"
  | "io_error";

export class PackageStateError extends Error {
  readonly code: PackageStateErrorCode;

  constructor(code: PackageStateErrorCode, message: string) {
    super(message);
    this.name = "PackageStateError";
    this.code = code;
  }
}

export interface PackageStateStoreOptions {
  readonly path: string;
  readonly clock?: () => string;
}

export interface PackageStateStore {
  open(): Promise<void>;
  read(): PackageStateSnapshot;
  /**
   * Writes `next` only if the on-disk revision equals `expectedRevision` and
   * `next.revision === expectedRevision + 1`.
   */
  commit(
    next: PackageStateSnapshot,
    expectedRevision: number
  ): Promise<void>;
  /**
   * Serialized read-modify-write. The updater receives the current on-disk
   * snapshot and must return a snapshot with revision + 1.
   */
  mutate<T>(
    updater: (current: PackageStateSnapshot) => {
      readonly next: PackageStateSnapshot;
      readonly value: T;
    }
  ): Promise<T>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function corrupt(reason: string): never {
  throw new PackageStateError("state_corrupt", reason);
}

/** Same identifier rule as the package manifest; also rejects `__proto__`. */
const PACKAGE_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
/** Safe package version rule for versioned slot keys and defaultVersions entries. */
const PACKAGE_VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;

function knownKeys(
  value: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  path: string
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      corrupt(`${path}.${key} is not a recognized field`);
    }
  }
}

function stringAt(
  value: Readonly<Record<string, unknown>>,
  field: string,
  path: string
): string {
  const candidate = value[field];
  if (typeof candidate !== "string" || candidate.length === 0) {
    return corrupt(`${path}.${field} must be a non-empty string`);
  }
  return candidate;
}

function stringList(
  value: unknown,
  path: string
): readonly string[] {
  if (
    !Array.isArray(value) ||
    !value.every((entry): entry is string => typeof entry === "string")
  ) {
    return corrupt(`${path} must be a string array`);
  }
  return value;
}

function parseStep(value: unknown, path: string): PackageStepRecord {
  if (!isRecord(value)) {
    return corrupt(`${path} must be an object`);
  }
  knownKeys(value, ["step", "status", "at", "evidenceRef", "error"], path);
  const step = value.step;
  if (
    typeof step !== "string" ||
    !(INSTALL_STEPS as readonly string[]).includes(step)
  ) {
    return corrupt(`${path}.step is not a known step`);
  }
  const status = value.status;
  if (status !== "done" && status !== "skipped" && status !== "failed") {
    return corrupt(`${path}.status is invalid`);
  }
  return {
    step: step as InstallStep,
    status,
    at: stringAt(value, "at", path),
    ...(value.evidenceRef === undefined
      ? {}
      : { evidenceRef: stringAt(value, "evidenceRef", path) }),
    ...(value.error === undefined
      ? {}
      : { error: stringAt(value, "error", path) }),
  };
}

function parseHistory(
  value: unknown,
  path: string
): readonly PackageHistoryEntry[] {
  if (!Array.isArray(value)) {
    return corrupt(`${path} must be an array`);
  }
  return value.map((entry, index) => {
    const entryPath = `${path}[${index}]`;
    if (!isRecord(entry)) {
      return corrupt(`${entryPath} must be an object`);
    }
    knownKeys(entry, ["action", "at", "by", "result"], entryPath);
    return {
      action: stringAt(entry, "action", entryPath),
      at: stringAt(entry, "at", entryPath),
      by: stringAt(entry, "by", entryPath),
      result: stringAt(entry, "result", entryPath),
    };
  });
}

function parseAllowlist(
  value: unknown,
  path: string
): PackageAllowlistEntry | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    return corrupt(`${path} must be an object`);
  }
  knownKeys(value, ["approvedAt", "approvedBy", "digest"], path);
  return {
    approvedAt: stringAt(value, "approvedAt", path),
    approvedBy: stringAt(value, "approvedBy", path),
    digest: stringAt(value, "digest", path),
  };
}

function parseRecord(
  slotKey: string,
  expectedPackageId: string,
  expectedVersion: string | undefined,
  value: unknown
): PackageRecord {
  const path = `packages.${slotKey}`;
  if (!isRecord(value)) {
    return corrupt(`${path} must be an object`);
  }
  knownKeys(
    value,
    [
      "packageId",
      "packageVersion",
      "adapterId",
      "moduleId",
      "runtimeVersion",
      "moduleDigest",
      "manifestDigest",
      "state",
      "steps",
      "allowlist",
      "knowledgeDomains",
      "contractRefs",
      "baseRegistrations",
      "history",
    ],
    path
  );
  if (value.packageId !== expectedPackageId) {
    return corrupt(`${path}.packageId must equal its key`);
  }
  const packageVersion = stringAt(value, "packageVersion", path);
  if (expectedVersion !== undefined && packageVersion !== expectedVersion) {
    return corrupt(`${path}.packageVersion must equal its slot key version`);
  }
  const state = value.state;
  if (
    typeof state !== "string" ||
    !(PACKAGE_STATES as readonly string[]).includes(state)
  ) {
    return corrupt(`${path}.state is invalid`);
  }
  if (!Array.isArray(value.steps)) {
    return corrupt(`${path}.steps must be an array`);
  }
  if (!Array.isArray(value.baseRegistrations)) {
    return corrupt(`${path}.baseRegistrations must be an array`);
  }
  const allowlist = parseAllowlist(value.allowlist, `${path}.allowlist`);
  return deepFreeze({
    packageId: expectedPackageId,
    packageVersion,
    adapterId: stringAt(value, "adapterId", path),
    moduleId: stringAt(value, "moduleId", path),
    runtimeVersion: stringAt(value, "runtimeVersion", path),
    moduleDigest: stringAt(value, "moduleDigest", path),
    manifestDigest: stringAt(value, "manifestDigest", path),
    state: state as PackageState,
    steps: value.steps.map((step, index) =>
      parseStep(step, `${path}.steps[${index}]`)
    ),
    ...(allowlist === undefined ? {} : { allowlist }),
    knowledgeDomains: stringList(
      value.knowledgeDomains,
      `${path}.knowledgeDomains`
    ),
    contractRefs: stringList(value.contractRefs, `${path}.contractRefs`),
    baseRegistrations: value.baseRegistrations.map((registration, index) => {
      const registrationPath = `${path}.baseRegistrations[${index}]`;
      if (!isRecord(registration) || !isRecord(registration.skillRef)) {
        return corrupt(`${registrationPath} must contain a skillRef object`);
      }
      knownKeys(
        registration,
        ["skillRef", "registrationId", "releaseStatus"],
        registrationPath
      );
      knownKeys(
        registration.skillRef,
        ["namespace", "skillId", "version", "contentHash"],
        `${registrationPath}.skillRef`
      );
      return {
        skillRef: {
          namespace: stringAt(
            registration.skillRef,
            "namespace",
            `${registrationPath}.skillRef`
          ),
          skillId: stringAt(
            registration.skillRef,
            "skillId",
            `${registrationPath}.skillRef`
          ),
          version: stringAt(
            registration.skillRef,
            "version",
            `${registrationPath}.skillRef`
          ),
          contentHash: stringAt(
            registration.skillRef,
            "contentHash",
            `${registrationPath}.skillRef`
          ),
        },
        registrationId: stringAt(
          registration,
          "registrationId",
          registrationPath
        ),
        releaseStatus: stringAt(registration, "releaseStatus", registrationPath),
      };
    }),
    history: parseHistory(value.history, `${path}.history`),
  });
}

function parseDefaultVersions(
  value: unknown
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    return corrupt("defaultVersions must be an object");
  }
  const out: Record<string, string> = {};
  for (const [packageId, version] of Object.entries(value)) {
    if (!PACKAGE_ID.test(packageId)) {
      return corrupt(`defaultVersions key "${packageId}" is not a valid packageId`);
    }
    if (typeof version !== "string" || !PACKAGE_VERSION.test(version)) {
      return corrupt(`defaultVersions.${packageId} is not a valid packageVersion`);
    }
    out[packageId] = version;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function parseSnapshot(value: unknown): PackageStateSnapshot {
  if (!isRecord(value)) {
    return corrupt("package state must be an object");
  }
  for (const key of Object.keys(value)) {
    if (key !== "revision" && key !== "packages" && key !== "defaultVersions") {
      return corrupt(`unexpected top-level field "${key}"`);
    }
  }
  const revision = value.revision;
  if (
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 0
  ) {
    return corrupt("revision must be a non-negative safe integer");
  }
  if (!isRecord(value.packages)) {
    return corrupt("packages must be an object");
  }
  const packages: Record<string, PackageRecord> = {};
  for (const [slotKey, entry] of Object.entries(value.packages)) {
    const parsed = parsePackageSlotKey(slotKey);
    if (!PACKAGE_ID.test(parsed.packageId)) {
      return corrupt(`packages key "${slotKey}" is not a valid packageId`);
    }
    if (
      parsed.packageVersion !== undefined &&
      !PACKAGE_VERSION.test(parsed.packageVersion)
    ) {
      return corrupt(`packages key "${slotKey}" has an invalid packageVersion`);
    }
    packages[slotKey] = parseRecord(
      slotKey,
      parsed.packageId,
      parsed.packageVersion,
      entry
    );
  }
  const defaultVersions = parseDefaultVersions(value.defaultVersions);
  return deepFreeze({
    revision,
    packages,
    ...(defaultVersions === undefined ? {} : { defaultVersions }),
  });
}

const EMPTY_STATE: PackageStateSnapshot = deepFreeze({
  revision: 0,
  packages: {},
});

export function createPackageStateStore(
  options: PackageStateStoreOptions
): PackageStateStore {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.path !== "string" ||
    options.path.length === 0
  ) {
    throw new Error("package state store requires a non-empty path");
  }
  const path = options.path;
  const clock = options.clock ?? (() => new Date().toISOString());
  let state: PackageStateSnapshot | undefined;
  const { serialize } = createSerialQueue();

  const readDisk = async (): Promise<PackageStateSnapshot> => {
    let bytes: Uint8Array;
    try {
      bytes = await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return EMPTY_STATE;
      }
      throw new PackageStateError(
        "io_error",
        `package state could not be read: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return corrupt("package state is not valid JSON");
    }
    return parseSnapshot(parsed);
  };

  const writeAtomic = async (snapshot: PackageStateSnapshot): Promise<void> => {
    const directory = dirname(path);
    await mkdir(directory, { recursive: true });
    const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
    const handle = await open(temporary, "w");
    try {
      await handle.writeFile(JSON.stringify(snapshot, null, 2), "utf8");
      await handle.sync();
    } catch (error) {
      await rm(temporary, { force: true });
      throw new PackageStateError(
        "io_error",
        `package state could not be written: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    } finally {
      await handle.close();
    }
    try {
      await renameWithRetry({ rename }, temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw new PackageStateError(
        "io_error",
        `package state could not be committed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
    if (process.platform !== "win32") {
      const directoryHandle = await open(directory, "r");
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
    }
  };

  const applyValidated = async (
    next: PackageStateSnapshot
  ): Promise<void> => {
    const validated = parseSnapshot(next);
    await writeAtomic(validated);
    state = validated;
  };

  return {
    /**
     * v1 is single-writer per deployment (D6): the crash-recovery write is a
     * plain atomic replace, not a cross-process lock. Subsequent commits and
     * mutations still CAS on the on-disk revision.
     */
    async open() {
      if (state !== undefined) {
        return;
      }
      const disk = await readDisk();
      const normalized = normalizeCrashed(disk, clock());
      if (!normalized.changed) {
        state = disk;
        return;
      }
      const next: PackageStateSnapshot = {
        revision: disk.revision + 1,
        packages: normalized.packages,
        ...(disk.defaultVersions === undefined
          ? {}
          : { defaultVersions: disk.defaultVersions }),
      };
      await writeAtomic(next);
      state = next;
    },

    read() {
      if (state === undefined) {
        throw new PackageStateError(
          "state_corrupt",
          "package state store is not open"
        );
      }
      return state;
    },

    commit(next, expectedRevision) {
      return serialize(async () => {
        if (state === undefined) {
          throw new PackageStateError(
            "state_corrupt",
            "package state store is not open"
          );
        }
        const disk = await readDisk();
        if (disk.revision !== expectedRevision) {
          throw new PackageStateError(
            "state_conflict",
            `package state revision ${disk.revision} does not match expected ${expectedRevision}`
          );
        }
        if (next.revision !== expectedRevision + 1) {
          throw new PackageStateError(
            "state_conflict",
            "the committed revision must advance by exactly one"
          );
        }
        await applyValidated(next);
      });
    },

    mutate<T>(
      updater: (current: PackageStateSnapshot) => {
        readonly next: PackageStateSnapshot;
        readonly value: T;
      }
    ) {
      return serialize(async () => {
        if (state === undefined) {
          throw new PackageStateError(
            "state_corrupt",
            "package state store is not open"
          );
        }
        const disk = await readDisk();
        if (disk.revision !== state.revision) {
          throw new PackageStateError(
            "state_conflict",
            "package state changed outside this store"
          );
        }
        const { next, value } = updater(disk);
        if (next.revision !== disk.revision + 1) {
          throw new PackageStateError(
            "state_conflict",
            "the mutated revision must advance by exactly one"
          );
        }
        await applyValidated(next);
        return value;
      });
    },
  };
}

function normalizeCrashed(
  snapshot: PackageStateSnapshot,
  at: string
): {
  readonly changed: boolean;
  readonly packages: Readonly<Record<string, PackageRecord>>;
} {
  let changed = false;
  const packages: Record<string, PackageRecord> = {};
  for (const [packageId, record] of Object.entries(snapshot.packages)) {
    const failedState =
      record.state === "installing"
        ? "install_failed"
        : record.state === "uninstalling"
          ? "uninstall_failed"
          : undefined;
    if (failedState === undefined) {
      packages[packageId] = record;
      continue;
    }
    changed = true;
    packages[packageId] = deepFreeze({
      ...record,
      state: failedState,
      history: [
        ...record.history,
        {
          action: "crash_recovery",
          at,
          by: "composition",
          result: `${record.state} -> ${failedState}`,
        },
      ],
    });
  }
  return { changed, packages };
}
