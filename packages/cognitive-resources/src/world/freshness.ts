/**
 * Property/origin freshness policy.
 *
 * Freshness is evaluated at query time. A policy never deletes a fact and
 * never turns `unknown` or `stale` into a value; it only marks a known state
 * as stale after its declared revalidation window. Without a matching rule a
 * known state stays `current` with its verification time, because an arbitrary
 * global TTL cannot prove a fact false.
 */

import type { Freshness } from "@ludensagent/cognitive-resources/contracts";
import type { WorldSubjectRef } from "@ludensagent/cognitive-resources/world/identity";
import type {
  WorldFactAssertionRef,
  WorldKnowledgeState,
} from "@ludensagent/cognitive-resources/world/state";
import type { WorldFactOrigin } from "@ludensagent/cognitive-resources/world/observation";
import type {
  WorldPropertyKey,
  WorldPropertyValue,
} from "@ludensagent/cognitive-resources/world/property";

export interface WorldFreshnessRule {
  /** Optional exact property filter. */
  readonly property?: WorldPropertyKey;
  /** Optional subject-kind filter (for example dynamic `entity` observations). */
  readonly subjectKind?: WorldSubjectRef["kind"];
  readonly origin?: WorldFactOrigin;
  readonly sourceId?: string;

  /**
   * Optional age after which a known state degrades from `current` to
   * `recent` before reaching `maxAgeMs`.
   */
  readonly recentAfterMs?: number;

  /** Age after which a known state is reported stale. */
  readonly maxAgeMs: number;
}

/**
 * Rules are evaluated in order; the first matching rule wins. Compose them
 * from most specific (property + subjectKind/origin/source) to least specific.
 */
export interface WorldFreshnessPolicy {
  readonly rules: readonly WorldFreshnessRule[];
}

function ruleMatches(
  rule: WorldFreshnessRule,
  property: WorldPropertyKey,
  assertion: WorldFactAssertionRef | undefined,
  subject: WorldSubjectRef | undefined,
): boolean {
  if (
    rule.property !== undefined &&
    (rule.property.namespace !== property.namespace ||
      rule.property.name !== property.name)
  ) {
    return false;
  }
  if (rule.subjectKind !== undefined && subject?.kind !== rule.subjectKind) {
    return false;
  }
  if (rule.origin !== undefined && assertion?.origin !== rule.origin) {
    return false;
  }
  if (rule.sourceId !== undefined && assertion?.sourceId !== rule.sourceId) {
    return false;
  }
  return true;
}

/**
 * Observation time of the active state. The last accepted assertion carries
 * the source time; an empty assertion list yields `undefined`.
 */
export function latestAssertionTime(
  state: Extract<WorldKnowledgeState<WorldPropertyValue>, { status: "known" }>,
): number | undefined {
  const latest = state.assertions[state.assertions.length - 1];
  return latest?.observedAt ?? latest?.assertedAt ?? latest?.recordedAt;
}

/**
 * Returns `null` for states that have no freshness dimension (conflict,
 * unknown, unavailable). `known` becomes `current`, `recent`, or `stale`; an
 * already stale projection remains stale.
 */
export function evaluateWorldFreshness(
  state: WorldKnowledgeState<WorldPropertyValue>,
  property: WorldPropertyKey,
  policy: WorldFreshnessPolicy,
  now: number,
  subject?: WorldSubjectRef,
): Freshness | null {
  if (state.status === "stale") {
    return {
      status: "stale",
      ...(state.lastVerifiedAt === undefined
        ? {}
        : { lastVerifiedAt: state.lastVerifiedAt }),
    };
  }
  if (state.status !== "known") {
    return null;
  }

  const latest = state.assertions[state.assertions.length - 1];
  const verifiedAt = latestAssertionTime(state);
  if (verifiedAt === undefined) {
    return { status: "unknown" };
  }

  const rule = policy.rules.find((candidate) =>
    ruleMatches(candidate, property, latest, subject),
  );
  if (rule === undefined) {
    return { status: "current", verifiedAt };
  }
  const age = Math.max(0, now - verifiedAt);
  if (age > rule.maxAgeMs) {
    return { status: "stale", lastVerifiedAt: verifiedAt };
  }
  if (rule.recentAfterMs !== undefined && age > rule.recentAfterMs) {
    return { status: "recent", verifiedAt };
  }
  return { status: "current", verifiedAt };
}

export function emptyWorldFreshnessPolicy(): WorldFreshnessPolicy {
  return { rules: [] };
}
