import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { isMainThread, parentPort } from "node:worker_threads";

import { WORLD_QUERY_LIMITS, worldFactScopeId, worldRevisionToken, worldSubjectId, type WorldModelProvider, type WorldStateItem } from "@ludensagent/cognitive-resources/world";
import { createInMemoryWorldStore } from "@ludensagent/cognitive-resources/world/in-memory";
import type { WorldPartition, WorldStore } from "@ludensagent/cognitive-resources/world/ports";
import { readWorldCurrent, worldPartitionFor } from "@ludensagent/cognitive-resources/world/read";
import { parseStoredWorldProjection } from "@ludensagent/cognitive-resources/world/validation";
import { DEFAULT_WORLD_FRESHNESS_POLICY, isCognitionObjectFact } from "@ludensagent/composition/cognition";
import type { AdapterEnvironmentFacts } from "@ludensagent/composition/adapter-module";
import type { GoalProgressRunObservation, VerifiedContainer, WorldLedger } from "@ludensagent/composition/goal-progress";
import type { SessionStateRecord } from "@ludensagent/composition/session-state";
import { parseAssetCounts, parseAssetDurability, parsePosition3D, type AssetDurabilityReading } from "@ludensagent/core/context-state";
import { scheduler } from "node:timers/promises";

export interface WorldLedgerWorkerRequest {
  readonly kind: "session-world-ledger";
  readonly filePath: string;
  readonly providerId: string;
  readonly session: Parameters<typeof readSessionWorldLedgerProjection>[1];
  readonly environment: Parameters<typeof readSessionWorldLedgerProjection>[2];
  readonly offlineSinceMs?: number;
  readonly now: number;
}

export type WorldLedgerWorkerReply =
  | { readonly id: number; readonly projection: Awaited<ReturnType<typeof readSessionWorldLedgerFromSqlite>> }
  | { readonly id: number; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const RESOURCE_COLLECTION_KEY = /^(?:items|slots|inventory|resources|assets|counts|stock|holdings|contents)$/i;
const NON_HOLDING_KEY = /^(?:requirements?|costs?|inputs?|outputs?|recipes?|drops?|loot|rewards?|trades?|offers?|summary|status|meta|metadata|config|schema|capacity)$/i;

const STORAGE_SCAN_TIMEOUT_MS = 500;

export type SessionWorldLedgerSnapshot = Pick<GoalProgressRunObservation, "currentPosition" | "currentSpace"> & {
  readonly worldLedger: WorldLedger;
};

export function storageCollections(payload: unknown, property: string) {
  if (property.split(/[.:/_-]+/).some(token => NON_HOLDING_KEY.test(token))) return [];
  const leaf = property.split(/[.:/]+/).filter(Boolean).at(-1);
  const collectionProperty = RESOURCE_COLLECTION_KEY.test(leaf?.split(/[_-]+/).at(-1) ?? "");
  if (Array.isArray(payload)) return collectionProperty ? [payload] : [];
  if (!isRecord(payload)) return [];
  const isQuantity = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;
  const isStackRecord = (value: unknown): boolean =>
    isRecord(value) && (isQuantity(value.count ?? value.quantity ?? value.amount) ||
      [value.resourceId, value.id, value.item, value.resource, value.name].some(id => typeof id === "string"));
  const isResourceMap = (record: Record<string, unknown>) =>
    Object.values(record).every(entry => isQuantity(entry) || isStackRecord(entry));
  const nested = Object.entries(payload).flatMap<readonly unknown[] | Record<string, unknown>>(([key, value]) =>
    RESOURCE_COLLECTION_KEY.test(key) && (Array.isArray(value) || (isRecord(value) && !isStackRecord(value) && isResourceMap(value)))
      ? [value] : []);
  if (nested.length) {
    const preferred =
      nested.find(entry => Array.isArray(entry) && entry.length > 0) ??
      nested.find(entry => !Array.isArray(entry) && Object.keys(entry).length > 0) ??
      nested[0]!;
    return [preferred];
  }
  return collectionProperty && isResourceMap(payload) ? [payload] : [];
}

function ledgerInventory(value: string | readonly unknown[] | Readonly<Record<string, unknown>>) {
  if (!isRecord(value)) return value;
  if ([value.resourceId, value.id, value.item, value.resource, value.name].some(id => typeof id === "string")) return [value];
  return Object.entries(value).map(([name, item]) => isRecord(item) ? { name, ...item } : { name, count: item });
}

function* measuredStacks(inventory: ReturnType<typeof ledgerInventory>) {
  if (!Array.isArray(inventory)) return;
  for (const stack of inventory) {
    for (const [key, reading] of parseAssetDurability([stack]) ?? []) {
      const copies: number = stack.count ?? stack.quantity ?? stack.amount ?? 1;
      yield { key, reading, copies };
    }
  }
}

export function ledgerStorage(collections: ReturnType<typeof storageCollections>) {
  const counts = new Map<string, number>();
  const durability = new Map<string, AssetDurabilityReading>();
  const durabilityCoveredCounts = new Map<string, number>();
  for (const collection of collections) {
    const stacks = ledgerInventory(collection);
    for (const [key, count] of parseAssetCounts(stacks, "complete") ?? parseAssetCounts(stacks) ?? []) {
      counts.set(key, (counts.get(key) ?? 0) + count);
    }
    for (const { key, reading, copies } of measuredStacks(stacks)) {
      durabilityCoveredCounts.set(key, (durabilityCoveredCounts.get(key) ?? 0) + copies);
      const prior = durability.get(key);
      durability.set(key, prior ? { remaining: prior.remaining + reading.remaining,
        maximum: prior.maximum + reading.maximum, stacks: prior.stacks + reading.stacks } : reading);
    }
  }
  return { counts, durability, durabilityCoveredCounts };
}

export function ledgerCarried(payload: string | readonly unknown[] | Readonly<Record<string, unknown>>, origin: "observed" | "reported") {
  const inventory = ledgerInventory(isRecord(payload) && (Array.isArray(payload.items) || isRecord(payload.items)) ? payload.items : payload);
  const carriedDurabilityCoveredCounts = new Map<string, number>();
  for (const { key, copies } of measuredStacks(inventory)) {
    carriedDurabilityCoveredCounts.set(key, (carriedDurabilityCoveredCounts.get(key) ?? 0) + copies);
  }
  const carriedCounts = parseAssetCounts(inventory, "complete");
  const carriedDurability = parseAssetDurability(inventory, "complete");
  const partialCarriedCounts = carriedCounts === undefined ? parseAssetCounts(inventory, "partial") : undefined;
  const partialCarriedDurability = !carriedDurability?.size ? parseAssetDurability(inventory, "partial") : undefined;
  return { carriedOrigin: origin, carriedCounts, carriedDurability, carriedDurabilityCoveredCounts,
    ...(partialCarriedCounts?.size ? { partialCarriedCounts } : {}),
    ...(partialCarriedDurability?.size ? { partialCarriedDurability } : {}),
  };
}

type LedgerSpace = { readonly space: string; readonly verifiedAt: number; readonly subjectKey: string };

export function ledgerSpace(value: unknown, item: Pick<WorldStateItem, "subject">, verifiedAt: number | undefined) {
  const space = typeof value === "string" ? value.trim() : "";
  if (!space || space.toLowerCase() === "unknown") return undefined;
  return { space, verifiedAt: verifiedAt ?? -Infinity, subjectKey: `${item.subject.kind}:${worldSubjectId(item.subject)}` };
}

export function newerSpace(candidate: LedgerSpace, previous: LedgerSpace | undefined) {
  return previous === undefined || candidate.verifiedAt > previous.verifiedAt ||
    (candidate.verifiedAt === previous.verifiedAt && candidate.subjectKey < previous.subjectKey);
}

export function ledgerFact(item: WorldStateItem, offlineSinceMs: number | undefined) {
  const { state } = item;
  if (state.status !== "known" && state.status !== "stale") return undefined;
  const value = state.status === "known" ? state.value : state.lastKnown;
  if (value.type !== "json" && value.type !== "string" && value.type !== "enum") return undefined;
  const payload = value.value;
  const freshness = state.status === "known" ? state.freshness : { status: "stale" } as const;
  const recent = freshness.status === "current" || freshness.status === "recent";
  const verifiedAt = recent ? freshness.verifiedAt : undefined;
  const markedStale = isRecord(payload) && (payload.stale === true || payload.fromPriorSession === true);
  const fresh = recent && !markedStale &&
    (offlineSinceMs === undefined || (verifiedAt !== undefined && verifiedAt >= offlineSinceMs));
  return { value, payload, verifiedAt, fresh, remembered: freshness.status === "stale" || (recent && !fresh) };
}

export function adjustStorageCounts(totals: Map<string, number>, counts: ReadonlyMap<string, number>, sign: 1 | -1) {
  for (const [key, count] of counts) {
    const next = (totals.get(key) ?? 0) + sign * count;
    if (next === 0 && sign === -1) totals.delete(key);
    else totals.set(key, next);
  }
}

export function adjustStorageDurability(totals: Map<string, AssetDurabilityReading>, durability: ReadonlyMap<string, AssetDurabilityReading> | undefined, sign: 1 | -1) {
  for (const [key, reading] of durability ?? []) {
    const prior = totals.get(key);
    const stacks = (prior?.stacks ?? 0) + sign * reading.stacks;
    if (stacks === 0) totals.delete(key);
    else totals.set(key, { remaining: (prior?.remaining ?? 0) + sign * reading.remaining,
      maximum: (prior?.maximum ?? 0) + sign * reading.maximum, stacks });
  }
}

function matchesDeclaredDimensionProperty(
  property: { readonly namespace: string; readonly name: string },
  declaredDimension: string | undefined,
) {
  return declaredDimension !== undefined &&
    (property.name === declaredDimension || `${property.namespace}:${property.name}` === declaredDimension);
}

/** Prefilters SQLite object rows using the exact same game-agnostic predicates as scan("objects"). */
export function isRelevantObjectProjectionRecord(
  raw: unknown,
  declaredDimension: string | undefined,
  selfObjectId: string | undefined,
): boolean {
  if (!isRecord(raw) || !isRecord(raw.state) || !isRecord(raw.property) || !isRecord(raw.subject)) return true;
  if (typeof raw.property.name !== "string" || typeof raw.property.namespace !== "string") return true;
  const status = raw.state.status;
  if (status !== "known" && status !== "stale") return false;
  const value = status === "known" ? raw.state.value : raw.state.lastKnown;
  if (!isRecord(value) || typeof value.type !== "string") return true;
  if (matchesDeclaredDimensionProperty({ namespace: raw.property.namespace, name: raw.property.name }, declaredDimension)) return true;
  if (value.type !== "json") return false;
  if (typeof value.schemaId !== "string") return true;
  const located = raw.subject.locationRef !== undefined;
  if (isCognitionObjectFact({ type: "json", schemaId: value.schemaId, value: value.value }, raw.property.name, located)) return true;
  return located && raw.subject.objectId !== selfObjectId && storageCollections(value.value, raw.property.name).length > 0;
}

/** Shared by the read-only worker and the provider fallback. */
export async function readSessionWorldLedgerProjection(
  provider: Pick<WorldModelProvider, "getCurrent">,
  session: Pick<SessionStateRecord, "world" | "sessionKey">,
  environment: Pick<AdapterEnvironmentFacts, "adapterId" | "stateSnapshot">,
  offlineSinceMs?: number,
  options?: { readonly includeStorage?: boolean; readonly timeoutMs?: number; readonly captureObjects?: boolean; readonly signal?: AbortSignal },
) {
  const world = { worldId: session.world.worldId, generation: session.world.generation, adapterId: environment.adapterId };
  const includeStorage = options?.includeStorage ?? true;
  const deadline = AbortSignal.timeout(options?.timeoutMs ?? STORAGE_SCAN_TIMEOUT_MS);
  const signal = options?.signal === undefined ? deadline : AbortSignal.any([options.signal, deadline]);
  const timeout = new Promise<false>(resolve => signal.addEventListener("abort", () => resolve(false), { once: true }));
  const scope = { type: "agent", agentId: session.sessionKey } as const;
  const self = environment.stateSnapshot?.selfSubject;
  const fields = environment.stateSnapshot?.fields;
  const selfSubject = self?.kind === "entity" ? { kind: "entity" as const, entityId: self.id, worldId: world.worldId }
    : self && { kind: "object" as const, objectId: self.id, worldId: world.worldId };
  let carried: ReturnType<typeof ledgerCarried> | undefined;
  const objects = new Map<string, WorldStateItem>();
  const rememberedContainers = new Map<string, ReadonlyMap<string, number>>();
  const verifiedContainers = new Map<string, VerifiedContainer>();
  const rememberedContainerKeys = new Set<string>();
  let currentPosition: GoalProgressRunObservation["currentPosition"];
  let positionVerifiedAt: number | undefined;
  let selfSpace: string | undefined;
  let selfSpaceVerifiedAt: number | undefined;
  let worldSpace: LedgerSpace | undefined;
  let verified: Map<string, number> | undefined;
  let remembered: Map<string, number> | undefined;
  let storedDurability: Map<string, AssetDurabilityReading> | undefined;
  const declaredDimension = fields?.dimension;
  const declaredDimensionName = declaredDimension === undefined
    ? undefined
    : declaredDimension.includes(":")
      ? declaredDimension.slice(declaredDimension.indexOf(":") + 1)
      : declaredDimension;
  const matchesDeclaredDimension = (property: { readonly namespace: string; readonly name: string }) =>
    matchesDeclaredDimensionProperty(property, declaredDimension);

  const scan = async (source: "self" | "objects" | "entities") => {
    if (source === "self" && !selfSubject) return false;
    const query = source === "self" ? { subjects: [selfSubject!], limit: 64 }
      : source === "objects" ? { subjectKind: "object" as const, limit: 128, maxBytes: WORLD_QUERY_LIMITS.maxMaxBytes }
        : {
          subjectKind: "entity" as const,
          ...(declaredDimensionName === undefined ? {} : { propertyName: declaredDimensionName }),
          limit: 128,
          maxBytes: WORLD_QUERY_LIMITS.maxMaxBytes,
        };
    let cursor: string | undefined;
    for (let page = 0; page < (source === "self" ? 32 : 512) && !signal.aborted; page++) {
      const result = await provider.getCurrent({ ...query, world, origins: ["observed", "reported"], statuses: ["known", "stale"], cursor }, { scope, signal });
      if (signal.aborted) return false;
      for (const item of result.items) {
        const { subject, property, state } = item;
        const fact = ledgerFact(item, offlineSinceMs);
        if (!fact || (state.status !== "known" && state.status !== "stale")) continue;
        const { value, payload, fresh, verifiedAt } = fact;
        if (source === "self") {
          if (!fresh) continue;
          if (property.name === (fields?.inventory ?? "inventory") &&
            (typeof payload === "string" || Array.isArray(payload) || isRecord(payload))) {
            if (state.origin === "reported" || state.origin === "observed") carried = ledgerCarried(payload, state.origin);
          } else if (property.name === (fields?.position ?? "position")) {
            currentPosition = parsePosition3D(typeof payload === "string" ? payload : JSON.stringify(payload) ?? "");
            positionVerifiedAt = currentPosition ? verifiedAt : undefined;
          } else if (matchesDeclaredDimension(property) || (!declaredDimension && (property.name === "dimension" || property.name === "space"))) {
            const candidate = ledgerSpace(payload, item, verifiedAt);
            if (candidate) {
              selfSpace = candidate.space;
              selfSpaceVerifiedAt = candidate.verifiedAt;
            }
          }
          continue;
        }
        if (fresh && (state.origin === "observed" || state.origin === "reported") && matchesDeclaredDimension(property)) {
          const candidate = ledgerSpace(payload, item, verifiedAt);
          if (candidate && newerSpace(candidate, worldSpace)) worldSpace = candidate;
        }
        if (source !== "objects" || subject.kind !== "object") continue;
        if (options?.captureObjects && isCognitionObjectFact(value, property.name, subject.locationRef !== undefined)) {
          objects.set(item.ref.resourceId, item);
        }
        if (subject.locationRef === undefined || (self?.kind === "object" && subject.objectId === self.id) ||
          value.type !== "json" || (!fresh && !fact.remembered)) continue;
        const collections = storageCollections(payload, property.name);
        if (!collections.length) continue;
        const containerKey = `${subject.objectId}\u0000${property.name}`;
        const container = ledgerStorage(collections);
        if (fresh) {
          verifiedContainers.set(containerKey, container);
          if (container.counts.size) adjustStorageCounts(verified ??= new Map(), container.counts, 1);
          if (container.durability.size) adjustStorageDurability(storedDurability ??= new Map(), container.durability, 1);
        } else {
          rememberedContainerKeys.add(containerKey);
          rememberedContainers.set(containerKey, container.counts);
          if (container.counts.size) adjustStorageCounts(remembered ??= new Map(), container.counts, 1);
        }
      }
      cursor = result.nextCursor ?? result.diagnostics.nextCursor;
      if (cursor === undefined) return result.diagnostics.completeness === "complete" && !result.diagnostics.truncated;
      await scheduler.yield();
    }
    return false;
  };
  const [, storageComplete] = includeStorage
    ? await Promise.all((["self", "objects"] as const).map(source =>
        Promise.race([scan(source), timeout]).catch(() => false)))
    : [await Promise.race([scan("self"), timeout]).catch(() => false), false];
  if (!includeStorage && !selfSpace && declaredDimensionName !== undefined && !signal.aborted) {
    await Promise.race([
      provider
        .getCurrent(
          { world, propertyName: declaredDimensionName, origins: ["observed", "reported"], statuses: ["known"], limit: 16 },
          { scope, signal },
        )
        .then((result) => {
          if (signal.aborted) return false;
          for (const item of result.items) {
            const { state, property } = item;
            if (state.status !== "known" || (state.origin !== "observed" && state.origin !== "reported")) continue;
            if (!matchesDeclaredDimension(property)) continue;
            const freshness = state.freshness;
            const recent = freshness.status === "current" || freshness.status === "recent";
            const isFresh = recent &&
              (offlineSinceMs === undefined || (freshness.verifiedAt !== undefined && freshness.verifiedAt >= offlineSinceMs));
            if (!isFresh) continue;
            const value = state.value;
            if (value.type !== "string" && value.type !== "enum") continue;
            const candidate = ledgerSpace(value.value, item, freshness.verifiedAt);
            if (candidate && newerSpace(candidate, worldSpace)) worldSpace = candidate;
          }
          return true;
        }),
      timeout,
    ]).catch(() => false);
  }
  if (includeStorage && !selfSpace && !worldSpace && declaredDimension !== undefined && !signal.aborted) {
    await Promise.race([scan("entities"), timeout]).catch(() => false);
  }
  const snapshot: SessionWorldLedgerSnapshot = { currentPosition, currentSpace: selfSpace ?? worldSpace?.space, worldLedger: {
    carriedOrigin: carried?.carriedOrigin, carriedCounts: carried?.carriedCounts, carriedDurability: carried?.carriedDurability,
    carriedDurabilityCoveredCounts: carried?.carriedDurabilityCoveredCounts, storageComplete,
    ...(carried?.partialCarriedCounts?.size ? { partialCarriedCounts: carried.partialCarriedCounts } : {}),
    ...(carried?.partialCarriedDurability?.size ? { partialCarriedDurability: carried.partialCarriedDurability } : {}),
    ...(storageComplete && { verifiedContainers: verifiedContainers.size ? verifiedContainers : undefined, rememberedContainerKeys, verifiedStorageCounts: verified, rememberedStorageCounts: remembered, verifiedStorageDurability: storedDurability }),
  } };
  return { snapshot, objects, rememberedContainers, selfSpace, selfSpaceVerifiedAt, worldSpace, positionVerifiedAt };
}

export async function readSessionWorldLedgerFromSqlite(request: WorldLedgerWorkerRequest) {
  const { filePath, providerId, session, environment, offlineSinceMs, now } = request;
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    const { world } = session;
    const scope = { type: "agent", agentId: session.sessionKey } as const;
    const partition = worldPartitionFor({ ...world, adapterId: environment.adapterId }, scope);
    const keyOf = (p: WorldPartition) => JSON.stringify([p.scope.type, worldFactScopeId(p.scope), p.worldId, p.generation]);
    const partitionKey = keyOf(partition);
    const declaredDimension = environment.stateSnapshot?.fields?.dimension;
    const selfObjectId = environment.stateSnapshot?.selfSubject?.kind === "object"
      ? environment.stateSnapshot.selfSubject.id
      : undefined;

    type IndexedProjection = {
      readonly sortKey: string;
      readonly origins: readonly string[];
      readonly record: ReturnType<typeof parseStoredWorldProjection>;
    };
    let cachedObjects: readonly IndexedProjection[] | undefined;
    const loadRelevantObjects = () => {
      if (cachedObjects !== undefined) return cachedObjects;
      const matched: IndexedProjection[] = [];
      const stmt = db.prepare(`
        SELECT record_json, sort_key, origins_json FROM world_projection
        WHERE partition_key = ? AND subject_kind = 'object' AND status IN ('known', 'stale')
      `);
      for (const row of stmt.iterate(partitionKey)) {
        const raw = JSON.parse(String(row.record_json));
        if (!isRelevantObjectProjectionRecord(raw, declaredDimension, selfObjectId)) continue;
        const parsedOrigins = JSON.parse(String(row.origins_json));
        matched.push({
          sortKey: String(row.sort_key),
          origins: Array.isArray(parsedOrigins)
            ? parsedOrigins.filter((entry): entry is string => typeof entry === "string")
            : [],
          record: parseStoredWorldProjection(raw),
        });
      }
      matched.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
      cachedObjects = matched;
      return matched;
    };

    // The shared query projects freshness, evidence refs, pagination and byte limits.
    // Only projection and revision reads need a SQLite implementation here.
    const memory = createInMemoryWorldStore({ providerId });
    const revision = db.prepare("SELECT revision FROM world_partitions WHERE partition_key = ?");
    const store: WorldStore = {
      ...memory,
      transaction(work) {
        return memory.transaction(tx => work({
          ...tx,
          getCurrentRevision(p) {
            const number = Number(revision.get(keyOf(p))?.revision ?? 0);
            return { number, revision: worldRevisionToken(number) };
          },
          listProjections(query) {
            const targetPartitionKey = keyOf(query.partition);
            if (
              targetPartitionKey === partitionKey &&
              query.subjectKind === "object" &&
              !query.subjects?.length &&
              query.propertyName === undefined
            ) {
              const originSet = query.origins ? new Set<string>(query.origins) : undefined;
              const filtered = loadRelevantObjects().filter(entry =>
                (query.after === undefined || entry.sortKey > query.after) &&
                (originSet === undefined || entry.origins.some(origin => originSet.has(origin))),
              );
              const page = filtered.slice(0, query.limit);
              return {
                records: page.map(entry => entry.record),
                ...(filtered.length > query.limit && page.length > 0 && { nextCursor: page[page.length - 1]!.sortKey }),
              };
            }
            const conditions = ["partition_key = ?"];
            const parameters: SQLInputValue[] = [targetPartitionKey];
            const add = (condition: string, value: SQLInputValue) => {
              conditions.push(condition);
              parameters.push(value);
            };
            const subject = query.subjects?.[0];
            if (subject) {
              add("subject_kind = ?", subject.kind);
              add("subject_id = ?", worldSubjectId(subject));
            } else if (query.subjectKind) {
              add("subject_kind = ?", query.subjectKind);
            }
            if (query.propertyName !== undefined) add("property_name = ?", query.propertyName);
            if (query.after !== undefined) add("sort_key > ?", query.after);
            if (query.origins !== undefined) {
              conditions.push(`EXISTS (SELECT 1 FROM json_each(origins_json) WHERE value IN (${query.origins.map(() => "?").join(", ")}))`);
              parameters.push(...query.origins);
            }
            const rows = db.prepare(`
              SELECT record_json, sort_key FROM world_projection
              WHERE ${conditions.join(" AND ")}
              ORDER BY sort_key LIMIT ?
            `).all(...parameters, query.limit + 1);
            return {
              records: rows.slice(0, query.limit).map(row => parseStoredWorldProjection(JSON.parse(String(row.record_json)))),
              ...(rows.length > query.limit && { nextCursor: String(rows[query.limit - 1]!.sort_key) }),
            };
          },
        }));
      },
    };

    // Use one WAL snapshot across pages so concurrent writes cannot move facts
    // past a cursor or mix carried and stored holdings from different revisions.
    db.exec("BEGIN");
    revision.get(partitionKey);
    return await readSessionWorldLedgerProjection({
      getCurrent: (query) => readWorldCurrent({
        store, providerId, clock: () => now, freshnessPolicy: DEFAULT_WORLD_FRESHNESS_POLICY,
      }, partition, query),
    }, session, environment, offlineSinceMs, { timeoutMs: 5_000, captureObjects: true });
  } finally {
    db.close();
  }
}

if (!isMainThread && import.meta.main && parentPort) {
  const port = parentPort;
  port.on("message", async ({ id, request }: { id: number; request: WorldLedgerWorkerRequest }) => {
    let reply: WorldLedgerWorkerReply;
    try {
      reply = { id, projection: await readSessionWorldLedgerFromSqlite(request) };
    } catch (error) {
      reply = { id, error: error instanceof Error ? error.message : String(error) };
    }
    port.postMessage(reply);
  });
}
