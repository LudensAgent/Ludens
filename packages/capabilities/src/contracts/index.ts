/**
 * L6 capability contracts.
 *
 * This module defines the minimal Skill identity facts and the game-version
 * condition used to decide whether a Skill requirement matches an observed
 * game version. It performs no Skill lookup, validation, registration, or
 * dependency resolution; those belong to later L6 batches.
 */

/** Whether a Skill is defined directly or derived from another Skill. */
export type SkillKind = "base" | "derived";

/**
 * Exact Skill identity. This batch only defines the fields; content-hash
 * computation and runtime reference validation belong to the L6.1 Registry.
 */
export interface SkillRef {
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly contentHash: string;
}

/**
 * An observed game version. `scheme` names how `value` should be interpreted;
 * it is an opaque string, not a built-in enumeration, because game version
 * schemes are supplied by trusted integration points.
 */
export interface GameVersion {
  readonly scheme: string;
  readonly value: string;
}

/**
 * A game-version condition. Only exact matching and finite one-of sets are
 * supported. Range requirements are deliberately unsupported until a trusted
 * comparator exists.
 */
export type GameVersionRequirement =
  | {
      readonly type: "exact";
      readonly scheme: string;
      readonly value: string;
    }
  | {
      readonly type: "one_of";
      readonly scheme: string;
      readonly values: readonly string[];
    };

/**
 * The outcome of matching one version condition.
 *
 * `compatible` means only that this condition matched. It does not mean the
 * Skill is valid, resolvable, authorized, tried, or that any goal is complete.
 * `unknown` means the available information is insufficient or incomparable;
 * it is not a match and not a confirmed mismatch.
 */
export type GameVersionMatch =
  | { readonly status: "compatible" }
  | {
      readonly status: "incompatible";
      readonly reason: "version_mismatch";
    }
  | {
      readonly status: "unknown";
      readonly reason: "actual_version_unavailable" | "version_scheme_mismatch";
    };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

function assertNonEmptyString(
  value: unknown,
  path: string,
): asserts value is string {
  if (!isNonEmptyString(value)) {
    throw new TypeError(`${path} must be a non-empty string`);
  }
}

function assertRequirement(
  requirement: unknown,
): asserts requirement is GameVersionRequirement {
  if (!isPlainObject(requirement)) {
    throw new TypeError("requirement must be a non-null object");
  }

  if (requirement.type !== "exact" && requirement.type !== "one_of") {
    throw new TypeError('requirement.type must be "exact" or "one_of"');
  }

  assertNonEmptyString(requirement.scheme, "requirement.scheme");

  if (requirement.type === "exact") {
    assertNonEmptyString(requirement.value, "requirement.value");
    return;
  }

  if (!Array.isArray(requirement.values) || requirement.values.length === 0) {
    throw new TypeError("requirement.values must be a non-empty array");
  }

  if (!requirement.values.every(isNonEmptyString)) {
    throw new TypeError(
      "requirement.values must contain only non-empty strings",
    );
  }
}

function assertActual(actual: unknown): asserts actual is GameVersion {
  if (!isPlainObject(actual)) {
    throw new TypeError("actual must be a non-null object");
  }

  assertNonEmptyString(actual.scheme, "actual.scheme");
  assertNonEmptyString(actual.value, "actual.value");
}

/**
 * Match one game-version requirement against an observed version.
 *
 * Validation order is fixed: the requirement is validated completely before
 * `actual` is consulted, so an invalid requirement raises `TypeError` even
 * when `actual` is missing. Within the same scheme, comparison is strict
 * string equality or membership: no trimming, case folding, Unicode
 * normalization, or version-segment padding. Different schemes return
 * `unknown` because there is no trusted conversion between them.
 *
 * The function is pure: it reads only its arguments, performs no I/O, and
 * does not modify its inputs.
 */
export function matchGameVersion(
  requirement: GameVersionRequirement,
  actual: GameVersion | undefined,
): GameVersionMatch {
  assertRequirement(requirement);

  if (actual === undefined) {
    return { status: "unknown", reason: "actual_version_unavailable" };
  }

  assertActual(actual);

  if (requirement.scheme !== actual.scheme) {
    return { status: "unknown", reason: "version_scheme_mismatch" };
  }

  const matches =
    requirement.type === "exact"
      ? requirement.value === actual.value
      : requirement.values.includes(actual.value);

  return matches
    ? { status: "compatible" }
    : { status: "incompatible", reason: "version_mismatch" };
}
