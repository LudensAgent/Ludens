/**
 * P5 Economic Memory candidate formation. The candidate is a MemoryWriteInput
 * only; this module never calls a Memory store and never rewrites prior events.
 */

import type { MemoryWriteInput } from "@ludensagent/cognitive-resources/memory/contracts";
import type { EconomicExperience } from "@ludensagent/cognitive-resources/cognition/economics/types";
import { parseEconomicExperience } from "@ludensagent/cognitive-resources/cognition/economics/validation";

export function economicMemoryCandidate(
  experience: EconomicExperience,
): MemoryWriteInput {
  const parsed = parseEconomicExperience(experience);
  const content = [
    parsed.summary,
    "facts:",
    ...parsed.facts.map(
      (fact) => `- ${fact.id}: ${fact.excerpt ?? fact.id}`,
    ),
    ...(parsed.rationale === undefined
      ? []
      : ["rationale (agent interpretation):", parsed.rationale]),
    ...(parsed.hypothesis === undefined
      ? []
      : ["hypothesis (unverified):", parsed.hypothesis]),
  ].join("\n");
  return {
    kind: "experience",
    claim: parsed.claim,
    category: `economic:${parsed.kind}`,
    content,
    scope: parsed.scope,
    provenance: parsed.provenance,
    evidenceRefs: parsed.facts,
    occurredAt: parsed.occurredAt,
    ...(parsed.confidence === undefined
      ? {}
      : { confidence: parsed.confidence }),
    ...(parsed.relatedEntityIds === undefined
      ? {}
      : { relatedEntityIds: parsed.relatedEntityIds }),
    ...(parsed.relatedGoalIds === undefined
      ? {}
      : { relatedGoalIds: parsed.relatedGoalIds }),
  };
}
