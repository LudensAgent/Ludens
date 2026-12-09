import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import { isCancelled } from "@ludensagent/core/context/abort.ts";
import { ContextError } from "@ludensagent/core/context/errors.ts";
import { truncateTextToTokens } from "@ludensagent/core/context/truncate.ts";
import type {
  ContextSummaryDraft,
  ContextSummaryGenerator,
  ContextSummaryInput,
  TokenEstimator,
} from "@ludensagent/core/context/types.ts";

const MAX_EVIDENCE_TOKENS_PER_MESSAGE = 80;

function executionLines(input: ContextSummaryInput): string[] {
  const lines: string[] = [];
  for (const execution of input.activeExecutions) {
    const parts = [
      `- External execution ${execution.externalExecutionId}: ${execution.status}.`,
    ];
    if (execution.capability !== undefined) {
      parts.push(`Capability: ${execution.capability}.`);
    }
    if (
      execution.status === "running" ||
      execution.status === "unknown"
    ) {
      parts.push("Outcome: unknown (not observed).");
    }
    lines.push(parts.join(" "));
  }
  return lines;
}

function messageEvidence(
  message: MindMessage,
  estimator: TokenEstimator
): string {
  const truncated = truncateTextToTokens(
    message.content ?? "",
    MAX_EVIDENCE_TOKENS_PER_MESSAGE,
    estimator
  );
  const body =
    truncated === null
      ? "[content omitted]"
      : truncated.content.length === 0
        ? "[no content]"
        : truncated.content;
  const lines = [`- [${message.id}] ${message.role}: ${body}`];
  if (message.toolCallId !== undefined) {
    lines.push(`  Tool call: ${message.toolCallId}`);
  }
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    lines.push(
      `  Tool calls: ${message.toolCalls
        .map((call) => `${call.id} (${call.name})`)
        .join(", ")}`
    );
  }
  const status = message.metadata?.toolResultStatus;
  if (status !== undefined) {
    lines.push(`  Result status: ${status}`);
  }
  const executionId = message.metadata?.externalExecutionId;
  if (executionId !== undefined) {
    lines.push(`  External execution: ${executionId}`);
  }
  const metadata = message.metadata as Record<string, unknown> | undefined;
  const errorCode = metadata?.errorCode;
  if (typeof errorCode === "string") {
    lines.push(`  Error code: ${errorCode}`);
  }
  return lines.join("\n");
}

function computeReferences(input: ContextSummaryInput): string[] {
  const references = new Set<string>(input.preservedReferences);
  const goal = input.focus.goal;
  if (goal !== undefined) {
    references.add(`goal:${goal.id}`);
    (goal.constraints ?? []).forEach((_, index) => {
      references.add(`constraint:${goal.id}:${index}`);
    });
  }
  for (const execution of input.activeExecutions) {
    references.add(`execution:${execution.externalExecutionId}`);
  }
  for (const decision of input.focus.importantDecisions ?? []) {
    references.add(`decision:${decision.id}`);
    for (const reference of decision.references ?? []) {
      references.add(reference);
    }
  }
  for (const reference of input.documentRefs) {
    references.add(`document:${reference.id}`);
  }
  return [...references].sort();
}

/**
 * Builds a deterministic, source-grounded summary. It quotes removed evidence,
 * marks unknown outcomes, and never infers or calls a model.
 */
export function createDeterministicSummaryGenerator(
  estimator: TokenEstimator
): ContextSummaryGenerator {
  return {
    async generate(
      input: ContextSummaryInput,
      signal?: AbortSignal
    ): Promise<ContextSummaryDraft> {
      if (isCancelled(signal)) {
        throw new ContextError("cancelled", "summary generation was cancelled");
      }

      const facts: string[] = [
        "Context summary (deterministic; facts only, no inference)",
      ];

      if (input.focus.goal !== undefined) {
        const goal = input.focus.goal;
        facts.push(`Goal: ${goal.description}`);
        if (goal.status !== undefined) {
          facts.push(`Goal status: ${goal.status}`);
        }
        if ((goal.constraints ?? []).length > 0) {
          facts.push(
            [
              "Constraints:",
              ...(goal.constraints ?? []).map(
                (constraint) => `- ${constraint}`
              ),
            ].join("\n")
          );
        }
      }

      if (input.focus.stateSummary !== undefined) {
        facts.push(`Current state: ${input.focus.stateSummary}`);
      }

      if (
        input.focus.activeTaskIds !== undefined &&
        input.focus.activeTaskIds.length > 0
      ) {
        facts.push(
          `Active tasks: ${input.focus.activeTaskIds.join(", ")}`
        );
      }

      const executions = executionLines(input);
      if (executions.length > 0) {
        facts.push(["External executions:", ...executions].join("\n"));
      }

      if ((input.focus.importantDecisions ?? []).length > 0) {
        facts.push(
          [
            "Decisions:",
            ...(input.focus.importantDecisions ?? []).map((decision) => {
              const refs =
                decision.references === undefined ||
                decision.references.length === 0
                  ? ""
                  : ` [${decision.references.join(", ")}]`;
              return `- ${decision.summary} (decision:${decision.id})${refs}`;
            }),
          ].join("\n")
        );
      }

      const evidenceParts: string[] = [];
      for (const previous of input.previousSummaries) {
        const previousContent =
          truncateTextToTokens(
            previous.content,
            MAX_EVIDENCE_TOKENS_PER_MESSAGE,
            estimator
          )?.content ?? "";
        evidenceParts.push(
          [
            `Previous summary ${previous.messageId} covering ${previous.covers.fromSequence}-${previous.covers.toSequence}:`,
            previousContent,
          ].join("\n")
        );
      }

      const unresolved: string[] = [];
      for (const execution of input.activeExecutions) {
        if (
          execution.status === "running" ||
          execution.status === "unknown"
        ) {
          unresolved.push(
            `- External execution ${execution.externalExecutionId}: ${execution.status}; outcome not observed.`
          );
        }
      }
      for (const message of input.removedMessages) {
        const status = message.metadata?.toolResultStatus;
        if (
          message.role === "tool" &&
          (status === "running" || status === "unknown")
        ) {
          unresolved.push(
            `- Tool result ${message.id}: ${status}; outcome unknown.`
          );
        }
      }
      if (unresolved.length > 0) {
        facts.push(["Unresolved / unknown:", ...unresolved].join("\n"));
      }

      const references = computeReferences(input);
      const factsText = facts.join("\n\n");
      const referencesText = [
        "References:",
        ...references.map((reference) => `- ${reference}`),
      ].join("\n");
      const mandatoryText = `${factsText}\n\n${referencesText}`;
      const mandatoryTokens = estimator.estimateText(mandatoryText);
      if (mandatoryTokens > input.targetTokens) {
        throw new ContextError(
          "summary_failed",
          "mandatory summary facts exceed the target budget",
          { details: { reason: "mandatory_too_large" } }
        );
      }

      if (input.removedMessages.length > 0) {
        evidenceParts.push(
          [
            "Removed transcript evidence (quoted facts):",
            ...input.removedMessages.map((message) =>
              messageEvidence(message, estimator)
            ),
          ].join("\n\n")
        );
      }

      let content = mandatoryText;
      if (evidenceParts.length > 0) {
        const evidence = evidenceParts.join("\n\n");
        // Reserve room for the separators that splice the optional evidence
        // between the mandatory facts and references.
        const remaining = input.targetTokens - mandatoryTokens - 2;
        const truncated = truncateTextToTokens(
          evidence,
          remaining,
          estimator
        );
        if (truncated !== null) {
          content = `${factsText}\n\n${truncated.content}\n\n${referencesText}`;
        }
      }
      // Mandatory facts always win over optional evidence.
      if (estimator.estimateText(content) > input.targetTokens) {
        content = mandatoryText;
      }

      if (isCancelled(signal)) {
        throw new ContextError("cancelled", "summary generation was cancelled");
      }
      return { content, preservedReferences: references };
    },
  };
}
