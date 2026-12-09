/**
 * Bounded projection cache with a reverse dependency index.
 *
 * The cache is an evictable derived view, never authoritative world state.
 * Every reuse must revalidate its dependencies; the cache itself does not
 * claim freshness. Eviction is LRU by entry count and approximate bytes.
 */

import type { SpatialDependencyRef } from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type {
  SpatialProjection,
  SpatialProjectionRef,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";

export interface SpatialProjectionCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
}

interface CacheEntry {
  readonly projection: SpatialProjection;
  readonly requestKey: string;
  readonly bytes: number;
  readonly dependencyKeys: readonly string[];
}

export interface SpatialProjectionCacheStats {
  readonly entries: number;
  readonly bytes: number;
}

function dependencyKey(dependency: SpatialDependencyRef): string {
  return `${dependency.kind}:${dependency.id}`;
}

function projectionBytes(projection: SpatialProjection): number {
  return Buffer.byteLength(JSON.stringify(projection), "utf8");
}

export class SpatialProjectionCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly byId = new Map<string, CacheEntry>();
  private readonly byRequest = new Map<string, string>();
  private readonly dependencyIndex = new Map<string, Set<string>>();
  private totalBytes = 0;

  constructor(options: SpatialProjectionCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 64);
    this.maxBytes = Math.max(1, options.maxBytes ?? 64 * 1024 * 1024);
  }

  getById(resourceId: string): SpatialProjection | undefined {
    const entry = this.byId.get(resourceId);
    if (entry === undefined) {
      return undefined;
    }
    this.touch(resourceId, entry);
    return entry.projection;
  }

  getByRequest(requestKey: string): SpatialProjection | undefined {
    const resourceId = this.byRequest.get(requestKey);
    if (resourceId === undefined) {
      return undefined;
    }
    return this.getById(resourceId);
  }

  put(projection: SpatialProjection, requestKey: string): void {
    this.delete(projection.ref.resourceId);
    const previous = this.byRequest.get(requestKey);
    if (previous !== undefined && previous !== projection.ref.resourceId) {
      this.delete(previous);
    }
    const bytes = projectionBytes(projection);
    if (bytes > this.maxBytes) {
      // An entry larger than the whole cache budget is not cached at all.
      return;
    }
    const dependencyKeys = [
      ...new Set(projection.dependencies.map(dependencyKey)),
    ];
    const entry: CacheEntry = {
      projection,
      requestKey,
      bytes,
      dependencyKeys,
    };
    this.byId.set(projection.ref.resourceId, entry);
    this.byRequest.set(requestKey, projection.ref.resourceId);
    this.totalBytes += entry.bytes;
    for (const key of dependencyKeys) {
      const refs = this.dependencyIndex.get(key) ?? new Set<string>();
      refs.add(projection.ref.resourceId);
      this.dependencyIndex.set(key, refs);
    }
    this.evict();
  }

  delete(resourceId: string): SpatialProjectionRef | undefined {
    const entry = this.byId.get(resourceId);
    if (entry === undefined) {
      return undefined;
    }
    this.byId.delete(resourceId);
    this.byRequest.delete(entry.requestKey);
    this.totalBytes -= entry.bytes;
    for (const key of entry.dependencyKeys) {
      const refs = this.dependencyIndex.get(key)!;
      refs.delete(resourceId);
      if (refs.size === 0) {
        this.dependencyIndex.delete(key);
      }
    }
    return entry.projection.ref;
  }

  invalidateDependency(
    dependency: SpatialDependencyRef,
  ): readonly SpatialProjectionRef[] {
    const refs = this.dependencyIndex.get(dependencyKey(dependency));
    if (refs === undefined) {
      return [];
    }
    const removed: SpatialProjectionRef[] = [];
    for (const resourceId of [...refs]) {
      const ref = this.delete(resourceId);
      if (ref !== undefined) {
        removed.push(ref);
      }
    }
    return removed;
  }

  stats(): SpatialProjectionCacheStats {
    return { entries: this.byId.size, bytes: this.totalBytes };
  }

  clear(): void {
    this.byId.clear();
    this.byRequest.clear();
    this.dependencyIndex.clear();
    this.totalBytes = 0;
  }

  private touch(resourceId: string, entry: CacheEntry): void {
    this.byId.delete(resourceId);
    this.byId.set(resourceId, entry);
  }

  private evict(): void {
    while (
      this.byId.size > this.maxEntries ||
      (this.totalBytes > this.maxBytes && this.byId.size > 1)
    ) {
      const oldest = this.byId.keys().next().value as string;
      this.delete(oldest);
    }
  }
}
