/**
 * Bounded current-state, change, unknown and historical reads.
 *
 * The store owns canonical records and revisions; this module evaluates
 * freshness at query time, projects exact references, applies bounded
 * pagination/byte budgets, and never returns an unbounded world or history.
 *
 * Coverage note: the scan-page cap, history-window truncation and
 * truncated-current-history guards are bounded failure paths exercised only
 * with very large stores. They return partial diagnostics instead of
 * fabricating a complete result.
 */

import {
  DomainProviderError,
  type ResourceDiagnostics,
  type ResourceIssue,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  normalizeGeneration,
  normalizeWorldFactScope,
  worldSubjectId,
  type WorldFactScope,
  type WorldIdentity,
  type WorldSubjectRef,
} from "@ludensagent/cognitive-resources/world/identity";
import type { WorldFactOrigin } from "@ludensagent/cognitive-resources/world/observation";
import {
  worldPropertyKeyText,
  type WorldPropertyKey,
  type WorldPropertyValue,
} from "@ludensagent/cognitive-resources/world/property";
import {
  evaluateWorldFreshness,
  type WorldFreshnessPolicy,
} from "@ludensagent/cognitive-resources/world/freshness";
import {
  worldRevisionNumber,
  type WorldChangeEvent,
  type WorldFreshnessStatus,
  type WorldKnowledgeState,
  type WorldStateItem,
} from "@ludensagent/cognitive-resources/world/state";
import {
  compareWorldText,
  worldFactAddressKey,
  worldStateResourceId,
  type WorldFactAddress,
  type WorldPartition,
  type WorldProjectionRecord,
  type WorldStore,
  type WorldStoreTransaction,
} from "@ludensagent/cognitive-resources/world/ports";
import type {
  WorldChangeQuery,
  WorldChangeQueryResult,
  WorldEntityReadInput,
  WorldEntityReadResult,
  WorldRevisionQuery,
  WorldStateQuery,
  WorldStateQueryResult,
  WorldUnknownItem,
  WorldUnknownQuery,
  WorldUnknownQueryResult,
} from "@ludensagent/cognitive-resources/world/query";
import { WORLD_QUERY_LIMITS } from "@ludensagent/cognitive-resources/world/query";

const MAX_SCAN_PAGES = 8;
const MAX_HISTORY_CHANGES = 1_000;
const TRUNCATED_CODE = "query_truncated";

export interface WorldReadOptions {
  readonly store: WorldStore;
  readonly providerId: string;
  readonly freshnessPolicy: WorldFreshnessPolicy;
  readonly clock: () => number;
}

export function worldPartitionFor(
  world: WorldIdentity,
  scope: WorldFactScope,
): WorldPartition {
  return {
    scope,
    worldId: world.worldId,
    generation: normalizeGeneration(world.generation),
  };
}

function addressOf(record: WorldProjectionRecord): WorldFactAddress {
  return {
    scope: record.scope,
    worldId: record.worldId,
    generation: record.generation,
    subject: record.subject,
    property: record.property,
  };
}

function projectionSortKey(record: WorldProjectionRecord): string {
  return worldStateResourceId(addressOf(record));
}

function sameResourceRef(left: ResourceRef, right: ResourceRef): boolean {
  return (
    left.providerId === right.providerId &&
    left.resourceType === right.resourceType &&
    left.resourceId === right.resourceId &&
    left.revision === right.revision &&
    left.contentHash === right.contentHash
  );
}

function locationMatches(
  subject: WorldSubjectRef,
  refs: readonly ResourceRef[] | undefined,
): boolean {
  if (refs === undefined) {
    return true;
  }
  const location = subject.locationRef;
  return location !== undefined && refs.some((ref) => sameResourceRef(ref, location));
}

function stateOrigins(
  state: WorldKnowledgeState<WorldPropertyValue>,
): readonly WorldFactOrigin[] {
  if (state.status === "known") {
    return [state.origin];
  }
  if (state.status === "conflict") {
    return [...new Set(state.assertions.map((item) => item.origin))];
  }
  if (state.status === "stale" && state.origin !== undefined) {
    return [state.origin];
  }
  return [];
}

function stateFreshnessStatus(
  state: WorldKnowledgeState<WorldPropertyValue>,
): WorldFreshnessStatus | undefined {
  if (state.status === "known") {
    return state.freshness.status;
  }
  if (state.status === "stale") {
    return "stale";
  }
  if (state.status === "unknown") {
    return "unknown";
  }
  return undefined;
}

function queryMatches(
  item: WorldStateItem,
  query: WorldStateQuery,
): boolean {
  if (!locationMatches(item.subject, query.locationRefs)) {
    return false;
  }
  if (
    query.statuses !== undefined &&
    !query.statuses.includes(item.state.status)
  ) {
    return false;
  }
  if (query.freshness !== undefined) {
    const freshness = stateFreshnessStatus(item.state);
    if (
      freshness === undefined ||
      !query.freshness.includes(freshness)
    ) {
      return false;
    }
  }
  if (
    query.origins !== undefined &&
    !stateOrigins(item.state).some((origin) =>
      query.origins?.includes(origin),
    )
  ) {
    return false;
  }
  return true;
}

function itemFromRecord(
  options: WorldReadOptions,
  record: WorldProjectionRecord,
  revision: string,
  now: number,
  historicalAt: number | undefined,
): WorldStateItem {
  let state = record.state;
  if (historicalAt !== undefined) {
    if (state.status === "known") {
      state = {
        ...state,
        freshness: { status: "historical", recordedAt: historicalAt },
      };
    }
  } else if (state.status === "known") {
    const freshness = evaluateWorldFreshness(
      state,
      record.property,
      options.freshnessPolicy,
      now,
      record.subject,
    );
    if (freshness !== null && freshness.status === "stale") {
      state = {
        status: "stale",
        lastKnown: state.value,
        ...(freshness.lastVerifiedAt === undefined
          ? {}
          : { lastVerifiedAt: freshness.lastVerifiedAt }),
        reason: "freshness_window_exceeded",
        origin: state.origin,
        evidenceRefs: state.evidenceRefs,
      };
    } else if (freshness !== null) {
      state = { ...state, freshness };
    }
  }
  return {
    subject: record.subject,
    property: record.property,
    state,
    ref: {
      providerId: options.providerId,
      resourceType: "world-state",
      resourceId: worldStateResourceId(addressOf(record)),
      revision,
    },
  };
}

function itemSize(item: WorldStateItem): number {
  return Buffer.byteLength(JSON.stringify(item), "utf8");
}

function truncatedIssue(providerId: string): ResourceIssue {
  return {
    providerId,
    code: TRUNCATED_CODE,
    retryable: true,
    message: "the bounded query returned only a prefix of the result",
  };
}

function diagnosticsFor(
  providerId: string,
  truncated: boolean,
  nextCursor: string | undefined,
  extraIssues: readonly ResourceIssue[] = [],
  partial = truncated,
): ResourceDiagnostics {
  const issues = [
    ...(truncated ? [truncatedIssue(providerId)] : []),
    ...extraIssues,
  ];
  return {
    completeness: partial || truncated ? "partial" : "complete",
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated,
    issues,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  };
}

function summarize(items: readonly WorldStateItem[]): string {
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(
      item.state.status,
      (counts.get(item.state.status) ?? 0) + 1,
    );
  }
  return counts.size === 0
    ? "no world state matched"
    : [...counts.entries()]
        .map(([status, count]) => `${count} ${status}`)
        .join(", ");
}

function currentRevisionToken(
  tx: WorldStoreTransaction,
  partition: WorldPartition,
): string {
  return tx.getCurrentRevision(partition).revision;
}

function collectItems(
  tx: WorldStoreTransaction,
  options: WorldReadOptions,
  partition: WorldPartition,
  query: WorldStateQuery,
  revision: string,
  now: number,
  historicalAt?: number,
): {
  readonly items: readonly WorldStateItem[];
  readonly truncated: boolean;
  readonly nextCursor?: string;
} {
  const limit = query.limit ?? WORLD_QUERY_LIMITS.defaultLimit;
  const maxBytes =
    query.maxBytes ?? WORLD_QUERY_LIMITS.defaultMaxBytes;
  const items: WorldStateItem[] = [];
  let byteCount = 0;
  let cursor = query.cursor;
  let pages = 0;
  let truncated = false;
  let nextCursor: string | undefined;
  let lastConsumedKey: string | undefined;

  while (true) {
    if (pages >= MAX_SCAN_PAGES) {
      truncated = true;
      nextCursor = lastConsumedKey;
      break;
    }
    const page = tx.listProjections({
      partition,
      ...(query.subjectKind === undefined ? {} : { subjectKind: query.subjectKind }),
      ...(query.subjects === undefined
        ? {}
        : { subjects: query.subjects }),
      ...(query.properties === undefined
        ? {}
        : { properties: query.properties }),
      ...(query.propertyName === undefined ? {} : { propertyName: query.propertyName }),
      ...(query.origins === undefined
        ? {}
        : { origins: query.origins }),
      ...(query.text === undefined ? {} : { text: query.text }),
      ...(cursor === undefined ? {} : { after: cursor }),
      limit,
    });
    if (page.records.length === 0) {
      break;
    }

    let stopped = false;
    for (const record of page.records) {
      const item = itemFromRecord(
        options,
        record,
        revision,
        now,
        historicalAt,
      );
      if (!queryMatches(item, query)) {
        continue;
      }
      if (items.length >= limit) {
        truncated = true;
        nextCursor = lastConsumedKey;
        stopped = true;
        break;
      }
      const size = itemSize(item);
      if (byteCount + size > maxBytes) {
        if (items.length === 0) {
          items.push(item);
          byteCount += size;
          lastConsumedKey = projectionSortKey(record);
          continue;
        }
        truncated = true;
        nextCursor = lastConsumedKey;
        stopped = true;
        break;
      }
      items.push(item);
      byteCount += size;
      lastConsumedKey = projectionSortKey(record);
    }

    if (stopped) {
      break;
    }
    if (page.nextCursor === undefined) {
      break;
    }
    cursor = page.nextCursor;
    pages += 1;
  }

  return {
    items,
    truncated,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  };
}

export async function readWorldCurrent(
  options: WorldReadOptions,
  partition: WorldPartition,
  query: WorldStateQuery,
): Promise<WorldStateQueryResult> {
  return options.store.transaction((tx) => {
    const revision = currentRevisionToken(tx, partition);
    const collected = collectItems(
      tx,
      options,
      partition,
      query,
      revision,
      options.clock(),
    );
    return {
      worldId: partition.worldId,
      generation: partition.generation,
      revision,
      items: collected.items,
      summary: summarize(collected.items),
      diagnostics: diagnosticsFor(
        options.providerId,
        collected.truncated,
        collected.nextCursor,
      ),
      ...(collected.nextCursor === undefined
        ? {}
        : { nextCursor: collected.nextCursor }),
    };
  });
}

export async function readWorldEntity(
  options: WorldReadOptions,
  partition: WorldPartition,
  input: WorldEntityReadInput,
): Promise<WorldEntityReadResult | null> {
  return options.store.transaction((tx) => {
    const tracked = tx.listTrackedProperties(partition, input.entity);
    if (tracked.length === 0) {
      return null;
    }
    const revision = currentRevisionToken(tx, partition);
    const collected = collectItems(
      tx,
      options,
      partition,
      {
        world: input.world,
        subjects: [input.entity],
        ...(input.properties === undefined
          ? {}
          : { properties: input.properties }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.maxBytes === undefined
          ? {}
          : { maxBytes: input.maxBytes }),
      },
      revision,
      options.clock(),
    );
    return {
      entity: input.entity,
      revision,
      items: collected.items,
      summary: summarize(collected.items),
      diagnostics: diagnosticsFor(
        options.providerId,
        collected.truncated,
        collected.nextCursor,
      ),
    };
  });
}

export async function readWorldChanges(
  options: WorldReadOptions,
  partition: WorldPartition,
  query: WorldChangeQuery,
): Promise<WorldChangeQueryResult> {
  const sinceNumber = revisionBound(
    query.sinceRevision,
    "sinceRevision",
  );
  const untilNumber = revisionBound(
    query.untilRevision,
    "untilRevision",
  );
  const limit = query.limit ?? WORLD_QUERY_LIMITS.defaultLimit;
  const maxBytes =
    query.maxBytes ?? WORLD_QUERY_LIMITS.defaultMaxBytes;

  return options.store.transaction((tx) => {
    const revisionState = tx.getCurrentRevision(partition);
    const current = revisionState.revision;
    const historyFloor = revisionState.historyFloor ?? 0;
    const historyPruned =
      historyFloor > 0 &&
      (sinceNumber === undefined || sinceNumber < historyFloor);
    const page = tx.listChanges({
      partition,
      ...(sinceNumber === undefined
        ? {}
        : { afterRevisionNumber: sinceNumber }),
      ...(untilNumber === undefined
        ? {}
        : { untilRevisionNumber: untilNumber }),
      ...(query.since === undefined ? {} : { since: query.since }),
      ...(query.until === undefined ? {} : { until: query.until }),
      ...(query.subjects === undefined
        ? {}
        : { subjects: query.subjects }),
      ...(query.kinds === undefined ? {} : { kinds: query.kinds }),
      ...(query.cursor === undefined ? {} : { after: query.cursor }),
      limit,
    });

    const changes: WorldChangeEvent[] = [];
    let byteCount = 0;
    let truncated = false;
    let nextCursor: string | undefined;
    for (const change of page.changes) {
      const size = Buffer.byteLength(
        JSON.stringify(change),
        "utf8",
      );
      if (byteCount + size > maxBytes && changes.length > 0) {
        truncated = true;
        nextCursor = changes[changes.length - 1].eventId;
        break;
      }
      changes.push(change);
      byteCount += size;
    }
    if (!truncated && page.nextCursor !== undefined) {
      truncated = true;
      nextCursor = page.nextCursor;
    }

    const prunedIssues: readonly ResourceIssue[] = historyPruned
      ? [
          {
            providerId: options.providerId,
            code: "history_pruned",
            retryable: false,
            message: `world change history through r${historyFloor} was pruned by retention`,
          },
        ]
      : [];

    return {
      worldId: partition.worldId,
      generation: partition.generation,
      revision: current,
      changes,
      summary:
        changes.length === 0
          ? "no world changes matched"
          : `${changes.length} changes`,
      diagnostics: diagnosticsFor(
        options.providerId,
        truncated,
        nextCursor,
        prunedIssues,
        truncated || historyPruned,
      ),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  });
}

function revisionBound(
  token: string | undefined,
  label: string,
): number | undefined {
  if (token === undefined) {
    return undefined;
  }
  const number = worldRevisionNumber(token);
  if (number === null) {
    throw new DomainProviderError(
      "invalid_input",
      `${label} is not a valid revision token`,
    );
  }
  return number;
}

function subjectKey(subject: WorldSubjectRef): string {
  return `${subject.kind}/${encodeURIComponent(
    worldSubjectId(subject),
  )}`;
}

function unknownSortKey(item: WorldUnknownItem): string {
  return `${subjectKey(item.subject)}/${
    item.property === undefined
      ? ""
      : worldPropertyKeyText(item.property)
  }`;
}

function sortUnknownItems(
  items: readonly WorldUnknownItem[],
): WorldUnknownItem[] {
  return [...items].sort((left, right) => {
    const subject = compareWorldText(
      subjectKey(left.subject),
      subjectKey(right.subject),
    );
    if (subject !== 0) {
      return subject;
    }
    const leftProperty =
      left.property === undefined
        ? ""
        : worldPropertyKeyText(left.property);
    const rightProperty =
      right.property === undefined
        ? ""
        : worldPropertyKeyText(right.property);
    return compareWorldText(leftProperty, rightProperty);
  });
}

export async function readWorldUnknowns(
  options: WorldReadOptions,
  partition: WorldPartition,
  query: WorldUnknownQuery,
): Promise<WorldUnknownQueryResult> {
  return options.store.transaction((tx) => {
    const revision = currentRevisionToken(tx, partition);
    const limit = query.limit ?? WORLD_QUERY_LIMITS.defaultLimit;
    const maxBytes =
      query.maxBytes ?? WORLD_QUERY_LIMITS.defaultMaxBytes;
    const now = options.clock();
    const candidates: WorldUnknownItem[] = [];
    let scanTruncated = false;

    const addRecord = (record: WorldProjectionRecord) => {
      const item = itemFromRecord(
        options,
        record,
        revision,
        now,
        undefined,
      );
      if (item.state.status !== "known") {
        candidates.push({
          subject: item.subject,
          property: item.property,
          state: item.state,
        });
      }
    };
    const addNeverObserved = (
      subject: WorldSubjectRef,
      property?: WorldPropertyKey,
    ) => {
      candidates.push({
        subject,
        ...(property === undefined ? {} : { property }),
        state: { status: "unknown", reason: "never_observed" },
      });
    };

    if (
      query.subjects !== undefined &&
      query.properties !== undefined
    ) {
      for (const subject of query.subjects) {
        for (const property of query.properties) {
          const record = tx.getProjection({
            ...partition,
            subject,
            property,
          });
          if (record === null) {
            addNeverObserved(subject, property);
          } else {
            addRecord(record);
          }
        }
      }
    } else if (query.subjects !== undefined) {
      for (const subject of query.subjects) {
        const tracked = tx.listTrackedProperties(
          partition,
          subject,
        );
        if (tracked.length === 0) {
          addNeverObserved(subject);
          continue;
        }
        for (const property of tracked) {
          const record = tx.getProjection({
            ...partition,
            subject,
            property,
          });
          if (record === null) {
            addNeverObserved(subject, property);
          } else {
            addRecord(record);
          }
        }
      }
    } else {
      // A broad unknown scan is bounded. Callers that need completeness
      // should narrow by subjects/properties.
      let after: string | undefined;
      let pages = 0;
      while (true) {
        const page = tx.listProjections({
          partition,
          ...(query.properties === undefined
            ? {}
            : { properties: query.properties }),
          ...(after === undefined ? {} : { after }),
          limit: WORLD_QUERY_LIMITS.maxLimit,
        });
        for (const record of page.records) {
          addRecord(record);
        }
        if (page.nextCursor === undefined) {
          break;
        }
        after = page.nextCursor;
        pages += 1;
        if (pages >= MAX_SCAN_PAGES) {
          scanTruncated = true;
          break;
        }
      }
    }

    const sorted = sortUnknownItems(candidates);
    const cursor = query.cursor;
    const afterCursor =
      cursor === undefined
        ? sorted
        : sorted.filter((item) => unknownSortKey(item) > cursor);
    const pageItems: WorldUnknownItem[] = [];
    let byteCount = 0;
    let truncated = false;
    let nextCursor: string | undefined;
    for (let index = 0; index < afterCursor.length; index += 1) {
      const item = afterCursor[index];
      const size = Buffer.byteLength(
        JSON.stringify(item),
        "utf8",
      );
      if (byteCount + size > maxBytes && pageItems.length > 0) {
        truncated = true;
        nextCursor = unknownSortKey(
          pageItems[pageItems.length - 1],
        );
        break;
      }
      pageItems.push(item);
      byteCount += size;
      if (pageItems.length >= limit) {
        if (index < afterCursor.length - 1) {
          truncated = true;
          nextCursor = unknownSortKey(item);
        }
        break;
      }
    }

    return {
      worldId: partition.worldId,
      generation: partition.generation,
      revision,
      items: pageItems,
      summary:
        pageItems.length === 0
          ? "no unknown world state matched"
          : `${pageItems.length} unknown or non-current states`,
      diagnostics: diagnosticsFor(
        options.providerId,
        truncated || scanTruncated,
        nextCursor,
      ),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  });
}

export async function readWorldAtRevision(
  options: WorldReadOptions,
  partition: WorldPartition,
  query: WorldRevisionQuery,
): Promise<WorldStateQueryResult> {
  return options.store.transaction((tx) => {
    const current = tx.getCurrentRevision(partition);
    const targetNumber = worldRevisionNumber(query.revision);
    if (
      targetNumber === null ||
      targetNumber > current.number ||
      targetNumber < (current.historyFloor ?? 0)
    ) {
      throw new DomainProviderError(
        "invalid_input",
        "requested world revision is not available",
      );
    }

    const targetRecord = tx.getRevisionRecord(
      partition,
      query.revision,
    );
    const recordedAt =
      targetRecord?.recordedAt ?? options.clock();

    const history = tx.listChanges({
      partition,
      afterRevisionNumber: targetNumber,
      limit: MAX_HISTORY_CHANGES,
    });
  if (history.nextCursor !== undefined) {
    return {
      worldId: partition.worldId,
      generation: partition.generation,
      revision: query.revision,
      items: [],
      summary: "history is not retained far enough",
      diagnostics: diagnosticsFor(
        options.providerId,
        true,
        undefined,
        [
          {
            providerId: options.providerId,
            code: "history_truncated",
            retryable: true,
            message:
              "the requested revision is outside the retained change window",
          },
        ],
      ),
    };
  }

  const currentPage = tx.listProjections({
    partition,
    ...(query.subjectKind === undefined ? {} : { subjectKind: query.subjectKind }),
    ...(query.subjects === undefined
      ? {}
      : { subjects: query.subjects }),
    ...(query.properties === undefined
      ? {}
      : { properties: query.properties }),
    ...(query.propertyName === undefined ? {} : { propertyName: query.propertyName }),
    ...(query.text === undefined ? {} : { text: query.text }),
    limit: WORLD_QUERY_LIMITS.maxLimit,
  });
  if (currentPage.nextCursor !== undefined) {
    return {
      worldId: partition.worldId,
      generation: partition.generation,
      revision: query.revision,
      items: [],
      summary: "history scan is truncated",
      diagnostics: diagnosticsFor(
        options.providerId,
        true,
        undefined,
        [
          {
            providerId: options.providerId,
            code: "history_truncated",
            retryable: true,
            message:
              "the current projection is too large for this history read",
          },
        ],
      ),
    };
  }

  const records = new Map<string, WorldProjectionRecord>();
  for (const record of currentPage.records) {
    records.set(worldFactAddressKey(addressOf(record)), record);
  }

  for (let index = history.changes.length - 1; index >= 0; index -= 1) {
    const change = history.changes[index];
    const property = change.property;
    if (property === undefined) {
      continue;
    }
    const scope = normalizeWorldFactScope(change.scope);
    const key = worldFactAddressKey({
      scope,
      worldId: change.worldId,
      generation: change.generation,
      subject: change.subject,
      property,
    });
    if (!records.has(key)) {
      continue;
    }
    if (change.before === null || change.before === undefined) {
      records.delete(key);
      continue;
    }
    records.set(key, {
      scope,
      worldId: change.worldId,
      generation: change.generation,
      subject: change.subject,
      property,
      state: change.before,
    });
  }

  const items: WorldStateItem[] = [];
  let byteCount = 0;
  let lastConsumedKey: string | undefined;
  let truncated = false;
  let nextCursor: string | undefined;
  const limit = query.limit ?? WORLD_QUERY_LIMITS.defaultLimit;
  const maxBytes =
    query.maxBytes ?? WORLD_QUERY_LIMITS.defaultMaxBytes;
  const ordered = [...records.values()]
    .sort((left, right) =>
      compareWorldText(
        projectionSortKey(left),
        projectionSortKey(right),
      ),
    )
    .map((record) => ({
      record,
      key: projectionSortKey(record),
    }))
    .filter(
      ({ key }) =>
        query.cursor === undefined || key > query.cursor,
    );

  for (let index = 0; index < ordered.length; index += 1) {
    const { record, key } = ordered[index];
    const item = itemFromRecord(
      options,
      record,
      query.revision,
      options.clock(),
      recordedAt,
    );
    if (!queryMatches(item, query)) {
      continue;
    }
    if (items.length >= limit) {
      truncated = true;
      nextCursor = lastConsumedKey;
      break;
    }
    const size = itemSize(item);
    if (byteCount + size > maxBytes) {
      if (items.length === 0) {
        items.push(item);
        byteCount += size;
        lastConsumedKey = key;
        continue;
      }
      truncated = true;
      nextCursor = lastConsumedKey;
      break;
    }
    items.push(item);
    byteCount += size;
    lastConsumedKey = key;
  }

    return {
      worldId: partition.worldId,
      generation: partition.generation,
      revision: query.revision,
      items,
      summary: summarize(items),
      diagnostics: diagnosticsFor(
        options.providerId,
        truncated,
        nextCursor,
      ),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  });
}
