/**
 * P7 `worldState` resource provider over an authorized L5.3 World Model.
 *
 * It reuses the existing ResourceService path: bounded entries, exact refs,
 * provider diagnostics and cursors. The composition binds the world and fact
 * scope; the model only supplies a lexical query, limit and cursor. It never
 * registers a second P3 source, ingests observations, or starts an action.
 */

import type {
  OfflineSinceResolver,
  ResourceCallContext,
  ResourceQueryResult,
  ResourceSearchRequest,
  WorldModelProvider as CoreWorldStateProvider,
  WorldStateSnapshotFieldQuery,
} from "@ludensagent/core/extensions/types.ts";
import {
  assertProviderResourceRef,
  mapDomainProviderError,
  worldFactScopeForAdapter,
  worldStateEntryFromDomain,
  worldStateWithOfflineFreshness,
} from "@ludensagent/core/extensions/cognitive-resource-mapping.ts";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts";
import {
  WORLD_PROPERTY_LIMITS,
  WORLD_QUERY_LIMITS,
  type WorldIdentity,
  type WorldModelCallContext,
  type WorldModelProvider as DomainWorldModelProvider,
  type WorldStateQuery,
  type WorldStateQueryResult,
  type WorldSubjectRef,
} from "@ludensagent/cognitive-resources/world";

export interface WorldSelfSubject {
  readonly kind: "entity" | "object";
  readonly id: string;
}

export interface WorldStateResourceProviderOptions {
  /** Already-selected, authorized L5.3 provider. */
  readonly provider: DomainWorldModelProvider;

  /** Trusted world instance; never derived from a model/tool payload. */
  readonly world: WorldIdentity;

  /** Trusted scope from Core composition; never derived from model payload. */
  readonly scope: ResourceScope;
  readonly actorId?: string;
  readonly clock?: () => number;

  /**
   * Optional adapter-declared self subject (e.g. `{ kind: "entity", id: "self" }`).
   * When present, unfiltered `getCurrentState` queries (`query === ""`) return
   * self facts first and page through remaining subjects deterministically
   * without duplicating self facts or skipping non-self subjects.
   */
  readonly selfSubject?: WorldSelfSubject;

  /**
   * Start of the most recent offline interval, resolved per read. A `known`
   * fact verified before that instant is projected as stale because it could
   * not be observed during the gap. Absent means no offline fact is known.
   */
  readonly offlineSince?: OfflineSinceResolver;
}

const SELF_CURSOR_PREFIX = "self:";
const OTHER_CURSOR_PREFIX = "other:";
const MAX_NON_SELF_SCAN_PAGES = 3;

function selfSubjectRefFor(
  world: WorldIdentity,
  self: WorldSelfSubject,
): WorldSubjectRef {
  return self.kind === "entity"
    ? {
        kind: "entity",
        worldId: world.worldId,
        ...(world.generation === undefined
          ? {}
          : { generation: world.generation }),
        entityId: self.id,
      }
    : {
        kind: "object",
        worldId: world.worldId,
        ...(world.generation === undefined
          ? {}
          : { generation: world.generation }),
        objectId: self.id,
      };
}

function matchesSelfSubject(
  subject: WorldSubjectRef,
  self: WorldSelfSubject,
): boolean {
  if (subject.kind !== self.kind) {
    return false;
  }
  return subject.kind === "entity"
    ? subject.entityId === self.id
    : subject.objectId === self.id;
}

function truncatedIssue(providerId: string) {
  return {
    providerId,
    code: "query_truncated",
    retryable: true,
    message: "the bounded query returned only a prefix of the result",
  };
}

function withPrefixedCursor(
  result: WorldStateQueryResult,
  cursor: string | undefined,
  truncated: boolean,
  issues: WorldStateQueryResult["diagnostics"]["issues"],
): WorldStateQueryResult {
  const { nextCursor: _ignoredDiag, ...restDiag } = result.diagnostics;
  const { nextCursor: _ignoredRoot, ...restRoot } = result;
  const diagnostics: WorldStateQueryResult["diagnostics"] = {
    ...restDiag,
    completeness: truncated ? "partial" : restDiag.completeness,
    truncated,
    issues,
    ...(cursor === undefined ? {} : { nextCursor: cursor }),
  };
  return {
    ...restRoot,
    diagnostics,
    ...(cursor === undefined ? {} : { nextCursor: cursor }),
  };
}

async function collectNonSelfPage(
  provider: DomainWorldModelProvider,
  world: WorldIdentity,
  self: WorldSelfSubject,
  context: WorldModelCallContext,
  limit: number,
  initialCursor: string | undefined,
): Promise<{
  readonly items: readonly WorldStateQueryResult["items"][number][];
  readonly base: WorldStateQueryResult;
  readonly truncated: boolean;
  readonly nextRawCursor?: string;
}> {
  const items: WorldStateQueryResult["items"][number][] = [];
  let cursor = initialCursor;
  let lastPage: WorldStateQueryResult | undefined;
  let truncated = false;
  let nextRawCursor: string | undefined;

  for (let scan = 0; scan < MAX_NON_SELF_SCAN_PAGES; scan += 1) {
    const page = await provider.getCurrent(
      {
        world,
        limit,
        ...(cursor === undefined ? {} : { cursor }),
      },
      context,
    );
    lastPage = page;
    const nonSelf = page.items.filter(
      (item) => !matchesSelfSubject(item.subject, self),
    );
    const remaining = limit - items.length;
    const kept = nonSelf.slice(0, remaining);
    items.push(...kept);

    const pageNext = page.nextCursor ?? page.diagnostics.nextCursor;
    if (kept.length < nonSelf.length) {
      truncated = true;
      nextRawCursor = kept[kept.length - 1]?.ref.resourceId ?? pageNext;
      break;
    }
    if (!page.diagnostics.truncated || pageNext === undefined) {
      truncated = page.diagnostics.truncated;
      nextRawCursor = pageNext;
      break;
    }
    if (items.length >= limit) {
      truncated = true;
      nextRawCursor = pageNext;
      break;
    }
    cursor = pageNext;
    if (scan === MAX_NON_SELF_SCAN_PAGES - 1) {
      truncated = true;
      nextRawCursor = pageNext;
    }
  }

  return {
    items,
    base: lastPage!,
    truncated,
    ...(nextRawCursor === undefined ? {} : { nextRawCursor }),
  };
}

export function createWorldStateResourceProvider(
  options: WorldStateResourceProviderOptions,
): CoreWorldStateProvider {
  const factScope = worldFactScopeForAdapter(options.scope, options.world);
  const clock = options.clock ?? Date.now;
  const selfSubject = options.selfSubject;
  const selfRef =
    selfSubject === undefined
      ? undefined
      : selfSubjectRefFor(options.world, selfSubject);

  return {
    id: options.provider.identity.providerId,
    kind: "worldState",
    scope: "general",
    version: options.provider.identity.implementationVersion,

    async getCurrentState(
      request: ResourceSearchRequest,
      call: ResourceCallContext,
      snapshotFields?: readonly WorldStateSnapshotFieldQuery[],
    ): Promise<ResourceQueryResult> {
      const text = request.query.trim();
      const input: WorldStateQuery = {
        world: options.world,
        ...(text.length === 0 ? {} : { text }),
        ...(request.limit === undefined ? {} : { limit: request.limit }),
        ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
      };
      const context: WorldModelCallContext = {
        scope: factScope,
        ...(options.actorId === undefined
          ? {}
          : { actorId: options.actorId }),
        signal: call.signal,
      };
      let result: WorldStateQueryResult;
      let diagnostics: WorldStateQueryResult["diagnostics"];
      let offlineSince: number | undefined;
      const toEntry = (item: WorldStateQueryResult["items"][number], createdAt: number) => {
        assertProviderResourceRef(item.ref, options.provider.identity.providerId);
        return worldStateEntryFromDomain(
          worldStateWithOfflineFreshness(item, offlineSince),
          createdAt,
        );
      };
      try {
        if (snapshotFields !== undefined && request.cursor === undefined) {
          const items = new Map<string, WorldStateQueryResult["items"][number]>();
          const issues: ResourceQueryResult["issues"] = [];
          let partial = false;
          for (const field of snapshotFields) {
            call.signal.throwIfAborted();
            const [first = "", name, extra] = field.property.split(":");
            // An invalid declaration cannot match a stored property.
            if (extra !== undefined || first.length === 0 ||
                (name === undefined
                  ? first.length > WORLD_PROPERTY_LIMITS.maxNameChars
                  : first.length > WORLD_PROPERTY_LIMITS.maxNamespaceChars ||
                    name.length === 0 || name.length > WORLD_PROPERTY_LIMITS.maxNameChars) ||
                /[\s\u0000-\u001f]/u.test(field.property)) {
              continue;
            }
            const page = await options.provider.getCurrent({
              world: options.world,
              ...(field.subject === undefined ? {} : {
                subjects: [selfSubjectRefFor(options.world, field.subject)],
              }),
              ...(name === undefined
                ? { propertyName: first }
                : { properties: [{ namespace: first, name }] }),
              limit: 1,
            }, context);
            const item = page.items[0];
            if (item !== undefined) {
              items.set(item.ref.resourceId, item);
            }
            // The snapshot asks for the first match, so further matches are
            // only relevant to the general World Model query.
            const hasMoreMatches = item !== undefined &&
              (page.nextCursor ?? page.diagnostics.nextCursor) !== undefined;
            const fieldIssues = page.diagnostics.issues.filter(
              (issue) => !hasMoreMatches || issue.code !== "query_truncated",
            );
            issues.push(...fieldIssues);
            partial ||= page.diagnostics.completeness === "partial" &&
              (!hasMoreMatches || fieldIssues.length > 0);
          }
          offlineSince = await options.offlineSince?.();
          const limit = request.limit ?? WORLD_QUERY_LIMITS.defaultLimit;
          const truncated = items.size > limit;
          const createdAt = clock();
          return {
            entries: [...items.values()].slice(0, limit).map((item) => toEntry(item, createdAt)),
            references: [],
            completeness: partial || truncated ? "partial" : "complete",
            issues,
            truncated,
          };
        }
        if (
          selfSubject !== undefined &&
          selfRef !== undefined &&
          text.length === 0 &&
          (request.cursor === undefined ||
            request.cursor.startsWith(SELF_CURSOR_PREFIX) ||
            request.cursor.startsWith(OTHER_CURSOR_PREFIX))
        ) {
          const limit = request.limit ?? WORLD_QUERY_LIMITS.defaultLimit;
          if (request.cursor?.startsWith(OTHER_CURSOR_PREFIX)) {
            const rawCursor = request.cursor.slice(OTHER_CURSOR_PREFIX.length);
            const other = await collectNonSelfPage(
              options.provider,
              options.world,
              selfSubject,
              context,
              limit,
              rawCursor.length === 0 ? undefined : rawCursor,
            );
            const nextCursor =
              other.truncated && other.nextRawCursor !== undefined
                ? `${OTHER_CURSOR_PREFIX}${other.nextRawCursor}`
                : undefined;
            const issues =
              other.truncated && !other.base.diagnostics.truncated
                ? [
                    ...other.base.diagnostics.issues,
                    truncatedIssue(options.provider.identity.providerId),
                  ]
                : other.base.diagnostics.issues;
            result = withPrefixedCursor(
              { ...other.base, items: other.items },
              nextCursor,
              other.truncated,
              issues,
            );
            diagnostics = result.diagnostics;
          } else {
            const selfRawCursor = request.cursor?.startsWith(SELF_CURSOR_PREFIX)
              ? request.cursor.slice(SELF_CURSOR_PREFIX.length)
              : undefined;
            const selfPage = await options.provider.getCurrent(
              {
                world: options.world,
                subjects: [selfRef],
                limit,
                ...(selfRawCursor === undefined || selfRawCursor.length === 0
                  ? {}
                  : { cursor: selfRawCursor }),
              },
              context,
            );
            const selfNext =
              selfPage.nextCursor ?? selfPage.diagnostics.nextCursor;
            if (selfPage.diagnostics.truncated && selfNext !== undefined) {
              result = withPrefixedCursor(
                selfPage,
                `${SELF_CURSOR_PREFIX}${selfNext}`,
                true,
                selfPage.diagnostics.issues,
              );
              diagnostics = result.diagnostics;
            } else {
              const remaining = limit - selfPage.items.length;
              if (remaining <= 0) {
                // Self facts filled the page; probe whether any non-self fact
                // exists so the caller can continue with `other:` without
                // skipping subjects that sort before `selfRef`.
                const probe = await collectNonSelfPage(
                  options.provider,
                  options.world,
                  selfSubject,
                  context,
                  1,
                  undefined,
                );
                const hasOther = probe.items.length > 0 || probe.truncated;
                const issues =
                  hasOther && !selfPage.diagnostics.truncated
                    ? [
                        ...selfPage.diagnostics.issues,
                        truncatedIssue(options.provider.identity.providerId),
                      ]
                    : selfPage.diagnostics.issues;
                result = withPrefixedCursor(
                  selfPage,
                  hasOther ? OTHER_CURSOR_PREFIX : undefined,
                  hasOther || selfPage.diagnostics.truncated,
                  issues,
                );
                diagnostics = result.diagnostics;
              } else {
                const other = await collectNonSelfPage(
                  options.provider,
                  options.world,
                  selfSubject,
                  context,
                  remaining,
                  undefined,
                );
                const truncated =
                  selfPage.diagnostics.truncated || other.truncated;
                const nextCursor =
                  other.truncated && other.nextRawCursor !== undefined
                    ? `${OTHER_CURSOR_PREFIX}${other.nextRawCursor}`
                    : undefined;
                const mergedIssues = [
                  ...selfPage.diagnostics.issues,
                  ...other.base.diagnostics.issues,
                  ...(truncated &&
                  !selfPage.diagnostics.truncated &&
                  !other.base.diagnostics.truncated
                    ? [truncatedIssue(options.provider.identity.providerId)]
                    : []),
                ];
                result = withPrefixedCursor(
                  {
                    ...other.base,
                    items: [...selfPage.items, ...other.items],
                  },
                  nextCursor,
                  truncated,
                  mergedIssues,
                );
                diagnostics = result.diagnostics;
              }
            }
          }
        } else {
          result = await options.provider.getCurrent(input, context);
          diagnostics = result.diagnostics;
        }
        offlineSince =
          options.offlineSince === undefined
            ? undefined
            : await options.offlineSince();
        if (
          result.items.length === 0 &&
          text.length > 0 &&
          request.cursor === undefined &&
          result.nextCursor === undefined &&
          diagnostics.nextCursor === undefined
        ) {
          // Distinguish "the lexical filter matched nothing" from "the world
          // has no facts". The probe is bounded and returns no content; it is
          // skipped for continuation pages, where an empty page is not a
          // query mismatch.
          // A diagnostic probe must not turn a successful empty query into a
          // provider failure; the primary result remains authoritative.
          const probe = await options.provider
            .getCurrent({ world: options.world, limit: 1 }, context)
            .catch(() => null);
          if (probe !== null && probe.items.length > 0) {
            diagnostics = {
              ...diagnostics,
              issues: [
                ...diagnostics.issues,
                {
                  providerId: options.provider.identity.providerId,
                  code: "query_no_match",
                  retryable: false,
                  message:
                    "the query text matched no world-state fact; unfiltered current facts exist",
                },
              ],
            };
          }
        }
      } catch (error) {
        throw mapDomainProviderError(
          error,
          options.provider.identity.providerId,
        );
      }
      const createdAt = clock();
      const nextCursor = result.nextCursor ?? diagnostics.nextCursor;
      return {
        entries: result.items.map((item) => toEntry(item, createdAt)),
        references: [],
        completeness: diagnostics.completeness,
        issues: diagnostics.issues.map((issue) => ({
          providerId: issue.providerId,
          code: issue.code,
          retryable: issue.retryable,
          message: issue.message,
        })),
        truncated: diagnostics.truncated,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      };
    },
  };
}
