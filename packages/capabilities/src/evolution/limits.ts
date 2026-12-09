/**
 * Bounded evolution input limits shared by profile, conflict and comparison.
 */

import {
  DEFAULT_EVOLUTION_LIMITS,
  EVOLUTION_LIMIT_KEYS,
  type SkillEvolutionLimits,
} from "@ludensagent/capabilities/evolution/types";
import { invalidInput } from "@ludensagent/capabilities/registry/errors";
import { assertKnownKeys } from "@ludensagent/capabilities/registry/identity";

export type ResolvedEvolutionLimits = {
  readonly [key in (typeof EVOLUTION_LIMIT_KEYS)[number]]: number;
};

const MAXIMUM_LIMITS: ResolvedEvolutionLimits = {
  maxSubjects: 64,
  maxDeclaredEntries: 256,
  maxTextLength: 4_096,
  maxFindings: 256,
  maxInteractions: 1_024,
  maxEvidenceRefs: 256,
};

export function resolveEvolutionLimits(
  limits?: SkillEvolutionLimits,
): ResolvedEvolutionLimits {
  if (
    limits !== undefined &&
    (typeof limits !== "object" || limits === null || Array.isArray(limits))
  ) {
    throw invalidInput("limits", "must be a plain object");
  }
  assertKnownKeys(
    (limits ?? {}) as Record<string, unknown>,
    EVOLUTION_LIMIT_KEYS,
    "limits",
  );
  const resolved = {} as Record<string, number>;
  for (const key of EVOLUTION_LIMIT_KEYS) {
    const value = limits?.[key];
    if (value === undefined) {
      resolved[key] = DEFAULT_EVOLUTION_LIMITS[key];
      continue;
    }
    if (!Number.isInteger(value) || value < 1) {
      throw invalidInput(`limits.${key}`, "must be a positive integer");
    }
    if (value > MAXIMUM_LIMITS[key]) {
      throw invalidInput(
        `limits.${key}`,
        `must not exceed the trusted maximum ${MAXIMUM_LIMITS[key]}`,
      );
    }
    resolved[key] = value;
  }
  return resolved as ResolvedEvolutionLimits;
}
