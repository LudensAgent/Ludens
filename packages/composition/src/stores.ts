/**
 * Shared deployment stores owned by the composition layer.
 *
 * One deployment has one L6 Registry, one L4 material store/runtime, one
 * Knowledge provider, one Session storage, and one routed P6 Journal/wakeup
 * store. Memory providers are cached per resolved partition. Injected Memory
 * and Knowledge providers stay owned by their injector; defaults are closed
 * here in the L3-E shutdown order.
 */

import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { access, readdir } from "node:fs/promises";
import { join } from "node:path";

import { CONTRACT_VERSION } from "@ludensagent/cognitive-resources/contracts";
import type {
  KnowledgeIngestionProvider,
  KnowledgeProvider,
} from "@ludensagent/cognitive-resources/knowledge";
import { createWorkerSqliteKnowledgeProvider } from "@ludensagent/cognitive-resources/knowledge-sqlite";
import type { MemoryProvider } from "@ludensagent/cognitive-resources/memory";
import {
  createHindsightMemoryProvider,
  type HindsightRecallBudget,
} from "@ludensagent/cognitive-resources/memory-hindsight";
import { createWorkerSqliteMemoryProvider } from "@ludensagent/cognitive-resources/memory-sqlite";
import type {
  WorldFreshnessPolicy,
  WorldModelProvider,
} from "@ludensagent/cognitive-resources/world";
import { createWorkerSqliteWorldModelProvider } from "@ludensagent/cognitive-resources/world-sqlite";
import type { ContractDefinition } from "@ludensagent/capabilities/validation/contracts";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  createSkillRegistry,
  type LockedClosureValidator,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { createFileRegistryStore } from "@ludensagent/capabilities/storage/file-store";
import { createFileExecutionJournal } from "@ludensagent/core/execution";
import type {
  ExecutionControlRecord,
  ExecutionJournal,
  ListPendingInput,
} from "@ludensagent/core/execution";
import { createFileWakeupDeliveryStore } from "@ludensagent/core/events";
import type {
  WakeupDeliveryRecord,
  WakeupDeliveryStore,
} from "@ludensagent/core/events";
import { createFileSessionStorage } from "@ludensagent/core/session";
import type { SessionStorage } from "@ludensagent/core/session";
import type { SessionId } from "@ludensagent/core/protocol";
import {
  createFileExecutionMaterialStore,
  createSkillExecutionRuntime,
  type ExecutionMaterial,
  type ExecutionMaterialStore,
  type SkillExecutionRuntime,
} from "@ludensagent/execution";
import {
  assertNoCaseCollision,
  assertSafePathSegment,
  invalidPath,
} from "@ludensagent/composition/path-segments";
import { createSessionSkillRegistry } from "@ludensagent/composition/session-skill-registry";
import { createDeploymentLockedClosureValidator } from "@ludensagent/composition/skills";

export {
  assertNoCaseCollision,
  assertSafePathSegment,
} from "@ludensagent/composition/path-segments";

/**
 * Resolved Memory partition. New Sessions always use `session` isolation
 * (`<dataDir>/sessions/<sessionKey>/memory.sqlite`); legacy `world`/`shared`
 * variants remain readable for backward-compatible tests and snapshots.
 */
export type MemoryPartitionScope =
  | { readonly kind: "session"; readonly sessionKey: string }
  | { readonly kind: "world"; readonly profileId: string; readonly worldKey: string }
  | { readonly kind: "shared"; readonly profileId: string };

/** Session reads plus the explicit ingestion surface used by F2. */
export type KnowledgeStore = KnowledgeProvider & KnowledgeIngestionProvider;

export interface HindsightStoresConfig {
  readonly baseUrl: string;
  readonly budget?: HindsightRecallBudget;
  readonly timeoutMs?: number;
  readonly cacheTtlMs?: number;
  readonly fetch?: typeof globalThis.fetch;
}

export function hindsightBankIdForScope(scope: MemoryPartitionScope): string {
  const tuple =
    scope.kind === "session"
      ? `session\u0000${scope.sessionKey}`
      : scope.kind === "world"
        ? `world\u0000${scope.profileId}\u0000${scope.worldKey}`
        : `shared\u0000${scope.profileId}`;
  const hash = createHash("sha256").update(tuple, "utf8").digest("hex").slice(0, 12);
  const labelRaw =
    scope.kind === "session"
      ? `ludens-sess-${scope.sessionKey}`
      : scope.kind === "world"
        ? `ludens-w-${scope.profileId}-${scope.worldKey}`
        : `ludens-s-${scope.profileId}`;
  const sanitized = labelRaw.replace(/[^A-Za-z0-9._-]/g, "_");
  const maxPrefix = 128 - hash.length - 1;
  return `${sanitized.slice(0, maxPrefix)}-${hash}`;
}

export interface SessionRegistryOpenOptions {
  readonly contracts?: readonly ContractDefinition[];
  readonly namespaces?: readonly string[];
  /** Exact Base Skill refs belonging to this Session's bound adapter version. */
  readonly allowedBaseRefs?: readonly SkillRef[];
  readonly lockedClosureValidator?:
    | LockedClosureValidator
    | ((layeredRegistry: SkillRegistry) => LockedClosureValidator);
}

/** Default retention window for closed/terminal per-session execution and delivery files (7 days). */
export const DEFAULT_SESSION_FILE_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
/** Default maximum count of terminal records kept per session in `p6-journal` and `materials`. */
export const DEFAULT_SESSION_FILE_MAX_TERMINAL_RECORDS = 2_000;

export interface DeploymentStoresConfig {
  readonly dataDir: string;
  /**
   * Maximum age (ms) to retain terminal/delivered per-session files (`materials`,
   * `p6-journal`, `wakeup-delivery`). Defaults to 7 days; 0 disables age pruning.
   */
  readonly sessionFileRetentionMs?: number;
  /**
   * Maximum number of terminal per-session files retained in `p6-journal` and
   * `materials`. Defaults to 2,000; 0 disables count pruning.
   */
  readonly sessionFileMaxTerminalRecords?: number;
  /**
   * Optional replacement backend. Defaults:
   *   session -> <dataDir>/sessions/<sessionKey>/memory.sqlite
   *   world   -> <dataDir>/profiles/<profileId>/memory/world/<worldKey>.sqlite
   *   shared  -> <dataDir>/profiles/<profileId>/memory/shared.sqlite
   */
  readonly memoryProvider?: (
    scope: MemoryPartitionScope
  ) => MemoryProvider | Promise<MemoryProvider>;
  /**
   * Optional pure Hindsight HTTP memory backend configuration (or a dynamic
   * resolver updated by the setup wizard). Used when `memoryProvider` is not
   * explicitly injected.
   */
  readonly hindsight?:
    | HindsightStoresConfig
    | (() => HindsightStoresConfig | undefined);
  /** Optional replacement backend. Default: <dataDir>/deployment/knowledge.sqlite. */
  readonly knowledgeProvider?: () =>
    | KnowledgeStore
    | Promise<KnowledgeStore>;
  /** Trusted locked-closure validator supplied by the installing composition. */
  readonly lockedClosureValidator?: LockedClosureValidator;
  /** Factory creating a locked-closure validator against one Session's layered Skill Registry. */
  readonly sessionLockedClosureValidator?: (
    layeredRegistry: SkillRegistry
  ) => LockedClosureValidator;
  readonly clock?: () => number;
}

export interface DeploymentStores {
  readonly dataDir: string;
  /** Deployment-level Base Skill Registry (managed by PackageLifecycle). */
  readonly registry: SkillRegistry;
  readonly materialStore: ExecutionMaterialStore;
  readonly l4: SkillExecutionRuntime;
  readonly knowledge: KnowledgeStore;
  readonly sessionStorage: SessionStorage;
  readonly journal: ExecutionJournal;
  readonly wakeupDelivery: WakeupDeliveryStore;
  /**
   * Returns a per-Session layered Skill Registry backed by
   * `<dataDir>/sessions/<sessionKey>/skills/registry.json` over read-only
   * deployment Base Skills.
   */
  getSessionRegistry(
    sessionKey: string,
    options?: SessionRegistryOpenOptions
  ): Promise<SkillRegistry>;
  getMemoryProvider(scope: MemoryPartitionScope): Promise<MemoryProvider>;
  openWorldProvider(
    worldKey: string,
    options?: {
      readonly sessionKey?: string;
      readonly trustedSourceIds?: readonly string[];
      readonly freshnessPolicy?: WorldFreshnessPolicy;
      readonly clock?: () => number;
    }
  ): WorldModelProvider;
  /**
   * Closes and evicts cached per-Session store handles (memory, world,
   * session registry, routed execution caches) so the Session directory can
   * be safely deleted on Windows and Unix alike.
   */
  releaseSession(sessionKey: string): Promise<void>;
  /**
   * Closes and evicts a cached memory provider handle for any partition scope
   * (`session`, `world`, or `shared`) so consistent SQLite snapshots and
   * restores can proceed without open handles.
   */
  releaseMemoryPartition?(scope: MemoryPartitionScope): Promise<void>;
  /** Names in the order this deployment closed owned resources. */
  readonly closeOrder: readonly string[];
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readDirectory(root: string): Promise<readonly Dirent[]> {
  try {
    return await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Finds the Session directory that contains `<folder>/<fileName>`. */
async function findSessionDirectoryContaining(
  root: string,
  folder: string,
  fileName: string
): Promise<string | undefined> {
  for (const entry of await readDirectory(root)) {
    if (!entry.isDirectory()) {
      continue;
    }
    try {
      await access(join(root, entry.name, folder, fileName));
    } catch {
      continue;
    }
    return decodeURIComponent(entry.name);
  }
  return undefined;
}

function providerIdentity(provider: unknown, domain: string): void {
  if (!isRecord(provider) || !isRecord(provider.identity)) {
    throw new Error(`${domain} provider identity is unavailable`);
  }
  const identity = provider.identity;
  if (identity.domain !== domain) {
    throw new Error(
      `${domain} provider identity.domain must be ${domain}`
    );
  }
  if (
    typeof identity.providerId !== "string" ||
    identity.providerId.length === 0
  ) {
    throw new Error(
      `${domain} provider identity.providerId must be non-empty`
    );
  }
  if (identity.contractVersion !== CONTRACT_VERSION) {
    throw new Error(
      `${domain} provider contractVersion must be ${CONTRACT_VERSION}`
    );
  }
}

function assertKnowledgeStore(provider: unknown): asserts provider is KnowledgeStore {
  providerIdentity(provider, "knowledge");
  if (
    !isRecord(provider) ||
    typeof provider.ingest !== "function" ||
    typeof provider.update !== "function"
  ) {
    throw new Error("knowledge provider must expose ingest and update");
  }
}

function sessionFromDeliveryKey(key: string): string | undefined {
  const match = /^(\d+):/.exec(key);
  if (match === null) {
    return undefined;
  }
  const length = Number(match[1]);
  const start = match[0].length;
  if (!Number.isSafeInteger(length) || length < 1) {
    return undefined;
  }
  if (key.length < start + length) {
    return undefined;
  }
  return key.slice(start, start + length);
}

function sessionDirectory(root: string, sessionId: SessionId): string {
  return join(root, encodeURIComponent(sessionId));
}

interface SessionFileRetention {
  readonly retentionMs: number;
  readonly maxTerminalRecords: number;
  readonly clock: () => number;
}

/**
 * Routes one file Journal per Session under `root/<sessionId>/p6-journal`.
 * Execution ids are looked up by directory scan on first access, so a restart
 * does not need an in-memory index.
 */
function createSessionRoutedJournal(
  root: string,
  retention: SessionFileRetention
): ExecutionJournal & { evictSession(sessionId: string): void } {
  const journals = new Map<string, ExecutionJournal>();
  const index = new Map<string, string>();

  const journalFor = (sessionId: SessionId): ExecutionJournal => {
    const existing = journals.get(sessionId);
    if (existing !== undefined) {
      return existing;
    }
    const created = createFileExecutionJournal({
      dataDir: join(sessionDirectory(root, sessionId), "p6-journal"),
      retentionMs: retention.retentionMs,
      maxTerminalRecords: retention.maxTerminalRecords,
      clock: retention.clock,
    });
    journals.set(sessionId, created);
    return created;
  };

  const sessionFor = async (
    executionId: string
  ): Promise<SessionId | undefined> => {
    const known = index.get(executionId);
    if (known !== undefined) {
      return known;
    }
    const fileName = `${encodeURIComponent(executionId)}.json`;
    const sessionId = await findSessionDirectoryContaining(
      root,
      "p6-journal",
      fileName
    );
    if (sessionId !== undefined) {
      index.set(executionId, sessionId);
    }
    return sessionId;
  };

  return {
    evictSession(sessionId) {
      journals.delete(sessionId);
      for (const [execId, owner] of index.entries()) {
        if (owner === sessionId) {
          index.delete(execId);
        }
      }
    },
    async reserve(record: ExecutionControlRecord) {
      index.set(record.executionId, record.origin.sessionId);
      return journalFor(record.origin.sessionId).reserve(record);
    },
    async get(executionId) {
      const sessionId = await sessionFor(executionId);
      return sessionId === undefined
        ? null
        : journalFor(sessionId).get(executionId);
    },
    findByKey(binding, sessionId, key) {
      return journalFor(sessionId).findByKey(binding, sessionId, key);
    },
    compareAndSet(record, expectedVersion) {
      index.set(record.executionId, record.origin.sessionId);
      return journalFor(record.origin.sessionId).compareAndSet(
        record,
        expectedVersion
      );
    },
    async listPending(input: ListPendingInput) {
      if (input.sessionId !== undefined) {
        return journalFor(input.sessionId).listPending(input);
      }
      const records: ExecutionControlRecord[] = [];
      for (const entry of await readDirectory(root)) {
        if (!entry.isDirectory()) {
          continue;
        }
        const sessionId = decodeURIComponent(entry.name);
        let cursor: string | undefined;
        do {
          const page = await journalFor(sessionId).listPending({
            sessionId,
            limit: 100,
            ...(cursor === undefined ? {} : { cursor }),
          });
          records.push(...page.records);
          cursor = page.nextCursor;
        } while (cursor !== undefined);
      }
      records.sort(
        (left, right) =>
          left.createdAt - right.createdAt ||
          left.executionId.localeCompare(right.executionId)
      );
      const offset = (() => {
        if (input.cursor === undefined) {
          return 0;
        }
        const match = /^offset:(\d+)$/.exec(input.cursor);
        return match === null ? 0 : Number(match[1]);
      })();
      const page = records.slice(offset, offset + input.limit);
      const nextOffset = offset + page.length;
      return {
        records: page,
        ...(nextOffset < records.length
          ? { nextCursor: `offset:${nextOffset}` }
          : {}),
      };
    },
  };
}

/** Routes one file wakeup-delivery store per Session. */
function createSessionRoutedWakeupStore(
  root: string,
  retention: SessionFileRetention
): WakeupDeliveryStore & { evictSession(sessionId: string): void } {
  const stores = new Map<string, WakeupDeliveryStore>();

  const storeFor = (
    sessionId: SessionId
  ): WakeupDeliveryStore & {
    list(sessionId: SessionId): Promise<WakeupDeliveryRecord[]>;
    clearSession(sessionId: SessionId): Promise<void>;
  } => {
    const existing = stores.get(sessionId);
    if (existing !== undefined) {
      return existing as WakeupDeliveryStore & {
        list(sessionId: SessionId): Promise<WakeupDeliveryRecord[]>;
        clearSession(sessionId: SessionId): Promise<void>;
      };
    }
    const created = createFileWakeupDeliveryStore({
      dataDir: sessionDirectory(root, sessionId),
      retentionMs: retention.retentionMs,
      clock: retention.clock,
    }) as WakeupDeliveryStore & {
      list(sessionId: SessionId): Promise<WakeupDeliveryRecord[]>;
      clearSession(sessionId: SessionId): Promise<void>;
    };
    stores.set(sessionId, created);
    return created;
  };

  return {
    evictSession(sessionId) {
      stores.delete(sessionId);
    },
    async find(deliveryKey) {
      const sessionId = sessionFromDeliveryKey(deliveryKey);
      if (sessionId !== undefined) {
        return storeFor(sessionId).find(deliveryKey);
      }
      const fileName = `${createHash("sha256")
        .update(deliveryKey)
        .digest("hex")}.json`;
      const scannedSession = await findSessionDirectoryContaining(
        root,
        "wakeup-delivery",
        fileName
      );
      return scannedSession === undefined
        ? null
        : storeFor(scannedSession).find(deliveryKey);
    },
    save(deliveryKey, record) {
      return storeFor(record.sessionId).save(deliveryKey, record);
    },
    list(sessionId) {
      return storeFor(sessionId).list(sessionId);
    },
    clearSession(sessionId) {
      return storeFor(sessionId).clearSession(sessionId);
    },
  };
}

/** Routes one file L4 material store per Session under `root/<sessionId>/materials`. */
function createSessionRoutedMaterialStore(
  root: string,
  retention: SessionFileRetention
): ExecutionMaterialStore & { evictSession(sessionId: string): void } {
  const stores = new Map<string, ExecutionMaterialStore>();
  const materialIndex = new Map<string, string>();
  const executionIndex = new Map<string, string>();

  const storeFor = (sessionId: string): ExecutionMaterialStore => {
    const existing = stores.get(sessionId);
    if (existing !== undefined) {
      return existing;
    }
    const created = createFileExecutionMaterialStore({
      dataDir: join(sessionDirectory(root, sessionId), "materials"),
      retentionMs: retention.retentionMs,
      maxTerminalMaterials: retention.maxTerminalRecords,
      clock: retention.clock,
    });
    stores.set(sessionId, created);
    return created;
  };

  const sessionForMaterial = async (
    materialRef: string
  ): Promise<string | undefined> => {
    const known = materialIndex.get(materialRef);
    if (known !== undefined) {
      return known;
    }
    const fileName = `${encodeURIComponent(materialRef)}.json`;
    const found = await findSessionDirectoryContaining(
      root,
      "materials",
      fileName
    );
    if (found !== undefined) {
      materialIndex.set(materialRef, found);
    }
    return found;
  };

  return {
    evictSession(sessionId) {
      stores.delete(sessionId);
      for (const [ref, owner] of materialIndex.entries()) {
        if (owner === sessionId) {
          materialIndex.delete(ref);
        }
      }
      for (const [execId, owner] of executionIndex.entries()) {
        if (owner === sessionId) {
          executionIndex.delete(execId);
        }
      }
    },
    async create(material: ExecutionMaterial) {
      const outcome = await storeFor(material.sessionId).create(material);
      materialIndex.set(material.materialRef, material.sessionId);
      if (material.executionId !== null) {
        executionIndex.set(material.executionId, material.sessionId);
      }
      return outcome;
    },
    async get(materialRef) {
      const sessionId = await sessionForMaterial(materialRef);
      if (sessionId === undefined) {
        return null;
      }
      const record = await storeFor(sessionId).get(materialRef);
      if (record !== null && record.executionId !== null) {
        executionIndex.set(record.executionId, sessionId);
      }
      return record;
    },
    async findByExecutionId(executionId) {
      const known = executionIndex.get(executionId);
      if (known !== undefined) {
        const hit = await storeFor(known).findByExecutionId(executionId);
        if (hit !== null) {
          materialIndex.set(hit.materialRef, known);
          return hit;
        }
      }
      for (const entry of await readDirectory(root)) {
        if (!entry.isDirectory()) {
          continue;
        }
        try {
          await access(join(root, entry.name, "materials"));
        } catch {
          continue;
        }
        const sessionId = decodeURIComponent(entry.name);
        const found = await storeFor(sessionId).findByExecutionId(executionId);
        if (found !== null) {
          executionIndex.set(executionId, sessionId);
          materialIndex.set(found.materialRef, sessionId);
          return found;
        }
      }
      return null;
    },
    update(material, expectedVersion) {
      materialIndex.set(material.materialRef, material.sessionId);
      if (material.executionId !== null) {
        executionIndex.set(material.executionId, material.sessionId);
      }
      return storeFor(material.sessionId).update(material, expectedVersion);
    },
    async listPending(limit) {
      const pending: ExecutionMaterial[] = [];
      for (const entry of await readDirectory(root)) {
        if (!entry.isDirectory() || pending.length >= limit) {
          continue;
        }
        try {
          await access(join(root, entry.name, "materials"));
        } catch {
          continue;
        }
        const sessionId = decodeURIComponent(entry.name);
        const remaining = limit - pending.length;
        const records = await storeFor(sessionId).listPending(remaining);
        pending.push(...records);
      }
      return pending.slice(0, limit);
    },
    async delete(materialRef) {
      const sessionId = await sessionForMaterial(materialRef);
      if (sessionId === undefined) {
        return;
      }
      await storeFor(sessionId).delete(materialRef);
      materialIndex.delete(materialRef);
    },
  };
}

function closeAll(
  closers: readonly { readonly close: () => Promise<void> }[]
): Promise<void> {
  return closers.reduce(
    (tail, closer) => tail.then(() => closer.close()),
    Promise.resolve()
  );
}

export async function createDeploymentStores(
  config: DeploymentStoresConfig
): Promise<DeploymentStores> {
  if (
    typeof config !== "object" ||
    config === null ||
    typeof config.dataDir !== "string" ||
    config.dataDir.length === 0
  ) {
    throw new Error("deployment dataDir must be a non-empty string");
  }
  const dataDir = config.dataDir;
  const deploymentDir = join(dataDir, "deployment");
  const sessionsDir = join(dataDir, "sessions");
  const profilesDir = join(dataDir, "profiles");
  const worldsDir = join(deploymentDir, "worlds");
  const clock = config.clock ?? Date.now;
  const sessionFileRetentionMs =
    config.sessionFileRetentionMs ?? DEFAULT_SESSION_FILE_RETENTION_MS;
  if (
    typeof sessionFileRetentionMs !== "number" ||
    !Number.isFinite(sessionFileRetentionMs) ||
    sessionFileRetentionMs < 0
  ) {
    throw new Error(
      "deployment sessionFileRetentionMs must be a non-negative finite number"
    );
  }
  const sessionFileMaxTerminalRecords =
    config.sessionFileMaxTerminalRecords ??
    DEFAULT_SESSION_FILE_MAX_TERMINAL_RECORDS;
  if (
    typeof sessionFileMaxTerminalRecords !== "number" ||
    !Number.isFinite(sessionFileMaxTerminalRecords) ||
    !Number.isInteger(sessionFileMaxTerminalRecords) ||
    sessionFileMaxTerminalRecords < 0
  ) {
    throw new Error(
      "deployment sessionFileMaxTerminalRecords must be a non-negative integer"
    );
  }
  const sessionFileRetention: SessionFileRetention = {
    retentionMs: sessionFileRetentionMs,
    maxTerminalRecords: sessionFileMaxTerminalRecords,
    clock,
  };
  const created: { readonly name: string; readonly close: () => Promise<void> }[] =
    [];
  const segmentOwners = new Map<string, string>();

  const rememberSegment = (folder: string, value: string, field: string): void => {
    const folded = `${folder.toLowerCase()}|${value.toLowerCase()}`;
    const owner = segmentOwners.get(folded);
    if (owner !== undefined && owner !== value) {
      invalidPath(field, `collides case-insensitively with "${owner}"`);
    }
    segmentOwners.set(folded, value);
  };

  try {
    const registry = createSkillRegistry({
      store: createFileRegistryStore({
        filePath: join(deploymentDir, "registry.json"),
      }),
      ...(config.lockedClosureValidator === undefined
        ? {}
        : { lockedClosureValidator: config.lockedClosureValidator }),
    });
    await registry.open();
    created.push({ name: "registry", close: () => registry.close() });

    const materialStore = createSessionRoutedMaterialStore(
      sessionsDir,
      sessionFileRetention
    );
    const l4 = createSkillExecutionRuntime({ store: materialStore, clock });
    created.push({
      name: "l4_runtime",
      close: () => l4.shutdown(),
    });

    // The core file storage appends "sessions" itself.
    const sessionStorage = createFileSessionStorage({ dataDir });
    await sessionStorage.init();
    created.push({
      name: "session_storage",
      close: () => sessionStorage.close(),
    });

    const injectedKnowledge = config.knowledgeProvider;
    const knowledge: KnowledgeStore =
      injectedKnowledge === undefined
        ? await createWorkerSqliteKnowledgeProvider({
            filePath: join(deploymentDir, "knowledge.sqlite"),
          })
        : await injectedKnowledge();
    assertKnowledgeStore(knowledge);

    const journal = createSessionRoutedJournal(sessionsDir, sessionFileRetention);
    const wakeupDelivery = createSessionRoutedWakeupStore(
      sessionsDir,
      sessionFileRetention
    );
    const sessionRegistries = new Map<
      string,
      {
        readonly opening: Promise<SkillRegistry>;
        closureOptions?: SessionRegistryOpenOptions;
      }
    >();
    const memoryProviders = new Map<
      string,
      Promise<{ readonly provider: MemoryProvider; readonly owned: boolean }>
    >();
    const worldProviders = new Map<string, {
      readonly provider: ReturnType<typeof createWorkerSqliteWorldModelProvider>;
      readonly closeStep: CloseStep;
    }>();
    const worldCloseSteps = new Set<CloseStep>();
    const closeOrder: string[] = [];
    let closed = false;
    let closedComplete = false;
    let closing: Promise<void> | undefined;
    let pendingClose: CloseStep[] | undefined;

    interface CloseStep {
      readonly name: string;
      readonly close: () => Promise<void>;
      readonly error?: unknown;
    }

    const buildCloseSteps = async (): Promise<CloseStep[]> => {
      const steps: CloseStep[] = [
        { name: "l4_runtime", close: () => l4.shutdown() },
        { name: "registry", close: () => registry.close() },
        {
          name: "session_storage",
          close: () => sessionStorage.close(),
        },
      ];
      for (const [key, entry] of [...sessionRegistries.entries()].sort(
        ([left], [right]) => left.localeCompare(right)
      )) {
        let sessionRegistry;
        try {
          sessionRegistry = await entry.opening;
        } catch {
          continue;
        }
        steps.push({
          name: `session_registry:${key}`,
          close: () => sessionRegistry.close(),
        });
      }
      if (injectedKnowledge === undefined) {
        steps.push({
          name: "knowledge",
          close: async () => {
            await knowledge.close?.();
          },
        });
      }
      steps.push(...[...worldCloseSteps].sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0
      ));
      for (const [key, entry] of [...memoryProviders.entries()].sort(
        ([left], [right]) => left.localeCompare(right)
      )) {
        let value;
        try {
          value = await entry;
        } catch {
          continue;
        }
        if (!value.owned) {
          continue;
        }
        steps.push({
          name: `memory:${key}`,
          close: async () => {
            await value.provider.close?.();
          },
        });
      }
      return steps;
    };

    const forgetSessionSegment = (sessionKey: string): void => {
      const folded = `${sessionsDir.toLowerCase()}|${sessionKey.toLowerCase()}`;
      if (segmentOwners.get(folded) === sessionKey) {
        segmentOwners.delete(folded);
      }
    };

    const stores: DeploymentStores = {
      dataDir,
      registry,
      materialStore,
      l4,
      knowledge,
      sessionStorage,
      journal,
      wakeupDelivery,
      get closeOrder() {
        return closeOrder;
      },
      async getSessionRegistry(rawSessionKey, options) {
        if (closed) {
          throw new Error("deployment stores are closed");
        }
        const sessionKey = assertSafePathSegment(rawSessionKey, "sessionKey");
        const existing = sessionRegistries.get(sessionKey);
        if (existing !== undefined) {
          if (options !== undefined) {
            const nextOptions: SessionRegistryOpenOptions = {
              ...(existing.closureOptions ?? {}),
              ...(options.lockedClosureValidator !== undefined
                ? { lockedClosureValidator: options.lockedClosureValidator }
                : {}),
              ...(options.contracts !== undefined &&
              options.namespaces !== undefined &&
              options.namespaces.length > 0
                ? {
                    contracts: options.contracts,
                    namespaces: options.namespaces,
                  }
                : {}),
              ...(options.allowedBaseRefs !== undefined
                ? { allowedBaseRefs: options.allowedBaseRefs }
                : {}),
            };
            existing.closureOptions = nextOptions;
          }
          return existing.opening;
        }
        assertNoCaseCollision(sessionsDir, sessionKey, "sessionKey");
        rememberSegment(sessionsDir, sessionKey, "sessionKey");
        const holder: {
          opening: Promise<SkillRegistry>;
          closureOptions?: SessionRegistryOpenOptions;
        } = {
          opening: Promise.resolve(registry),
          ...(options === undefined ? {} : { closureOptions: options }),
        };
        const dynamicClosureValidator = (
          layeredRegistry: SkillRegistry
        ): LockedClosureValidator => ({
          validate(input) {
            const opts = holder.closureOptions;
            if (opts?.lockedClosureValidator !== undefined) {
              const validator =
                typeof opts.lockedClosureValidator === "function"
                  ? opts.lockedClosureValidator(layeredRegistry)
                  : opts.lockedClosureValidator;
              return validator.validate(input);
            }
            if (config.sessionLockedClosureValidator !== undefined) {
              return config
                .sessionLockedClosureValidator(layeredRegistry)
                .validate(input);
            }
            if (
              opts?.contracts !== undefined &&
              opts?.namespaces !== undefined &&
              opts.namespaces.length > 0
            ) {
              return createDeploymentLockedClosureValidator({
                registry: () => layeredRegistry,
                contracts: opts.contracts,
                namespaces: opts.namespaces,
              }).validate(input);
            }
            if (config.lockedClosureValidator !== undefined) {
              return config.lockedClosureValidator.validate(input);
            }
            return {
              status: "unavailable",
              reason: "locked closure validator is not configured",
            };
          },
        });
        const sessionRegistry = createSessionSkillRegistry({
          baseRegistry: registry,
          store: createFileRegistryStore({
            filePath: join(sessionsDir, sessionKey, "skills", "registry.json"),
          }),
          allowedBaseRefs: () => holder.closureOptions?.allowedBaseRefs,
          lockedClosureValidator: dynamicClosureValidator,
        });
        const opening = sessionRegistry.open().then(() => sessionRegistry);
        holder.opening = opening;
        sessionRegistries.set(sessionKey, holder);
        return opening.catch((error) => {
          if (sessionRegistries.get(sessionKey) === holder) {
            sessionRegistries.delete(sessionKey);
          }
          throw error;
        });
      },
      async getMemoryProvider(scope) {
        if (closed) {
          throw new Error("deployment stores are closed");
        }
        if (
          typeof scope !== "object" ||
          scope === null ||
          (scope.kind !== "session" &&
            scope.kind !== "world" &&
            scope.kind !== "shared")
        ) {
          throw new Error("memory partition scope is invalid");
        }
        let key: string;
        let filePath: string;
        if (scope.kind === "session") {
          const sessionKey = assertSafePathSegment(
            scope.sessionKey,
            "sessionKey"
          );
          key = `session:${sessionKey}`;
          const existing = memoryProviders.get(key);
          if (existing !== undefined) {
            return existing.then((entry) => entry.provider);
          }
          assertNoCaseCollision(sessionsDir, sessionKey, "sessionKey");
          rememberSegment(sessionsDir, sessionKey, "sessionKey");
          filePath = join(sessionsDir, sessionKey, "memory.sqlite");
        } else {
          const profileId = assertSafePathSegment(scope.profileId, "profileId");
          const worldKey =
            scope.kind === "world"
              ? assertSafePathSegment(scope.worldKey, "worldKey")
              : undefined;
          key =
            worldKey === undefined
              ? `shared:${profileId}`
              : `world:${profileId}:${worldKey}`;
          const existing = memoryProviders.get(key);
          if (existing !== undefined) {
            return existing.then((entry) => entry.provider);
          }
          assertNoCaseCollision(profilesDir, profileId, "profileId");
          rememberSegment("profiles", profileId, "profileId");
          const profileDir = join(profilesDir, profileId, "memory");
          filePath = join(profileDir, "shared.sqlite");
          if (worldKey !== undefined) {
            const worldDir = join(profileDir, "world");
            assertNoCaseCollision(worldDir, worldKey, "worldKey", ".sqlite");
            rememberSegment(worldDir, worldKey, "worldKey");
            filePath = join(worldDir, `${worldKey}.sqlite`);
          }
        }
        const opening = (async () => {
          if (config.memoryProvider !== undefined) {
            const provider = await config.memoryProvider(scope);
            providerIdentity(provider, "memory");
            return { provider, owned: false } as const;
          }
          const hindsight =
            typeof config.hindsight === "function"
              ? config.hindsight()
              : config.hindsight;
          if (hindsight !== undefined) {
            const provider = createHindsightMemoryProvider({
              baseUrl: hindsight.baseUrl,
              bankId: hindsightBankIdForScope(scope),
              ...(hindsight.budget === undefined
                ? {}
                : { budget: hindsight.budget }),
              ...(hindsight.timeoutMs === undefined
                ? {}
                : { timeoutMs: hindsight.timeoutMs }),
              ...(hindsight.cacheTtlMs === undefined
                ? {}
                : { cacheTtlMs: hindsight.cacheTtlMs }),
              ...(hindsight.fetch === undefined
                ? {}
                : { fetch: hindsight.fetch }),
              clock,
            });
            return { provider, owned: true } as const;
          }
          const provider = await createWorkerSqliteMemoryProvider({
            filePath,
            clock,
          });
          return { provider, owned: true } as const;
        })();
        memoryProviders.set(key, opening);
        return opening.then(
          (entry) => entry.provider,
          (error) => {
            memoryProviders.delete(key);
            throw error;
          }
        );
      },
      openWorldProvider(worldKey, options) {
        if (closed) {
          throw new Error("deployment stores are closed");
        }
        const sessionKey =
          options?.sessionKey === undefined
            ? undefined
            : assertSafePathSegment(options.sessionKey, "sessionKey");
        const key =
          sessionKey !== undefined
            ? `session:${sessionKey}`
            : assertSafePathSegment(worldKey, "worldKey");
        const existing = worldProviders.get(key);
        if (existing !== undefined && !existing.provider.hasFailed) {
          return existing.provider;
        }
        let filePath: string;
        if (sessionKey !== undefined) {
          assertNoCaseCollision(sessionsDir, sessionKey, "sessionKey");
          rememberSegment(sessionsDir, sessionKey, "sessionKey");
          filePath = join(sessionsDir, sessionKey, "world.sqlite");
        } else {
          assertNoCaseCollision(worldsDir, key, "worldKey", ".sqlite");
          rememberSegment(worldsDir, key, "worldKey");
          filePath = join(worldsDir, `${key}.sqlite`);
        }
        if (existing !== undefined) {
          void existing.closeStep.close().then(
            () => worldCloseSteps.delete(existing.closeStep),
            () => {
              // Deployment shutdown still owns the failed closer.
            }
          );
        }
        const provider = createWorkerSqliteWorldModelProvider({
          filePath,
          clock: options?.clock ?? clock,
          ...(options?.trustedSourceIds === undefined
            ? {}
            : { trustedSourceIds: options.trustedSourceIds }),
          ...(options?.freshnessPolicy === undefined
            ? {}
            : { freshnessPolicy: options.freshnessPolicy }),
        });
        const closeStep = { name: `world:${key}`, close: () => provider.close() };
        worldProviders.set(key, { provider, closeStep });
        worldCloseSteps.add(closeStep);
        return provider;
      },
      async releaseSession(rawSessionKey) {
        const sessionKey = assertSafePathSegment(rawSessionKey, "sessionKey");
        journal.evictSession(sessionKey);
        wakeupDelivery.evictSession(sessionKey);
        materialStore.evictSession(sessionKey);

        const errors: unknown[] = [];

        const regEntry = sessionRegistries.get(sessionKey);
        if (regEntry !== undefined) {
          sessionRegistries.delete(sessionKey);
          try {
            const opened = await regEntry.opening;
            await opened.close();
          } catch (error) {
            errors.push(error);
          }
        }

        const memKey = `session:${sessionKey}`;
        const memEntry = memoryProviders.get(memKey);
        if (memEntry !== undefined) {
          memoryProviders.delete(memKey);
          try {
            const value = await memEntry;
            if (value.owned) {
              await value.provider.close?.();
            }
          } catch (error) {
            errors.push(error);
          }
        }

        const worldKey = `session:${sessionKey}`;
        const worldEntry = worldProviders.get(worldKey);
        if (worldEntry !== undefined) {
          worldProviders.delete(worldKey);
          worldCloseSteps.delete(worldEntry.closeStep);
          try {
            await worldEntry.closeStep.close();
          } catch (error) {
            errors.push(error);
          }
        }

        forgetSessionSegment(sessionKey);

        if (errors.length > 0) {
          throw new AggregateError(
            errors,
            `failed to release session stores for ${sessionKey}`
          );
        }
      },
      async releaseMemoryPartition(scope) {
        let key: string;
        if (scope.kind === "session") {
          const sessionKey = assertSafePathSegment(
            scope.sessionKey,
            "sessionKey"
          );
          key = `session:${sessionKey}`;
        } else if (scope.kind === "world") {
          const profileId = assertSafePathSegment(scope.profileId, "profileId");
          const worldKey = assertSafePathSegment(scope.worldKey, "worldKey");
          key = `world:${profileId}:${worldKey}`;
        } else {
          const profileId = assertSafePathSegment(scope.profileId, "profileId");
          key = `shared:${profileId}`;
        }
        const entry = memoryProviders.get(key);
        if (entry === undefined) {
          return;
        }
        memoryProviders.delete(key);
        const value = await entry;
        if (value.owned) {
          await value.provider.close?.();
        }
      },
      async close() {
        if (closedComplete) {
          return;
        }
        if (closing !== undefined) {
          return closing;
        }
        closed = true;
        const attempt = (async () => {
          const steps = pendingClose ?? (await buildCloseSteps());
          pendingClose = undefined;
          const failed: CloseStep[] = [];
          for (const step of steps) {
            closeOrder.push(step.name);
            try {
              await step.close();
            } catch (error) {
              failed.push({ ...step, error });
            }
          }
          if (failed.length > 0) {
            pendingClose = failed;
            throw new AggregateError(
              failed.map((step) => step.error),
              `deployment store close failed: ${failed
                .map((step) => step.name)
                .join(", ")}`
            );
          }
          closedComplete = true;
        })();
        closing = attempt;
        try {
          await attempt;
        } finally {
          closing = undefined;
        }
      },
    };

    return stores;
  } catch (error) {
    await closeAll([...created].reverse());
    throw error;
  }
}
