/**
 * Game-agnostic developer evaluation / scoring contract for Ludens adapters.
 *
 * Strictly developer-facing observability: evaluation reports are never
 * injected into Agent prompts, cognitive memory, or decision loops. Each game
 * adapter defines how its saves and/or live state map to normalized scores,
 * dimensions, metrics, and diagnostics; Ludens owns only the capability seam,
 * persistence, real-time sampling, and generic visualization.
 */

import type { GameAdapterHost } from "@ludensagent/composition/adapter-module";

export const EVALUATION_CAPABILITY = "evaluation" as const;

export const EVALUATION_SOURCE_KINDS = [
  "save_file",
  "live_memory",
  "hybrid",
] as const;
export type EvaluationSourceKind = (typeof EVALUATION_SOURCE_KINDS)[number];

export const EVALUATION_MODES = ["auto", "save_file", "live_memory"] as const;
export type EvaluationMode = (typeof EVALUATION_MODES)[number];

export const EVALUATION_PROVENANCES = [
  "omniscient_save",
  "viewer_scoped",
] as const;
export type EvaluationProvenance = (typeof EVALUATION_PROVENANCES)[number];

export const EVALUATION_METRIC_STATUSES = [
  "ok",
  "warn",
  "bottleneck",
  "unavailable",
] as const;
export type EvaluationMetricStatus = (typeof EVALUATION_METRIC_STATUSES)[number];

export const EVALUATION_DIAGNOSTIC_SEVERITIES = [
  "info",
  "warn",
  "critical",
] as const;
export type EvaluationDiagnosticSeverity =
  (typeof EVALUATION_DIAGNOSTIC_SEVERITIES)[number];

/** One generic base-skill execution record derived from Ludens's execution ledger. */
export interface EvaluationInvocationFact {
  readonly skillId: string;
  readonly kind?: string;
  readonly status: string;
  readonly errorCode?: string;
  readonly summary?: string;
}

export interface EvaluationMetric {
  readonly id: string;
  readonly label: string;
  readonly value: number | null;
  readonly formattedValue: string;
  readonly unit?: string;
  readonly targetLabel?: string;
  readonly percentile?: number | null;
  readonly tier?: string;
  readonly status?: EvaluationMetricStatus;
}

export interface EvaluationDimension {
  readonly id: string;
  readonly label: string;
  readonly score: number | null;
  readonly maxScore: number;
  readonly weight?: number;
  readonly grade?: string;
  readonly tier?: string;
  readonly status?: EvaluationMetricStatus;
  readonly note?: string;
  readonly metrics: readonly EvaluationMetric[];
}

export interface EvaluationDiagnostic {
  readonly severity: EvaluationDiagnosticSeverity;
  readonly code: string;
  readonly title: string;
  readonly detail: string;
}

export interface EvaluationOverallScore {
  readonly score: number;
  readonly maxScore: number;
  readonly grade?: string;
  readonly tier?: string;
  readonly label: string;
  readonly summary?: string;
}

/** Normalized developer-facing score report produced by a game adapter. */
export interface AdapterEvaluationReport {
  readonly schemaVersion: 1;
  readonly evaluatorId: string;
  readonly evaluatorName: string;
  readonly evaluatedAt: number;
  readonly gameTimeLabel: string;
  readonly gameTimeNumeric: number;
  readonly sourceKind: EvaluationSourceKind;
  readonly sourceRef: string;
  readonly provenance: EvaluationProvenance;
  readonly overall: EvaluationOverallScore;
  readonly dimensions: readonly EvaluationDimension[];
  readonly diagnostics: readonly EvaluationDiagnostic[];
  readonly metadata?: Readonly<Record<string, string | number | boolean | null>>;
}

/** Lightweight stat-only fingerprint of the latest discovered save artifact. */
export interface AdapterEvaluationSaveProbe {
  readonly sourceRef: string;
  readonly stamp: string;
  readonly path?: string;
}

export interface AdapterEvaluationInput {
  readonly sessionKey: string;
  readonly connection: unknown;
  readonly mode: EvaluationMode;
  readonly liveHost?: GameAdapterHost;
  readonly invocations: readonly EvaluationInvocationFact[];
  readonly uploadedSave?: {
    readonly filename: string;
    readonly bytes: Uint8Array;
  };
  readonly signal?: AbortSignal;
}

/**
 * Optional developer-only scoring interface exposed on `GameAdapterModule`.
 * Never wired into `GameAdapterPort` or `MindRuntime`.
 */
export interface AdapterEvaluationSpec {
  readonly evaluatorId: string;
  readonly displayName: string;
  readonly supportedSources: readonly EvaluationSourceKind[];
  readonly saveFileExtensions?: readonly string[];
  /**
   * Stat-only probe for auto-save change detection (never parses full saves).
   * Return `undefined` when no save artifact is currently discoverable.
   */
  probeLatestSave?(
    connection: unknown
  ): Promise<AdapterEvaluationSaveProbe | undefined>;
  evaluate(input: AdapterEvaluationInput): Promise<AdapterEvaluationReport>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates the structural shape of an optional `AdapterEvaluationSpec`.
 * Returns a human-readable defect message, or `undefined` when valid or omitted.
 */
export function validateEvaluationSpecShape(spec: unknown): string | undefined {
  if (spec === undefined) {
    return undefined;
  }
  if (!isRecord(spec)) {
    return "module.evaluation must be an object";
  }
  for (const field of ["evaluatorId", "displayName"] as const) {
    const value = spec[field];
    if (typeof value !== "string" || value.trim().length === 0) {
      return `module.evaluation.${field} must be a non-empty string`;
    }
  }
  const sources = spec["supportedSources"];
  if (!Array.isArray(sources) || sources.length === 0) {
    return "module.evaluation.supportedSources must be a non-empty array";
  }
  for (const source of sources) {
    if (
      typeof source !== "string" ||
      !(EVALUATION_SOURCE_KINDS as readonly string[]).includes(source)
    ) {
      return `module.evaluation.supportedSources contains unsupported source "${String(source)}"`;
    }
  }
  const exts = spec["saveFileExtensions"];
  if (exts !== undefined) {
    if (
      !Array.isArray(exts) ||
      exts.some(
        (ext) =>
          typeof ext !== "string" ||
          !ext.startsWith(".") ||
          ext.trim().length < 2
      )
    ) {
      return "module.evaluation.saveFileExtensions must contain dot-prefixed extensions";
    }
  }
  if (
    spec["probeLatestSave"] !== undefined &&
    typeof spec["probeLatestSave"] !== "function"
  ) {
    return "module.evaluation.probeLatestSave must be a function when provided";
  }
  if (typeof spec["evaluate"] !== "function") {
    return "module.evaluation.evaluate must be a function";
  }
  return undefined;
}

/**
 * Validates consistency between `module.capabilities` and `module.evaluation`.
 * Contradictory declarations fail closed with a clear diagnostic message.
 */
export function validateAdapterEvaluationDeclaration(module: {
  readonly capabilities: {
    readonly supported: readonly string[];
    readonly unsupported: readonly string[];
  };
  readonly evaluation?: AdapterEvaluationSpec;
}): string | undefined {
  const spec = module.evaluation;
  const hasSpec = spec !== undefined;
  const supported = module.capabilities.supported.includes(EVALUATION_CAPABILITY);
  const unsupported = module.capabilities.unsupported.includes(EVALUATION_CAPABILITY);
  if (supported && unsupported) {
    return `module.capabilities declares ${EVALUATION_CAPABILITY} both supported and unsupported`;
  }
  if (unsupported && hasSpec) {
    return `module.capabilities declares ${EVALUATION_CAPABILITY} unsupported while supplying evaluation`;
  }
  if (supported && !hasSpec) {
    return `module.capabilities declares ${EVALUATION_CAPABILITY} supported without supplying evaluation`;
  }
  return validateEvaluationSpecShape(spec);
}

/**
 * Resolves whether an adapter module opts into Ludens's developer evaluation
 * subsystem. Supplying `evaluation` is the single source of truth; contradictory
 * declarations throw a `TypeError`.
 */
export function resolveAdapterEvaluationSupport(module: {
  readonly capabilities: {
    readonly supported: readonly string[];
    readonly unsupported: readonly string[];
  };
  readonly evaluation?: AdapterEvaluationSpec;
}): boolean {
  const issue = validateAdapterEvaluationDeclaration(module);
  if (issue !== undefined) {
    throw new TypeError(issue);
  }
  return module.evaluation !== undefined;
}

/**
 * Validates a normalized `AdapterEvaluationReport` at the control-plane
 * boundary before persistence or API emission.
 */
export function validateAdapterEvaluationReport(
  report: unknown
): string | undefined {
  if (!isRecord(report)) return "evaluation report must be an object";
  if (report["schemaVersion"] !== 1) {
    return "evaluation report schemaVersion must be 1";
  }
  for (const field of [
    "evaluatorId",
    "evaluatorName",
    "gameTimeLabel",
    "sourceRef",
  ] as const) {
    const value = report[field];
    if (typeof value !== "string" || value.trim().length === 0) {
      return `evaluation report.${field} must be a non-empty string`;
    }
  }
  if (
    typeof report["evaluatedAt"] !== "number" ||
    !Number.isFinite(report["evaluatedAt"])
  ) {
    return "evaluation report.evaluatedAt must be a finite number";
  }
  if (
    typeof report["gameTimeNumeric"] !== "number" ||
    !Number.isFinite(report["gameTimeNumeric"])
  ) {
    return "evaluation report.gameTimeNumeric must be a finite number";
  }
  if (
    typeof report["sourceKind"] !== "string" ||
    !(EVALUATION_SOURCE_KINDS as readonly string[]).includes(report["sourceKind"])
  ) {
    return "evaluation report.sourceKind is invalid";
  }
  if (
    typeof report["provenance"] !== "string" ||
    !(EVALUATION_PROVENANCES as readonly string[]).includes(report["provenance"])
  ) {
    return "evaluation report.provenance is invalid";
  }
  const overall = report["overall"];
  if (!isRecord(overall)) return "evaluation report.overall must be an object";
  if (
    typeof overall["score"] !== "number" ||
    !Number.isFinite(overall["score"]) ||
    typeof overall["maxScore"] !== "number" ||
    !Number.isFinite(overall["maxScore"]) ||
    overall["maxScore"] <= 0
  ) {
    return "evaluation report.overall score/maxScore must be finite numbers with maxScore > 0";
  }
  if (
    typeof overall["label"] !== "string" ||
    overall["label"].trim().length === 0
  ) {
    return "evaluation report.overall.label must be a non-empty string";
  }
  if (!Array.isArray(report["dimensions"])) {
    return "evaluation report.dimensions must be an array";
  }
  for (const dim of report["dimensions"]) {
    if (!isRecord(dim)) return "evaluation dimension must be an object";
    if (
      typeof dim["id"] !== "string" ||
      dim["id"].length === 0 ||
      typeof dim["label"] !== "string" ||
      dim["label"].length === 0
    ) {
      return "evaluation dimension id and label must be non-empty strings";
    }
    if (
      dim["score"] !== null &&
      (typeof dim["score"] !== "number" || !Number.isFinite(dim["score"]))
    ) {
      return `evaluation dimension ${String(dim["id"])} score must be finite or null`;
    }
    if (
      typeof dim["maxScore"] !== "number" ||
      !Number.isFinite(dim["maxScore"]) ||
      dim["maxScore"] <= 0
    ) {
      return `evaluation dimension ${String(dim["id"])} maxScore must be > 0`;
    }
    if (!Array.isArray(dim["metrics"])) {
      return `evaluation dimension ${String(dim["id"])} metrics must be an array`;
    }
    for (const metric of dim["metrics"]) {
      if (!isRecord(metric)) {
        return `evaluation dimension ${String(dim["id"])} metric must be an object`;
      }
      if (
        typeof metric["id"] !== "string" ||
        metric["id"].length === 0 ||
        typeof metric["label"] !== "string" ||
        metric["label"].length === 0 ||
        typeof metric["formattedValue"] !== "string"
      ) {
        return `evaluation metric in ${String(dim["id"])} requires id, label, and formattedValue`;
      }
      if (
        metric["value"] !== null &&
        (typeof metric["value"] !== "number" || !Number.isFinite(metric["value"]))
      ) {
        return `evaluation metric ${String(metric["id"])} value must be finite or null`;
      }
      if (
        metric["status"] !== undefined &&
        (typeof metric["status"] !== "string" ||
          !(EVALUATION_METRIC_STATUSES as readonly string[]).includes(metric["status"]))
      ) {
        return `evaluation metric ${String(metric["id"])} status is invalid`;
      }
    }
  }
  if (!Array.isArray(report["diagnostics"])) {
    return "evaluation report.diagnostics must be an array";
  }
  for (const diag of report["diagnostics"]) {
    if (!isRecord(diag)) return "evaluation diagnostic must be an object";
    if (
      typeof diag["severity"] !== "string" ||
      !(EVALUATION_DIAGNOSTIC_SEVERITIES as readonly string[]).includes(diag["severity"])
    ) {
      return "evaluation diagnostic severity is invalid";
    }
    if (
      typeof diag["code"] !== "string" ||
      diag["code"].length === 0 ||
      typeof diag["title"] !== "string" ||
      diag["title"].length === 0 ||
      typeof diag["detail"] !== "string"
    ) {
      return "evaluation diagnostic requires non-empty code, title, and detail";
    }
  }
  return undefined;
}
