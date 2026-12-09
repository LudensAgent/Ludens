/**
 * Trusted L6.5 evidence recorder.
 *
 * Trial and usage records are derived from the persisted L4 execution material,
 * never from Agent-supplied summaries. The recorder verifies session, binding,
 * exact SkillRef and execution identity before asking the Registry to write an
 * immutable evidence record.
 */

import { parseDerivedArtifact } from "@ludensagent/capabilities/js/parser";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  irFactsOfDefinition,
  mapTrialEvidence,
  type TrialExecutionFact,
  type TrialVerification,
} from "@ludensagent/capabilities/evolution";
import { resultRefFor } from "@ludensagent/execution";
import type { ExecutionMaterial } from "@ludensagent/execution";
import {
  ExecutionError,
  invalidExecutionInput,
} from "@ludensagent/core/execution/errors.ts";
import type {
  RecordTrialFromExecutionInput,
  RecordTrialResult,
  RecordUsageFromExecutionInput,
  RecordUsageResult,
  SkillEvidenceRecorder,
  SkillEvidenceRecorderOptions,
} from "@ludensagent/core/skill-management/types.ts";

function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidExecutionInput(`${field} must be a non-empty string`);
  }
  return value;
}

function sameRef(left: SkillRef, right: SkillRef): boolean {
  return (
    left.namespace === right.namespace &&
    left.skillId === right.skillId &&
    left.version === right.version &&
    left.contentHash === right.contentHash
  );
}

function assertInputShape(input: unknown): void {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input)
  ) {
    throw invalidExecutionInput("input must be an object");
  }
  const record = input as Record<string, unknown>;
  nonEmpty(record.executionId, "executionId");
  nonEmpty(record.sessionId, "sessionId");
  if (record.binding !== undefined) {
    if (
      typeof record.binding !== "object" ||
      record.binding === null ||
      Array.isArray(record.binding)
    ) {
      throw invalidExecutionInput(
        "binding must be an execution binding object",
      );
    }
    const binding = record.binding as Record<string, unknown>;
    nonEmpty(binding.portId, "binding.portId");
    nonEmpty(binding.scopeId, "binding.scopeId");
  }
  if (
    typeof record.ref !== "object" ||
    record.ref === null ||
    Array.isArray(record.ref)
  ) {
    throw invalidExecutionInput("ref must be an exact SkillRef object");
  }
}

function assertProvenance(
  material: ExecutionMaterial,
  executionId: string,
  sessionId: string,
  binding: { readonly portId: string; readonly scopeId: string } | undefined,
  ref: SkillRef,
): void {
  if (material.sessionId !== sessionId) {
    throw new ExecutionError(
      "binding_mismatch",
      "the execution material belongs to a different session",
    );
  }
  if (
    binding !== undefined &&
    (material.binding.portId !== binding.portId ||
      material.binding.scopeId !== binding.scopeId)
  ) {
    throw new ExecutionError(
      "binding_mismatch",
      "the execution material belongs to a different binding",
    );
  }
  if (
    !sameRef(material.description.root, ref) ||
    !sameRef(material.report.root, ref)
  ) {
    throw new ExecutionError(
      "binding_mismatch",
      "the execution did not run the requested exact SkillRef",
    );
  }
  if (material.report.executionId !== executionId) {
    throw new ExecutionError(
      "binding_mismatch",
      "the execution report does not belong to the requested execution",
    );
  }
}

async function materialFor(
  options: SkillEvidenceRecorderOptions,
  executionId: string,
  sessionId: string,
  binding: { readonly portId: string; readonly scopeId: string } | undefined,
  ref: SkillRef,
): Promise<ExecutionMaterial> {
  const material = await options.materialStore.findByExecutionId(executionId);
  if (material === null) {
    throw new ExecutionError(
      "execution_not_found",
      "the execution material is not available",
    );
  }
  assertProvenance(material, executionId, sessionId, binding, ref);
  return material;
}

function trialFact(
  material: ExecutionMaterial,
  hasRootVerifier: boolean,
): TrialExecutionFact {
  const report = material.report;
  const rootVerifyRef = `js-verify:${report.executionId}:root`;
  const checks = hasRootVerifier
    ? report.domainValidations.filter((entry) =>
        entry.evidence.some(
          (item) =>
            item.kind === "skill_js_verify" && item.ref === rootVerifyRef,
        ),
      )
    : [];
  const evidenceRefs = [
    ...new Set([...report.evidenceRefs, resultRefFor(material.materialRef)]),
  ];
  return {
    executionId: report.executionId,
    root: report.root,
    status: report.status,
    completeness: report.completeness,
    ...(report.output === undefined ? {} : { output: report.output }),
    evidenceRefs,
    gameVersion: report.environment.gameVersion,
    environmentRevision:
      report.environment.environmentRevision.length === 0
        ? null
        : report.environment.environmentRevision,
    ...(report.error === undefined ? {} : { errorCode: report.error.code }),
    ...(checks.length ? { verifyPassed: checks.every((entry) => entry.valid) } : {}),
    callStatuses: report.calls.map((call) => call.status),
  };
}

function isSettled(status: ExecutionMaterial["report"]["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "unknown"
  );
}

export function createSkillEvidenceRecorder(
  options: SkillEvidenceRecorderOptions,
): SkillEvidenceRecorder {
  return {
    async recordTrial(input, context): Promise<RecordTrialResult> {
      assertInputShape(input);
      const material = await materialFor(
        options,
        input.executionId,
        input.sessionId,
        input.binding,
        input.ref,
      );
      if (!isSettled(material.report.status)) {
        return { recorded: false, reason: "execution_not_terminal" };
      }
      const view = await options.registry.getExact(input.ref, context);
      const parsed = view.definition.kind === "derived"
        ? parseDerivedArtifact(view.definition.execution.artifact.content)
        : undefined;
      const js = parsed?.ok && parsed.document.format === "ludens.skill-js"
        ? parsed.document
        : undefined;
      const irFacts = js ? null : irFactsOfDefinition(view.definition);
      // The schema already checks required JS fields and permits omitted optional fields.
      const requiredOutputKeys = irFacts?.outputKeys ?? [];
      const expectedLiterals = irFacts?.literalOutputs ?? {};
      const outputSchema = js?.outputSchema ??
        await options.resolveOutputContract(view.definition.outputContract);
      const verification: TrialVerification | null =
        outputSchema === null
          ? null
          : { outputSchema, requiredOutputKeys, expectedLiterals };
      const evidence = mapTrialEvidence(
        trialFact(material, js?.verify !== undefined),
        verification,
      );
      const recorded = await options.registry.recordTrial(
        {
          ref: input.ref,
          outcome: evidence.outcome,
          environment: evidence.environment,
          evidenceRefs: evidence.evidenceRefs,
          mutationId: input.mutationId,
          expectedRevision: input.expectedRevision,
        },
        context,
      );
      return {
        recorded: true,
        outcome: evidence.outcome,
        recordId: recorded.recordIds[0] ?? null,
        evidence,
      };
    },

    async recordUsage(input, context): Promise<RecordUsageResult> {
      assertInputShape(input);
      nonEmpty(input.releaseId, "releaseId");
      const material = await materialFor(
        options,
        input.executionId,
        input.sessionId,
        input.binding,
        input.ref,
      );
      if (!isSettled(material.report.status)) {
        return { recorded: false, reason: "execution_not_terminal" };
      }
      const view = await options.registry.getExact(input.ref, context);
      const release = view.releases.find(
        (candidate) => candidate.releaseId === input.releaseId,
      );
      if (release === undefined) {
        return { recorded: false, reason: "release_not_found" };
      }
      const report = material.report;
      const recorded = await options.registry.recordUsage(
        {
          ref: input.ref,
          releaseId: input.releaseId,
          executionId: input.executionId,
          summary: `execution ${input.executionId}: ${report.status}, completeness ${report.completeness}, ${report.calls.length} calls`,
          mutationId: input.mutationId,
          expectedRevision: input.expectedRevision,
        },
        context,
      );
      return { recorded: true, recordId: recorded.recordIds[0] ?? null };
    },
  };
}
