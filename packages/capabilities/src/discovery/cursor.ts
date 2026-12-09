/**
 * Bounded discovery cursors and catalog fingerprints.
 *
 * A cursor binds the normalized filters, trusted access scope, trusted game
 * version, catalog generation, sort version, and offset. It carries hashes
 * only: no actor id, permission list, private candidate content, or credential
 * ever enters the encoded payload. A cursor never grants access; every
 * continuation re-reads the Registry under the current trusted context.
 */

import { createHash } from "node:crypto";

import type {
  GameVersion,
  SkillKind,
  SkillRef,
} from "@ludensagent/capabilities/contracts";
import {
  SKILL_COMPATIBILITY_MODES,
  type SkillCompatibilityMode,
} from "@ludensagent/capabilities/discovery/types";
import type { RegistryContext } from "@ludensagent/capabilities/registry";
import type {
  CandidateStatus,
  RegistrationStatus,
  ReleaseStatus,
} from "@ludensagent/capabilities/registry/types";
import { invalidDiscoveryInput } from "@ludensagent/capabilities/discovery/errors";

const CURSOR_PREFIX = "sdcur_";
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const SORT_VERSION = 1 as const;
export const CURSOR_VERSION = 2 as const;

export interface NormalizedDiscoveryFilters {
  readonly query: string;
  readonly namespaces: readonly string[];
  readonly skillKind: SkillKind | null;
  readonly includeCandidates: boolean;
  readonly includeInactive: boolean;
  readonly compatibility: SkillCompatibilityMode;
}

export interface DiscoveryCursorPayload {
  readonly v: typeof CURSOR_VERSION;
  readonly kind: "search" | "list";
  readonly filters: NormalizedDiscoveryFilters;
  readonly accessDigest: string;
  readonly versionDigest: string;
  readonly catalogFingerprint: string;
  readonly sortVersion: typeof SORT_VERSION;
  readonly offset: number;
}

export interface CatalogFingerprintEntry {
  readonly ref: SkillRef;
  readonly kind: SkillKind;
  readonly baseStatus: RegistrationStatus | null;
  readonly releaseId: string | null;
  readonly releaseStatus: ReleaseStatus | null;
  readonly isDefault: boolean;
  readonly candidateRevision: number | null;
  readonly candidateStatus: CandidateStatus | null;
}

function digest(value: unknown): string {
  const hash = createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex");
  return `sha256:${hash}`;
}

/**
 * Hash only trusted access facts. Namespace scope is included because it
 * changes the visible catalog even when the Registry context is unchanged.
 */
export function accessDigest(
  context: RegistryContext,
  namespaceScope: readonly string[] | undefined,
): string {
  return digest({
    actorId: context.actorId,
    source: context.source,
    permissions: [...context.permissions].sort(),
    providerId: context.providerId ?? null,
    readableNamespaces: context.readableNamespaces
      ? [...context.readableNamespaces].sort()
      : null,
    namespaceScope: namespaceScope ? [...namespaceScope].sort() : null,
  });
}

export function versionDigest(actual: GameVersion | undefined): string {
  return digest(actual === undefined ? null : [actual.scheme, actual.value]);
}

/**
 * Fingerprint the visible authorized catalog generation. Sorted first, so Registry
 * map insertion order never changes the result.
 */
export function catalogFingerprint(
  entries: readonly CatalogFingerprintEntry[],
): string {
  const projection = entries
    .map((entry) => [
      entry.ref.namespace,
      entry.ref.skillId,
      entry.ref.version,
      entry.ref.contentHash,
      entry.kind,
      entry.baseStatus,
      entry.releaseId,
      entry.releaseStatus,
      entry.isDefault,
      entry.candidateRevision,
      entry.candidateStatus,
    ])
    .sort((left, right) => {
      const leftKey = JSON.stringify(left);
      const rightKey = JSON.stringify(right);
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    });
  return digest(projection);
}

export function sameFilters(
  left: NormalizedDiscoveryFilters,
  right: NormalizedDiscoveryFilters,
): boolean {
  return (
    left.query === right.query &&
    sameStringArray(left.namespaces, right.namespaces) &&
    left.skillKind === right.skillKind &&
    left.includeCandidates === right.includeCandidates &&
    left.includeInactive === right.includeInactive &&
    left.compatibility === right.compatibility
  );
}

function sameStringArray(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

export function encodeDiscoveryCursor(payload: DiscoveryCursorPayload): string {
  return `${CURSOR_PREFIX}${Buffer.from(
    JSON.stringify(payload),
    "utf8",
  ).toString("base64url")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(value).find((key) => !allowedSet.has(key));
  if (unknown !== undefined) {
    throw invalidDiscoveryInput(
      `${path}.${unknown}`,
      "is not a supported cursor field",
    );
  }
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && HASH_PATTERN.test(value);
}

function decodeFilters(value: unknown): NormalizedDiscoveryFilters {
  if (!isRecord(value)) {
    throw invalidDiscoveryInput("cursor.filters", "must be an object");
  }
  assertKnownKeys(
    value,
    [
      "query",
      "namespaces",
      "skillKind",
      "includeCandidates",
      "includeInactive",
      "compatibility",
    ],
    "cursor.filters",
  );
  if (typeof value.query !== "string") {
    throw invalidDiscoveryInput("cursor.filters.query", "must be a string");
  }
  if (
    !Array.isArray(value.namespaces) ||
    !value.namespaces.every((entry) => typeof entry === "string")
  ) {
    throw invalidDiscoveryInput(
      "cursor.filters.namespaces",
      "must be a string array",
    );
  }
  if (
    value.skillKind !== null &&
    value.skillKind !== "base" &&
    value.skillKind !== "derived"
  ) {
    throw invalidDiscoveryInput(
      "cursor.filters.skillKind",
      "must be null, base, or derived",
    );
  }
  if (
    typeof value.includeCandidates !== "boolean" ||
    typeof value.includeInactive !== "boolean"
  ) {
    throw invalidDiscoveryInput(
      "cursor.filters",
      "must declare boolean candidate/inactive visibility",
    );
  }
  if (
    typeof value.compatibility !== "string" ||
    !SKILL_COMPATIBILITY_MODES.includes(
      value.compatibility as SkillCompatibilityMode,
    )
  ) {
    throw invalidDiscoveryInput(
      "cursor.filters.compatibility",
      "is not a supported compatibility mode",
    );
  }
  return {
    query: value.query,
    namespaces: [...value.namespaces],
    skillKind: value.skillKind,
    includeCandidates: value.includeCandidates,
    includeInactive: value.includeInactive,
    compatibility: value.compatibility as SkillCompatibilityMode,
  };
}

export function decodeDiscoveryCursor(
  value: string,
  maxChars: number,
): DiscoveryCursorPayload {
  if (!value.startsWith(CURSOR_PREFIX)) {
    throw invalidDiscoveryInput("cursor", "is not a discovery cursor");
  }
  if (value.length > maxChars) {
    throw invalidDiscoveryInput("cursor", "is too long");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(value.slice(CURSOR_PREFIX.length), "base64url").toString(
        "utf8",
      ),
    );
  } catch {
    throw invalidDiscoveryInput("cursor", "is not valid base64url JSON");
  }
  if (!isRecord(parsed)) {
    throw invalidDiscoveryInput("cursor", "must decode to an object");
  }
  assertKnownKeys(
    parsed,
    [
      "v",
      "kind",
      "filters",
      "accessDigest",
      "versionDigest",
      "catalogFingerprint",
      "sortVersion",
      "offset",
    ],
    "cursor",
  );
  if (parsed.v !== CURSOR_VERSION) {
    throw invalidDiscoveryInput("cursor.v", "is not supported");
  }
  if (parsed.kind !== "search" && parsed.kind !== "list") {
    throw invalidDiscoveryInput("cursor.kind", "is not supported");
  }
  if (!isHash(parsed.accessDigest)) {
    throw invalidDiscoveryInput("cursor.accessDigest", "is invalid");
  }
  if (!isHash(parsed.versionDigest)) {
    throw invalidDiscoveryInput("cursor.versionDigest", "is invalid");
  }
  if (!isHash(parsed.catalogFingerprint)) {
    throw invalidDiscoveryInput("cursor.catalogFingerprint", "is invalid");
  }
  if (parsed.sortVersion !== SORT_VERSION) {
    throw invalidDiscoveryInput("cursor.sortVersion", "is not supported");
  }
  if (
    typeof parsed.offset !== "number" ||
    !Number.isInteger(parsed.offset) ||
    parsed.offset < 0
  ) {
    throw invalidDiscoveryInput("cursor.offset", "is not a non-negative integer");
  }
  return {
    v: CURSOR_VERSION,
    kind: parsed.kind,
    filters: decodeFilters(parsed.filters),
    accessDigest: parsed.accessDigest,
    versionDigest: parsed.versionDigest,
    catalogFingerprint: parsed.catalogFingerprint,
    sortVersion: SORT_VERSION,
    offset: parsed.offset,
  };
}
