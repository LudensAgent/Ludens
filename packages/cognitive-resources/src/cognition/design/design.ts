/**
 * Design study creation and side-by-side comparison.
 *
 * The comparison reports coverage, risk and tradeoff counts. It never ranks
 * alternatives or returns a "best design"; the Agent/L7 makes that decision.
 */

import {
  parseDesignStudy,
} from "@ludensagent/cognitive-resources/cognition/design/validation";
import {
  CREATE_DESIGN_STUDY_INPUT_KEYS,
  type CreateDesignStudyInput,
  type DesignAlternativeComparison,
  type DesignComparison,
  type DesignStudy,
} from "@ludensagent/cognitive-resources/cognition/design/types";
import {
  assertKnownKeys,
  readNonNegativeInteger,
  readRecord,
} from "@ludensagent/cognitive-resources/cognition/validation-support";

export function createDesignStudy(
  input: CreateDesignStudyInput,
): DesignStudy {
  const object = readRecord(input, "designStudy");
  assertKnownKeys(object, CREATE_DESIGN_STUDY_INPUT_KEYS, "designStudy");
  const at = readNonNegativeInteger(object.at, "designStudy.at");
  return parseDesignStudy({
    id: input.id,
    revision: input.revision,
    projectId: input.projectId,
    requirements: input.requirements,
    alternatives: input.alternatives,
    evidence: input.evidence ?? [],
    createdAt: at,
  });
}

export function compareDesignAlternatives(
  study: DesignStudy,
): DesignComparison {
  const current = parseDesignStudy(study);
  const required = current.requirements.filter(
    (requirement) => requirement.priority === "required",
  );

  const alternatives: DesignAlternativeComparison[] =
    current.alternatives.map((alternative) => {
      const requiredCoverage = alternative.coverage.filter((coverage) =>
        required.some(
          (requirement) => requirement.id === coverage.requirementId,
        ),
      );
      return {
        alternativeId: alternative.id,
        coveredRequired: requiredCoverage.filter(
          (coverage) => coverage.status === "covered",
        ).length,
        partialRequired: requiredCoverage.filter(
          (coverage) => coverage.status === "partial",
        ).length,
        uncoveredRequired: requiredCoverage.filter(
          (coverage) => coverage.status === "uncovered",
        ).length,
        unknownRequired: requiredCoverage.filter(
          (coverage) => coverage.status === "unknown",
        ).length,
        uncoveredRequiredIds: requiredCoverage
          .filter((coverage) => coverage.status === "uncovered")
          .map((coverage) => coverage.requirementId),
        unknownRequiredIds: requiredCoverage
          .filter((coverage) => coverage.status === "unknown")
          .map((coverage) => coverage.requirementId),
        riskCount: alternative.risks.length,
        highRiskCount: alternative.risks.filter(
          (risk) => risk.severity === "high",
        ).length,
        tradeoffCount: alternative.tradeoffs.length,
      };
    });

  return { alternatives };
}
