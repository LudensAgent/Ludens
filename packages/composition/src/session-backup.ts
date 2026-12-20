/**
 * Session consistent backup, atomic rollback/restore, isolated cloning, and
 * unidirectional adapter version migration manager.
 *
 * Design invariants:
 * - Never copies WAL-mode SQLite files hot: releases cached store handles,
 *   drains read-only workers, checkpoints WAL, and snapshots via `VACUUM INTO`.
 * - Never packages global `<dataDir>/secrets/`.
 * - Never silently auto-deletes user backups.
 * - Never permits bare downgrades of an upgraded Session; downgrading is an
 *   atomic restore of a pre-upgrade backup (restoring data + version binding).
 * - Cloned Sessions allocate isolated `sessionKey`, session/adapter directories,
 *   and `per_session` `memoryPartition`, and drop `coreSessionId` /
 *   `carryOverFromCoreSessionId` so mutating or deleting a clone can never
 *   affect the source Session, while preserving `worldKey`, `world.worldId`,
 *   and `world.generation` by default so cloned spatial/world SQLite rows stay
 *   addressable under the same world identity.
 * - Migration preflight inspects Agent-authored Derived Skills read-only and
 *   never mutates or rewrites Agent skills.
 */

import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { renameWithRetry } from "@ludensagent/core/fs";
import type {
  AdapterCatalog,
  PackageLifecycle,
} from "@ludensagent/composition/packages";
import { comparePackageVersions } from "@ludensagent/composition/packages";
import { assertSafePathSegment } from "@ludensagent/composition/path-segments";
import type {
  PersistedSessionSpec,
  SessionSpec,
  SessionSpecStore,
} from "@ludensagent/composition/profiles";
import { validateSessionSpec } from "@ludensagent/composition/profiles";
import type {
  SessionStateRecord,
  SessionStateStore,
} from "@ludensagent/composition/session-state";
import type {
  DeploymentStores,
  MemoryPartitionScope,
} from "@ludensagent/composition/stores";

export type SessionBackupErrorCode =
  | "not_found"
  | "invalid_input"
  | "already_exists"
  | "session_running"
  | "maintenance_in_progress"
  | "shared_memory_in_use"
  | "downgrade_requires_rollback"
  | "adapter_version_missing"
  | "adapter_version_not_enabled"
  | "integrity_failed"
  | "io_error";

export class SessionBackupError extends Error {
  readonly code: SessionBackupErrorCode;

  constructor(code: SessionBackupErrorCode, message: string) {
    super(message);
    this.name = "SessionBackupError";
    this.code = code;
  }
}

export type SessionBackupKind = "manual" | "pre_upgrade";

export interface BackupFileIntegrity {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface SessionBackupManifest {
  readonly schemaVersion: 1;
  readonly backupId: string;
  readonly sessionKey: string;
  readonly kind: SessionBackupKind;
  readonly label?: string;
  readonly createdAt: string;
  readonly ludensVersion: string;
  readonly packageId: string;
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly profileId: string;
  readonly profileRevision: number;
  readonly worldKey: string;
  readonly worldId?: string;
  readonly worldGeneration?: string;
  readonly memoryPartition: MemoryPartitionScope;
  readonly memoryBackend: "sqlite" | "hindsight";
  readonly sharedPartition: boolean;
  readonly includesTraces: boolean;
  readonly coreSessionIds: readonly string[];
  readonly upgradeFromVersion?: string;
  readonly upgradeToVersion?: string;
  readonly totalBytes: number;
  readonly files: readonly BackupFileIntegrity[];
}

export interface SessionBackupSummary {
  readonly backupId: string;
  readonly sessionKey: string;
  readonly kind: SessionBackupKind;
  readonly label?: string;
  readonly createdAt: string;
  readonly ludensVersion: string;
  readonly packageId: string;
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly worldKey: string;
  readonly memoryPartition: MemoryPartitionScope;
  readonly memoryBackend: "sqlite" | "hindsight";
  readonly sharedPartition: boolean;
  readonly includesTraces: boolean;
  readonly upgradeFromVersion?: string;
  readonly upgradeToVersion?: string;
  readonly totalBytes: number;
  readonly backupPath: string;
  readonly canRollback: boolean;
  readonly missingAdapterVersion: boolean;
}

export interface SessionBackupListResult {
  readonly sessionKey: string;
  readonly totalBytes: number;
  readonly tracesBytes?: number;
  readonly availableDiskBytes?: number | null;
  readonly backups: readonly SessionBackupSummary[];
}

export interface CloneFromBackupOptions {
  readonly targetSessionKey?: string;
  readonly targetWorldKey?: string;
  readonly connectionOverride?: unknown;
  readonly startCloned?: boolean;
}

export interface CloneFromBackupResult {
  readonly sourceSessionKey: string;
  readonly backupId: string;
  readonly clonedSessionKey: string;
  readonly clonedWorldKey: string;
  readonly adapterVersion: string;
  readonly clonedStarted: boolean;
  readonly clonedStartError?: string;
}

export interface CreateBackupOptions {
  readonly kind?: SessionBackupKind;
  readonly label?: string;
  readonly includeTraces?: boolean;
  readonly stopIfRunning?: boolean;
  readonly resumeAfter?: boolean;
  readonly upgradeFromVersion?: string;
  readonly upgradeToVersion?: string;
}

export interface CreateBackupResult {
  readonly backup: SessionBackupSummary;
  readonly stoppedForBackup: boolean;
  readonly resumed: boolean;
  readonly resumeError?: string;
}

export interface RestoreBackupOptions {
  readonly stopIfRunning?: boolean;
  readonly resumeAfter?: boolean;
  readonly restoreSharedMemory?: boolean;
}

export interface RestoreBackupResult {
  readonly sessionKey: string;
  readonly backupId: string;
  readonly restoredAdapterVersion: string;
  readonly restoredSharedMemory: boolean;
  readonly resumed: boolean;
  readonly resumeError?: string;
}

export type SessionMigrationMode = "in_place" | "clone";

export interface MigrationBaseSkillDiff {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
}

export interface MigrationAffectedDerivedSkill {
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly dependsOn: readonly string[];
}

export interface SessionMigrationPlan {
  readonly sessionKey: string;
  readonly packageId: string;
  readonly mode: SessionMigrationMode;
  readonly currentVersion: string;
  readonly targetVersion: string;
  readonly targetEnabled: boolean;
  readonly isLive: boolean;
  readonly estimatedBackupBytes: number;
  readonly tracesBytes: number;
  readonly availableDiskBytes: number | null;
  readonly memoryPartition: MemoryPartitionScope;
  readonly memoryBackend: "sqlite" | "hindsight";
  readonly sharedPartition: boolean;
  readonly baseSkillDiff: MigrationBaseSkillDiff;
  readonly affectedDerivedSkills: readonly MigrationAffectedDerivedSkill[];
  readonly connectionConflictSessions: readonly string[];
  readonly warnings: readonly string[];
}

export interface ExecuteMigrationOptions {
  readonly targetVersion: string;
  readonly mode: SessionMigrationMode;
  readonly stopIfRunning?: boolean;
  readonly resumeAfter?: boolean;
  readonly includeTraces?: boolean;
  /** Clone mode only: new Session key (auto-generated when omitted). */
  readonly targetSessionKey?: string;
  /** Clone mode only: new worldKey (auto-generated when omitted). */
  readonly targetWorldKey?: string;
  /** Clone mode only: optional full or shallow-patched connection object (e.g. tweaked MC username). */
  readonly connectionOverride?: unknown;
  /** Clone mode only: start the newly cloned Session after creation. */
  readonly startCloned?: boolean;
}

export type ExecuteMigrationResult =
  | {
      readonly mode: "in_place";
      readonly sessionKey: string;
      readonly fromVersion: string;
      readonly toVersion: string;
      readonly backup: SessionBackupSummary;
      readonly resumed: boolean;
      readonly resumeError?: string;
    }
  | {
      readonly mode: "clone";
      readonly sourceSessionKey: string;
      readonly clonedSessionKey: string;
      readonly clonedWorldKey: string;
      readonly fromVersion: string;
      readonly toVersion: string;
      readonly sourceStoppedForSnapshot: boolean;
      readonly sourceResumed: boolean;
      readonly sourceResumeError?: string;
      readonly clonedStarted: boolean;
      readonly clonedStartError?: string;
    };

export interface SessionBackupManagerOptions {
  readonly dataDir: string;
  readonly ludensVersion?: string;
  readonly memoryBackend?: () => "sqlite" | "hindsight";
  readonly stores: DeploymentStores;
  readonly specs: SessionSpecStore;
  readonly states: SessionStateStore;
  readonly catalog: AdapterCatalog;
  readonly lifecycle: PackageLifecycle;
  readonly stopSession: (sessionKey: string) => Promise<void>;
  readonly startSession: (sessionKey: string) => Promise<void>;
  readonly rebindAdapterVersion: (
    sessionKey: string,
    adapterVersion: string
  ) => Promise<SessionStateRecord>;
  readonly suspendSupervision?: (sessionKey: string) => void;
  readonly resumeSupervision?: (sessionKey: string) => Promise<void> | void;
  /** Called before replacing SQLite files on disk so read-only workers release handles. */
  readonly beforeReplaceSqlite?: (sessionKey: string) => Promise<void>;
  readonly clock?: () => number;
  readonly generateId?: (prefix: string) => string;
}

export interface SessionBackupManager {
  isUnderMaintenance(sessionKey: string): boolean;
  listBackups(sessionKey: string): Promise<SessionBackupListResult>;
  countBackupsForPackageVersion(
    packageId: string,
    packageVersion: string
  ): Promise<number>;
  createBackup(
    sessionKey: string,
    options?: CreateBackupOptions
  ): Promise<CreateBackupResult>;
  restoreBackup(
    sessionKey: string,
    backupId: string,
    options?: RestoreBackupOptions
  ): Promise<RestoreBackupResult>;
  cloneFromBackup(
    sessionKey: string,
    backupId: string,
    options?: CloneFromBackupOptions
  ): Promise<CloneFromBackupResult>;
  deleteBackup(sessionKey: string, backupId: string): Promise<boolean>;
  planMigration(
    sessionKey: string,
    input: { readonly targetVersion: string; readonly mode: SessionMigrationMode }
  ): Promise<SessionMigrationPlan>;
  executeMigration(
    sessionKey: string,
    options: ExecuteMigrationOptions
  ): Promise<ExecuteMigrationResult>;
}

const LIVE_PHASES = new Set([
  "starting",
  "running",
  "paused",
  "degraded",
  "recovering",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

const SQLITE_SCHEMA_BACKUP_FILE = /\.(?:sqlite|db)\.pre-v\d+(?:-[0-9a-f-]+)?$/i;

function isSqliteSidecar(name: string): boolean {
  return (
    name.endsWith(".sqlite-wal") ||
    name.endsWith(".sqlite-shm") ||
    name.endsWith(".sqlite-journal") ||
    name.endsWith(".db-wal") ||
    name.endsWith(".db-shm") ||
    SQLITE_SCHEMA_BACKUP_FILE.test(name)
  );
}

function isSqliteFile(name: string): boolean {
  return name.endsWith(".sqlite") || name.endsWith(".db");
}

function toPosixRelative(root: string, fullPath: string): string {
  return relative(root, fullPath).split(sep).join("/");
}

async function sha256File(filePath: string): Promise<{
  readonly sha256: string;
  readonly bytes: number;
}> {
  const bytes = await readFile(filePath);
  const hash = createHash("sha256").update(bytes).digest("hex");
  return { sha256: `sha256:${hash}`, bytes: bytes.byteLength };
}

/**
 * Produces a self-contained single-file SQLite snapshot by checkpointing any
 * WAL frames and running `VACUUM INTO`. Falls back to checkpoint + direct copy
 * only when `VACUUM INTO` is not applicable (for example an empty placeholder).
 */
async function snapshotSqliteFile(
  srcPath: string,
  destPath: string
): Promise<void> {
  await mkdir(dirname(destPath), { recursive: true });
  await rm(destPath, { force: true });
  const info = await stat(srcPath);
  if (info.size === 0) {
    await copyFile(srcPath, destPath);
    return;
  }
  let db: DatabaseSync | undefined;
  let vacuumed = false;
  try {
    db = new DatabaseSync(srcPath);
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Non-WAL databases ignore checkpoint errors cleanly.
    }
    const escapedDest = destPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedDest}';`);
    vacuumed = true;
  } catch {
    vacuumed = false;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore double-close.
    }
  }
  if (!vacuumed) {
    await rm(destPath, { force: true });
    await copyFile(srcPath, destPath);
  }
}

async function copyDirectoryConsistent(
  srcDir: string,
  destDir: string,
  options?: { readonly excludeTopLevelDirs?: ReadonlySet<string> }
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(srcDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingError(error)) {
      return;
    }
    throw error;
  }
  await mkdir(destDir, { recursive: true });
  for (const entry of entries) {
    if (
      options?.excludeTopLevelDirs !== undefined &&
      options.excludeTopLevelDirs.has(entry.name)
    ) {
      continue;
    }
    if (isSqliteSidecar(entry.name)) {
      continue;
    }
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirectoryConsistent(srcPath, destPath);
    } else if (entry.isFile()) {
      if (isSqliteFile(entry.name)) {
        await snapshotSqliteFile(srcPath, destPath);
      } else {
        await copyFile(srcPath, destPath);
      }
    }
  }
}

async function copyDirectoryForRestore(
  srcDir: string,
  destDir: string
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(srcDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingError(error)) {
      return;
    }
    throw error;
  }
  await mkdir(destDir, { recursive: true });
  for (const entry of entries) {
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirectoryForRestore(srcPath, destPath);
    } else if (entry.isFile()) {
      if (isSqliteFile(entry.name)) {
        // Remove stale WAL/SHM sidecars before restoring the clean snapshot.
        await rm(`${destPath}-wal`, { force: true });
        await rm(`${destPath}-shm`, { force: true });
        await rm(`${destPath}-journal`, { force: true });
      }
      await copyFile(srcPath, destPath);
    }
  }
}

async function collectFileIntegrity(
  rootDir: string,
  currentDir = rootDir,
  out: BackupFileIntegrity[] = []
): Promise<readonly BackupFileIntegrity[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingError(error)) {
      return out;
    }
    throw error;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await collectFileIntegrity(rootDir, fullPath, out);
    } else if (entry.isFile()) {
      const { sha256, bytes } = await sha256File(fullPath);
      out.push({
        path: toPosixRelative(rootDir, fullPath),
        sha256,
        bytes,
      });
    }
  }
  return out;
}

async function measureDirectoryBytes(
  dirPath: string,
  options?: { readonly excludeTopLevelDirs?: ReadonlySet<string> }
): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    if (isMissingError(error)) {
      return 0;
    }
    throw error;
  }
  let total = 0;
  for (const entry of entries) {
    if (
      options?.excludeTopLevelDirs !== undefined &&
      options.excludeTopLevelDirs.has(entry.name)
    ) {
      continue;
    }
    if (isSqliteSidecar(entry.name)) {
      continue;
    }
    const fullPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await measureDirectoryBytes(fullPath);
    } else if (entry.isFile()) {
      const info = await stat(fullPath).catch(() => null);
      if (info !== null) {
        total += info.size;
      }
    }
  }
  return total;
}

function sharedMemoryFilePath(
  dataDir: string,
  scope: MemoryPartitionScope
): string | null {
  if (scope.kind === "world") {
    return join(
      dataDir,
      "profiles",
      assertSafePathSegment(scope.profileId, "profileId"),
      "memory",
      "world",
      `${assertSafePathSegment(scope.worldKey, "worldKey")}.sqlite`
    );
  }
  if (scope.kind === "shared") {
    return join(
      dataDir,
      "profiles",
      assertSafePathSegment(scope.profileId, "profileId"),
      "memory",
      "shared.sqlite"
    );
  }
  return null;
}

async function readAvailableDiskBytes(targetPath: string): Promise<number | null> {
  try {
    const fsInfo = await statfs(targetPath);
    return fsInfo.bavail * fsInfo.bsize;
  } catch {
    return null;
  }
}

function samePartition(
  left: MemoryPartitionScope,
  right: MemoryPartitionScope
): boolean {
  if (left.kind !== right.kind) return false;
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

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

function extractConnectionEndpointFingerprint(connection: unknown): string | null {
  if (!isRecord(connection)) return null;
  try {
    return JSON.stringify(canonicalizeValue(connection));
  } catch {
    return null;
  }
}

function formatBackupTimestamp(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

function isSafePathSegmentValue(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    assertSafePathSegment(value, "segment");
    return true;
  } catch {
    return false;
  }
}

function isSafeRelativePayloadPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.startsWith("/") || value.includes("\\") || isAbsolute(value)) {
    return false;
  }
  const parts = value.split("/");
  return parts.every(
    (part) =>
      part.length > 0 &&
      part !== "." &&
      part !== ".." &&
      !/[\u0000-\u001f]/.test(part)
  );
}

function parseMemoryPartitionScope(raw: unknown): MemoryPartitionScope | null {
  if (!isRecord(raw)) return null;
  if (raw["kind"] === "session" && isSafePathSegmentValue(raw["sessionKey"])) {
    return { kind: "session", sessionKey: raw["sessionKey"] };
  }
  if (raw["kind"] === "shared" && isSafePathSegmentValue(raw["profileId"])) {
    return { kind: "shared", profileId: raw["profileId"] };
  }
  if (
    raw["kind"] === "world" &&
    isSafePathSegmentValue(raw["profileId"]) &&
    isSafePathSegmentValue(raw["worldKey"])
  ) {
    return {
      kind: "world",
      profileId: raw["profileId"],
      worldKey: raw["worldKey"],
    };
  }
  return null;
}

const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/i;

function specWithOverrides(
  persisted: PersistedSessionSpec,
  overrides: {
    readonly sessionKey?: string;
    readonly adapterVersion?: string;
    readonly worldKey?: string;
    readonly connection?: unknown;
  }
): SessionSpec {
  return {
    sessionKey: overrides.sessionKey ?? persisted.sessionKey,
    profileId: persisted.profileId,
    profileRevision: persisted.profileRevision,
    packageId: persisted.packageId,
    ...(overrides.adapterVersion !== undefined
      ? { adapterVersion: overrides.adapterVersion }
      : persisted.adapterVersion === undefined
        ? {}
        : { adapterVersion: persisted.adapterVersion }),
    connection: overrides.connection ?? persisted.connection,
    worldKey: overrides.worldKey ?? persisted.worldKey,
    ...(persisted.brief === undefined ? {} : { brief: persisted.brief }),
    limits: persisted.limits,
    grants: persisted.grants,
    driver: persisted.driver,
    ...(persisted.debug === undefined ? {} : { debug: persisted.debug }),
    ...(persisted.affect === undefined ? {} : { affect: persisted.affect }),
    ...(persisted.actionThought === undefined
      ? {}
      : { actionThought: persisted.actionThought }),
    ...(persisted.externalSignals === undefined
      ? {}
      : { externalSignals: persisted.externalSignals }),
    ...(persisted.supervision === undefined
      ? {}
      : { supervision: persisted.supervision }),
    ...(persisted.retrospective === undefined
      ? {}
      : { retrospective: persisted.retrospective }),
  };
}

function parseManifest(raw: unknown): SessionBackupManifest | null {
  if (!isRecord(raw) || raw["schemaVersion"] !== 1) return null;
  const memoryPartition = parseMemoryPartitionScope(raw["memoryPartition"]);
  if (
    !isSafePathSegmentValue(raw["backupId"]) ||
    !isSafePathSegmentValue(raw["sessionKey"]) ||
    (raw["kind"] !== "manual" && raw["kind"] !== "pre_upgrade") ||
    typeof raw["createdAt"] !== "string" ||
    typeof raw["ludensVersion"] !== "string" ||
    typeof raw["packageId"] !== "string" ||
    raw["packageId"].length === 0 ||
    !isSafePathSegmentValue(raw["adapterId"]) ||
    typeof raw["adapterVersion"] !== "string" ||
    raw["adapterVersion"].length === 0 ||
    typeof raw["profileId"] !== "string" ||
    typeof raw["profileRevision"] !== "number" ||
    !isSafePathSegmentValue(raw["worldKey"]) ||
    memoryPartition === null ||
    (raw["memoryBackend"] !== "sqlite" && raw["memoryBackend"] !== "hindsight") ||
    typeof raw["sharedPartition"] !== "boolean" ||
    typeof raw["includesTraces"] !== "boolean" ||
    !Array.isArray(raw["coreSessionIds"]) ||
    !raw["coreSessionIds"].every((id) => isSafePathSegmentValue(id)) ||
    typeof raw["totalBytes"] !== "number" ||
    !Number.isFinite(raw["totalBytes"]) ||
    raw["totalBytes"] < 0 ||
    !Array.isArray(raw["files"])
  ) {
    return null;
  }
  const files: BackupFileIntegrity[] = [];
  for (const item of raw["files"]) {
    if (
      !isRecord(item) ||
      !isSafeRelativePayloadPath(item["path"]) ||
      typeof item["bytes"] !== "number" ||
      !Number.isFinite(item["bytes"]) ||
      item["bytes"] < 0 ||
      typeof item["sha256"] !== "string" ||
      !SHA256_DIGEST.test(item["sha256"])
    ) {
      return null;
    }
    files.push({
      path: item["path"],
      bytes: item["bytes"],
      sha256: item["sha256"],
    });
  }
  return {
    schemaVersion: 1,
    backupId: raw["backupId"],
    sessionKey: raw["sessionKey"],
    kind: raw["kind"],
    ...(typeof raw["label"] === "string" ? { label: raw["label"] } : {}),
    createdAt: raw["createdAt"],
    ludensVersion: raw["ludensVersion"],
    packageId: raw["packageId"],
    adapterId: raw["adapterId"],
    adapterVersion: raw["adapterVersion"],
    profileId: raw["profileId"],
    profileRevision: raw["profileRevision"],
    worldKey: raw["worldKey"],
    ...(typeof raw["worldId"] === "string" && raw["worldId"].length > 0
      ? { worldId: raw["worldId"] }
      : {}),
    ...(typeof raw["worldGeneration"] === "string" &&
    raw["worldGeneration"].length > 0
      ? { worldGeneration: raw["worldGeneration"] }
      : {}),
    memoryPartition,
    memoryBackend: raw["memoryBackend"],
    sharedPartition: raw["sharedPartition"],
    includesTraces: raw["includesTraces"],
    coreSessionIds: [...(raw["coreSessionIds"] as string[])],
    ...(typeof raw["upgradeFromVersion"] === "string"
      ? { upgradeFromVersion: raw["upgradeFromVersion"] }
      : {}),
    ...(typeof raw["upgradeToVersion"] === "string"
      ? { upgradeToVersion: raw["upgradeToVersion"] }
      : {}),
    totalBytes: raw["totalBytes"],
    files,
  };
}

export function createSessionBackupManager(
  options: SessionBackupManagerOptions
): SessionBackupManager {
  const clock = options.clock ?? Date.now;
  const ludensVersion = options.ludensVersion ?? "0.1.1";
  const memoryBackend = options.memoryBackend ?? (() => "sqlite");
  const maintenanceLocks = new Set<string>();

  const sessionBackupsRoot = (sessionKey: string): string =>
    join(
      options.dataDir,
      "backups",
      "sessions",
      assertSafePathSegment(sessionKey, "sessionKey")
    );

  const backupDirFor = (sessionKey: string, backupId: string): string =>
    join(
      sessionBackupsRoot(sessionKey),
      assertSafePathSegment(backupId, "backupId")
    );

  const withMaintenanceLock = async <T>(
    sessionKey: string,
    fn: () => Promise<T>
  ): Promise<T> => {
    assertSafePathSegment(sessionKey, "sessionKey");
    if (maintenanceLocks.has(sessionKey)) {
      throw new SessionBackupError(
        "maintenance_in_progress",
        `session "${sessionKey}" already has a backup, restore, or migration in progress`
      );
    }
    maintenanceLocks.add(sessionKey);
    try {
      return await fn();
    } finally {
      maintenanceLocks.delete(sessionKey);
    }
  };

  const resolveAdapterInfo = (
    packageId: string,
    adapterVersion: string | undefined
  ): { readonly adapterId: string; readonly version: string } => {
    const exact =
      adapterVersion !== undefined
        ? options.catalog.get(packageId, adapterVersion)
        : undefined;
    const entry =
      exact ??
      options.catalog.listVersions(packageId)[0] ??
      options.catalog.get(packageId);
    if (entry === undefined) {
      throw new SessionBackupError(
        "adapter_version_missing",
        adapterVersion === undefined
          ? `adapter package "${packageId}" is not installed`
          : `adapter "${packageId}@${adapterVersion}" is not installed`
      );
    }
    return {
      adapterId: entry.adapterId,
      version: adapterVersion ?? entry.packageVersion,
    };
  };

  const summaryFromManifest = async (
    manifest: SessionBackupManifest,
    dirPath: string
  ): Promise<SessionBackupSummary> => {
    const entry = options.catalog.get(
      manifest.packageId,
      manifest.adapterVersion
    );
    const catalogEntries = await options.lifecycle.listCatalog();
    const matched = catalogEntries.find(
      (item) =>
        item.packageId === manifest.packageId &&
        item.packageVersion === manifest.adapterVersion
    );
    const missingAdapterVersion = entry === undefined || matched === undefined;
    const canRollback =
      !missingAdapterVersion && matched.state === "enabled";
    return {
      backupId: manifest.backupId,
      sessionKey: manifest.sessionKey,
      kind: manifest.kind,
      ...(manifest.label === undefined ? {} : { label: manifest.label }),
      createdAt: manifest.createdAt,
      ludensVersion: manifest.ludensVersion,
      packageId: manifest.packageId,
      adapterId: manifest.adapterId,
      adapterVersion: manifest.adapterVersion,
      worldKey: manifest.worldKey,
      memoryPartition: manifest.memoryPartition,
      memoryBackend: manifest.memoryBackend,
      sharedPartition: manifest.sharedPartition,
      includesTraces: manifest.includesTraces,
      ...(manifest.upgradeFromVersion === undefined
        ? {}
        : { upgradeFromVersion: manifest.upgradeFromVersion }),
      ...(manifest.upgradeToVersion === undefined
        ? {}
        : { upgradeToVersion: manifest.upgradeToVersion }),
      totalBytes: manifest.totalBytes,
      backupPath: dirPath,
      canRollback,
      missingAdapterVersion,
    };
  };

  const releaseAllHandles = async (
    record: SessionStateRecord
  ): Promise<void> => {
    const ids = new Set<string>([record.sessionKey]);
    if (record.coreSessionId !== undefined) ids.add(record.coreSessionId);
    if (record.carryOverFromCoreSessionId !== undefined) {
      ids.add(record.carryOverFromCoreSessionId);
    }
    for (const id of ids) {
      await options.stores.releaseSession(id);
    }
    await options.stores.releaseMemoryPartition?.(record.memoryPartition);
    await options.beforeReplaceSqlite?.(record.sessionKey);
  };

  const performBackupLocked = async (
    sessionKey: string,
    createOpts: CreateBackupOptions = {}
  ): Promise<CreateBackupResult> => {
    const record = await options.states.get(sessionKey);
    const spec = await options.specs.get(sessionKey);
    if (record === null || spec === null) {
      throw new SessionBackupError(
        "not_found",
        `session "${sessionKey}" was not found`
      );
    }
    const wasLive = LIVE_PHASES.has(record.phase);
    if (wasLive && createOpts.stopIfRunning !== true) {
      throw new SessionBackupError(
        "session_running",
        `session "${sessionKey}" is ${record.phase}; stop it or pass stopIfRunning: true for a consistent backup`
      );
    }

    let stoppedForBackup = false;
    if (wasLive) {
      options.suspendSupervision?.(sessionKey);
      await options.stopSession(sessionKey);
      stoppedForBackup = true;
    }

    let backupSummary: SessionBackupSummary;
    try {
      const freshRecord = (await options.states.get(sessionKey)) ?? record;
      await releaseAllHandles(freshRecord);

      const { adapterId, version: adapterVersion } = resolveAdapterInfo(
        freshRecord.packageId,
        freshRecord.adapterVersion ?? spec.adapterVersion
      );
      const kind: SessionBackupKind = createOpts.kind ?? "manual";
      const includeTraces = createOpts.includeTraces === true;
      const nowMs = clock();
      const suffix =
        options.generateId !== undefined
          ? options.generateId("bak").replace(/[^0-9A-Za-z._-]/g, "")
          : randomUUID().slice(0, 8);
      const backupId =
        kind === "pre_upgrade" && createOpts.upgradeToVersion !== undefined
          ? `${formatBackupTimestamp(nowMs)}-pre_upgrade-${adapterVersion}-to-${createOpts.upgradeToVersion}-${suffix}`
          : `${formatBackupTimestamp(nowMs)}-${kind}-${suffix}`;

      const backupsRoot = sessionBackupsRoot(sessionKey);
      await mkdir(backupsRoot, { recursive: true });
      const stagingDir = join(backupsRoot, `.staging-${randomUUID().slice(0, 8)}`);
      const payloadDir = join(stagingDir, "payload");
      await mkdir(payloadDir, { recursive: true });

      try {
        // 1. Copy primary Session directory (excluding llm-traces unless opted in).
        const sessionDir = join(options.dataDir, "sessions", sessionKey);
        await copyDirectoryConsistent(sessionDir, join(payloadDir, "session"), {
          excludeTopLevelDirs: includeTraces ? undefined : new Set(["llm-traces"]),
        });

        // 2. Copy referenced core Session directories if distinct from sessionKey.
        const coreIds = new Set<string>();
        if (
          freshRecord.coreSessionId !== undefined &&
          freshRecord.coreSessionId !== sessionKey
        ) {
          coreIds.add(freshRecord.coreSessionId);
        }
        if (
          freshRecord.carryOverFromCoreSessionId !== undefined &&
          freshRecord.carryOverFromCoreSessionId !== sessionKey
        ) {
          coreIds.add(freshRecord.carryOverFromCoreSessionId);
        }
        for (const coreId of coreIds) {
          await copyDirectoryConsistent(
            join(options.dataDir, "sessions", coreId),
            join(payloadDir, "core-sessions", coreId)
          );
        }

        // 3. Copy adapter private directory (spatial.sqlite etc.).
        const adapterDir = join(
          options.dataDir,
          "adapters",
          adapterId,
          sessionKey
        );
        await copyDirectoryConsistent(adapterDir, join(payloadDir, "adapter"));

        // 4. Snapshot shared (world/shared) SQLite memory if applicable.
        const backend = memoryBackend();
        const sharedPartition = freshRecord.memoryPartition.kind !== "session";
        if (sharedPartition && backend === "sqlite") {
          const sharedPath = sharedMemoryFilePath(
            options.dataDir,
            freshRecord.memoryPartition
          );
          if (sharedPath !== null) {
            const exists = await stat(sharedPath).catch(() => null);
            if (exists !== null && exists.isFile()) {
              await snapshotSqliteFile(
                sharedPath,
                join(payloadDir, "shared-memory", "memory.sqlite")
              );
            }
          }
        }

        // 5. Compute integrity manifest and promote atomically.
        const files = await collectFileIntegrity(payloadDir);
        const totalBytes = files.reduce((sum, item) => sum + item.bytes, 0);
        const manifest: SessionBackupManifest = {
          schemaVersion: 1,
          backupId,
          sessionKey,
          kind,
          ...(createOpts.label !== undefined && createOpts.label.trim().length > 0
            ? { label: createOpts.label.trim() }
            : {}),
          createdAt: new Date(nowMs).toISOString(),
          ludensVersion,
          packageId: freshRecord.packageId,
          adapterId,
          adapterVersion,
          profileId: freshRecord.profileId,
          profileRevision: freshRecord.profileRevision,
          worldKey: freshRecord.worldKey,
          worldId: freshRecord.world.worldId,
          worldGeneration: freshRecord.world.generation,
          memoryPartition: freshRecord.memoryPartition,
          memoryBackend: backend,
          sharedPartition,
          includesTraces: includeTraces,
          coreSessionIds: [...coreIds],
          ...(createOpts.upgradeFromVersion === undefined
            ? {}
            : { upgradeFromVersion: createOpts.upgradeFromVersion }),
          ...(createOpts.upgradeToVersion === undefined
            ? {}
            : { upgradeToVersion: createOpts.upgradeToVersion }),
          totalBytes,
          files,
        };
        await writeFile(
          join(stagingDir, "backup-manifest.json"),
          `${JSON.stringify(manifest, null, 2)}\n`,
          "utf8"
        );
        const finalDir = backupDirFor(sessionKey, backupId);
        await renameWithRetry({ rename }, stagingDir, finalDir);
        backupSummary = await summaryFromManifest(manifest, finalDir);
      } catch (error) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      if (stoppedForBackup && createOpts.resumeAfter === true) {
        await options.startSession(sessionKey).catch(() => undefined);
        await options.resumeSupervision?.(sessionKey);
      }
      throw error;
    }

    let resumed = false;
    let resumeError: string | undefined;
    if (stoppedForBackup && createOpts.resumeAfter === true) {
      try {
        await options.startSession(sessionKey);
        await options.resumeSupervision?.(sessionKey);
        resumed = true;
      } catch (error) {
        resumeError = error instanceof Error ? error.message : String(error);
      }
    }

    return {
      backup: backupSummary,
      stoppedForBackup,
      resumed,
      ...(resumeError === undefined ? {} : { resumeError }),
    };
  };

  return {
    isUnderMaintenance(sessionKey) {
      return maintenanceLocks.has(sessionKey);
    },

    async listBackups(sessionKey) {
      const safeKey = assertSafePathSegment(sessionKey, "sessionKey");
      const root = sessionBackupsRoot(safeKey);
      const tracesDir = join(options.dataDir, "sessions", safeKey, "llm-traces");
      const [tracesBytes, availableDiskBytes] = await Promise.all([
        measureDirectoryBytes(tracesDir),
        readAvailableDiskBytes(options.dataDir),
      ]);
      let entries: Dirent[];
      try {
        entries = await readdir(root, { withFileTypes: true });
      } catch (error) {
        if (isMissingError(error)) {
          return {
            sessionKey: safeKey,
            totalBytes: 0,
            tracesBytes,
            availableDiskBytes,
            backups: [],
          };
        }
        throw error;
      }
      const summaries: SessionBackupSummary[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".staging-")) {
          continue;
        }
        const dirPath = join(root, entry.name);
        const rawText = await readFile(
          join(dirPath, "backup-manifest.json"),
          "utf8"
        ).catch(() => null);
        if (rawText === null) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          continue;
        }
        const manifest = parseManifest(parsed);
        if (manifest === null) continue;
        summaries.push(await summaryFromManifest(manifest, dirPath));
      }
      summaries.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      const totalBytes = summaries.reduce((sum, item) => sum + item.totalBytes, 0);
      return {
        sessionKey: safeKey,
        totalBytes,
        tracesBytes,
        availableDiskBytes,
        backups: summaries,
      };
    },

    async countBackupsForPackageVersion(packageId, packageVersion) {
      const sessionsRoot = join(options.dataDir, "backups", "sessions");
      let sessionDirs: Dirent[];
      try {
        sessionDirs = await readdir(sessionsRoot, { withFileTypes: true });
      } catch (error) {
        if (isMissingError(error)) {
          return 0;
        }
        throw error;
      }
      let count = 0;
      for (const sDir of sessionDirs) {
        if (!sDir.isDirectory()) continue;
        const backups = await readdir(join(sessionsRoot, sDir.name), {
          withFileTypes: true,
        }).catch(() => [] as Dirent[]);
        for (const bDir of backups) {
          if (!bDir.isDirectory() || bDir.name.startsWith(".staging-")) continue;
          const raw = await readFile(
            join(sessionsRoot, sDir.name, bDir.name, "backup-manifest.json"),
            "utf8"
          ).catch(() => null);
          if (raw === null) continue;
          try {
            const manifest = parseManifest(JSON.parse(raw));
            if (
              manifest !== null &&
              manifest.packageId === packageId &&
              manifest.adapterVersion === packageVersion
            ) {
              count += 1;
            }
          } catch {
            // Skip malformed backup manifests cleanly.
          }
        }
      }
      return count;
    },

    createBackup(sessionKey, createOpts) {
      return withMaintenanceLock(sessionKey, () =>
        performBackupLocked(sessionKey, createOpts)
      );
    },

    restoreBackup(sessionKey, backupId, restoreOpts = {}) {
      return withMaintenanceLock(sessionKey, async () => {
        const dirPath = backupDirFor(sessionKey, backupId);
        const rawManifest = await readFile(
          join(dirPath, "backup-manifest.json"),
          "utf8"
        ).catch(() => null);
        if (rawManifest === null) {
          throw new SessionBackupError(
            "not_found",
            `backup "${backupId}" for session "${sessionKey}" was not found`
          );
        }
        let parsedManifest: unknown;
        try {
          parsedManifest = JSON.parse(rawManifest);
        } catch {
          throw new SessionBackupError(
            "integrity_failed",
            `backup "${backupId}" manifest is not valid JSON`
          );
        }
        const manifest = parseManifest(parsedManifest);
        if (manifest === null || manifest.sessionKey !== sessionKey) {
          throw new SessionBackupError(
            "integrity_failed",
            `backup "${backupId}" manifest is invalid or belongs to another session`
          );
        }

        // 1. Verify target adapter version is installed and enabled before touching live data.
        const targetEntry = options.catalog.get(
          manifest.packageId,
          manifest.adapterVersion
        );
        const catalogEntries = await options.lifecycle.listCatalog();
        const lifecycleEntry = catalogEntries.find(
          (item) =>
            item.packageId === manifest.packageId &&
            item.packageVersion === manifest.adapterVersion
        );
        if (targetEntry === undefined || lifecycleEntry === undefined) {
          throw new SessionBackupError(
            "adapter_version_missing",
            `adapter "${manifest.packageId}@${manifest.adapterVersion}" is not installed; install it before restoring this backup`
          );
        }
        if (lifecycleEntry.state !== "enabled") {
          throw new SessionBackupError(
            "adapter_version_not_enabled",
            `adapter "${manifest.packageId}@${manifest.adapterVersion}" is ${lifecycleEntry.state}, not enabled`
          );
        }

        // 2. Verify SHA-256 of every archived payload file before mutating live files.
        const payloadDir = resolve(join(dirPath, "payload"));
        for (const expected of manifest.files) {
          const targetPath = resolve(join(payloadDir, ...expected.path.split("/")));
          if (!targetPath.startsWith(`${payloadDir}${sep}`)) {
            throw new SessionBackupError(
              "integrity_failed",
              `backup file "${expected.path}" escapes payload directory`
            );
          }
          const actual = await sha256File(targetPath).catch(() => null);
          if (
            actual === null ||
            actual.sha256 !== expected.sha256 ||
            actual.bytes !== expected.bytes
          ) {
            throw new SessionBackupError(
              "integrity_failed",
              `backup file "${expected.path}" failed SHA-256 verification`
            );
          }
        }

        // 3. Check shared memory partition safety when restoreSharedMemory is requested.
        const wantSharedMemory =
          manifest.sharedPartition && restoreOpts.restoreSharedMemory === true;
        if (wantSharedMemory) {
          const allStates = await options.states.list();
          const conflicting = allStates.filter(
            (other) =>
              other.sessionKey !== sessionKey &&
              LIVE_PHASES.has(other.phase) &&
              samePartition(other.memoryPartition, manifest.memoryPartition)
          );
          if (conflicting.length > 0) {
            throw new SessionBackupError(
              "shared_memory_in_use",
              `cannot restore shared memory partition while sibling session(s) are running: ${conflicting
                .map((s) => s.sessionKey)
                .join(", ")}`
            );
          }
        }

        // 4. Stop target Session if running.
        const currentRecord = await options.states.get(sessionKey);
        const wasLive = currentRecord !== null && LIVE_PHASES.has(currentRecord.phase);
        if (wasLive && restoreOpts.stopIfRunning !== true) {
          throw new SessionBackupError(
            "session_running",
            `session "${sessionKey}" is ${currentRecord.phase}; stop it or pass stopIfRunning: true to restore`
          );
        }
        if (wasLive) {
          options.suspendSupervision?.(sessionKey);
          await options.stopSession(sessionKey);
        }

        const latestRecord = (await options.states.get(sessionKey)) ?? currentRecord;
        if (latestRecord !== null) {
          await releaseAllHandles(latestRecord);
        }
        await options.stores.releaseMemoryPartition?.(manifest.memoryPartition);
        await options.beforeReplaceSqlite?.(sessionKey);

        // 5. Stage all restored directories first, then atomically swap with rollback on failure.
        const txToken = randomUUID().slice(0, 8);
        const liveSessionDir = join(options.dataDir, "sessions", sessionKey);
        const liveAdapterDir = join(
          options.dataDir,
          "adapters",
          manifest.adapterId,
          sessionKey
        );
        const swapTargets: {
          readonly liveDir: string;
          readonly payloadSubdir: string;
          readonly stagedDir: string;
          readonly prevDir: string;
          existedBefore: boolean;
          movedAside: boolean;
          placedNew: boolean;
        }[] = [
          {
            liveDir: liveSessionDir,
            payloadSubdir: join(payloadDir, "session"),
            stagedDir: `${liveSessionDir}.restore-stage-${txToken}`,
            prevDir: `${liveSessionDir}.restore-prev-${txToken}`,
            existedBefore: false,
            movedAside: false,
            placedNew: false,
          },
          ...manifest.coreSessionIds.map((coreId) => {
            const liveCoreDir = join(options.dataDir, "sessions", coreId);
            return {
              liveDir: liveCoreDir,
              payloadSubdir: join(payloadDir, "core-sessions", coreId),
              stagedDir: `${liveCoreDir}.restore-stage-${txToken}`,
              prevDir: `${liveCoreDir}.restore-prev-${txToken}`,
              existedBefore: false,
              movedAside: false,
              placedNew: false,
            };
          }),
          {
            liveDir: liveAdapterDir,
            payloadSubdir: join(payloadDir, "adapter"),
            stagedDir: `${liveAdapterDir}.restore-stage-${txToken}`,
            prevDir: `${liveAdapterDir}.restore-prev-${txToken}`,
            existedBefore: false,
            movedAside: false,
            placedNew: false,
          },
        ];

        const archivedShared = join(payloadDir, "shared-memory", "memory.sqlite");
        const targetShared =
          wantSharedMemory && manifest.memoryBackend === "sqlite"
            ? sharedMemoryFilePath(options.dataDir, manifest.memoryPartition)
            : null;
        const archivedSharedInfo =
          targetShared !== null
            ? await stat(archivedShared).catch(() => null)
            : null;
        const willRestoreShared =
          targetShared !== null &&
          archivedSharedInfo !== null &&
          archivedSharedInfo.isFile();
        const stagedSharedFile = willRestoreShared
          ? `${targetShared}.restore-stage-${txToken}`
          : null;
        const prevSharedFile = willRestoreShared
          ? `${targetShared}.restore-prev-${txToken}`
          : null;
        let sharedMovedAside = false;
        let sharedPlacedNew = false;
        let movedTracesIntoLive = false;

        try {
          // Phase A: Materialize every payload into sibling staging paths before touching live paths.
          for (const target of swapTargets) {
            await mkdir(dirname(target.stagedDir), { recursive: true });
            const srcExists = await stat(target.payloadSubdir).catch(() => null);
            if (srcExists !== null && srcExists.isDirectory()) {
              await copyDirectoryForRestore(target.payloadSubdir, target.stagedDir);
            } else {
              await mkdir(target.stagedDir, { recursive: true });
            }
          }
          if (willRestoreShared && targetShared !== null && stagedSharedFile !== null) {
            await mkdir(dirname(targetShared), { recursive: true });
            await copyFile(archivedShared, stagedSharedFile);
          }

          // Phase B: Atomically move existing live dirs aside, then rename staged dirs into place.
          for (const target of swapTargets) {
            const liveStat = await stat(target.liveDir).catch(() => null);
            target.existedBefore = liveStat !== null;
            if (target.existedBefore) {
              await renameWithRetry({ rename }, target.liveDir, target.prevDir);
              target.movedAside = true;
            }
            await renameWithRetry({ rename }, target.stagedDir, target.liveDir);
            target.placedNew = true;
          }

          // Preserve live llm-traces if the backup intentionally excluded traces.
          if (!manifest.includesTraces && swapTargets[0]!.movedAside) {
            const prevTraces = join(swapTargets[0]!.prevDir, "llm-traces");
            const tracesStat = await stat(prevTraces).catch(() => null);
            if (tracesStat !== null && tracesStat.isDirectory()) {
              await renameWithRetry(
                { rename },
                prevTraces,
                join(liveSessionDir, "llm-traces")
              );
              movedTracesIntoLive = true;
            }
          }

          if (
            willRestoreShared &&
            targetShared !== null &&
            stagedSharedFile !== null &&
            prevSharedFile !== null
          ) {
            const existingShared = await stat(targetShared).catch(() => null);
            if (existingShared !== null) {
              await renameWithRetry({ rename }, targetShared, prevSharedFile);
              sharedMovedAside = true;
            }
            await rm(`${targetShared}-wal`, { force: true });
            await rm(`${targetShared}-shm`, { force: true });
            await renameWithRetry({ rename }, stagedSharedFile, targetShared);
            sharedPlacedNew = true;
          }

          // Phase C: Normalize restored state to stopped and pin the exact backed-up adapterVersion.
          const restoredState = await options.states.get(sessionKey);
          if (restoredState !== null) {
            await options.states.save({
              ...restoredState,
              phase: "stopped",
              adapterVersion: manifest.adapterVersion,
              updatedAt: clock(),
            });
          }
          const restoredSpec = await options.specs.get(sessionKey);
          if (
            restoredSpec !== null &&
            restoredSpec.adapterVersion !== manifest.adapterVersion
          ) {
            await options.specs.update(
              sessionKey,
              restoredSpec.revision,
              specWithOverrides(restoredSpec, {
                adapterVersion: manifest.adapterVersion,
              })
            );
          }
        } catch (error) {
          // Roll back any swapped paths so live session data is never lost on mid-restore failure.
          if (movedTracesIntoLive) {
            await renameWithRetry(
              { rename },
              join(liveSessionDir, "llm-traces"),
              join(swapTargets[0]!.prevDir, "llm-traces")
            ).catch(() => undefined);
          }
          if (sharedPlacedNew && targetShared !== null) {
            await rm(targetShared, { force: true }).catch(() => undefined);
          }
          if (sharedMovedAside && prevSharedFile !== null && targetShared !== null) {
            await renameWithRetry({ rename }, prevSharedFile, targetShared).catch(
              () => undefined
            );
          }
          if (stagedSharedFile !== null) {
            await rm(stagedSharedFile, { force: true }).catch(() => undefined);
          }
          for (const target of [...swapTargets].reverse()) {
            if (target.placedNew) {
              await rm(target.liveDir, { recursive: true, force: true }).catch(
                () => undefined
              );
            }
            if (target.movedAside) {
              await renameWithRetry({ rename }, target.prevDir, target.liveDir).catch(
                () => undefined
              );
            }
            await rm(target.stagedDir, { recursive: true, force: true }).catch(
              () => undefined
            );
          }
          throw error;
        }

        // Phase D: Clean up `.restore-prev-*` backups only after all swaps & metadata writes succeeded.
        for (const target of swapTargets) {
          if (target.movedAside) {
            await rm(target.prevDir, { recursive: true, force: true }).catch(
              () => undefined
            );
          }
        }
        if (sharedMovedAside && prevSharedFile !== null) {
          await rm(prevSharedFile, { force: true }).catch(() => undefined);
        }
        const restoredSharedMemory = sharedPlacedNew;

        let resumed = false;
        let resumeError: string | undefined;
        if (wasLive && restoreOpts.resumeAfter === true) {
          try {
            await options.startSession(sessionKey);
            await options.resumeSupervision?.(sessionKey);
            resumed = true;
          } catch (error) {
            resumeError = error instanceof Error ? error.message : String(error);
          }
        }

        return {
          sessionKey,
          backupId,
          restoredAdapterVersion: manifest.adapterVersion,
          restoredSharedMemory,
          resumed,
          ...(resumeError === undefined ? {} : { resumeError }),
        };
      });
    },

    cloneFromBackup(sessionKey, backupId, cloneOpts = {}) {
      return withMaintenanceLock(sessionKey, async () => {
        const dirPath = backupDirFor(sessionKey, backupId);
        const rawManifest = await readFile(
          join(dirPath, "backup-manifest.json"),
          "utf8"
        ).catch(() => null);
        if (rawManifest === null) {
          throw new SessionBackupError(
            "not_found",
            `backup "${backupId}" for session "${sessionKey}" was not found`
          );
        }
        let parsedManifest: unknown;
        try {
          parsedManifest = JSON.parse(rawManifest);
        } catch {
          throw new SessionBackupError(
            "integrity_failed",
            `backup "${backupId}" manifest is not valid JSON`
          );
        }
        const manifest = parseManifest(parsedManifest);
        if (manifest === null || manifest.sessionKey !== sessionKey) {
          throw new SessionBackupError(
            "integrity_failed",
            `backup "${backupId}" manifest is invalid or belongs to another session`
          );
        }

        // Verify adapter version is installed and enabled.
        const targetEntry = options.catalog.get(
          manifest.packageId,
          manifest.adapterVersion
        );
        const catalogEntries = await options.lifecycle.listCatalog();
        const lifecycleEntry = catalogEntries.find(
          (item) =>
            item.packageId === manifest.packageId &&
            item.packageVersion === manifest.adapterVersion
        );
        if (targetEntry === undefined || lifecycleEntry === undefined) {
          throw new SessionBackupError(
            "adapter_version_missing",
            `adapter "${manifest.packageId}@${manifest.adapterVersion}" is not installed`
          );
        }
        if (lifecycleEntry.state !== "enabled") {
          throw new SessionBackupError(
            "adapter_version_not_enabled",
            `adapter "${manifest.packageId}@${manifest.adapterVersion}" is ${lifecycleEntry.state}, not enabled`
          );
        }

        // Verify SHA-256 of every archived payload file.
        const payloadDir = resolve(join(dirPath, "payload"));
        for (const expected of manifest.files) {
          const targetPath = resolve(join(payloadDir, ...expected.path.split("/")));
          if (!targetPath.startsWith(`${payloadDir}${sep}`)) {
            throw new SessionBackupError(
              "integrity_failed",
              `backup file "${expected.path}" escapes payload directory`
            );
          }
          const actual = await sha256File(targetPath).catch(() => null);
          if (
            actual === null ||
            actual.sha256 !== expected.sha256 ||
            actual.bytes !== expected.bytes
          ) {
            throw new SessionBackupError(
              "integrity_failed",
              `backup file "${expected.path}" failed SHA-256 verification`
            );
          }
        }

        const safeVersionSlug = manifest.adapterVersion.replace(/[^0-9A-Za-z._-]/g, "-");
        const targetSessionKey = assertSafePathSegment(
          cloneOpts.targetSessionKey?.trim() ||
            `${sessionKey}-bak-${safeVersionSlug}-${randomUUID().slice(0, 4)}`,
          "targetSessionKey"
        );
        const targetWorldKey = assertSafePathSegment(
          cloneOpts.targetWorldKey?.trim() || manifest.worldKey,
          "targetWorldKey"
        );
        if (
          (await options.states.get(targetSessionKey)) !== null ||
          (await options.specs.get(targetSessionKey)) !== null
        ) {
          throw new SessionBackupError(
            "already_exists",
            `target clone session "${targetSessionKey}" already exists`
          );
        }

        // Read backed-up spec.json and state.json from payload (fallback to current records if needed).
        const archivedSpecRaw = await readFile(
          join(payloadDir, "session", "spec.json"),
          "utf8"
        ).catch(() => null);
        const archivedStateRaw = await readFile(
          join(payloadDir, "session", "state.json"),
          "utf8"
        ).catch(() => null);
        const archivedState: SessionStateRecord | null =
          archivedStateRaw !== null
            ? (JSON.parse(archivedStateRaw) as SessionStateRecord)
            : await options.states.get(sessionKey);
        const sourceSpec: PersistedSessionSpec | null =
          archivedSpecRaw !== null
            ? (JSON.parse(archivedSpecRaw) as PersistedSessionSpec)
            : await options.specs.get(sessionKey);
        if (sourceSpec === null) {
          throw new SessionBackupError(
            "integrity_failed",
            `backup "${backupId}" is missing session spec metadata`
          );
        }
        const sourceWorldId =
          manifest.worldId ?? archivedState?.world?.worldId ?? manifest.worldKey;
        const sourceWorldGeneration =
          manifest.worldGeneration ?? archivedState?.world?.generation ?? "default";

        const cloneSessionDir = join(options.dataDir, "sessions", targetSessionKey);
        const cloneAdapterDir = join(
          options.dataDir,
          "adapters",
          manifest.adapterId,
          targetSessionKey
        );
        try {
          await copyDirectoryForRestore(
            join(payloadDir, "session"),
            cloneSessionDir
          );
          // Remove copied source spec/state before creating clean isolated records.
          await rm(join(cloneSessionDir, "spec.json"), { force: true });
          await rm(join(cloneSessionDir, "state.json"), { force: true });
          // If the backup captured a shared (per_world/shared) SQLite memory DB,
          // seed the clone's isolated per-session `memory.sqlite` from it.
          const backedUpSharedMem = join(payloadDir, "shared-memory", "memory.sqlite");
          const sharedMemInfo = await stat(backedUpSharedMem).catch(() => null);
          if (sharedMemInfo !== null && sharedMemInfo.isFile()) {
            await copyFile(backedUpSharedMem, join(cloneSessionDir, "memory.sqlite"));
          }
          await copyDirectoryForRestore(
            join(payloadDir, "adapter"),
            cloneAdapterDir
          );

          const mergedConnection =
            cloneOpts.connectionOverride === undefined
              ? sourceSpec.connection
              : isRecord(sourceSpec.connection) && isRecord(cloneOpts.connectionOverride)
                ? { ...sourceSpec.connection, ...cloneOpts.connectionOverride }
                : cloneOpts.connectionOverride;
          const cloneSpecInput = validateSessionSpec(
            specWithOverrides(sourceSpec, {
              sessionKey: targetSessionKey,
              adapterVersion: manifest.adapterVersion,
              worldKey: targetWorldKey,
              connection: mergedConnection,
            })
          );
          const persistedCloneSpec = await options.specs.create(cloneSpecInput, {
            profileId: sourceSpec.profileId,
            memoryScope: "per_session",
            revision: sourceSpec.profileRevision,
          });
          const nowMs = clock();
          await options.states.create({
            sessionKey: persistedCloneSpec.sessionKey,
            phase: "stopped",
            profileId: persistedCloneSpec.profileId,
            profileRevision: persistedCloneSpec.profileRevision,
            packageId: persistedCloneSpec.packageId,
            adapterVersion: manifest.adapterVersion,
            worldKey: targetWorldKey,
            memoryPartition: { kind: "session", sessionKey: targetSessionKey },
            world: {
              worldKey: targetWorldKey,
              worldId:
                targetWorldKey === manifest.worldKey
                  ? sourceWorldId
                  : targetWorldKey,
              generation: sourceWorldGeneration,
            },
            createdAt: nowMs,
            updatedAt: nowMs,
            pausedIntervals: [],
            offlineIntervals: [],
            briefDelivered: archivedState?.briefDelivered ?? true,
          });
        } catch (error) {
          await rm(cloneSessionDir, { recursive: true, force: true }).catch(() => undefined);
          await rm(cloneAdapterDir, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }

        let clonedStarted = false;
        let clonedStartError: string | undefined;
        if (cloneOpts.startCloned === true) {
          try {
            await options.startSession(targetSessionKey);
            clonedStarted = true;
          } catch (error) {
            clonedStartError =
              error instanceof Error ? error.message : String(error);
          }
        }

        return {
          sourceSessionKey: sessionKey,
          backupId,
          clonedSessionKey: targetSessionKey,
          clonedWorldKey: targetWorldKey,
          adapterVersion: manifest.adapterVersion,
          clonedStarted,
          ...(clonedStartError === undefined ? {} : { clonedStartError }),
        };
      });
    },

    deleteBackup(sessionKey, backupId) {
      return withMaintenanceLock(sessionKey, async () => {
        const dirPath = backupDirFor(sessionKey, backupId);
        const exists = await stat(dirPath).catch(() => null);
        if (exists === null) {
          return false;
        }
        await rm(dirPath, { recursive: true, force: true });
        return true;
      });
    },

    async planMigration(sessionKey, input) {
      const record = await options.states.get(sessionKey);
      const spec = await options.specs.get(sessionKey);
      if (record === null || spec === null) {
        throw new SessionBackupError(
          "not_found",
          `session "${sessionKey}" was not found`
        );
      }
      const { adapterId, version: currentVersion } = resolveAdapterInfo(
        record.packageId,
        record.adapterVersion ?? spec.adapterVersion
      );
      const targetVersion = input.targetVersion.trim();
      if (targetVersion.length === 0) {
        throw new SessionBackupError(
          "invalid_input",
          "targetVersion must be a non-empty string"
        );
      }
      if (
        input.mode === "in_place" &&
        comparePackageVersions(targetVersion, currentVersion) <= 0
      ) {
        throw new SessionBackupError(
          "downgrade_requires_rollback",
          `in-place migration only supports upgrades (${currentVersion} -> ${targetVersion} is not an upgrade); restore a pre-upgrade backup to roll back`
        );
      }

      const catalogEntries = await options.lifecycle.listCatalog();
      const targetCatalog = catalogEntries.find(
        (item) =>
          item.packageId === record.packageId &&
          item.packageVersion === targetVersion
      );
      if (targetCatalog === undefined) {
        throw new SessionBackupError(
          "adapter_version_missing",
          `target adapter "${record.packageId}@${targetVersion}" is not installed`
        );
      }
      const targetEnabled = targetCatalog.state === "enabled";

      // Compute Base Skill diff between current and target adapter versions.
      const [currentDetail, targetDetail] = await Promise.all([
        options.lifecycle.inspect(record.packageId, currentVersion),
        options.lifecycle.inspect(record.packageId, targetVersion),
      ]);
      const currentSkills = new Map<string, string>();
      for (const reg of currentDetail.record?.baseRegistrations ?? []) {
        currentSkills.set(
          `${reg.skillRef.namespace}/${reg.skillRef.skillId}`,
          `${reg.skillRef.version}:${reg.skillRef.contentHash}`
        );
      }
      const targetSkills = new Map<string, string>();
      for (const reg of targetDetail.record?.baseRegistrations ?? []) {
        targetSkills.set(
          `${reg.skillRef.namespace}/${reg.skillRef.skillId}`,
          `${reg.skillRef.version}:${reg.skillRef.contentHash}`
        );
      }
      const added: string[] = [];
      const changed: string[] = [];
      const removed: string[] = [];
      for (const [id, sig] of targetSkills.entries()) {
        const prev = currentSkills.get(id);
        if (prev === undefined) added.push(id);
        else if (prev !== sig) changed.push(id);
      }
      for (const id of currentSkills.keys()) {
        if (!targetSkills.has(id)) removed.push(id);
      }
      const impactedIds = new Set([...changed, ...removed]);

      // Read-only scan of Agent-authored Derived Skills referencing changed/removed Base Skills.
      const affectedDerivedSkills: MigrationAffectedDerivedSkill[] = [];
      if (impactedIds.size > 0) {
        try {
          const sessionRegistry = await options.stores.getSessionRegistry(sessionKey);
          const namespaces = [
            ...new Set([
              ...spec.grants.allowedNamespaces,
              ...(currentDetail.record?.baseRegistrations.map(
                (r) => r.skillRef.namespace
              ) ?? []),
            ]),
          ];
          if (namespaces.length > 0) {
            const readCtx = {
              actorId: "migration-preflight",
              source: "composition" as const,
              permissions: ["registry.read" as const],
              readableNamespaces: namespaces,
            };
            const summaries = await sessionRegistry.listAuthorized(
              { namespaces, includeCandidates: false },
              readCtx
            );
            for (const summary of summaries) {
              if (summary.kind !== "derived") continue;
              const view = await sessionRegistry
                .getExact(
                  {
                    namespace: summary.namespace,
                    skillId: summary.skillId,
                    version: summary.version,
                    contentHash: summary.contentHash,
                  },
                  readCtx
                )
                .catch(() => null);
              if (view === null || view.definition.kind !== "derived") continue;
              const hits = view.definition.dependencyRefs
                .map((dep) => `${dep.namespace}/${dep.skillId}`)
                .filter((id) => impactedIds.has(id));
              if (hits.length > 0) {
                affectedDerivedSkills.push({
                  namespace: summary.namespace,
                  skillId: summary.skillId,
                  version: summary.version,
                  dependsOn: [...new Set(hits)],
                });
              }
            }
          }
        } catch {
          // Preflight scan is strictly read-only and best-effort.
        }
      }

      // Measure disk footprint and available space.
      const sessionDir = join(options.dataDir, "sessions", sessionKey);
      const adapterDir = join(options.dataDir, "adapters", adapterId, sessionKey);
      const [sessionBytes, tracesBytes, adapterBytes] = await Promise.all([
        measureDirectoryBytes(sessionDir, {
          excludeTopLevelDirs: new Set(["llm-traces"]),
        }),
        measureDirectoryBytes(join(sessionDir, "llm-traces")),
        measureDirectoryBytes(adapterDir),
      ]);
      const availableDiskBytes = await readAvailableDiskBytes(options.dataDir);

      // Detect matching connection endpoint across other Sessions (to prevent MC kick loops).
      const myEndpoint = extractConnectionEndpointFingerprint(spec.connection);
      const allSpecs = await options.specs.list();
      const connectionConflictSessions: string[] = [];
      if (myEndpoint !== null) {
        for (const other of allSpecs) {
          if (other.sessionKey === sessionKey) continue;
          if (extractConnectionEndpointFingerprint(other.connection) === myEndpoint) {
            connectionConflictSessions.push(other.sessionKey);
          }
        }
      }

      const backend = memoryBackend();
      const sharedPartition = record.memoryPartition.kind !== "session";
      const warnings: string[] = [];
      if (!targetEnabled) {
        warnings.push(
          `Adapter ${record.packageId}@${targetVersion} is installed but not enabled.`
        );
      }
      if (backend === "hindsight") {
        warnings.push(
          "Memory backend is Hindsight; remote memory banks are external and not included in local backup archives."
        );
      }
      if (sharedPartition) {
        warnings.push(
          `This session uses a shared memory partition (${record.memoryPartition.kind}); restoring shared memory later requires stopping sibling sessions.`
        );
      }
      if (input.mode === "clone") {
        warnings.push(
          "Cloned sessions isolate Ludens storage, worldKey, and memory; if both sessions connect to the same live game server, adjust username and note they share the server world."
        );
      }

      return {
        sessionKey,
        packageId: record.packageId,
        mode: input.mode,
        currentVersion,
        targetVersion,
        targetEnabled,
        isLive: LIVE_PHASES.has(record.phase),
        estimatedBackupBytes: sessionBytes + adapterBytes,
        tracesBytes,
        availableDiskBytes,
        memoryPartition: record.memoryPartition,
        memoryBackend: backend,
        sharedPartition,
        baseSkillDiff: {
          added: added.sort(),
          changed: changed.sort(),
          removed: removed.sort(),
        },
        affectedDerivedSkills,
        connectionConflictSessions,
        warnings,
      };
    },

    executeMigration(sessionKey, execOpts) {
      return withMaintenanceLock(sessionKey, async () => {
        const record = await options.states.get(sessionKey);
        const spec = await options.specs.get(sessionKey);
        if (record === null || spec === null) {
          throw new SessionBackupError(
            "not_found",
            `session "${sessionKey}" was not found`
          );
        }
        const { adapterId, version: currentVersion } = resolveAdapterInfo(
          record.packageId,
          record.adapterVersion ?? spec.adapterVersion
        );
        const targetVersion = execOpts.targetVersion.trim();
        const catalogEntries = await options.lifecycle.listCatalog();
        const targetEntry = catalogEntries.find(
          (item) =>
            item.packageId === record.packageId &&
            item.packageVersion === targetVersion
        );
        if (targetEntry === undefined) {
          throw new SessionBackupError(
            "adapter_version_missing",
            `target adapter "${record.packageId}@${targetVersion}" is not installed`
          );
        }
        if (targetEntry.state !== "enabled") {
          throw new SessionBackupError(
            "adapter_version_not_enabled",
            `target adapter "${record.packageId}@${targetVersion}" is ${targetEntry.state}, not enabled`
          );
        }

        if (execOpts.mode === "in_place") {
          if (comparePackageVersions(targetVersion, currentVersion) <= 0) {
            throw new SessionBackupError(
              "downgrade_requires_rollback",
              `in-place migration only supports upgrades (${currentVersion} -> ${targetVersion}); restore a pre-upgrade backup to roll back`
            );
          }
          const wasLive = LIVE_PHASES.has(record.phase);
          if (wasLive && execOpts.stopIfRunning !== true) {
            throw new SessionBackupError(
              "session_running",
              `session "${sessionKey}" is ${record.phase}; stop it or pass stopIfRunning: true to upgrade`
            );
          }
          // Step 1: Create pre_upgrade backup (stops live Session if needed; do not resume before rebinding).
          const backupResult = await performBackupLocked(sessionKey, {
            kind: "pre_upgrade",
            label: `Upgrade ${currentVersion} -> ${targetVersion}`,
            includeTraces: execOpts.includeTraces === true,
            stopIfRunning: execOpts.stopIfRunning === true,
            resumeAfter: false,
            upgradeFromVersion: currentVersion,
            upgradeToVersion: targetVersion,
          });
          // Step 2: Rebind adapterVersion in spec.json and state.json.
          await options.rebindAdapterVersion(sessionKey, targetVersion);

          // Step 3: Optionally restart Session on the upgraded version.
          let resumed = false;
          let resumeError: string | undefined;
          if (wasLive && execOpts.resumeAfter === true) {
            try {
              await options.startSession(sessionKey);
              await options.resumeSupervision?.(sessionKey);
              resumed = true;
            } catch (error) {
              resumeError = error instanceof Error ? error.message : String(error);
            }
          }
          return {
            mode: "in_place",
            sessionKey,
            fromVersion: currentVersion,
            toVersion: targetVersion,
            backup: backupResult.backup,
            resumed,
            ...(resumeError === undefined ? {} : { resumeError }),
          };
        }

        // Mode: "clone" — create a physically isolated Session targeting `targetVersion`
        // while preserving `worldKey` / `world.worldId` / `world.generation` by default
        // so cloned spatial.sqlite and world.sqlite data remain addressable.
        const suffix = randomUUID().slice(0, 6);
        const safeVersionTag = targetVersion.replace(/[^0-9A-Za-z._-]/g, "-");
        const targetSessionKey = assertSafePathSegment(
          execOpts.targetSessionKey?.trim() ||
            `${sessionKey}-${safeVersionTag}-${suffix}`,
          "targetSessionKey"
        );
        const targetWorldKey = assertSafePathSegment(
          execOpts.targetWorldKey?.trim() || record.worldKey,
          "targetWorldKey"
        );
        if (targetSessionKey === sessionKey) {
          throw new SessionBackupError(
            "invalid_input",
            "cloned sessionKey must differ from the source sessionKey"
          );
        }
        const existingClone = await options.states.get(targetSessionKey);
        if (existingClone !== null) {
          throw new SessionBackupError(
            "already_exists",
            `session "${targetSessionKey}" already exists`
          );
        }

        const wasLive = LIVE_PHASES.has(record.phase);
        if (wasLive && execOpts.stopIfRunning !== true) {
          throw new SessionBackupError(
            "session_running",
            `source session "${sessionKey}" is ${record.phase}; stop it or pass stopIfRunning: true to snapshot consistently for cloning`
          );
        }
        let sourceStoppedForSnapshot = false;
        if (wasLive) {
          options.suspendSupervision?.(sessionKey);
          await options.stopSession(sessionKey);
          sourceStoppedForSnapshot = true;
        }

        const cloneSessionDir = join(options.dataDir, "sessions", targetSessionKey);
        const cloneAdapterDir = join(
          options.dataDir,
          "adapters",
          adapterId,
          targetSessionKey
        );
        try {
          const freshSource = (await options.states.get(sessionKey)) ?? record;
          await releaseAllHandles(freshSource);

          // Copy durable Session data (excluding llm-traces unless opted in, and excluding spec/state which we rewrite cleanly).
          const srcSessionDir = join(options.dataDir, "sessions", sessionKey);
          const exclude = new Set(["spec.json", "state.json"]);
          if (execOpts.includeTraces !== true) {
            exclude.add("llm-traces");
          }
          await copyDirectoryConsistent(srcSessionDir, cloneSessionDir, {
            excludeTopLevelDirs: exclude,
          });
          // Remove any copied spec.json/state.json files if copyDirectoryConsistent checked only dirs.
          await rm(join(cloneSessionDir, "spec.json"), { force: true });
          await rm(join(cloneSessionDir, "state.json"), { force: true });

          // If source used a shared world/profile SQLite memory partition, copy it into the clone's isolated `memory.sqlite`.
          if (
            freshSource.memoryPartition.kind !== "session" &&
            memoryBackend() === "sqlite"
          ) {
            const sharedPath = sharedMemoryFilePath(
              options.dataDir,
              freshSource.memoryPartition
            );
            if (sharedPath !== null) {
              const info = await stat(sharedPath).catch(() => null);
              if (info !== null && info.isFile()) {
                await snapshotSqliteFile(
                  sharedPath,
                  join(cloneSessionDir, "memory.sqlite")
                );
              }
            }
          }

          // Copy adapter private directory (including spatial.sqlite) into the clone's isolated path.
          await copyDirectoryConsistent(
            join(options.dataDir, "adapters", adapterId, sessionKey),
            cloneAdapterDir
          );

          // Build cloned spec and state with isolated sessionKey, worldKey, memoryPartition, and NO shared coreSessionId.
          const mergedConnection =
            execOpts.connectionOverride === undefined
              ? spec.connection
              : isRecord(spec.connection) && isRecord(execOpts.connectionOverride)
                ? { ...spec.connection, ...execOpts.connectionOverride }
                : execOpts.connectionOverride;
          const cloneSpecInput: SessionSpec = validateSessionSpec(
            specWithOverrides(spec, {
              sessionKey: targetSessionKey,
              adapterVersion: targetVersion,
              worldKey: targetWorldKey,
              connection: mergedConnection,
            })
          );
          const persistedCloneSpec: PersistedSessionSpec =
            await options.specs.create(cloneSpecInput, {
              profileId: spec.profileId,
              memoryScope: "per_session",
              revision: spec.profileRevision,
            });
          const nowMs = clock();
          await options.states.create({
            sessionKey: persistedCloneSpec.sessionKey,
            phase: "stopped",
            // Intentionally drop coreSessionId and carryOverFromCoreSessionId
            // so deleting the clone can never cascade into the source Session.
            profileId: persistedCloneSpec.profileId,
            profileRevision: persistedCloneSpec.profileRevision,
            packageId: persistedCloneSpec.packageId,
            adapterVersion: targetVersion,
            worldKey: targetWorldKey,
            memoryPartition: { kind: "session", sessionKey: targetSessionKey },
            world: {
              worldKey: targetWorldKey,
              worldId:
                targetWorldKey === record.worldKey
                  ? freshSource.world.worldId
                  : targetWorldKey,
              generation: freshSource.world.generation,
            },
            createdAt: nowMs,
            updatedAt: nowMs,
            pausedIntervals: [],
            offlineIntervals: [],
            briefDelivered: freshSource.briefDelivered,
          });
        } catch (error) {
          await rm(cloneSessionDir, { recursive: true, force: true }).catch(() => undefined);
          await rm(cloneAdapterDir, { recursive: true, force: true }).catch(() => undefined);
          if (sourceStoppedForSnapshot && execOpts.resumeAfter === true) {
            await options.startSession(sessionKey).catch(() => undefined);
            await options.resumeSupervision?.(sessionKey);
          }
          throw error;
        }

        let sourceResumed = false;
        let sourceResumeError: string | undefined;
        if (sourceStoppedForSnapshot && execOpts.resumeAfter === true) {
          try {
            await options.startSession(sessionKey);
            await options.resumeSupervision?.(sessionKey);
            sourceResumed = true;
          } catch (error) {
            sourceResumeError =
              error instanceof Error ? error.message : String(error);
          }
        }

        let clonedStarted = false;
        let clonedStartError: string | undefined;
        if (execOpts.startCloned === true) {
          try {
            await options.startSession(targetSessionKey);
            clonedStarted = true;
          } catch (error) {
            clonedStartError =
              error instanceof Error ? error.message : String(error);
          }
        }

        return {
          mode: "clone",
          sourceSessionKey: sessionKey,
          clonedSessionKey: targetSessionKey,
          clonedWorldKey: targetWorldKey,
          fromVersion: currentVersion,
          toVersion: targetVersion,
          sourceStoppedForSnapshot,
          sourceResumed,
          ...(sourceResumeError === undefined ? {} : { sourceResumeError }),
          clonedStarted,
          ...(clonedStartError === undefined ? {} : { clonedStartError }),
        };
      });
    },
  };
}
