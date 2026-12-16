import type {
  ExecutionPort,
  ExternalCancelReply,
  ExternalExecutionEvent,
  ExternalExecutionRequest,
  ExternalStartReply,
  ExternalStatusReply,
  ExecutionOperationStatusReply,
  ExecutionProgressReplay,
  ExecutionProgressReplayRequest,
  ExecutionSnapshot,
  ExecutionStatus,
} from "@ludensagent/core/execution/types.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import {
  deriveMaterialRef,
  resultRefFor,
  type AdapterOperationProgressReplay,
  type SkillExecutionLifecycleEvent,
  type SkillExecutionStatus,
} from "@ludensagent/execution";
import {
  canonicalJson,
  readSkillSequenceArguments,
  readSkillStartArguments,
} from "@ludensagent/core/skill-execution/arguments.ts";
import {
  SKILL_EXECUTE_TOOL_NAME,
  SKILL_SEQUENCE_TOOL_NAME,
  type SkillExecutionPortOptions,
} from "@ludensagent/core/skill-execution/types.ts";
import { sequenceMatchesDescription } from "@ludensagent/capabilities/resolution";

function skillStatus(value: SkillExecutionStatus): ExecutionStatus {
  switch (value) {
    case "queued":
    case "running":
    case "completed":
    case "failed":
    case "cancelled":
    case "unknown":
      return value;
  }
}

function snapshotFor(input: {
  readonly executionId: string;
  readonly status: SkillExecutionStatus;
  readonly summary: string;
  readonly updatedAt: number;
  readonly resultRefs: readonly string[];
  readonly settled?: boolean;
  readonly error?: { readonly code: string; readonly message: string };
}): ExecutionSnapshot {
  return {
    executionId: input.executionId,
    status: skillStatus(input.status),
    ...(input.settled === undefined ? {} : { settled: input.settled }),
    observedAt: input.updatedAt,
    summary: input.summary,
    resultRefs: [...input.resultRefs],
    ...(input.error === undefined
      ? {}
      : { error: { code: input.error.code, message: input.error.message } }),
  };
}

function eventFor(
  event: SkillExecutionLifecycleEvent,
): ExternalExecutionEvent {
  return {
    eventId: event.eventId,
    executionId: event.executionId,
    revision: event.revision,
    occurredAt: event.occurredAt,
    type:
      event.type === "progress"
        ? "progress"
        : event.type === "completed"
          ? "completed"
          : event.type === "failed"
            ? "failed"
            : event.type === "cancelled"
              ? "cancelled"
              : "important_event",
    summary: event.summary,
    resultRefs: [...event.resultRefs],
    ...(event.status === "unknown"
      ? {
          snapshot: snapshotFor({
            executionId: event.executionId,
            status: "unknown",
            summary: event.summary,
            updatedAt: event.occurredAt,
            resultRefs: event.resultRefs,
            ...(event.settled === undefined ? {} : { settled: event.settled }),
            ...(event.error === undefined ? {} : { error: event.error }),
          }),
        }
      : {}),
    ...(event.progress === undefined
      ? {}
      : {
          progress: {
            eventId: event.eventId,
            occurredAt: event.occurredAt,
            operationId: event.progress.operationId,
            callId: event.progress.callId,
            path: event.progress.path,
            operationSequence: event.progress.operationSequence,
            environmentRevision: event.progress.environmentRevision,
            ...(event.progress.stage === undefined
              ? {}
              : { stage: event.progress.stage }),
            ...(event.progress.fraction === undefined
              ? {}
              : { fraction: event.progress.fraction }),
            summary: event.summary,
          },
        }),
  };
}

/**
 * Maps the Core P6 external-execution Port onto the L4 runtime. P6 remains the
 * Journal/Notice authority; this port only translates start/status/cancel/
 * subscribe and verifies that the P6 request matches the persisted material.
 */
export function createSkillExecutionPort(
  options: SkillExecutionPortOptions,
): ExecutionPort {
  const clock = options.clock ?? (() => Date.now());

  const start = async (
    request: ExternalExecutionRequest,
    signal?: AbortSignal,
  ): Promise<ExternalStartReply> => {
    const sequence = request.capability === SKILL_SEQUENCE_TOOL_NAME;
    if (
      request.capability !== SKILL_EXECUTE_TOOL_NAME &&
      !sequence
    ) {
      return {
        kind: "rejected",
        code: "binding_mismatch",
        reason: `unexpected capability ${request.capability}`,
      };
    }
    let argumentsValue;
    let sequenceValue;
    try {
      if (sequence) {
        sequenceValue = readSkillSequenceArguments(request.arguments);
      } else {
        argumentsValue = readSkillStartArguments(request.arguments);
      }
    } catch (error) {
      return {
        kind: "rejected",
        code: "binding_mismatch",
        reason: errorMessage(error),
      };
    }
    const materialRef = deriveMaterialRef({
      sessionId: request.sessionId,
      idempotencyKey: request.idempotencyKey,
    });
    const material = await options.materialStore.get(materialRef);
    if (material === null) {
      return {
        kind: "rejected",
        code: "material_missing",
        reason: "the execution material is missing",
      };
    }
    const matches =
      sequence && sequenceValue !== undefined
        ? sequenceMatchesDescription(
            sequenceValue.steps.map((step) => ({
              callId: step.callId,
              ref: step.skill,
              inputs: step.inputs,
              ...(step.condition === undefined
                ? {}
                : { condition: step.condition }),
            })),
            material.description
          )
        : argumentsValue !== undefined &&
          canonicalJson(argumentsValue.skill) ===
            canonicalJson(material.description.root) &&
          canonicalJson(argumentsValue.inputs) ===
            canonicalJson(material.description.inputs);
    if (!matches) {
      return {
        kind: "rejected",
        code: "binding_mismatch",
        reason: "the start request does not match the persisted material",
      };
    }

    const outcome = await options.runtime.start(
      {
        executionId: request.executionId,
        materialRef,
        adapter: options.adapter,
        grantAuthority: options.grantAuthority,
        ...(options.effectLimits === undefined
          ? {}
          : { effectLimits: options.effectLimits }),
      },
      signal,
    );
    if (outcome.kind === "rejected") {
      return {
        kind: "rejected",
        code: outcome.code,
        reason: outcome.reason,
      };
    }
    return {
      kind: "accepted",
      snapshot: snapshotFor({
        executionId: request.executionId,
        status: outcome.status,
        summary: outcome.summary,
        updatedAt: clock(),
        resultRefs: [resultRefFor(materialRef)],
        ...(outcome.settled === undefined ? {} : { settled: outcome.settled }),
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
      }),
    };
  };

  const getStatus = async (
    executionId: string,
  ): Promise<ExternalStatusReply> => {
    const status = await options.runtime.getStatus(executionId);
    if (status === null) {
      // A known execution record with no L4 material is an unconfirmed
      // outcome, not a transient query failure. Surface it as an unsettled
      // unknown snapshot so P6 records control-plane uncertainty rather than
      // reusing "running".
      return {
        kind: "known",
        snapshot: snapshotFor({
          executionId,
          status: "unknown",
          summary: "execution material is unavailable in L4",
          updatedAt: clock(),
          resultRefs: [],
        }),
      };
    }
    return {
      kind: "known",
      snapshot: snapshotFor({
        executionId,
        status: status.status,
        summary: status.summary,
        updatedAt: status.updatedAt,
        resultRefs: status.resultRefs,
        ...(status.settled === undefined ? {} : { settled: status.settled }),
        ...(status.error === undefined ? {} : { error: status.error }),
      }),
    };
  };

  const cancel = async (
    executionId: string,
    request: { requestId: string; reason: string },
  ): Promise<ExternalCancelReply> => {
    const outcome = await options.runtime.cancel(executionId, request);
    switch (outcome.kind) {
      case "requested":
        return { kind: "requested" };
      case "terminal": {
        const status = await options.runtime.getStatus(executionId);
        if (status === null) {
          return {
            kind: "unsupported",
            reason: "terminal status is unavailable",
          };
        }
        return {
          kind: "terminal",
          snapshot: snapshotFor({
            executionId,
            status: status.status,
            summary: status.summary,
            updatedAt: status.updatedAt,
            resultRefs: status.resultRefs,
            ...(status.error === undefined
              ? {}
              : { error: status.error }),
          }),
        };
      }
      case "unsupported":
      case "unconfirmed":
      case "not_found":
        return {
          kind: "unsupported",
          reason:
            outcome.kind === "not_found"
              ? "execution is not known to L4"
              : outcome.reason,
        };
    }
  };

  return {
    binding: options.adapter.binding,
    start,
    getStatus,
    cancel,
    subscribe(listener) {
      return options.runtime.subscribe((event) =>
        listener(eventFor(event)),
      );
    },
    ...(options.adapter.readOperationProgress === undefined
      ? {}
      : {
          readOperationProgress: async (
            request: ExecutionProgressReplayRequest,
            signal?: AbortSignal,
          ): Promise<ExecutionProgressReplay> => {
            const replay: AdapterOperationProgressReplay =
              await options.adapter.readOperationProgress!(request, signal);
            // Compile-time guard against the two contracts drifting apart.
            return replay;
          },
        }),
    ...(options.adapter.getOperationStatus === undefined
      ? {}
      : {
          getOperationStatus: async (
            operationId: string,
            signal?: AbortSignal,
          ): Promise<ExecutionOperationStatusReply> => {
            const lookup = await options.adapter.getOperationStatus!(
              operationId,
              signal,
            );
            if (lookup.status !== "known" || lookup.result === undefined) {
              return {
                kind: "unknown",
                reason: lookup.reason ?? "operation status is unknown",
              };
            }
            if (lookup.result.operationId !== operationId) {
              return {
                kind: "unknown",
                reason: "operation status belongs to another operation",
              };
            }
            switch (lookup.result.status) {
              case "completed":
              case "failed":
              case "cancelled":
                return {
                  kind: "terminal",
                  status: lookup.result.status,
                  summary: lookup.result.summary,
                  observedAt: lookup.result.observedAt,
                };
              case "rejected":
                return {
                  kind: "terminal",
                  status: "failed",
                  summary: lookup.result.summary,
                  observedAt: lookup.result.observedAt,
                };
              case "unknown":
                return {
                  kind: "unknown",
                  reason: lookup.result.summary,
                };
            }
          },
        }),
  };
}
