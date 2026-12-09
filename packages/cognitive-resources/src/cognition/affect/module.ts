import type { ResourceDiagnostics } from "@ludensagent/cognitive-resources/contracts";
import type {
  CognitiveContextRequest, CognitiveEvaluationRequest, CognitiveFinding,
} from "@ludensagent/cognitive-resources/cognition/contracts";
import type { CognitiveModule } from "@ludensagent/cognitive-resources/cognition/core/module";
import type { AffectCognitionState, AffectReviewAssessment } from "@ludensagent/cognitive-resources/cognition/affect/types";
import { evaluateAffectReview } from "@ludensagent/cognitive-resources/cognition/affect/model";

export interface AffectCognitionModuleOptions {
  readonly id?: string;
  readonly version?: string;
  readonly readState: (request: CognitiveContextRequest | CognitiveEvaluationRequest) => AffectCognitionState | undefined;
}

function findings(assessment: AffectReviewAssessment): CognitiveFinding[] {
  const facts: CognitiveFinding[] = [];
  if (assessment.reason) facts.push({
    id: "affect-review", kind: "affect.review",
    summary: (assessment.reviewDue ? "Review due. " : "Review cooldown active. ") + assessment.reason,
    references: [],
  });
  if (assessment.stalled) facts.push({
    id: "affect-stall", kind: "affect.stalled", summary: "Checklist progress has reached the stall threshold.", references: [],
  });
  if (!assessment.labels.includes("steady")) facts.push({
    id: "affect-signals", kind: "affect.signals", summary: assessment.summary, references: [],
  });
  return facts;
}

export function createAffectCognitionModule(options: AffectCognitionModuleOptions): CognitiveModule {
  const id = options.id ?? "affect";
  function diagnostics(message?: string, truncated = false): ResourceDiagnostics {
    return {
      completeness: message ? "partial" : "complete", truncated, failedProviderIds: [], notQueriedProviderIds: [],
      issues: message ? [{ providerId: id, code: truncated ? "context_truncated" : "state_unavailable", message, retryable: !truncated }] : [],
    };
  }
  const unavailable = "Affect state is unavailable.";
  return {
    descriptor: { id, version: options.version ?? "1.0.0", purposes: ["affect", "stage-review", "project"] },
    async initialize() {},
    async contributeContext(request) {
      const state = options.readState(request);
      if (!state) return { summary: unavailable, findings: [], references: [], diagnostics: diagnostics(unavailable) };
      const assessment = evaluateAffectReview(state);
      const all = findings(assessment);
      const visible = all.slice(0, request.budget?.maxCandidates);
      const truncated = visible.length < all.length;
      return {
        summary: assessment.summary, findings: visible, references: [],
        state: { headline: assessment.summary, status: assessment.reviewDue ? "review_due" : assessment.labels.join(", ") },
        diagnostics: diagnostics(truncated ? "Affect findings exceed the context budget." : undefined, truncated),
      };
    },
    async evaluate(request) {
      const state = options.readState(request);
      if (!state) return {
        status: "unknown", summary: unavailable, findings: [], references: [], confidence: { kind: "unknown" },
        diagnostics: diagnostics(unavailable),
      };
      const assessment = evaluateAffectReview(state);
      return {
        status: "complete", summary: assessment.summary, findings: findings(assessment), references: [],
        confidence: { kind: "qualitative", level: "medium" }, diagnostics: diagnostics(),
        domainResults: { kind: "affect", value: {
          ...assessment, vector: { ...state.vector }, ...(state.stage && { stage: { ...state.stage } }),
          recentStages: (state.recentStages ?? []).map(entry => ({ ...entry })),
          recentDrivers: (state.recentDrivers ?? []).map(entry => ({ ...entry })),
        } },
      };
    },
    async dispose() {},
  };
}
