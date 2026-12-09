import { isExecutionError } from "@ludensagent/core/execution/errors.ts";
import { createLongRunningToolHandler } from "@ludensagent/core/execution/tool-handler.ts";
import type {
  ExecutionBinding,
  ExecutionRuntime,
} from "@ludensagent/core/execution/types.ts";
import type { ResearchExecutionRecord, ResearchArtifactStore } from "@ludensagent/core/subagents/artifact-store.ts";
import {
  SUBAGENT_COMPUTE_BINDING,
  SUBAGENT_RESEARCH_CAPABILITY,
} from "@ludensagent/core/subagents/execution-port.ts";
import type { RegisteredTool, ToolCallContext } from "@ludensagent/core/tools/types.ts";

const DEFAULT_MAX_RESULT_BYTES = 12_000;
const MIN_RESULT_BYTES = 512;
const MAX_TASK_ID_CHARS = 256;

export const SUBAGENT_RESULT_TOOL_NAME = "subagent__result";
export const SUBAGENT_CANCEL_TOOL_NAME = "subagent__cancel";

const RESEARCH_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    task: { type: "string", maxLength: 20_000 },
    instructions: { type: "string", maxLength: 16_000 },
    contextExcerpt: { type: "string", maxLength: 16_000 },
    inputRefs: {
      type: "array",
      maxItems: 32,
      items: {
        type: "object",
        properties: {
          providerId: { type: "string", maxLength: 200 },
          documentId: { type: "string", maxLength: 2_000 },
          version: { type: "string", maxLength: 2_000 },
          section: { type: "string", maxLength: 2_000 },
          contentHash: { type: "string", maxLength: 2_000 },
        },
        required: ["providerId", "documentId"],
        additionalProperties: false,
      },
    },
    requestedToolNames: {
      type: "array",
      maxItems: 32,
      items: { type: "string", maxLength: 200 },
    },
  },
  required: ["task"],
  additionalProperties: false,
};

const RESULT_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    taskId: { type: "string", maxLength: MAX_TASK_ID_CHARS },
  },
  required: ["taskId"],
  additionalProperties: false,
};

const CANCEL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    taskId: { type: "string", maxLength: MAX_TASK_ID_CHARS },
  },
  required: ["taskId"],
  additionalProperties: false,
};

export interface ResearchToolOptions {
  runtime: ExecutionRuntime;
  artifacts: ResearchArtifactStore;

  /** Target upper bound in UTF-8 bytes for one result-tool response body. */
  maxResultBytes?: number;
}

function failed(
  message: string,
  code: string
): {
  status: "failed";
  content: string;
  metadata: Record<string, unknown>;
} {
  return {
    status: "failed",
    content: message,
    metadata: { errorCode: code },
  };
}

function ownRecord(
  record: ResearchExecutionRecord | null,
  context: ToolCallContext,
  binding: ExecutionBinding
): ResearchExecutionRecord | undefined {
  if (
    record === null ||
    record.origin.sessionId !== context.sessionId ||
    record.binding.portId !== binding.portId ||
    record.binding.scopeId !== binding.scopeId ||
    record.capability !== SUBAGENT_RESEARCH_CAPABILITY
  ) {
    return undefined;
  }
  return record;
}

function boundedResultContent(
  record: ResearchExecutionRecord,
  maxChars: number
): string {
  const artifact = record.artifact;
  const omitted = {
    evidence: 0,
    references: 0,
    limitations: 0,
    conclusions: 0,
    report: false,
    usage: false,
  };
  const base: Record<string, unknown> = {
    taskId: record.taskId,
    executionStatus: record.status,
    summary: record.summary,
    ...(record.resultRef === undefined
      ? {}
      : { resultRef: record.resultRef }),
    ...(record.failure === undefined ? {} : { failure: record.failure }),
    ...(artifact === undefined
      ? {}
      : {
          completeness: artifact.completeness,
          truncated: artifact.truncated,
          modelCalls: artifact.modelCalls,
          toolCalls: artifact.toolCalls,
          durationMs: artifact.durationMs,
          usage: artifact.usage,
          ...(artifact.report === undefined
            ? {}
            : { report: artifact.report }),
          evidence: artifact.evidence,
          references: artifact.references,
          ...(artifact.omitted === undefined
            ? {}
            : { omitted: artifact.omitted }),
          ...(artifact.failure === undefined
            ? {}
            : { artifactFailure: artifact.failure }),
        }),
  };
  const serialized = (): string => JSON.stringify(base);
  const finalize = (): string => {
    // Only reached after at least one unit was removed.
    base.omittedForTool = { ...omitted };
    return serialized();
  };
  // Omission counts are part of the envelope, so every fit check must include
  // them; otherwise the final body can exceed the configured bound.
  const fitsAfterOmissions = (): boolean => {
    base.omittedForTool = { ...omitted };
    return Buffer.byteLength(serialized()) <= maxChars;
  };
  if (Buffer.byteLength(serialized()) <= maxChars) {
    return serialized();
  }
  base.truncatedForTool = true;

  const evidence = base.evidence;
  if (Array.isArray(evidence) && evidence.length > 0) {
    omitted.evidence = evidence.length;
    delete base.evidence;
    if (fitsAfterOmissions()) {
      return finalize();
    }
  }
  const references = base.references;
  if (Array.isArray(references) && references.length > 0) {
    omitted.references = references.length;
    delete base.references;
    if (fitsAfterOmissions()) {
      return finalize();
    }
  }
  const report = base.report;
  if (report !== undefined && typeof report === "object") {
    const copy = { ...(report as Record<string, unknown>) };
    const limitations = copy.limitations;
    if (Array.isArray(limitations) && limitations.length > 0) {
      omitted.limitations = limitations.length;
      copy.limitations = [];
      base.report = copy;
      if (fitsAfterOmissions()) {
        return finalize();
      }
    }
    const conclusions = copy.conclusions;
    if (Array.isArray(conclusions) && conclusions.length > 0) {
      omitted.conclusions = conclusions.length;
      copy.conclusions = [];
      base.report = copy;
      if (fitsAfterOmissions()) {
        return finalize();
      }
    }
    omitted.report = true;
    delete base.report;
    if (fitsAfterOmissions()) {
      return finalize();
    }
  }
  omitted.usage = base.usage !== undefined;
  delete base.usage;
  if (fitsAfterOmissions()) {
    return finalize();
  }

  const boundedFailure = (failure: {
    code: string;
    message: string;
  }): { code: string; message: string } => ({
    code:
      failure.code.length <= 100
        ? failure.code
        : `${failure.code.slice(0, 97)}...`,
    message:
      failure.message.length <= 120
        ? failure.message
        : `${failure.message.slice(0, 117)}...`,
  });
  const minimal: Record<string, unknown> = {
    taskId: record.taskId,
    executionStatus: record.status,
    truncatedForTool: true,
    omittedForTool: { ...omitted },
    ...(record.failure === undefined
      ? {}
      : { failure: boundedFailure(record.failure) }),
    ...(record.resultRef === undefined
      ? {}
      : { resultRef: record.resultRef }),
    ...(artifact === undefined
      ? {}
      : {
          completeness: artifact.completeness,
          truncated: artifact.truncated,
          modelCalls: artifact.modelCalls,
          toolCalls: artifact.toolCalls,
          durationMs: artifact.durationMs,
          ...(artifact.failure === undefined
            ? {}
            : { artifactFailure: boundedFailure(artifact.failure) }),
          ...(artifact.omitted === undefined
            ? {}
            : { artifactOmitted: artifact.omitted }),
        }),
    summary:
      record.summary.length <= 400
        ? record.summary
        : `${record.summary.slice(0, 397)}...`,
  };
  const minimalSerialized = (): string => JSON.stringify(minimal);
  if (Buffer.byteLength(minimalSerialized()) <= maxChars) {
    return minimalSerialized();
  }
  delete minimal.summary;
  if (Buffer.byteLength(minimalSerialized()) <= maxChars) {
    return minimalSerialized();
  }
  delete minimal.resultRef;
  if (Buffer.byteLength(minimalSerialized()) <= maxChars) {
    return minimalSerialized();
  }
  // Last resort keeps failure codes and the omission envelope when they fit.
  // The identifier is preserved for result lookup, so a pathological
  // multi-byte taskId can still exceed the target bound on its own.
  const strict: Record<string, unknown> = {
    taskId: record.taskId,
    executionStatus: record.status,
    truncatedForTool: true,
    omittedForTool: { ...omitted },
    ...(record.failure === undefined
      ? {}
      : { failure: boundedFailure(record.failure).code }),
    ...(artifact?.failure === undefined
      ? {}
      : { artifactFailure: boundedFailure(artifact.failure).code }),
  };
  const strictSerialized = (): string => JSON.stringify(strict);
  if (Buffer.byteLength(strictSerialized()) <= maxChars) {
    return strictSerialized();
  }
  delete strict.failure;
  delete strict.artifactFailure;
  return strictSerialized();
}

/**
 * Main-Agent tools for bounded research delegation. They never choose a
 * research topic, select tools, or spend extra budget. Ownership checks use
 * the trusted ToolCallContext session, never model-supplied identity fields.
 */
export function createResearchTools(
  options: ResearchToolOptions
): RegisteredTool[] {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("research tool options must be an object");
  }
  const binding = SUBAGENT_COMPUTE_BINDING;
  const maxResultBytes =
    options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;
  if (
    !Number.isInteger(maxResultBytes) ||
    maxResultBytes < MIN_RESULT_BYTES
  ) {
    throw new TypeError(
      `maxResultBytes must be an integer of at least ${MIN_RESULT_BYTES}`
    );
  }

  return [
    {
      name: SUBAGENT_RESEARCH_CAPABILITY,
      description:
        "Start one bounded read-only research task in an isolated child Session. Returns a running execution id; the result arrives later as a runtime notice.",
      parameters: RESEARCH_PARAMETERS,
      category: "cognition",
      executionMode: "long_running",
      sideEffect: "external",
      availability: "available",
      version: "1",
      permissions: ["research:start"],
      externalExecutionOwner: "p6",
      handler: createLongRunningToolHandler({
        runtime: options.runtime,
        toolName: SUBAGENT_RESEARCH_CAPABILITY,
        actor: "agent",
      }),
    },
    {
      name: SUBAGENT_RESULT_TOOL_NAME,
      description:
        "Read the bounded stored status/report for one research task owned by this Session.",
      parameters: RESULT_PARAMETERS,
      category: "information",
      executionMode: "immediate",
      sideEffect: "none",
      availability: "available",
      version: "1",
      permissions: [],
      handler: async (args, context) => {
        if (
          typeof args.taskId !== "string" ||
          args.taskId.length === 0 ||
          args.taskId.length > MAX_TASK_ID_CHARS
        ) {
          return failed("taskId is required", "invalid_arguments");
        }
        let record: ResearchExecutionRecord | null;
        try {
          record = await options.artifacts.get(args.taskId);
        } catch {
          return failed(
            "Research result storage is unavailable",
            "result_unavailable"
          );
        }
        const owned = ownRecord(record, context, binding);
        if (owned === undefined) {
          return failed(
            "No research task with that id is owned by this Session",
            "execution_not_found"
          );
        }
        return {
          status: "completed",
          content: boundedResultContent(owned, maxResultBytes),
          metadata: {
            taskId: owned.taskId,
            executionStatus: owned.status,
          },
        };
      },
    },
    {
      name: SUBAGENT_CANCEL_TOOL_NAME,
      description:
        "Cancel one research computation owned by this Session. It does not cancel game actions.",
      parameters: CANCEL_PARAMETERS,
      category: "cognition",
      executionMode: "immediate",
      sideEffect: "external",
      availability: "available",
      version: "1",
      permissions: ["research:cancel"],
      handler: async (args, context) => {
        if (
          typeof args.taskId !== "string" ||
          args.taskId.length === 0 ||
          args.taskId.length > MAX_TASK_ID_CHARS
        ) {
          return failed("taskId is required", "invalid_arguments");
        }
        try {
          const result = await options.runtime.cancel(
            args.taskId,
            {
              requestId: context.toolCallId,
              reason: "agent requested research cancellation",
            },
            { sessionId: context.sessionId, actor: "agent" },
            context.signal
          );
          return {
            status: "completed",
            content: JSON.stringify(result),
            metadata: { taskId: args.taskId, cancelKind: result.kind },
          };
        } catch (error) {
          if (isExecutionError(error)) {
            return failed(error.message, error.code);
          }
          throw error;
        }
      },
    },
  ];
}
