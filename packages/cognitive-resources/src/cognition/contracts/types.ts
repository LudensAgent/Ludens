/**
 * L5.5 General Cognitive Core shared contracts.
 *
 * These types describe analysis, candidate, planning and assessment surfaces.
 * They never own goals, memory, knowledge, world state, spatial maps, skills
 * or execution. References point at those resources instead of copying them.
 *
 * Diagnostics and issues reuse the frozen L5.0 `ResourceDiagnostics` /
 * `ResourceIssue` semantics. A module contribution is deliberately
 * disclosure-bounded: summary, findings, references and follow-up queries.
 * Full projects, plans or blueprints are read explicitly through their exact
 * references, never injected by default.
 */

import type { DomainCallContext } from "@ludensagent/cognitive-resources/contracts/provider";
import type { CognitiveDomainResults } from "@ludensagent/cognitive-resources/cognition/contracts/domain-results";
import type {
  Confidence,
  EvidenceRef,
  Freshness,
  ResourceDiagnostics,
  ResourceIssue,
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts/types";

/**
 * Contract version for the L5.5 cognition surface. It stays below 1.0 until
 * the API freeze at the end of S5. Unknown fields are rejected by the runtime
 * parsers; adding a field is a coordinated minor-version change.
 */
export const COGNITIVE_CONTRACT_VERSION = "0.1.0" as const;

export const COGNITIVE_BUDGET_KEYS = [
  "maxDepth",
  "maxCandidates",
  "maxTasks",
  "maxAnalysisMs",
  "maxResultBytes",
  "maxDomainResults",
] as const;

/**
 * Bounded planning budget. Each limit is a ceiling owned by the caller, not a
 * target or a guarantee. Exceeding a limit produces partial/truncated
 * diagnostics, never a fabricated `complete` result.
 */
export interface CognitiveBudget {
  /** Maximum planning expansion depth. */
  readonly maxDepth: number;
  /** Maximum candidate designs, findings or follow-up queries. */
  readonly maxCandidates: number;
  /** Maximum construction tasks or plan steps. */
  readonly maxTasks: number;
  /** Maximum wall-clock analysis time in milliseconds; 0 means no work. */
  readonly maxAnalysisMs: number;
  /**
   * Maximum serialized bytes for one domain payload. Omitted uses the
   * registry default. Structural truncation is preferred over dropping.
   */
  readonly maxResultBytes?: number;
  /** Maximum array entries across one domain payload. */
  readonly maxDomainResults?: number;
}

export const COGNITIVE_BUDGET_LIMITS = Object.freeze({
  maxDepth: 12,
  maxCandidates: 64,
  maxTasks: 4_096,
  maxAnalysisMs: 600_000,
  maxResultBytes: 262_144,
  maxDomainResults: 64,
} as const satisfies CognitiveBudget);

export const DEFAULT_COGNITIVE_BUDGET: CognitiveBudget = Object.freeze({
  maxDepth: 4,
  maxCandidates: 8,
  maxTasks: 256,
  maxAnalysisMs: 10_000,
  maxResultBytes: 16_384,
  maxDomainResults: 16,
});

/**
 * Completeness reuses the L5.0 vocabulary. A truncated result is `partial`
 * with `diagnostics.truncated = true`; there is no separate completeness
 * value for budgets.
 */
export const COGNITIVE_COMPLETENESS_STATES = [
  "complete",
  "partial",
] as const;

export type CognitiveCompleteness =
  (typeof COGNITIVE_COMPLETENESS_STATES)[number];

export const COGNITIVE_MODULE_STATUSES = [
  "registered",
  "available",
  "activated",
  "evaluated",
  "released",
  "failed",
] as const;

export type CognitiveModuleStatus =
  (typeof COGNITIVE_MODULE_STATUSES)[number];

export const COGNITIVE_MODULE_DESCRIPTOR_KEYS = [
  "id",
  "version",
  "purposes",
] as const;

/**
 * Stable module identity and the purpose labels a caller may use for selective
 * activation. Purposes are descriptive labels, not permissions or capabilities.
 */
export interface CognitiveModuleDescriptor {
  readonly id: string;
  readonly version: string;
  readonly purposes: readonly string[];
}

export const COGNITIVE_MODULE_STATUS_KEYS = [
  "id",
  "status",
  "version",
] as const;

export interface CognitiveModuleState {
  readonly id: string;
  readonly version: string;
  readonly status: CognitiveModuleStatus;
}

/**
 * Trusted call context supplied by composition. It reuses the frozen L5.0
 * `DomainCallContext` semantics instead of introducing a second base contract:
 * the model never supplies `scope`, and `signal` is advisory while the
 * registry also enforces the analysis budget.
 */
export type CognitiveCallContext = DomainCallContext;

export const VALIDATION_CONDITION_KINDS = [
  "observation",
  "measurement",
  "predicate",
  "other",
] as const;

export type ValidationConditionKind =
  (typeof VALIDATION_CONDITION_KINDS)[number];

export const VALIDATION_CONDITION_STATUSES = [
  "pending",
  "satisfied",
  "violated",
  "unknown",
] as const;

export type ValidationConditionStatus =
  (typeof VALIDATION_CONDITION_STATUSES)[number];

export const VALIDATION_CONDITION_KEYS = [
  "id",
  "statement",
  "kind",
  "status",
  "evidence",
] as const;

/**
 * A target-state verification condition. `pending` and `unknown` are not
 * failures; `satisfied` and `violated` require evidence. A plan or blueprint
 * can declare conditions without claiming the world meets them.
 */
export interface ValidationCondition {
  readonly id: string;
  readonly statement: string;
  readonly kind: ValidationConditionKind;
  readonly status: ValidationConditionStatus;
  readonly evidence: readonly EvidenceRef[];
}

export const COGNITIVE_FINDING_KEYS = [
  "id",
  "kind",
  "summary",
  "references",
  "confidence",
  "freshness",
] as const;

/**
 * One bounded analytical finding. `kind` is a module-owned stable code space,
 * not a closed enum. References carry provenance; `excerpt` belongs to the
 * referenced evidence and is not copied into the finding.
 */
export interface CognitiveFinding {
  readonly id: string;
  readonly kind: string;
  readonly summary: string;
  readonly references: readonly EvidenceRef[];
  readonly confidence?: Confidence;
  readonly freshness?: Freshness;
}

export const COGNITIVE_STATE_SUMMARY_KEYS = [
  "headline",
  "projectId",
  "planId",
  "phase",
  "status",
] as const;

/**
 * A short state projection. It names project/plan identities so a caller can
 * request exact expansion; it never embeds the full asset.
 */
export interface CognitiveStateSummary {
  readonly headline: string;
  readonly projectId?: string;
  readonly planId?: string;
  readonly phase?: string;
  readonly status?: string;
}

export const COGNITIVE_FOLLOW_UP_KEYS = [
  "id",
  "purpose",
  "resource",
] as const;

/**
 * A suggested next read or analysis request. It is a question, not an action
 * and not a task queue. The Agent decides whether to issue it.
 */
export interface CognitiveFollowUpRequest {
  readonly id: string;
  readonly purpose: string;
  readonly resource?: ResourceRef;
}

export const COGNITIVE_CONTEXT_REQUEST_KEYS = [
  "context",
  "topic",
  "projectId",
  "planId",
  "moduleIds",
  "budget",
] as const;

export interface CognitiveContextRequest {
  readonly context: CognitiveCallContext;
  readonly topic: string;
  readonly projectId?: string;
  readonly planId?: string;
  /** If present, only these activated modules are asked. */
  readonly moduleIds?: readonly string[];
  readonly budget?: CognitiveBudget;
}

export const COGNITIVE_CONTEXT_CONTRIBUTION_KEYS = [
  "summary",
  "findings",
  "references",
  "state",
  "followUp",
  "diagnostics",
] as const;

export interface CognitiveContextContribution {
  readonly summary: string;
  readonly findings: readonly CognitiveFinding[];
  readonly references: readonly EvidenceRef[];
  readonly state?: CognitiveStateSummary;
  readonly followUp?: readonly CognitiveFollowUpRequest[];
  /** Optional module self-report in the shared diagnostics vocabulary. */
  readonly diagnostics?: ResourceDiagnostics;
}

export const COGNITIVE_MODULE_CONTRIBUTION_KEYS = [
  "moduleId",
  "status",
  "contribution",
  "issue",
] as const;

export interface CognitiveModuleContribution {
  readonly moduleId: string;
  readonly status: "ok" | "failed";
  readonly contribution?: CognitiveContextContribution;
  readonly issue?: ResourceIssue;
}

export const COGNITIVE_CONTEXT_RESULT_KEYS = [
  "summary",
  "findings",
  "references",
  "states",
  "followUp",
  "diagnostics",
  "modules",
] as const;

/** Aggregated, disclosure-bounded contribution returned to P3/P7. */
export interface CognitiveContextResult {
  readonly summary: string;
  readonly findings: readonly CognitiveFinding[];
  readonly references: readonly EvidenceRef[];
  readonly states: readonly CognitiveStateSummary[];
  readonly followUp: readonly CognitiveFollowUpRequest[];
  readonly diagnostics: ResourceDiagnostics;
  readonly modules: readonly CognitiveModuleContribution[];
}

export const COGNITIVE_ASSESSMENT_STATUSES = [
  "complete",
  "partial",
  "blocked",
  "failed",
  "unknown",
  "stale",
  "unsupported",
  "unavailable",
  "budget-truncated",
] as const;

export type CognitiveAssessmentStatus =
  (typeof COGNITIVE_ASSESSMENT_STATUSES)[number];

export const COGNITIVE_EVALUATION_SUBJECT_TYPES = ["project"] as const;

/**
 * S1 evaluates a generic project. Plan/design/blueprint subjects arrive with
 * S2 instead of being pre-created without a record type or module semantics.
 */
export interface CognitiveEvaluationSubject {
  readonly kind: "project";
  readonly projectId: string;
}

export const COGNITIVE_EVALUATION_REQUEST_KEYS = [
  "context",
  "subject",
  "moduleIds",
  "budget",
] as const;

export interface CognitiveEvaluationRequest {
  readonly context: CognitiveCallContext;
  readonly subject: CognitiveEvaluationSubject;
  /** If present, only these activated modules are asked. */
  readonly moduleIds?: readonly string[];
  readonly budget?: CognitiveBudget;
}

export const COGNITIVE_EVALUATION_RESULT_KEYS = [
  "status",
  "summary",
  "findings",
  "references",
  "confidence",
  "diagnostics",
  "domainResults",
] as const;

export interface CognitiveEvaluationResult {
  readonly status: CognitiveAssessmentStatus;
  readonly summary: string;
  readonly findings: readonly CognitiveFinding[];
  readonly references: readonly EvidenceRef[];
  readonly confidence: Confidence;
  readonly diagnostics?: ResourceDiagnostics;
  /** Typed module payload; the registry structurally truncates it to budget. */
  readonly domainResults?: CognitiveDomainResults;
}

export const COGNITIVE_EVALUATION_AGGREGATE_KEYS = [
  "status",
  "summary",
  "findings",
  "references",
  "confidence",
  "diagnostics",
  "modules",
  "domainResults",
] as const;

export interface CognitiveEvaluationAggregate {
  readonly status: CognitiveAssessmentStatus;
  readonly summary: string;
  readonly findings: readonly CognitiveFinding[];
  readonly references: readonly EvidenceRef[];
  readonly confidence: Confidence;
  readonly diagnostics: ResourceDiagnostics;
  readonly modules: readonly CognitiveModuleEvaluation[];
  /** Typed payloads with explicit module provenance. */
  readonly domainResults?: readonly {
    readonly moduleId: string;
    readonly result: CognitiveDomainResults;
  }[];
}

export const COGNITIVE_MODULE_EVALUATION_KEYS = [
  "moduleId",
  "status",
  "result",
  "issue",
] as const;

export interface CognitiveModuleEvaluation {
  readonly moduleId: string;
  readonly status: "ok" | "failed";
  readonly result?: CognitiveEvaluationResult;
  readonly issue?: ResourceIssue;
}

export const COGNITIVE_EVENT_KEYS = [
  "id",
  "type",
  "occurredAt",
  "context",
  "subject",
] as const;

/**
 * A normalized cognitive event. It is a notification that something happened;
 * it is not an instruction to act. Payloads stay out of the shared contract so
 * a game-specific shape cannot leak into the core.
 */
export interface CognitiveEvent {
  readonly id: string;
  readonly type: string;
  readonly occurredAt: number;
  readonly context: CognitiveCallContext;
  readonly subject?: ResourceRef;
}

export const COGNITIVE_EVENT_RESULT_KEYS = [
  "accepted",
  "summary",
  "findings",
  "references",
  "followUp",
  "diagnostics",
] as const;

export interface CognitiveEventResult {
  /** True only when this module actually handled the event. */
  readonly accepted: boolean;
  readonly summary?: string;
  readonly findings?: readonly CognitiveFinding[];
  readonly references?: readonly EvidenceRef[];
  readonly followUp?: readonly CognitiveFollowUpRequest[];
  readonly diagnostics?: ResourceDiagnostics;
}

export const COGNITIVE_EVENT_AGGREGATE_KEYS = [
  "accepted",
  "summary",
  "findings",
  "references",
  "followUp",
  "diagnostics",
  "modules",
] as const;

export interface CognitiveEventAggregate {
  readonly accepted: boolean;
  readonly summary?: string;
  readonly findings: readonly CognitiveFinding[];
  readonly references: readonly EvidenceRef[];
  readonly followUp: readonly CognitiveFollowUpRequest[];
  readonly diagnostics: ResourceDiagnostics;
  readonly modules: readonly CognitiveModuleEvent[];
}

export const COGNITIVE_MODULE_EVENT_KEYS = [
  "moduleId",
  "status",
  "result",
  "issue",
] as const;

export interface CognitiveModuleEvent {
  readonly moduleId: string;
  readonly status: "ok" | "failed";
  readonly result?: CognitiveEventResult;
  readonly issue?: ResourceIssue;
}

export const COGNITIVE_REFLECTION_REQUEST_KEYS = [
  "context",
  "topic",
  "moduleIds",
  "budget",
] as const;

export interface CognitiveReflectionRequest {
  readonly context: CognitiveCallContext;
  readonly topic: string;
  /** If present, only these activated modules are asked. */
  readonly moduleIds?: readonly string[];
  readonly budget?: CognitiveBudget;
}

export const COGNITIVE_REFLECTION_RESULT_KEYS = [
  "summary",
  "findings",
  "references",
  "followUp",
  "diagnostics",
] as const;

/**
 * Reflection may describe a lesson, but it never records an unverified plan as
 * an experience. Persisting it as long-term memory stays an L5.1 decision made
 * by the composition/Agent flow.
 */
export interface CognitiveReflectionResult {
  readonly summary: string;
  readonly findings: readonly CognitiveFinding[];
  readonly references: readonly EvidenceRef[];
  readonly followUp?: readonly CognitiveFollowUpRequest[];
  readonly diagnostics?: ResourceDiagnostics;
}

export const COGNITIVE_REFLECTION_AGGREGATE_KEYS = [
  "summary",
  "findings",
  "references",
  "followUp",
  "diagnostics",
  "modules",
] as const;

export interface CognitiveReflectionAggregate {
  readonly summary: string;
  readonly findings: readonly CognitiveFinding[];
  readonly references: readonly EvidenceRef[];
  readonly followUp: readonly CognitiveFollowUpRequest[];
  readonly diagnostics: ResourceDiagnostics;
  readonly modules: readonly CognitiveModuleReflection[];
}

export const COGNITIVE_MODULE_REFLECTION_KEYS = [
  "moduleId",
  "status",
  "result",
  "issue",
] as const;

export interface CognitiveModuleReflection {
  readonly moduleId: string;
  readonly status: "ok" | "failed";
  readonly result?: CognitiveReflectionResult;
  readonly issue?: ResourceIssue;
}

export interface CognitiveInitContext {
  readonly scope: ResourceScope;
  readonly budget: CognitiveBudget;
}
