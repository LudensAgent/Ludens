/**
 * Environment & Infrastructure Cognition as a registered cognitive module.
 *
 * Composition injects read-only facility state. The module reports conditions
 * and candidate observations; it never maintains, repairs, harvests or starts
 * work.
 */

import type {
  Confidence,
  ResourceDiagnostics,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  CognitiveContextContribution,
  CognitiveContextRequest,
  CognitiveEvaluationRequest,
  CognitiveEvaluationResult,
  CognitiveFinding,
} from "@ludensagent/cognitive-resources/cognition/contracts";
import type { CognitiveModule } from "@ludensagent/cognitive-resources/cognition/core/module";
import type {
  CognitiveModuleDescriptor,
} from "@ludensagent/cognitive-resources/cognition/contracts/types";
import type {
  FacilityHistory,
  FacilityStructure,
  FaultDiagnosis,
  ImprovementCandidate,
  MaintenanceState,
  OperationalState,
  ProductionState,
} from "@ludensagent/cognitive-resources/cognition/environment/types";

export interface EnvironmentCognitionState {
  readonly facilityId: string;
  readonly structure?: FacilityStructure;
  readonly operational?: OperationalState;
  readonly production?: ProductionState;
  readonly maintenance?: MaintenanceState;
  readonly diagnosis?: FaultDiagnosis;
  readonly improvements?: readonly ImprovementCandidate[];
  readonly history?: FacilityHistory;
}

export interface EnvironmentCognitionModuleOptions {
  readonly id?: string;
  readonly version?: string;
  readonly readState: (
    request: CognitiveContextRequest | CognitiveEvaluationRequest,
  ) => EnvironmentCognitionState | undefined;
}

function diagnostics(
  providerId: string,
  complete: boolean,
  message?: string,
): ResourceDiagnostics {
  return {
    completeness: complete ? "complete" : "partial",
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated: false,
    issues:
      message === undefined
        ? []
        : [
            {
              providerId,
              code: "facility_state_incomplete",
              retryable: true,
              message,
            },
          ],
  };
}

function findingConfidence(
  status: string | undefined,
): Confidence {
  return status === undefined || status === "unknown" || status === "stale"
    ? { kind: "unknown" }
    : { kind: "qualitative", level: "medium" };
}

function stateFindings(state: EnvironmentCognitionState): CognitiveFinding[] {
  const findings: CognitiveFinding[] = [];
  if (
    state.structure !== undefined &&
    (state.structure.coverage?.status !== "complete" ||
      state.structure.unknownComponentKinds.length > 0)
  ) {
    findings.push({
      id: `facility-structure-${state.facilityId}`,
      kind: "facility.structure.incomplete",
      summary:
        `structure coverage ${state.structure.coverage?.status ?? "unknown"}; ` +
        `${state.structure.unknownComponentKinds.length} unknown component kind(s)`,
      references: state.structure.evidence,
      confidence: { kind: "unknown" },
    });
  }
  if (state.production !== undefined && state.production.status !== "productive") {
    findings.push({
      id: `facility-production-${state.facilityId}`,
      kind: `facility.production.${state.production.status}`,
      summary: state.production.reasons[0] ??
        `production is ${state.production.status}`,
      references: state.production.evidence,
      confidence: findingConfidence(state.production.status),
    });
  }
  if (state.operational !== undefined && state.operational.status !== "operational") {
    findings.push({
      id: `facility-operational-${state.facilityId}`,
      kind: `facility.operational.${state.operational.status}`,
      summary: state.operational.reasons[0] ??
        `facility is ${state.operational.status}`,
      references: state.operational.evidence,
      confidence: findingConfidence(state.operational.status),
    });
  }
  if (state.maintenance !== undefined && state.maintenance.status !== "ok") {
    findings.push({
      id: `facility-maintenance-${state.facilityId}`,
      kind: `facility.maintenance.${state.maintenance.status}`,
      summary: state.maintenance.reasons[0] ??
        `maintenance is ${state.maintenance.status}`,
      references: state.maintenance.evidence,
      confidence: findingConfidence(state.maintenance.status),
    });
  }
  if (state.diagnosis !== undefined) {
    findings.push({
      id: `facility-diagnosis-${state.facilityId}`,
      kind: `facility.diagnosis.${state.diagnosis.status}`,
      summary: `${state.diagnosis.candidates.length} candidate cause(s) for ${state.diagnosis.symptom}`,
      references: state.diagnosis.evidence,
      confidence: { kind: "qualitative", level: "medium" },
    });
  }
  for (const improvement of state.improvements ?? []) {
    findings.push({
      id: `facility-improvement-${improvement.id}`,
      kind: "facility.improvement.suggested",
      summary: improvement.description,
      references: improvement.evidence,
      confidence: { kind: "qualitative", level: "medium" },
    });
  }
  return findings;
}

function isComplete(state: EnvironmentCognitionState): boolean {
  const structureComplete =
    state.structure === undefined ||
    (state.structure.coverage?.status === "complete" &&
      state.structure.unknownComponentKinds.length === 0);
  return (
    state.operational?.status === "operational" &&
    structureComplete &&
    (state.maintenance === undefined || state.maintenance.status === "ok") &&
    (state.production === undefined ||
      state.production.status === "productive" ||
      state.production.status === "idle")
  );
}

function assessFacility(state: EnvironmentCognitionState): {
  readonly findings: readonly CognitiveFinding[];
  readonly complete: boolean;
} {
  return {
    findings: stateFindings(state),
    complete: isComplete(state),
  };
}

export function createEnvironmentCognitionModule(
  options: EnvironmentCognitionModuleOptions,
): CognitiveModule {
  const descriptor: CognitiveModuleDescriptor = {
    id: options.id ?? "environment",
    version: options.version ?? "1.0.0",
    purposes: ["project"],
  };

  async function contribution(
    request: CognitiveContextRequest,
  ): Promise<CognitiveContextContribution> {
    const state = options.readState(request);
    if (state === undefined) {
      return {
        summary: "facility state is unavailable",
        findings: [],
        references: [],
        diagnostics: diagnostics(descriptor.id, false, "no facility state was supplied"),
      };
    }
    const assessment = assessFacility(state);
    const complete = assessment.complete;
    const findings = assessment.findings;
    return {
      summary:
        `facility ${state.facilityId}: operational ${state.operational?.status ?? "unknown"}; production ${state.production?.status ?? "unknown"}; maintenance ${state.maintenance?.status ?? "unknown"}` +
        (state.history === undefined
          ? ""
          : `; ${state.history.events.length} history event(s)`) +
        (state.diagnosis === undefined
          ? ""
          : `; ${state.diagnosis.candidates.length} diagnosis candidates`) +
        (findings.length > 0
          ? `; ${state.improvements?.length ?? 0} improvement candidate(s)`
          : ""),
      findings,
      references: [],
      ...(complete
        ? {}
        : {
            diagnostics: diagnostics(
              descriptor.id,
              false,
              "facility state is not fully operational or maintenance is unconfirmed",
            ),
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
        summary: "no facility state was supplied for this project",
        findings: [],
        references: [],
        confidence: { kind: "unknown" },
      };
    }
    const assessment = assessFacility(state);
    const complete = assessment.complete;
    const status = complete
      ? "complete"
      : state.operational === undefined
        ? "unknown"
        : "partial";
    const confidence: Confidence = complete
      ? { kind: "qualitative", level: "medium" }
      : { kind: "unknown" };
    const triggers = [
      ...(state.operational?.status !== "operational"
        ? [`operational ${state.operational?.status ?? "unknown"}`]
        : []),
      ...(state.structure !== undefined &&
      (state.structure.coverage?.status !== "complete" ||
        state.structure.unknownComponentKinds.length > 0)
        ? ["structure incomplete"]
        : []),
      ...(state.production !== undefined &&
      state.production.status !== "productive" &&
      state.production.status !== "idle"
        ? [`production ${state.production.status}`]
        : []),
      ...(state.maintenance !== undefined && state.maintenance.status !== "ok"
        ? [`maintenance ${state.maintenance.status}`]
        : []),
    ];
    return {
      status,
      summary: complete
        ? `facility ${state.facilityId} is operational; no maintenance or repair was performed`
        : `facility ${state.facilityId} needs review: ${triggers.join(", ")}`,
      findings: assessment.findings,
      references: [],
      confidence,
      diagnostics: diagnostics(
        descriptor.id,
        complete,
        complete
          ? undefined
          : "facility state is incomplete; current evidence does not prove normal operation",
      ),
      domainResults: {
        kind: "environment",
        value: {
          ...(state.structure === undefined ? {} : { structure: state.structure }),
          ...(state.operational === undefined
            ? {}
            : { operational: state.operational }),
          ...(state.production === undefined
            ? {}
            : { production: state.production }),
          ...(state.maintenance === undefined
            ? {}
            : { maintenance: state.maintenance }),
          ...(state.diagnosis === undefined
            ? {}
            : { diagnosis: state.diagnosis }),
          ...(state.improvements === undefined
            ? {}
            : { improvements: state.improvements }),
          ...(state.history === undefined ? {} : { history: state.history }),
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
