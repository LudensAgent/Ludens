import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import {
  isMessageRole,
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { ModelRequest } from "@ludensagent/core/protocol/model.ts";
import { sameMessageCopy } from "@ludensagent/core/session/checkpoint-manager.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import { isReasoningMode } from "@ludensagent/core/session/types.ts";
import type {
  MindTrigger,
  TranscriptEntry,
} from "@ludensagent/core/session/types.ts";
import { ContextError } from "@ludensagent/core/context/errors.ts";
import { messagesForContextSizing } from "@ludensagent/core/context/message-sizing.ts";
import {
  projectedContentIsBounded,
  renderProjectedToolContent,
  validateProjectionPlan,
  validateProjectionReceipt,
} from "@ludensagent/core/context/projection.ts";
import {
  parseDocumentReference,
  validateContextFocus,
} from "@ludensagent/core/context/validation.ts";
import type {
  ContextEntry,
  ContextProjectionPlan,
  ContextProjectionVerifier,
  ContextValidationInput,
  ContextValidationResult,
  ContextValidator,
  DocumentReference,
  TokenEstimator,
} from "@ludensagent/core/context/types.ts";

export interface ContextValidatorDeps {
  sessions: SessionManager;
  tokenEstimator: TokenEstimator;
  validateModelRequest: (request: ModelRequest) => void;
  projectionVerifier?: ContextProjectionVerifier;
}

function invalidRequest(message: string): ContextError {
  return new ContextError("invalid_request", message);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Matches a reference or free-text fact without accepting a longer identifier
 * on either side (e.g. `goal:goal_1` does not match `goal:goal_10`).
 */
function containsBounded(text: string, value: string): boolean {
  return new RegExp(
    `(?<![A-Za-z0-9_])${escapeRegExp(value)}(?![A-Za-z0-9_])`
  ).test(text);
}

function requestText(request: ModelRequest): string {
  return request.messages
    .flatMap((message) => [message.content ?? "", message.reasoningContent ?? ""])
    .join("\n");
}

function hasReference(
  reference: string,
  text: string,
  entries: ContextEntry[] | undefined
): boolean {
  return (
    containsBounded(text, reference) ||
    (entries ?? []).some(
      (entry) => entry.references?.includes(reference) === true
    )
  );
}

function triggerEvidence(
  trigger: Exclude<MindTrigger, { type: "user_input" }>,
  text: string,
  entries: ContextEntry[] | undefined
): boolean {
  switch (trigger.type) {
    case "game_event":
      return (
        containsBounded(text, trigger.event) ||
        (entries ?? []).some(
          (entry) =>
            entry.origin === "trigger" &&
            containsBounded(entry.content, trigger.event)
        )
      );
    case "execution_completed":
    case "execution_failed": {
      const reference = `execution:${trigger.externalExecutionId}`;
      return (
        containsBounded(text, trigger.externalExecutionId) ||
        (entries ?? []).some(
          (entry) =>
            entry.references?.includes(reference) === true ||
            entry.id === reference
        )
      );
    }
    case "scheduled":
      return (
        containsBounded(text, trigger.reason) ||
        (entries ?? []).some(
          (entry) =>
            entry.origin === "trigger" &&
            containsBounded(entry.content, trigger.reason)
        )
      );
  }
}

function validateTrigger(trigger: unknown): asserts trigger is MindTrigger {
  if (!isRecord(trigger) || typeof trigger.type !== "string") {
    throw invalidRequest("validation trigger is invalid");
  }
  switch (trigger.type) {
    case "user_input":
      if (!isNonEmptyString(trigger.content)) {
        throw invalidRequest("validation trigger.content is invalid");
      }
      if (trigger.opening !== undefined && typeof trigger.opening !== "boolean") {
        throw invalidRequest("validation trigger.opening is invalid");
      }
      return;
    case "game_event":
      if (!isNonEmptyString(trigger.event)) {
        throw invalidRequest("validation trigger.event is invalid");
      }
      return;
    case "execution_completed":
    case "execution_failed":
      if (!isNonEmptyString(trigger.externalExecutionId)) {
        throw invalidRequest(
          "validation trigger.externalExecutionId is invalid"
        );
      }
      return;
    case "scheduled":
      if (!isNonEmptyString(trigger.reason)) {
        throw invalidRequest("validation trigger.reason is invalid");
      }
      if (trigger.mode !== undefined && !isReasoningMode(trigger.mode)) {
        throw invalidRequest("validation trigger.mode is invalid");
      }
      return;
    default:
      throw invalidRequest("validation trigger.type is invalid");
  }
}

function validateSummaryBoundary(summary: unknown): void {
  if (!isRecord(summary)) {
    throw invalidRequest("validation summary is invalid");
  }
  if (!isNonEmptyString(summary.messageId)) {
    throw invalidRequest("validation summary.messageId is invalid");
  }
  if (!isRecord(summary.covers)) {
    throw invalidRequest("validation summary.covers is invalid");
  }
  if (
    !isPositiveInteger(summary.covers.fromSequence) ||
    !isPositiveInteger(summary.covers.toSequence)
  ) {
    throw invalidRequest("validation summary.covers is invalid");
  }
  if (!isStringArray(summary.sourceMessageIds)) {
    throw invalidRequest("validation summary.sourceMessageIds is invalid");
  }
  if (!isStringArray(summary.preservedReferences)) {
    throw invalidRequest("validation summary.preservedReferences is invalid");
  }
}

function validateRequestShape(request: unknown): void {
  if (!isRecord(request)) {
    throw invalidRequest("validation request is invalid");
  }
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    throw invalidRequest("validation request.messages is invalid");
  }
  for (const [index, message] of request.messages.entries()) {
    if (
      !isRecord(message) ||
      !isNonEmptyString(message.id) ||
      !isMessageRole(message.role) ||
      !isNonNegativeInteger(message.createdAt)
    ) {
      throw invalidRequest(
        `validation request.messages[${index}] is invalid`
      );
    }
  }
  if (!Array.isArray(request.tools)) {
    throw invalidRequest("validation request.tools is invalid");
  }
  for (const [index, tool] of request.tools.entries()) {
    if (
      !isRecord(tool) ||
      !isNonEmptyString(tool.name) ||
      typeof tool.description !== "string" ||
      !isRecord(tool.parameters)
    ) {
      throw invalidRequest(
        `validation request.tools[${index}] is invalid`
      );
    }
  }
}

function validateRequestMessages(
  request: ModelRequest,
  transcript: TranscriptEntry[],
  projection: ContextProjectionPlan | undefined,
  addIssue: (issue: string) => void
): void {
  const transcriptById = new Map(
    transcript.map((entry) => [entry.message.id, entry])
  );
  const projectedById = new Map(
    (projection?.entries ?? []).map((entry) => [entry.sourceMessageId, entry])
  );
  const ids = new Set<string>();
  for (const [index, message] of request.messages.entries()) {
    const label = `request.messages[${index}]`;
    if (ids.has(message.id)) {
      addIssue(`${label} duplicates message id ${message.id}`);
    }
    ids.add(message.id);

    const entry = transcriptById.get(message.id);
    if (entry === undefined) {
      if (message.metadata?.synthetic !== true) {
        addIssue(`${label} is not present in the transcript`);
      }
      continue;
    }
    const projected = projectedById.get(message.id);
    if (projected === undefined) {
      if (!sameMessageCopy(message, entry.message)) {
        addIssue(`${label} content does not match the transcript`);
      }
      continue;
    }
    if (projected.sourceSequence !== entry.sequence) {
      addIssue(`${label} projection source sequence is invalid`);
      continue;
    }
    let expected: string;
    try {
      expected = renderProjectedToolContent(projected, entry.message);
    } catch (error) {
      addIssue(`${label} projection is invalid: ${errorMessage(error)}`);
      continue;
    }
    if (!projectedContentIsBounded(expected)) {
      addIssue(`${label} projected content exceeds the bounded view size`);
      continue;
    }
    if (
      !sameMessageCopy(message, {
        ...entry.message,
        content: expected,
      })
    ) {
      addIssue(`${label} does not match its deterministic projection`);
    }
  }
}

/**
 * Checks P3-owned invariants without mutating session state.
 *
 * P1 remains authoritative for the stored Active Context snapshot and its
 * faithful-copy/sequence/checkpoint checks. P3 validates the assembled request
 * (which P1 never sees), focus preservation, document usage, and the final
 * budget.
 */
export function createContextValidator(
  deps: ContextValidatorDeps
): ContextValidator {
  return {
    async validate(
      rawInput: ContextValidationInput
    ): Promise<ContextValidationResult> {
      if (
        !isRecord(rawInput) ||
        !isNonEmptyString(rawInput.sessionId)
      ) {
        throw invalidRequest("validation input is invalid");
      }
      validateRequestShape(rawInput.request);
      if (rawInput.projection !== undefined) {
        validateProjectionPlan(rawInput.projection);
      }
      if (rawInput.trigger !== undefined) {
        validateTrigger(rawInput.trigger);
      }
      if (
        rawInput.turnId !== undefined &&
        !isNonEmptyString(rawInput.turnId)
      ) {
        throw invalidRequest("validation turnId is invalid");
      }
      if (rawInput.focus !== undefined) {
        validateContextFocus(rawInput.focus);
      }
      if (
        rawInput.dynamicEntries !== undefined &&
        !Array.isArray(rawInput.dynamicEntries)
      ) {
        throw invalidRequest("validation dynamicEntries is invalid");
      }
      for (const [index, entry] of (
        rawInput.dynamicEntries ?? []
      ).entries()) {
        if (
          !isRecord(entry) ||
          !isNonEmptyString(entry.id) ||
          typeof entry.content !== "string"
        ) {
          throw invalidRequest(
            `validation dynamicEntries[${index}] is invalid`
          );
        }
        if (
          entry.origin !== undefined &&
          entry.origin !== "runtime" &&
          entry.origin !== "focus" &&
          entry.origin !== "trigger" &&
          entry.origin !== "signal" &&
          entry.origin !== "retrieval"
        ) {
          throw invalidRequest(
            `validation dynamicEntries[${index}].origin is invalid`
          );
        }
        if (
          entry.references !== undefined &&
          !isStringArray(entry.references)
        ) {
          throw invalidRequest(
            `validation dynamicEntries[${index}].references is invalid`
          );
        }
      }
      if (
        rawInput.documentRefs !== undefined &&
        !Array.isArray(rawInput.documentRefs)
      ) {
        throw invalidRequest("validation documentRefs is invalid");
      }
      if (
        rawInput.preservedReferences !== undefined &&
        !isStringArray(rawInput.preservedReferences)
      ) {
        throw invalidRequest("validation preservedReferences is invalid");
      }
      if (rawInput.summary !== undefined) {
        validateSummaryBoundary(rawInput.summary);
      }
      if (rawInput.profile !== undefined) {
        if (
          !isRecord(rawInput.profile) ||
          !isRecord(rawInput.profile.budget) ||
          !isPositiveInteger(rawInput.profile.budget.maxInputTokens) ||
          !isPositiveInteger(rawInput.profile.budget.maxOutputTokens)
        ) {
          throw invalidRequest("validation profile is invalid");
        }
      }

      const sessionId = rawInput.sessionId;
      const request = rawInput.request;
      const issues: string[] = [];
      const addIssue = (issue: string): void => {
        issues.push(issue);
      };

      let session;
      try {
        session = await deps.sessions.get(sessionId);
      } catch (error) {
        addIssue(
          `session ${sessionId} lookup failed: ${errorMessage(error)}`
        );
        return { valid: false, issues };
      }
      if (session === null) {
        addIssue(`session ${sessionId} does not exist`);
        return { valid: false, issues };
      }

      let transcript: TranscriptEntry[];
      try {
        transcript = await deps.sessions.getTranscriptEntries(sessionId);
      } catch (error) {
        addIssue(
          `session ${sessionId} transcript is unavailable: ${errorMessage(error)}`
        );
        return { valid: false, issues };
      }

      if (rawInput.projection !== undefined) {
        if (deps.projectionVerifier === undefined) {
          addIssue("projection verification is unavailable");
        } else {
          try {
            const receipt = await deps.projectionVerifier.verify({
              sessionId,
              plan: rawInput.projection,
            });
            validateProjectionReceipt(receipt, rawInput.projection);
          } catch (error) {
            addIssue(
              `projection verification failed: ${errorMessage(error)}`
            );
          }
        }
      }

      validateRequestMessages(
        request,
        transcript,
        rawInput.projection,
        addIssue
      );

      const text = requestText(request);
      const trigger = rawInput.trigger;
      if (trigger !== undefined) {
        if (trigger.type === "user_input") {
          if (
            !request.messages.some(
              (message) =>
                message.role === "user" &&
                (message.content === trigger.content ||
                  (rawInput.turnId !== undefined &&
                    message.metadata?.turnId === rawInput.turnId))
            )
          ) {
            addIssue("the current user input is missing from the request");
          }
        } else if (
          !triggerEvidence(trigger, text, rawInput.dynamicEntries)
        ) {
          addIssue(
            `the current ${trigger.type} trigger fact is missing from the request`
          );
        }
      } else if (
        rawInput.turnId !== undefined &&
        !request.messages.some(
          (message) =>
            message.role === "user" &&
            message.metadata?.turnId === rawInput.turnId
        )
      ) {
        addIssue(
          `the current turn ${rawInput.turnId} input is missing from the request`
        );
      }

      const requiredReferences: string[] = [];
      for (const externalExecutionId of
        rawInput.focus?.activeExternalExecutionIds ?? []) {
        const reference = `execution:${externalExecutionId}`;
        requiredReferences.push(reference);
        if (!hasReference(reference, text, rawInput.dynamicEntries)) {
          addIssue(`focus execution ${externalExecutionId} is not preserved`);
        }
      }
      if (rawInput.focus?.goal !== undefined) {
        const goal = rawInput.focus.goal;
        const goalReference = `goal:${goal.id}`;
        requiredReferences.push(goalReference);
        if (!hasReference(goalReference, text, rawInput.dynamicEntries)) {
          addIssue(`focus goal ${goal.id} is not preserved`);
        }
        for (const [index] of (goal.constraints ?? []).entries()) {
          const reference = `constraint:${goal.id}:${index}`;
          requiredReferences.push(reference);
          if (!hasReference(reference, text, rawInput.dynamicEntries)) {
            addIssue(`focus constraint ${reference} is not preserved`);
          }
        }
      }
      for (const decision of rawInput.focus?.importantDecisions ?? []) {
        const reference = `decision:${decision.id}`;
        requiredReferences.push(reference);
        if (!hasReference(reference, text, rawInput.dynamicEntries)) {
          addIssue(`focus decision ${decision.id} is not preserved`);
        }
      }

      if (rawInput.preservedReferences !== undefined) {
        const preserved = new Set<string>();
        for (const [index, reference] of rawInput.preservedReferences.entries()) {
          if (!isNonEmptyString(reference)) {
            addIssue(`preservedReferences[${index}] is invalid`);
          }
          if (preserved.has(reference)) {
            addIssue(`preservedReferences[${index}] duplicates ${reference}`);
          }
          preserved.add(reference);
        }
        for (const reference of requiredReferences) {
          if (!preserved.has(reference)) {
            addIssue(
              `preservedReferences is missing required ${reference}`
            );
          }
        }
      }

      if (rawInput.summary !== undefined) {
        const summary = rawInput.summary;
        if (!summary.messageId.startsWith("sum_")) {
          addIssue("summary.messageId must use the sum_ prefix");
        }
        if (summary.covers.fromSequence > summary.covers.toSequence) {
          addIssue("summary coverage is inverted");
        }
        const lastSequence =
          transcript.length === 0
            ? 0
            : transcript[transcript.length - 1].sequence;
        if (summary.covers.toSequence > lastSequence) {
          addIssue("summary coverage is beyond the transcript");
        }
        const transcriptById = new Map(
          transcript.map((entry) => [entry.message.id, entry])
        );
        const sourceIds = new Set<string>();
        for (const sourceId of summary.sourceMessageIds) {
          if (sourceIds.has(sourceId)) {
            addIssue(`summary.sourceMessageIds duplicates ${sourceId}`);
          }
          sourceIds.add(sourceId);
          const entry = transcriptById.get(sourceId);
          if (entry === undefined) {
            addIssue(
              `summary source ${sourceId} is missing from the transcript`
            );
            continue;
          }
          if (
            entry.sequence < summary.covers.fromSequence ||
            entry.sequence > summary.covers.toSequence
          ) {
            addIssue(`summary source ${sourceId} is outside the coverage`);
          }
        }
        const preserved = new Set<string>();
        for (const reference of summary.preservedReferences) {
          if (!isNonEmptyString(reference)) {
            addIssue("summary.preservedReferences contains an invalid entry");
          }
          if (preserved.has(reference)) {
            addIssue(
              `summary.preservedReferences duplicates ${reference}`
            );
          }
          preserved.add(reference);
        }
        for (const reference of requiredReferences) {
          if (!preserved.has(reference)) {
            addIssue(
              `summary.preservedReferences is missing required ${reference}`
            );
          }
        }
        for (const reference of summary.preservedReferences) {
          if (!reference.startsWith("document:")) {
            continue;
          }
          const documentId = reference.slice("document:".length);
          if (
            !(rawInput.documentRefs ?? []).some(
              (candidate) =>
                candidate.documentId === documentId ||
                candidate.id === documentId
            )
          ) {
            addIssue(`summary references missing document ${documentId}`);
          }
        }
      }

      if (rawInput.documentRefs !== undefined) {
        const referenceIds = new Set<string>();
        for (const [index, rawReference] of rawInput.documentRefs.entries()) {
          let reference: DocumentReference;
          try {
            reference = parseDocumentReference(
              rawReference,
              `documentRefs[${index}]`
            );
          } catch (error) {
            addIssue(
              `documentRefs[${index}] is invalid: ${errorMessage(error)}`
            );
            continue;
          }
          if (referenceIds.has(reference.id)) {
            addIssue(`documentRefs[${index}] duplicates ${reference.id}`);
          }
          referenceIds.add(reference.id);
          const referenceNames = [
            `document:${reference.documentId}`,
            `document:${reference.id}`,
          ];
          const preservedDocumentRefs = [
            ...(rawInput.preservedReferences ?? []),
            ...(rawInput.summary?.preservedReferences ?? []),
          ];
          const used =
            containsBounded(text, reference.documentId) ||
            containsBounded(text, reference.id) ||
            preservedDocumentRefs.some((candidate) =>
              referenceNames.includes(candidate)
            ) ||
            (rawInput.dynamicEntries ?? []).some((entry) =>
              entry.references?.some((candidate) =>
                referenceNames.includes(candidate)
              )
            );
          if (!used) {
            addIssue(
              `document reference ${reference.id} is not used by the request`
            );
          }
        }
      }

      try {
        deps.validateModelRequest(request);
      } catch (error) {
        addIssue(`request validation failed: ${errorMessage(error)}`);
      }

      if (rawInput.profile !== undefined) {
        const estimated =
          messagesForContextSizing(request.messages).reduce(
            (total, message) =>
              total + deps.tokenEstimator.estimateMessage(message),
            0
          ) +
          request.tools.reduce(
            (total, tool) => total + deps.tokenEstimator.estimateTool(tool),
            0
          );
        if (estimated > rawInput.profile.budget.maxInputTokens) {
          addIssue(
            `estimated request tokens ${estimated} exceed the budget ${rawInput.profile.budget.maxInputTokens}`
          );
        }
      }

      return { valid: issues.length === 0, issues };
    },
  };
}
