/**
 * L6.5 candidate derivation guards.
 *
 * The Registry remains the single writer and identity authority. This seam
 * only rejects derivation requests that are structurally ambiguous before
 * they reach the Registry: base forgery, wrong lineage cardinality, an invalid
 * artifact, or a lineage/source that was silently turned into a runtime dependency.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { irFactsOfDefinition } from "@ludensagent/capabilities/evolution/ir-facts";
import type {
  HistoricalDefinition,
  CandidateRevisionRequest,
  DerivationOutcome,
  DerivationRequest,
} from "@ludensagent/capabilities/evolution/types";
import { parseSkillIr } from "@ludensagent/capabilities/ir/parser";
import {
  detectDerivedArtifactFormat,
  parseSkillJs,
} from "@ludensagent/capabilities/js/parser";
import { SKILL_JS_FORMAT } from "@ludensagent/capabilities/js/types";
import { inspectJsBodies } from "@ludensagent/capabilities/js/validator";
import type {
  MutationOutcome,
  RegistryContext,
  SkillDefinition,
  SkillDefinitionInput,
  SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { invalidInput } from "@ludensagent/capabilities/registry/errors";
import {
  deepFreeze,
  isPlainObject,
  skillRefKey,
  validateSkillRef,
} from "@ludensagent/capabilities/registry/identity";
import { SkillValidationFailure } from "@ludensagent/capabilities/validation/diagnostics";

const CONTENT_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

export interface HistoricalDefinitionReader {
  getExact(ref: SkillRef): Promise<{ readonly definition: SkillDefinition }>;
}

function assertExactSourceRefs(
  sources: readonly SkillRef[],
): readonly SkillRef[] {
  return sources.map((source, index) =>
    validateSkillRef(source, `definition.lineage.sources[${index}]`),
  );
}

function assertLineageCardinality(
  definition: SkillDefinitionInput,
): void {
  const lineage = definition.lineage;
  if (lineage === undefined || lineage === null) {
    throw invalidInput(
      "definition.lineage",
      "a derived candidate must declare exact lineage sources",
    );
  }
  const sources = assertExactSourceRefs(lineage.sources);
  const distinct = new Set(sources.map(skillRefKey));
  if (distinct.size !== sources.length) {
    throw invalidInput(
      "definition.lineage.sources",
      "must not contain duplicate exact SkillRefs",
    );
  }
  if (lineage.relation === "combined-from" && sources.length < 2) {
    throw invalidInput(
      "definition.lineage.sources",
      "combined-from requires at least two exact sources",
    );
  }
  if (
    (lineage.relation === "derived-from" ||
      lineage.relation === "adapted-from") &&
    sources.length !== 1
  ) {
    throw invalidInput(
      "definition.lineage.sources",
      `${lineage.relation} requires exactly one exact source`,
    );
  }
}

function assertDependencySeparation(definition: SkillDefinition): void {
  const facts = irFactsOfDefinition(definition);
  if (facts === null) {
    let detail = "";
    let isJs = false;
    if (definition.kind === "derived") {
      const { content } = definition.execution.artifact;
      isJs = detectDerivedArtifactFormat(content) === SKILL_JS_FORMAT;
      const parsed = isJs ? parseSkillJs(content) : parseSkillIr(content);
      if (!parsed.ok && parsed.diagnostics.length > 0) {
        detail = ` (${parsed.diagnostics
          .slice(0, 3)
          .map((entry) => `${entry.path}: ${entry.message}`)
          .join("; ")})`;
      } else if (parsed.ok && parsed.document.format === SKILL_JS_FORMAT) {
        try {
          inspectJsBodies(parsed.document);
        } catch (error) {
          if (error instanceof SkillValidationFailure) {
            const { path, message } = error.diagnostic();
            detail = ` (${path}: ${message})`;
          } else if (error instanceof Error) {
            detail = ` (${error.message})`;
          }
        }
      }
    }
    throw invalidInput(
      "definition.execution.artifact.content",
      `must be a valid schema-1 ${isJs ? SKILL_JS_FORMAT : "Skill IR"} document${detail}`,
    );
  }
  const targetKeys = new Set(facts.summary.callTargets.map(skillRefKey));
  const declaredKeys = new Set(definition.dependencyRefs.map(skillRefKey));
  for (const target of facts.summary.callTargets) {
    if (!declaredKeys.has(skillRefKey(target))) {
      throw invalidInput(
        "definition.dependencyRefs",
        "must declare every IR call target as an exact runtime dependency",
      );
    }
  }
  for (const declared of definition.dependencyRefs) {
    if (!targetKeys.has(skillRefKey(declared))) {
      throw invalidInput(
        "definition.dependencyRefs",
        "must not declare a dependency that the IR never calls; lineage is not a runtime dependency",
      );
    }
  }
}

function validateRequestShape(
  request: DerivationRequest,
  requireMerge: boolean,
): SkillDefinition {
  if (!isPlainObject(request)) {
    throw invalidInput("request", "must be a plain object");
  }
  if (!isPlainObject(request.definition)) {
    throw invalidInput("request.definition", "must be a plain object");
  }
  if (request.definition.kind !== "derived") {
    throw invalidInput(
      "request.definition.kind",
      "Agent derivation may only create derived candidates",
    );
  }
  if (
    request.conflictReportId !== undefined &&
    !CONTENT_HASH_PATTERN.test(request.conflictReportId)
  ) {
    throw invalidInput(
      "request.conflictReportId",
      "must be a content-addressed sha256 report id",
    );
  }
  assertLineageCardinality(request.definition);
  if (
    requireMerge &&
    request.definition.lineage?.relation !== "combined-from"
  ) {
    throw invalidInput(
      "request.definition.lineage.relation",
      'a merge candidate must use "combined-from"',
    );
  }
  const hashed = withContentHash(request.definition);
  assertDependencySeparation(hashed);
  return hashed;
}

function outcomeWithReport(
  outcome: MutationOutcome,
  request: DerivationRequest,
): DerivationOutcome {
  return deepFreeze({
    outcome,
    conflictReportId: request.conflictReportId ?? null,
  });
}

export async function createDerivedCandidate(
  registry: SkillRegistry,
  request: DerivationRequest,
  context: RegistryContext,
): Promise<DerivationOutcome> {
  validateRequestShape(request, false);
  const outcome = await registry.createCandidate(
    {
      definition: request.definition,
      changeSummary: request.changeSummary,
      ...(request.conflictReportId === undefined
        ? {}
        : { evidenceRefs: [request.conflictReportId] }),
      mutationId: request.mutationId,
      expectedRevision: request.expectedRevision,
      ...(request.declaredContentHash === undefined
        ? {}
        : { declaredContentHash: request.declaredContentHash }),
    },
    context,
  );
  return outcomeWithReport(outcome, request);
}

export async function reviseDerivedCandidate(
  registry: SkillRegistry,
  request: CandidateRevisionRequest,
  context: RegistryContext,
): Promise<DerivationOutcome> {
  validateRequestShape(request, false);
  const outcome = await registry.reviseCandidate(
    {
      namespace: request.namespace,
      skillId: request.skillId,
      candidateRevision: request.candidateRevision,
      definition: request.definition,
      changeSummary: request.changeSummary,
      ...(request.conflictReportId === undefined
        ? {}
        : { evidenceRefs: [request.conflictReportId] }),
      mutationId: request.mutationId,
      expectedRevision: request.expectedRevision,
      ...(request.declaredContentHash === undefined
        ? {}
        : { declaredContentHash: request.declaredContentHash }),
    },
    context,
  );
  return outcomeWithReport(outcome, request);
}

export async function createMergeCandidate(
  registry: SkillRegistry,
  request: DerivationRequest,
  context: RegistryContext,
): Promise<DerivationOutcome> {
  validateRequestShape(request, true);
  const outcome = await registry.createCandidate(
    {
      definition: request.definition,
      changeSummary: request.changeSummary,
      ...(request.conflictReportId === undefined
        ? {}
        : { evidenceRefs: [request.conflictReportId] }),
      mutationId: request.mutationId,
      expectedRevision: request.expectedRevision,
      ...(request.declaredContentHash === undefined
        ? {}
        : { declaredContentHash: request.declaredContentHash }),
    },
    context,
  );
  return outcomeWithReport(outcome, request);
}

/**
 * Read one exact historical definition for branching. The returned record is
 * the immutable source; the caller must build a new definition and candidate.
 */
export async function readHistoricalDefinition(
  reader: HistoricalDefinitionReader,
  ref: SkillRef,
): Promise<HistoricalDefinition> {
  const exactRef = validateSkillRef(ref, "ref");
  const view = await reader.getExact(exactRef);
  if (
    view.definition.contentHash !== exactRef.contentHash ||
    view.definition.namespace !== exactRef.namespace ||
    view.definition.skillId !== exactRef.skillId ||
    view.definition.version !== exactRef.version
  ) {
    throw invalidInput(
      "ref",
      "does not match the definition returned by the exact reader",
    );
  }
  return deepFreeze({ source: exactRef, definition: view.definition });
}
