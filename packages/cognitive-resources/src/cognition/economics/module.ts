/**
 * Economic Cognition as a registered cognitive module.
 *
 * The module composes the P1 resource-economy analysis behind the registry.
 * Composition injects a read-only state provider; the module never gathers,
 * allocates, ranks candidates or executes work.
 */

import type {
  Confidence,
  ResourceDiagnostics,
  ResourceIssue,
} from "@ludens/cognitive-resources/contracts";
import type {
  CognitiveContextContribution,
  CognitiveContextRequest,
  CognitiveEvaluationRequest,
  CognitiveEvaluationResult,
  CognitiveFinding,
  EconomicTraitAssessment,
} from "@ludens/cognitive-resources/cognition/contracts";
import type { CognitiveModule } from "@ludens/cognitive-resources/cognition/core/module";
import type {
  CognitiveModuleDescriptor,
} from "@ludens/cognitive-resources/cognition/contracts/types";
import type {
  BehavioralTrait,
  EconomicCandidate,
  EconomicExperience,
  PersonalProjectCandidate,
  ProjectCommitment,
  ResourceAssetSnapshot,
  ResourceCostFactor,
  ProjectEconomyAssessment,
  ResourceUseFact,
  StockGapAssessment,
  StockPolicy,
} from "@ludens/cognitive-resources/cognition/economics/types";
import type { CognitiveProject } from "@ludens/cognitive-resources/cognition/projects/types";
import {
  analyzeProjectEconomy,
} from "@ludens/cognitive-resources/cognition/economics/project-economy";
import {
  compareEconomicCandidates,
} from "@ludens/cognitive-resources/cognition/economics/opportunity-cost";
import {
  economicMemoryCandidate,
} from "@ludens/cognitive-resources/cognition/economics/experience";
import {
  assessBehavioralTrait,
} from "@ludens/cognitive-resources/cognition/economics/traits";
import {
  analyzeResourceEconomy,
} from "@ludens/cognitive-resources/cognition/economics/resource-economy";
import {
  analyzeStockGap,
} from "@ludens/cognitive-resources/cognition/economics/policy";

export interface EconomicCognitionState {
  readonly snapshots: readonly ResourceAssetSnapshot[];
  readonly uses?: readonly ResourceUseFact[];
  readonly costFactors?: readonly ResourceCostFactor[];
  /** Optional policy; read only, never revised here. */
  readonly stockPolicy?: StockPolicy;
  /** Optional project and commitments for P3 project-economy analysis. */
  readonly project?: CognitiveProject;
  readonly commitments?: readonly ProjectCommitment[];
  /** Optional P4 candidates; compared, never ranked or selected. */
  readonly candidates?: readonly EconomicCandidate[];
  /** Optional P5 experiences; converted to Memory candidates, not written. */
  readonly experiences?: readonly EconomicExperience[];
  /** Optional P6 candidates; reported for an explicit L7 decision. */
  readonly personalCandidates?: readonly PersonalProjectCandidate[];
  /** Optional P7 traits; assessed, never revised. */
  readonly traits?: readonly BehavioralTrait[];
}

export interface EconomicCognitionModuleOptions {
  readonly id?: string;
  readonly version?: string;
  readonly readState: (
    request: CognitiveContextRequest | CognitiveEvaluationRequest,
  ) => EconomicCognitionState | undefined;
}

function diagnostics(
  complete: boolean,
  issues: readonly ResourceIssue[],
): ResourceDiagnostics {
  return {
    completeness: complete ? "complete" : "partial",
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated: false,
    issues: [...issues],
  };
}

function availabilityFindings(
  assessment: ReturnType<typeof analyzeResourceEconomy>,
): CognitiveFinding[] {
  return assessment.availability.flatMap((entry): CognitiveFinding[] => {
    if (entry.status === "known") {
      return [];
    }
    return [
      {
        id: `economic-availability-${entry.resource.resourceId}`,
        kind: `economic.availability.${entry.status}`,
        summary:
          entry.reasons[0] ??
          `availability of ${entry.resource.resourceId} is ${entry.status}`,
        references: entry.evidence,
        confidence: { kind: "unknown" },
      },
    ];
  });
}

function stockPolicyAssessment(state: EconomicCognitionState): {
  readonly findings: readonly CognitiveFinding[];
  readonly unknownCount: number;
  readonly shortageCount: number;
  readonly assessment?: StockGapAssessment;
} {
  if (state.stockPolicy === undefined) {
    return { findings: [], unknownCount: 0, shortageCount: 0 };
  }
  const gap = analyzeStockGap(state.stockPolicy, state.snapshots);
  return {
    assessment: gap,
    findings: gap.gaps.flatMap((entry): CognitiveFinding[] => {
      if (entry.status === "satisfied") {
        return [];
      }
      return [
        {
          id: `economic-stock-gap-${entry.targetId}`,
          kind: `economic.stock.${entry.status}`,
          summary: entry.reason ??
            `stock target ${entry.targetId} is ${entry.status}`,
          references: entry.evidence,
          confidence:
            entry.status === "unknown"
              ? { kind: "unknown" as const }
              : { kind: "qualitative" as const, level: "medium" as const },
        },
      ];
    }),
    unknownCount: gap.gaps.filter((entry) => entry.status === "unknown").length,
    shortageCount: gap.gaps.filter(
      (entry) => entry.status === "known" && (entry.gap ?? 0) > 0,
    ).length,
  };
}

function projectEconomyAssessment(state: EconomicCognitionState): {
  readonly findings: readonly CognitiveFinding[];
  readonly unknownCount: number;
  readonly assessment?: ProjectEconomyAssessment;
} {
  if (state.project === undefined) {
    return { findings: [], unknownCount: 0 };
  }
  const economy = analyzeProjectEconomy({
    project: state.project,
    snapshots: state.snapshots,
    ...(state.commitments === undefined
      ? {}
      : { commitments: state.commitments }),
    ...(state.stockPolicy === undefined ? {} : { policy: state.stockPolicy }),
  });
  return {
    assessment: economy,
    findings: economy.requirements.flatMap((entry): CognitiveFinding[] => {
      if (entry.status === "covered") {
        return [];
      }
      return [
        {
          id: `economic-project-${entry.requirementId}`,
          kind: `economic.project.${entry.status}`,
          summary: entry.reason ??
            `project requirement ${entry.requirementId} is ${entry.status}`,
          references: entry.evidence,
          confidence:
            entry.status === "unknown"
              ? { kind: "unknown" as const }
              : { kind: "qualitative" as const, level: "medium" as const },
        },
      ];
    }),
    unknownCount: economy.requirements.filter(
      (entry) => entry.status === "unknown",
    ).length,
  };
}

function candidateFindings(state: EconomicCognitionState): {
  readonly findings: readonly CognitiveFinding[];
  readonly unknownCount: number;
  readonly comparison?: ReturnType<typeof compareEconomicCandidates>;
  readonly memoryCandidates: readonly ReturnType<typeof economicMemoryCandidate>[];
  readonly traitAssessments: readonly EconomicTraitAssessment[];
} {
  const findings: CognitiveFinding[] = [];
  let unknownCount = 0;
  const memoryCandidates: ReturnType<typeof economicMemoryCandidate>[] = [];
  const traitAssessments: EconomicTraitAssessment[] = [];
  let comparison: ReturnType<typeof compareEconomicCandidates> | undefined;
  if (state.candidates !== undefined) {
    comparison = compareEconomicCandidates(state.candidates);
    for (const candidate of comparison.candidates) {
      if (candidate.unknowns.length === 0) {
        continue;
      }
      unknownCount += 1;
      findings.push({
        id: `economic-candidate-${candidate.candidateId}`,
        kind: "economic.candidate.unknown",
        summary: `${candidate.unknowns.length} unknown(s) remain for ${candidate.label}`,
        references: [],
        confidence: { kind: "unknown" },
      });
    }
  }
  for (const experience of state.experiences ?? []) {
    const memory = economicMemoryCandidate(experience);
    memoryCandidates.push(memory);
    findings.push({
      id: `economic-experience-${experience.id}`,
      kind: "economic.experience.memory-candidate",
      summary: `Memory candidate ${memory.category}: ${experience.summary}`,
      references: experience.facts,
      confidence: { kind: "qualitative", level: "medium" },
    });
  }
  for (const candidate of state.personalCandidates ?? []) {
    if (candidate.status !== "candidate" && candidate.status !== "deferred") {
      continue;
    }
    findings.push({
      id: `economic-personal-${candidate.id}`,
      kind: "economic.personal-project.decision-needed",
      summary: `personal project candidate is ${candidate.status}; L7 must decide`,
      references: candidate.evidence,
      confidence: { kind: "qualitative", level: "medium" },
    });
  }
  for (const trait of state.traits ?? []) {
    const assessment = assessBehavioralTrait(trait);
    traitAssessments.push({ traitId: trait.id, ...assessment });
    if (assessment.counter === 0 && assessment.supporting >= 2) {
      continue;
    }
    if (assessment.confidence.kind === "unknown") {
      unknownCount += 1;
    }
    findings.push({
      id: `economic-trait-${trait.id}`,
      kind: "economic.trait.review-needed",
      summary: `${assessment.supporting} supporting and ${assessment.counter} counter observations across ${assessment.contexts.length} contexts`,
      references: [],
      confidence: assessment.confidence,
    });
  }
  return {
    findings,
    unknownCount,
    ...(comparison === undefined ? {} : { comparison }),
    memoryCandidates,
    traitAssessments,
  };
}

function economicSummary(
  state: EconomicCognitionState,
  assessment: ReturnType<typeof analyzeResourceEconomy>,
): string {
  const policy = state.stockPolicy;
  return (
    `${assessment.availability.length} resources; ${state.uses?.length ?? 0} uses; ` +
    `${assessment.valuations.length} valuations` +
    (policy === undefined
      ? ""
      : `; stock policy attached (${policy.revisions.length} revision(s))`)
  );
}

interface EconomicsAssessment {
  readonly availability: ReturnType<typeof analyzeResourceEconomy>;
  readonly policy: ReturnType<typeof stockPolicyAssessment>;
  readonly project: ReturnType<typeof projectEconomyAssessment>;
  readonly findings: readonly CognitiveFinding[];
  readonly requiredUnknowns: number;
  readonly knownShortages: number;
  readonly unusedInputs: readonly string[];
  readonly comparison?: ReturnType<typeof compareEconomicCandidates>;
  readonly memoryCandidates: readonly ReturnType<typeof economicMemoryCandidate>[];
  readonly traitAssessments: readonly EconomicTraitAssessment[];
}

/**
 * Single completeness seam. State fields are optional by design: a supplied
 * input enables its analysis, while a missing input means "not requested" and
 * is not silently analyzed. `commitments` without `project` is reported as an
 * unused combination rather than dropped.
 */
function assessEconomics(state: EconomicCognitionState): EconomicsAssessment {
  const availability = analyzeResourceEconomy({
    snapshots: state.snapshots,
    ...(state.uses === undefined ? {} : { uses: state.uses }),
    ...(state.costFactors === undefined
      ? {}
      : { costFactors: state.costFactors }),
  });
  const policy = stockPolicyAssessment(state);
  const project = projectEconomyAssessment(state);
  const candidates = candidateFindings(state);
  const unusedInputs =
    state.commitments !== undefined && state.project === undefined
      ? ["commitments supplied without project"]
      : [];
  const unusedFindings: CognitiveFinding[] = unusedInputs.map((message) => ({
    id: `economic-input-unused-${message.replaceAll(" ", "-")}`,
    kind: "economic.input.unused",
    summary: `${message}; no capability was run for it`,
    references: [],
    confidence: { kind: "unknown" },
  }));
  return {
    availability,
    policy,
    project,
    findings: [
      ...availabilityFindings(availability),
      ...policy.findings,
      ...project.findings,
      ...candidates.findings,
      ...unusedFindings,
    ],
    requiredUnknowns:
      availability.availability.filter((entry) => entry.status !== "known")
        .length +
      policy.unknownCount +
      project.unknownCount +
      candidates.unknownCount +
      unusedInputs.length,
    knownShortages: policy.shortageCount,
    unusedInputs,
    ...(candidates.comparison === undefined
      ? {}
      : { comparison: candidates.comparison }),
    memoryCandidates: candidates.memoryCandidates,
    traitAssessments: candidates.traitAssessments,
  };
}

export function createEconomicCognitionModule(
  options: EconomicCognitionModuleOptions,
): CognitiveModule {
  const descriptor: CognitiveModuleDescriptor = {
    id: options.id ?? "economics",
    version: options.version ?? "1.0.0",
    purposes: ["project"],
  };

  async function contribution(
    request: CognitiveContextRequest,
  ): Promise<CognitiveContextContribution> {
    const state = options.readState(request);
    if (state === undefined) {
      return {
        summary: "economic state is unavailable",
        findings: [],
        references: [],
        diagnostics: diagnostics(false, []),
      };
    }
    const assessment = assessEconomics(state);
    const known = assessment.availability.availability.filter(
      (entry) => entry.status === "known",
    ).length;
    const unknown = assessment.availability.availability.length - known;
    return {
      summary:
        `${economicSummary(state, assessment.availability)}; ${known} known, ${unknown} unknown` +
        (assessment.requiredUnknowns === 0
          ? ""
          : `; ${assessment.requiredUnknowns} required information gap(s)`) +
        (assessment.knownShortages === 0
          ? ""
          : `; ${assessment.knownShortages} known stock shortage(s)`),
      findings: assessment.findings,
      references: [],
      ...(assessment.requiredUnknowns === 0
        ? {}
        : {
            diagnostics: diagnostics(false, [
              {
                providerId: descriptor.id,
                code: "resource_unknown",
                retryable: true,
                message: `${assessment.requiredUnknowns} economic information gaps remain`,
              },
            ]),
          }),
    };
  }

  async function evaluate(
    request: CognitiveEvaluationRequest,
  ): Promise<CognitiveEvaluationResult> {
    const state = options.readState(request);
    if (state === undefined) {
      return {
        status: "unknown",
        summary: "no economic state was supplied for this project",
        findings: [],
        references: [],
        confidence: { kind: "unknown" },
      };
    }
    const assessment = assessEconomics(state);
    const unknown = assessment.availability.availability.filter(
      (entry) => entry.status !== "known",
    );
    // Availability, unknown stock gaps and unknown project requirements all
    // contribute to the same completeness result.
    const complete = assessment.requiredUnknowns === 0;
    const confidence: Confidence = complete
      ? { kind: "qualitative", level: "medium" }
      : { kind: "unknown" };
    const issues = [
      ...unknown.flatMap((entry) =>
        entry.reasons.map((reason) => ({
          providerId: descriptor.id,
          code: "resource_unknown",
          retryable: true,
          message: reason,
        })),
      ),
      ...(assessment.requiredUnknowns - unknown.length === 0
        ? []
        : [{
            providerId: descriptor.id,
            code: "required_information_unknown",
            retryable: true,
            message: `${assessment.requiredUnknowns - unknown.length} required stock/project gap(s) are unknown`,
          }]),
    ];
    return {
      status: complete ? "complete" : "partial",
      summary:
        (assessment.requiredUnknowns === 0
          ? ""
          : `${assessment.requiredUnknowns} required information gap(s); `) +
        (assessment.knownShortages === 0
          ? ""
          : `${assessment.knownShortages} known stock shortage(s); `) +
        (complete
          ? `${economicSummary(state, assessment.availability)}; no ranking or acquisition performed`
          : `${unknown.length} of ${assessment.availability.availability.length} resources are unknown or stale; ${economicSummary(state, assessment.availability)}`),
      findings: assessment.findings,
      references: [],
      confidence,
      diagnostics: diagnostics(complete, issues),
      domainResults: {
        kind: "economic",
        value: {
          resourceEconomy: assessment.availability,
          ...(assessment.policy.assessment === undefined
            ? {}
            : { stockGap: assessment.policy.assessment }),
          ...(assessment.project.assessment === undefined
            ? {}
            : { projectEconomy: assessment.project.assessment }),
          ...(assessment.comparison === undefined
            ? {}
            : { opportunityCost: assessment.comparison }),
          memoryCandidates: assessment.memoryCandidates,
          personalProjectCandidates: state.personalCandidates ?? [],
          traitAssessments: assessment.traitAssessments,
          experiences: state.experiences ?? [],
        },
      },
    };
  }

  return {
    descriptor,
    async initialize() {},
    contributeContext: contribution,
    evaluate,
    async dispose() {},
  };
}
