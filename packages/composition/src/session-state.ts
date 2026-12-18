/**
 * Persisted Session runtime state (F3-T2).
 *
 * `sessions/<sessionKey>/state.json` records the state machine phase, the
 * core Session id, the partition and world resolved at creation, and the time
 * facts the operator console and the Driver need. It is separate from
 * `spec.json`: the spec is operator configuration, the state is observed
 * runtime history. Neither file is derived from model arguments.
 */

import type { Dirent } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import type { AdapterWorldIdentity } from "@ludensagent/composition/adapter-module";
import { createSerialQueue } from "@ludensagent/composition/packages/serialize";
import { assertSafePathSegment } from "@ludensagent/composition/path-segments";
import { readJsonFile, writeJsonAtomic } from "@ludensagent/composition/json-store";
import type { MemoryPartitionScope } from "@ludensagent/composition/stores";

export const SESSION_PHASES = [
  "created",
  "starting",
  "running",
  "paused",
  "degraded",
  "stopping",
  "stopped",
  "failed",
  "recovering",
] as const;

export type SessionPhase = (typeof SESSION_PHASES)[number];

export interface TimeInterval {
  readonly from: number;
  readonly to?: number;
}

export interface SessionStateRecord {
  readonly sessionKey: string;
  readonly phase: SessionPhase;
  readonly coreSessionId?: string;
  /**
   * Core Session id from which open workspaces should be carried over on the
   * next fresh-core restart. Persisted across failed restart attempts so a
   * transient startup error does not orphan prior workspaces, then cleared
   * once the new core Session is running.
   */
  readonly carryOverFromCoreSessionId?: string;
  readonly profileId: string;
  readonly profileRevision: number;
  readonly packageId: string;
  /** Pinned adapter package version bound to this Session (absent on legacy records). */
  readonly adapterVersion?: string;
  readonly worldKey: string;
  readonly memoryPartition: MemoryPartitionScope;
  readonly world: AdapterWorldIdentity;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastObservedAt?: number;
  readonly pausedIntervals: readonly TimeInterval[];
  readonly offlineIntervals: readonly TimeInterval[];
  /**
   * True once the Driver injected the operator brief into the first Run.
   * Persisted so a restart never re-injects the original brief.
   */
  readonly briefDelivered: boolean;
  /** Last Driver-observed Run end; absent before the first Run. */
  readonly lastRunEndedAt?: number;
  readonly lastError?: string;
}

export class SessionStateError extends Error {
  readonly code: "invalid_state" | "corrupt" | "not_found";

  constructor(code: SessionStateError["code"], message: string) {
    super(message);
    this.name = "SessionStateError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(message: string): never {
  throw new SessionStateError("invalid_state", message);
}

function corrupt(message: string): never {
  throw new SessionStateError("corrupt", message);
}

function requiredString(
  value: Record<string, unknown>,
  field: string,
  allowEmpty = false
): string {
  const entry = value[field];
  if (
    typeof entry !== "string" ||
    (!allowEmpty && entry.length === 0)
  ) {
    corrupt(`${field} must be a non-empty string`);
  }
  return entry;
}

function requiredNumber(
  value: Record<string, unknown>,
  field: string
): number {
  const entry = value[field];
  if (typeof entry !== "number" || !Number.isFinite(entry)) {
    corrupt(`${field} must be a finite number`);
  }
  return entry;
}

function optionalString(
  value: Record<string, unknown>,
  field: string
): string | undefined {
  const entry = value[field];
  if (entry === undefined) {
    return undefined;
  }
  if (typeof entry !== "string" || entry.length === 0) {
    corrupt(`${field} must be a non-empty string`);
  }
  return entry;
}

function intervals(
  value: Record<string, unknown>,
  field: string
): readonly TimeInterval[] {
  const entry = value[field];
  if (!Array.isArray(entry)) {
    corrupt(`${field} must be an array`);
  }
  return entry.map((item, index) => {
    if (!isRecord(item)) {
      corrupt(`${field}[${index}] must be an object`);
    }
    const from = requiredNumber(item, "from");
    const to =
      item.to === undefined
        ? undefined
        : requiredNumber(item, "to");
    if (to !== undefined && to < from) {
      corrupt(`${field}[${index}] ends before it starts`);
    }
    return { from, ...(to === undefined ? {} : { to }) };
  });
}

function partition(value: unknown): MemoryPartitionScope {
  if (!isRecord(value)) {
    corrupt("memoryPartition must be an object");
  }
  if (value.kind === "session") {
    return {
      kind: "session",
      sessionKey: requiredString(value, "sessionKey"),
    };
  }
  const profileId = requiredString(value, "profileId");
  if (value.kind === "shared") {
    return { kind: "shared", profileId };
  }
  if (value.kind === "world") {
    return {
      kind: "world",
      profileId,
      worldKey: requiredString(value, "worldKey"),
    };
  }
  corrupt("memoryPartition.kind must be session, world or shared");
}

function sameMemoryPartition(
  left: MemoryPartitionScope,
  right: MemoryPartitionScope
): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  if (left.kind === "session" && right.kind === "session") {
    return left.sessionKey === right.sessionKey;
  }
  if (left.kind === "shared" && right.kind === "shared") {
    return left.profileId === right.profileId;
  }
  if (left.kind === "world" && right.kind === "world") {
    return left.profileId === right.profileId && left.worldKey === right.worldKey;
  }
  return false;
}

function world(value: unknown): AdapterWorldIdentity {
  if (!isRecord(value)) {
    corrupt("world must be an object");
  }
  return {
    worldKey: requiredString(value, "worldKey"),
    worldId: requiredString(value, "worldId"),
    generation: requiredString(value, "generation"),
  };
}

function parseRecord(value: unknown): SessionStateRecord {
  if (!isRecord(value)) {
    corrupt("session state is not an object");
  }
  const phase = value.phase;
  if (
    typeof phase !== "string" ||
    !(SESSION_PHASES as readonly string[]).includes(phase)
  ) {
    corrupt("phase is not a known Session phase");
  }
  const createdAt = requiredNumber(value, "createdAt");
  const updatedAt = requiredNumber(value, "updatedAt");
  if (updatedAt < createdAt) {
    corrupt("updatedAt precedes createdAt");
  }
  const lastObservedAt =
    value.lastObservedAt === undefined
      ? undefined
      : requiredNumber(value, "lastObservedAt");
  const briefDelivered = value.briefDelivered;
  if (typeof briefDelivered !== "boolean") {
    corrupt("briefDelivered must be a boolean");
  }
  const lastRunEndedAt =
    value.lastRunEndedAt === undefined
      ? undefined
      : requiredNumber(value, "lastRunEndedAt");
  const coreSessionId = optionalString(value, "coreSessionId");
  const carryOverFromCoreSessionId = optionalString(
    value,
    "carryOverFromCoreSessionId"
  );
  const adapterVersion = optionalString(value, "adapterVersion");
  const lastError = optionalString(value, "lastError");
  return {
    sessionKey: requiredString(value, "sessionKey"),
    phase: phase as SessionPhase,
    ...(coreSessionId === undefined ? {} : { coreSessionId }),
    ...(carryOverFromCoreSessionId === undefined
      ? {}
      : { carryOverFromCoreSessionId }),
    profileId: requiredString(value, "profileId"),
    profileRevision: requiredNumber(value, "profileRevision"),
    packageId: requiredString(value, "packageId"),
    ...(adapterVersion === undefined ? {} : { adapterVersion }),
    worldKey: requiredString(value, "worldKey"),
    memoryPartition: partition(value.memoryPartition),
    world: world(value.world),
    createdAt,
    updatedAt,
    ...(lastObservedAt === undefined ? {} : { lastObservedAt }),
    pausedIntervals: intervals(value, "pausedIntervals"),
    offlineIntervals: intervals(value, "offlineIntervals"),
    briefDelivered,
    ...(lastRunEndedAt === undefined ? {} : { lastRunEndedAt }),
    ...(lastError === undefined ? {} : { lastError }),
  };
}

export function validateSessionState(
  value: unknown
): SessionStateRecord {
  const parsed = parseRecord(value);
  if (parsed.memoryPartition.kind === "session") {
    if (parsed.memoryPartition.sessionKey !== parsed.sessionKey) {
      corrupt("memoryPartition.sessionKey must match sessionKey");
    }
  } else {
    if (parsed.memoryPartition.profileId !== parsed.profileId) {
      corrupt("memoryPartition.profileId must match profileId");
    }
    if (
      parsed.memoryPartition.kind === "world" &&
      parsed.memoryPartition.worldKey !== parsed.worldKey
    ) {
      corrupt("memoryPartition.worldKey must match worldKey");
    }
  }
  if (parsed.world.worldKey !== parsed.worldKey) {
    corrupt("world.worldKey must match worldKey");
  }
  return parsed;
}

export interface SessionStateStoreOptions {
  readonly dataDir: string;
}

export interface SessionStateStore {
  create(record: SessionStateRecord): Promise<SessionStateRecord>;
  get(sessionKey: string): Promise<SessionStateRecord | null>;
  save(record: SessionStateRecord): Promise<SessionStateRecord>;
  list(): Promise<readonly SessionStateRecord[]>;
  /** Removes the persisted state file; false when it was already absent. */
  remove(sessionKey: string): Promise<boolean>;
}

export function createSessionStateStore(
  options: SessionStateStoreOptions
): SessionStateStore {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.dataDir !== "string" ||
    options.dataDir.length === 0
  ) {
    throw new SessionStateError(
      "invalid_state",
      "session state store requires a non-empty dataDir"
    );
  }
  const sessionsDir = join(options.dataDir, "sessions");
  const queue = createSerialQueue();
  const pathFor = (sessionKey: string): string =>
    join(sessionsDir, sessionKey, "state.json");

  const assertKey = (value: unknown): string =>
    assertSafePathSegment(value, "sessionKey");

  const get = async (
    rawSessionKey: string
  ): Promise<SessionStateRecord | null> => {
    const sessionKey = assertKey(rawSessionKey);
    let raw: unknown;
    try {
      raw = await readJsonFile(pathFor(sessionKey));
    } catch (error) {
      if (error instanceof SyntaxError) {
        corrupt(`session state ${sessionKey} is not valid JSON`);
      }
      throw error;
    }
    if (raw === undefined) {
      return null;
    }
    const record = validateSessionState(raw);
    if (record.sessionKey !== sessionKey) {
      corrupt(
        `session state ${sessionKey} contains sessionKey ${record.sessionKey}`
      );
    }
    return record;
  };

  const write = async (
    record: SessionStateRecord
  ): Promise<SessionStateRecord> => {
    const validated = validateSessionState(record);
    await writeJsonAtomic(pathFor(validated.sessionKey), validated);
    return validated;
  };

  return {
    create(record) {
      return queue.serialize(async () => {
        const sessionKey = assertKey(record.sessionKey);
        const existing = await get(sessionKey);
        if (existing !== null) {
          invalid(`session state ${sessionKey} already exists`);
        }
        return write(record);
      });
    },
    get,
    save(record) {
      return queue.serialize(async () => {
        const current = await get(record.sessionKey);
        if (current === null) {
          throw new SessionStateError(
            "not_found",
            `session state ${record.sessionKey} does not exist`
          );
        }
        // `profileRevision` is a version pin, not Session identity: an
        // operator Profile edit may be adopted on the next start/resume.
        if (
          current.profileId !== record.profileId ||
          current.packageId !== record.packageId ||
          current.worldKey !== record.worldKey ||
          current.world.worldId !== record.world.worldId ||
          current.world.generation !== record.world.generation ||
          !sameMemoryPartition(current.memoryPartition, record.memoryPartition)
        ) {
          invalid("persisted Session identity and partition must not change");
        }
        return write(record);
      });
    },
    remove(rawSessionKey) {
      return queue.serialize(async () => {
        const sessionKey = assertKey(rawSessionKey);
        const current = await get(sessionKey);
        if (current === null) {
          return false;
        }
        await rm(pathFor(sessionKey), { force: true });
        return true;
      });
    },
    async list() {
      let entries: Dirent[];
      try {
        entries = await readdir(sessionsDir, { withFileTypes: true });
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          (error as { code?: unknown }).code === "ENOENT"
        ) {
          return [];
        }
        throw error;
      }
      const records: SessionStateRecord[] = [];
      for (const entry of entries.sort((left, right) =>
        left.name.localeCompare(right.name)
      )) {
        if (!entry.isDirectory()) {
          continue;
        }
        const record = await get(entry.name);
        if (record !== null) {
          records.push(record);
        }
      }
      return records;
    },
  };
}
