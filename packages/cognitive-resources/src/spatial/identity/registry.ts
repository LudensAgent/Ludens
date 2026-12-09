/**
 * Explicit semantic spatial identity registry.
 *
 * A projection or a connected component never becomes a permanent entity by
 * itself. An entity is created only when a caller explicitly registers a
 * location/structure with anchors and evidence. Merge/split keep history and
 * bounded aliases; a split never silently rebinds the old id to a child.
 */

import { createHash } from "node:crypto";

import {
  DomainProviderError,
  type EvidenceRef,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialScope,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type {
  SpatialEntity,
  SpatialEntityAnchor,
  SpatialEntityAlias,
  SpatialEntityKind,
  SpatialEntityLifecycle,
  SpatialEntityRef,
  SpatialProjectionRef,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";

export interface SpatialEntityRegistration {
  readonly kind: SpatialEntityKind;
  readonly name?: string;
  readonly scope: SpatialScope;
  readonly anchors: readonly SpatialEntityAnchor[];
  readonly projectionRefs?: readonly SpatialProjectionRef[];
  readonly nativeRef?: ResourceRef;
  readonly evidence?: readonly EvidenceRef[];
}

export interface SpatialEntityRegistryOptions {
  readonly providerId: string;
  readonly maxEntries?: number;
  readonly maxAliasesPerEntity?: number;
  readonly clock?: () => number;
}

export interface SpatialEntityPage {
  readonly entities: readonly SpatialEntity[];
  readonly nextCursor?: string;
}

export interface SpatialEntityRegistryStats {
  readonly entries: number;
  readonly aliases: number;
}

export interface SpatialEntityRegistry {
  create(input: SpatialEntityRegistration): SpatialEntity;
  get(ref: SpatialEntityRef): SpatialEntity | undefined;
  list(options?: {
    readonly cursor?: string;
    readonly limit?: number;
  }): SpatialEntityPage;
  merge(
    from: SpatialEntityRef,
    into: SpatialEntityRef,
    evidence?: readonly EvidenceRef[],
  ): SpatialEntity;
  split(
    ref: SpatialEntityRef,
    parts: readonly SpatialEntityRegistration[],
    evidence?: readonly EvidenceRef[],
  ): readonly SpatialEntity[];
  archive(ref: SpatialEntityRef): SpatialEntity;
  unobserved(ref: SpatialEntityRef): SpatialEntity;
  /**
   * Flatten/reclaim an alias chain to its most recent `keepRecent` entries.
   * Historical ids beyond the kept window are intentionally dropped.
   */
  compactAliases(ref: SpatialEntityRef, keepRecent?: number): SpatialEntity;
  stats(): SpatialEntityRegistryStats;
}

const DEFAULT_MAX_ENTRIES = 1_024;
const DEFAULT_MAX_ALIASES = 16;
const MAX_PAGE_SIZE = 100;

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function dedupeBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const item of items) {
    const itemKey = key(item);
    if (seen.has(itemKey)) {
      continue;
    }
    seen.add(itemKey);
    kept.push(item);
  }
  return kept;
}

function anchorKey(anchor: SpatialEntityAnchor): string {
  return `${anchor.kind}:${anchor.spaceId}:${anchor.id}:${anchor.nativeRef?.resourceId ?? ""}`;
}

function projectionKey(ref: SpatialProjectionRef): string {
  return `${ref.providerId}:${ref.resourceId}:${ref.revision ?? ""}`;
}

function evidenceKey(ref: EvidenceRef): string {
  return `${ref.id}:${ref.source.providerId}:${ref.source.resourceId}`;
}

function invalid(message: string): DomainProviderError {
  return new DomainProviderError("invalid_input", message);
}

export function createSpatialEntityRegistry(
  options: SpatialEntityRegistryOptions,
): SpatialEntityRegistry {
  const providerId = options.providerId;
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const maxAliases = Math.max(1, options.maxAliasesPerEntity ?? DEFAULT_MAX_ALIASES);
  const clock = options.clock ?? Date.now;
  const entries = new Map<string, SpatialEntity>();
  let sequence = 0;

  function requireEntity(ref: SpatialEntityRef): SpatialEntity {
    if (ref.providerId !== providerId) {
      throw new DomainProviderError(
        "permission_denied",
        "spatial entity belongs to another provider",
      );
    }
    const entity = entries.get(ref.resourceId);
    if (entity === undefined) {
      throw new DomainProviderError(
        "not_found",
        "spatial entity is not registered",
      );
    }
    return entity;
  }

  function validateRegistration(input: SpatialEntityRegistration): void {
    if (input.anchors.length === 0) {
      throw invalid("a spatial entity requires at least one anchor");
    }
  }

  function assertQuota(additional: number): void {
    if (entries.size + additional > maxEntries) {
      throw new DomainProviderError(
        "provider_degraded",
        "spatial entity registry quota is exhausted",
      );
    }
  }

  function buildEntity(
    input: SpatialEntityRegistration,
    aliases: readonly SpatialEntityAlias[],
  ): SpatialEntity {
    const now = clock();
    sequence += 1;
    const resourceId = `spatial-entity:${hashText(
      [
        providerId,
        input.scope.worldId,
        input.scope.generation,
        input.scope.spaceId,
        input.kind,
        input.name ?? "",
        String(sequence),
        String(now),
      ].join("\u0000"),
    )}`;
    return {
      ref: {
        providerId,
        resourceType: "spatial-entity",
        resourceId,
      },
      scope: input.scope,
      kind: input.kind,
      ...(input.name === undefined ? {} : { name: input.name }),
      lifecycle: "active",
      projectionRefs: dedupeBy(
        input.projectionRefs ?? [],
        projectionKey,
      ),
      anchors: dedupeBy(input.anchors, anchorKey),
      ...(input.nativeRef === undefined
        ? {}
        : { nativeRef: input.nativeRef }),
      aliases: [...aliases].slice(-maxAliases),
      evidence: dedupeBy(input.evidence ?? [], evidenceKey),
      createdAt: now,
      updatedAt: now,
    };
  }

  function addEntity(entity: SpatialEntity): SpatialEntity {
    entries.set(entity.ref.resourceId, entity);
    return entity;
  }

  function update(
    entity: SpatialEntity,
    patch: {
      readonly lifecycle?: SpatialEntityLifecycle;
      readonly aliases?: readonly SpatialEntityAlias[];
    },
  ): SpatialEntity {
    const updated: SpatialEntity = {
      ...entity,
      ...(patch.lifecycle === undefined
        ? {}
        : { lifecycle: patch.lifecycle }),
      ...(patch.aliases === undefined ? {} : { aliases: patch.aliases }),
      updatedAt: clock(),
    };
    entries.set(updated.ref.resourceId, updated);
    return updated;
  }

  return {
    create(input) {
      validateRegistration(input);
      assertQuota(1);
      return addEntity(buildEntity(input, []));
    },

    get(ref) {
      if (ref.providerId !== providerId) {
        return undefined;
      }
      return entries.get(ref.resourceId);
    },

    list(listOptions = {}) {
      const requestedLimit = listOptions.limit ?? 20;
      if (!Number.isFinite(requestedLimit)) {
        throw invalid("spatial entity limit must be a finite number");
      }
      const limit = Math.min(
        MAX_PAGE_SIZE,
        Math.max(1, Math.floor(requestedLimit)),
      );
      const offset =
        listOptions.cursor === undefined
          ? 0
          : Number.parseInt(listOptions.cursor, 10);
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw invalid("spatial entity cursor must be a non-negative integer");
      }
      const all = [...entries.values()].sort((left, right) =>
        left.createdAt === right.createdAt
          ? left.ref.resourceId < right.ref.resourceId
            ? -1
            : 1
          : left.createdAt - right.createdAt,
      );
      const page = all.slice(offset, offset + limit);
      const next = offset + page.length;
      return {
        entities: page,
        ...(next < all.length ? { nextCursor: String(next) } : {}),
      };
    },

    merge(fromRef, intoRef, evidence = []) {
      const from = requireEntity(fromRef);
      const into = requireEntity(intoRef);
      if (from.ref.resourceId === into.ref.resourceId) {
        throw invalid("a spatial entity cannot be merged into itself");
      }
      if (
        from.scope.worldId !== into.scope.worldId ||
        from.scope.generation !== into.scope.generation
      ) {
        throw invalid(
          "spatial entities from different worlds or generations cannot be merged",
        );
      }
      if (into.aliases.length >= maxAliases) {
        throw new DomainProviderError(
          "provider_degraded",
          "spatial entity alias quota is exhausted",
        );
      }
      const now = clock();
      const alias: SpatialEntityAlias = {
        aliasId: from.ref.resourceId,
        reason: "merge",
        since: now,
      };
      update(from, { lifecycle: "merged" });
      const merged: SpatialEntity = {
        ...into,
        aliases: [...into.aliases, alias],
        anchors: dedupeBy([...into.anchors, ...from.anchors], anchorKey),
        projectionRefs: dedupeBy(
          [...into.projectionRefs, ...from.projectionRefs],
          projectionKey,
        ),
        evidence: dedupeBy(
          [...into.evidence, ...from.evidence, ...evidence],
          evidenceKey,
        ),
        updatedAt: now,
      };
      entries.set(merged.ref.resourceId, merged);
      return merged;
    },

    split(ref, parts, evidence = []) {
      const entity = requireEntity(ref);
      if (parts.length === 0) {
        throw invalid("a split requires at least one part");
      }
      // Validate every child before mutating the parent or registry so a
      // rejected part cannot leave a half-split entity behind.
      for (const part of parts) {
        validateRegistration(part);
      }
      assertQuota(parts.length);
      const now = clock();
      const alias: SpatialEntityAlias = {
        aliasId: entity.ref.resourceId,
        reason: "split",
        since: now,
      };
      const created = parts.map((part) =>
        buildEntity(
          {
            ...part,
            evidence: [...(part.evidence ?? []), ...evidence],
          },
          [alias],
        ),
      );
      for (const child of created) {
        addEntity(child);
      }
      update(entity, { lifecycle: "split" });
      return created;
    },

    archive(ref) {
      const entity = requireEntity(ref);
      return update(entity, { lifecycle: "archived" });
    },

    unobserved(ref) {
      const entity = requireEntity(ref);
      return update(entity, { lifecycle: "unobserved" });
    },

    compactAliases(ref, keepRecent = 1) {
      const entity = requireEntity(ref);
      if (!Number.isFinite(keepRecent)) {
        throw invalid("alias keep count must be a finite number");
      }
      const keep = Math.max(
        0,
        Math.min(maxAliases, Math.floor(keepRecent)),
      );
      return update(entity, {
        aliases: keep === 0 ? [] : entity.aliases.slice(-keep),
      });
    },

    stats() {
      return {
        entries: entries.size,
        aliases: [...entries.values()].reduce(
          (total, entity) => total + entity.aliases.length,
          0,
        ),
      };
    },
  };
}
