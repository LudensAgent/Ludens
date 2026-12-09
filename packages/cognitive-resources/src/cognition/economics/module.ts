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
} from "@ludensagent/cognitive-resources/contracts";
import type {
  CognitiveContextContribution,
  CognitiveContextRequest,
  CognitiveEvaluationRequest,
  CognitiveEvaluationResult,
  CognitiveFinding,
  EconomicTraitAssessment,
} from "@ludensagent/cognitive-resources/cognition/contracts";
import type { CognitiveModule } from "@ludensagent/cognitive-resources/cognition/core/module";
import type {
  CognitiveModuleDescriptor,
} from "@ludensagent/cognitive-resources/cognition/contracts/types";
import type {
  BehavioralTrait,
  EconomicCandidate,
  EconomicExperience,
  ObservedExpenditureBaseline,
  PersonalProjectCandidate,
  ProjectCommitment,
  ResourceAssetSnapshot,
  ResourceCostFactor,
  ProjectEconomyAssessment,
  ResourceUseFact,
  StockGapAssessment,
  StockPolicy,
} from "@ludensagent/cognitive-resources/cognition/economics/types";
import type { CognitiveProject } from "@ludensagent/cognitive-resources/cognition/projects/types";
import {
  analyzeProjectEconomy,
} from "@ludensagent/cognitive-resources/cognition/economics/project-economy";
import {
  compareEconomicCandidates,
} from "@ludensagent/cognitive-resources/cognition/economics/opportunity-cost";
import {
  economicMemoryCandidate,
} from "@ludensagent/cognitive-resources/cognition/economics/experience";
import {
  assessBehavioralTrait,
} from "@ludensagent/cognitive-resources/cognition/economics/traits";
import {
  analyzeResourceEconomy,
} from "@ludensagent/cognitive-resources/cognition/economics/resource-economy";
import {
  analyzeStockGap,
} from "@ludensagent/cognitive-resources/cognition/economics/policy";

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
  readonly observedExpenditureBaseline?: ObservedExpenditureBaseline;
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

function stockPolicyAssessment(state: EconomicCognitionState, includeCovered: boolean): {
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
    findings: gap.gaps.filter((entry) => includeCovered || entry.status !== "satisfied").map((entry) => ({
      id: `economic-stock-gap-${entry.targetId}`,
      kind: `economic.stock.${entry.status}`,
      summary: `${entry.resource.resourceId} (${entry.targetId}): ` + (entry.status === "unknown"
        ? `stock gap unknown, ${entry.reason}`
        : `reserve ${entry.reserve} ${entry.unit}, ${entry.available} available, ` +
          (entry.gap! > 0 ? `short ${entry.gap}` : `surplus ${-entry.gap!}`) +
          (entry.protectedGap === undefined ? "" : `, protected target minus available ${entry.protectedGap}`)),
      references: entry.evidence,
      confidence: entry.status === "unknown" ? { kind: "unknown" } : { kind: "qualitative", level: "medium" },
    })),
    unknownCount: gap.gaps.filter((entry) => entry.status === "unknown").length,
    shortageCount: gap.gaps.filter(
      (entry) => entry.status === "known" && (entry.gap ?? 0) > 0,
    ).length,
  };
}

function projectEconomyAssessment(state: EconomicCognitionState, includeCovered: boolean): {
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
    findings: economy.requirements.filter((entry) => includeCovered || entry.status !== "covered").map((entry) => ({
      id: `economic-project-${entry.requirementId}`,
      kind: `economic.project.${entry.status}`,
      summary: `${entry.resource.resourceId} (${entry.requirementId}): ` + (entry.status === "unknown"
        ? `coverage unknown, ${entry.reason}`
        : `${entry.required} ${entry.unit} required, ${entry.available} available, ` +
          (entry.status === "covered" ? "covered" : `short ${entry.required! - entry.available!}`)),
      references: entry.evidence,
      confidence: entry.status === "unknown" ? { kind: "unknown" } : { kind: "qualitative", level: "medium" },
    })),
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
      const unknowns = new Set([
        ...candidate.unknowns,
        ...candidate.resources.filter((cost) => cost.status === "unknown").map((cost) => cost.resource.resourceId),
        ...(candidate.time?.status === "unknown" ? ["time"] : []),
        ...(candidate.space?.status === "unknown" ? ["space"] : []),
      ]);
      const gaps = unknowns.size + (candidate.perAttemptResources?.filter(cost => cost.status === "unknown").length ?? 0)
        + Number(candidate.perAttemptTime?.status === "unknown");
      if (gaps === 0) {
        continue;
      }
      unknownCount += 1;
      findings.push({
        id: `economic-candidate-${candidate.candidateId}`,
        kind: "economic.candidate.unknown",
        summary: `${gaps} unknown(s) remain for ${candidate.label}`,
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

/** Compact context view of the same itemized comparison returned by evaluate. */
function comparisonFindings(comparison: ReturnType<typeof compareEconomicCandidates>): CognitiveFinding[] {
  const findings: CognitiveFinding[] = [];
  const described = new Set<string>();
  for (const [index, candidate] of comparison.candidates.entries()) {
    const alternatives = comparison.opportunityCosts[index]!.alternatives;
    const details: string[] = [];
    for (const [prefix, resources, time] of [
      ["", candidate.resources, candidate.time],
      ["per attempt ", candidate.perAttemptResources ?? [], candidate.perAttemptTime],
    ] as const) {
      for (const cost of resources) {
        const quantity = cost.value ?? "unknown";
        const unit = cost.unit === undefined ? "" : ` ${cost.unit}`;
        details.push(`${prefix}${cost.resource.resourceId} ${quantity}${unit}` + (cost.note === undefined ? "" : ` (${cost.note})`));
      }
      if (time) details.push(`${prefix}time ` + (time.status === "known"
        ? `${time.value} ${time.unit}` : `unknown${time.reason ? ` (${time.reason})` : ""}`));
    }
    for (const { alternativeId, amortization } of alternatives) {
      if (amortization === undefined) continue;
      const breakevens = amortization.resourceBreakevens.map(row => `${row.resource.resourceId} ${row.breakevenAttempts}`);
      if (amortization.timeBreakevenAttempts !== undefined) breakevens.unshift(`time ${amortization.timeBreakevenAttempts}`);
      if (breakevens.length) details.push(`breakeven attempts vs ${alternativeId} (${breakevens.join(", ")})`);
    }
    if (candidate.durability) details.push(`durability ${candidate.durability}`);
    if (candidate.space) details.push(candidate.space.status === "known"
      ? `space ${candidate.space.value} ${candidate.space.unit}` : "space unknown");
    for (const key of ["risks", "benefits", "displaces", "assumptions", "unknowns"] as const) {
      if (candidate[key]?.length) details.push(`${key} ${candidate[key].join(", ")}`);
    }
    findings.push({
      id: `economic-option-${index}`, kind: "economic.candidate.cost",
      summary: [`Declared option ${candidate.candidateId} (${candidate.label})`, ...details].join(", "),
      references: [],
    });
    for (const [otherIndex, other] of alternatives.entries()) {
      if (described.has(other.alternativeId)) continue;
      const deltas = other.resourceDifferences.map((cost) => `${cost.resource.resourceId} ` +
        (cost.status === "known" ? `${cost.difference} ${cost.unit}` : "unknown"));
      deltas.push(other.timeDifference === undefined ? "time difference unknown" : `time ${other.timeDifference} ${candidate.time!.unit}`);
      if (other.amortization) {
        for (const row of other.amortization.resourceBreakevens) {
          deltas.push(`per attempt ${row.resource.resourceId} ` +
            (row.perAttemptDifference === undefined ? "unknown" : `${row.perAttemptDifference} ${row.unit}`));
        }
        if (other.amortization.timeBreakevenAttempts !== undefined) {
          const difference = other.amortization.perAttemptTimeDifference;
          deltas.push(difference === undefined ? "per attempt time unknown" : `per attempt time ${difference} ${candidate.perAttemptTime!.unit}`);
        }
      }
      if (other.riskDifferences.length) deltas.push(`differing risks ${other.riskDifferences.join(", ")}`);
      findings.push({
        id: `economic-comparison-${index}-${otherIndex}`, kind: "economic.opportunity-cost",
        summary: [`${candidate.candidateId} minus ${other.alternativeId}`, ...deltas].join(", "),
        references: [],
      });
    }
    described.add(candidate.candidateId);
  }
  return findings;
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
function assessEconomics(state: EconomicCognitionState, includeCovered = false): EconomicsAssessment {
  const availability = analyzeResourceEconomy({
    snapshots: state.snapshots,
    ...(state.uses === undefined ? {} : { uses: state.uses }),
    ...(state.costFactors === undefined
      ? {}
      : { costFactors: state.costFactors }),
  });
  const policy = stockPolicyAssessment(state, includeCovered);
  const project = projectEconomyAssessment(state, includeCovered);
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
      ...policy.findings,
      ...project.findings,
      ...candidates.findings,
      ...unusedFindings,
      ...availabilityFindings(availability),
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
    const assessment = assessEconomics(state, true);
    const known = assessment.availability.availability.filter(
      (entry) => entry.status === "known",
    ).length;
    const unknown = assessment.availability.availability.length - known;
    const holdings = assessment.availability.availability.flatMap((entry, index): CognitiveFinding[] => {
      if (entry.status !== "known") return [];
      const snapshot = assessment.availability.snapshots[index]!;
      return [{
        id: `economic-holding-${index}`, kind: "economic.availability.known",
        summary: `${snapshot.unknownReason ?? entry.resource.resourceId}, ${entry.available} ${entry.unit} available`,
        references: [...new Map(entry.evidence.map((ref) => [ref.id, ref])).values()],
      }];
    });
    const findings = [
      ...(assessment.comparison ? comparisonFindings(assessment.comparison) : []),
      ...assessment.findings, ...holdings,
    ];
    const baseline = state.observedExpenditureBaseline;
    if (baseline !== undefined) {
      findings.unshift({
        id: "economic-expenditure-baseline", kind: "economic.expenditure.baseline",
        summary: [
          `Observed expenditure for ${baseline.projectWorkspaceId}`,
          ...(baseline.targetMilestoneId === undefined ? [] : [`milestone ${baseline.targetMilestoneId}`]),
          ...(baseline.approachId === undefined ? [] : [`approach ${baseline.approachId}`]),
          `${baseline.closedStagesWithoutMilestone} closed stages without milestone progress`,
          ...(baseline.expectedStages === undefined ? [] : [`${baseline.expectedStages} stages expected`]),
          `${baseline.totalOnlineMs} ms online (${baseline.reworkAndUpkeepOnlineMs} ms rework/upkeep, ${baseline.totalMovementOnlineMs} ms movement)`,
          `${baseline.totalKnownCommuteM} m known commute, ${baseline.detourCount} detours, ${baseline.setbackCount} setbacks`,
          ...baseline.topLosses.map(loss => `${loss.resource} ${loss.totalConsumed} ${loss.kind} consumed, ${loss.meanPerStage} per stage` +
            (loss.verifiedStageRunway === undefined ? "" : `, verified runway ${loss.verifiedStageRunway} stages`)),
        ].join(", "),
        references: [],
      });
    }
    const visible = findings.slice(0, request.budget?.maxCandidates ?? 256);
    const truncated = visible.length < findings.length || visible.some((row) => row.summary.length > 2_000);
    const issues: ResourceIssue[] = [];
    if (assessment.requiredUnknowns > 0) issues.push({
      providerId: descriptor.id, code: "resource_unknown", retryable: true,
      message: `${assessment.requiredUnknowns} economic information gaps remain`,
    });
    if (truncated) issues.push({
      providerId: descriptor.id, code: "context_truncated", retryable: false,
      message: "Economic context details were truncated. Evaluate a narrower selection for itemized results.",
    });
    return {
      summary:
        `${economicSummary(state, assessment.availability)}; ${known} known, ${unknown} unknown` +
        (assessment.requiredUnknowns === 0
          ? ""
          : `; ${assessment.requiredUnknowns} required information gap(s)`) +
        (assessment.knownShortages === 0
          ? ""
          : `; ${assessment.knownShortages} known stock shortage(s)`),
      findings: visible.map((row) => row.summary.length <= 2_000 ? row : { ...row, summary: row.summary.slice(0, 1999) + "…" }),
      references: [],
      ...(issues.length ? { diagnostics: { ...diagnostics(false, issues), truncated } } : {}),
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
          ...(state.observedExpenditureBaseline === undefined
            ? {}
            : { observedExpenditureBaseline: state.observedExpenditureBaseline }),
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
