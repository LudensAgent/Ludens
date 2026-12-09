import { createHash, randomUUID } from "node:crypto";

import {
  isExecutionTerminalStatus,
  type ExecutionBinding,
  type ExecutionPort,
  type ExecutionSnapshot,
  type ExecutionStatus,
  type ExecutionTerminalStatus,
  type ExternalCancelReply,
  type ExternalExecutionEvent,
  type ExternalExecutionRequest,
  type ExternalStartReply,
  type ExternalStatusReply,
} from "@ludensagent/core/execution/types.ts";
import {
  isNonEmptyString,
  isPlainObject,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import { validateReasoningProfile } from "@ludensagent/core/reasoning/profiles.ts";
import type { ReasoningProfile } from "@ludensagent/core/reasoning/types.ts";
import {
  readResearchTaskInput,
  validateResearchBudget,
  validateResearchGrant,
} from "@ludensagent/core/subagents/delegation.ts";
import type {
  ResearchArtifact,
  ResearchArtifactStore,
  ResearchExecutionRecord,
} from "@ludensagent/core/subagents/artifact-store.ts";
import {
  SubagentError,
  type DelegatedResearchResources,
  type IsolatedResearchRunner,
  type ResearchBudget,
  type ResearchGrant,
  type ResearchRunOutcome,
} from "@ludensagent/core/subagents/types.ts";

export const SUBAGENT_COMPUTE_BINDING: ExecutionBinding = Object.freeze({
  portId: "subagent_research",
  scopeId: "compute",
});

export const SUBAGENT_RESEARCH_CAPABILITY = "subagent__research";

const MAX_SUMMARY_CHARS = 500;

export interface ResearchWorkSpec {
  profile: ReasoningProfile;
  budget: ResearchBudget;
  grant: ResearchGrant;
  resources: DelegatedResearchResources;
  /** Optional link to the shared delegation-ledger reservation. */
  budgetReservationId?: string;
}

export interface SubagentExecutionPortOptions {
  runner: IsolatedResearchRunner;
  artifacts: ResearchArtifactStore;

  /** Trusted composition: builds profile/budget/grant/resources for a start. */
  resolveWork: (
    request: ExternalExecutionRequest
  ) => ResearchWorkSpec | Promise<ResearchWorkSpec>;

  capability?: string;
  binding?: ExecutionBinding;
  clock?: () => number;
  generateId?: (prefix: string) => string;
  generateEpoch?: () => string;
  onError?: (error: unknown) => void;
}

export interface SubagentExecutionPort extends ExecutionPort {
  readonly epoch: string;

  /**
   * Composition-confirmed worker loss. Running records from another epoch
   * stay unknown until this is called.
   */
  declareWorkerLost(
    executionId: string,
    epoch: string
  ): Promise<ExecutionSnapshot | null>;
}

interface ActiveWorker {
  controller: AbortController;
  epoch: string;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function boundedSummary(value: string): string {
  return value.length <= MAX_SUMMARY_CHARS
    ? value
    : `${value.slice(0, MAX_SUMMARY_CHARS - 3)}...`;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function rejected(code: string, reason: string): ExternalStartReply {
  return { kind: "rejected", code, reason };
}

function snapshotOf(record: ResearchExecutionRecord): ExecutionSnapshot {
  return {
    executionId: record.taskId,
    status: record.status,
    revision: record.revision,
    observedAt: record.updatedAt,
    summary: record.summary,
    ...(record.resultRef === undefined
      ? {}
      : { resultRefs: [record.resultRef] }),
    ...(record.failure === undefined ? {} : { error: record.failure }),
  };
}

/** Emitted records are always terminal; progress is never fabricated here. */
function eventType(
  status: ExecutionTerminalStatus
): ExternalExecutionEvent["type"] {
  if (status === "completed") {
    return "completed";
  }
  return status === "cancelled" ? "cancelled" : "failed";
}

/**
 * P6 ExecutionPort for isolated research. Acceptance and the minimal task
 * manifest are persisted before a worker starts; the worker runs outside the
 * main decision Run. The Port never chooses research content or a strategy.
 */
export function createSubagentExecutionPort(
  options: SubagentExecutionPortOptions
): SubagentExecutionPort {
  if (!isRecord(options)) {
    throw new TypeError("subagent execution port options must be an object");
  }
  if (
    !isRecord(options.runner as unknown) ||
    typeof options.runner.run !== "function"
  ) {
    throw new TypeError("runner must provide run");
  }
  if (
    !isRecord(options.artifacts as unknown) ||
    typeof options.artifacts.get !== "function" ||
    typeof options.artifacts.put !== "function"
  ) {
    throw new TypeError("artifacts must provide get and put");
  }
  if (typeof options.resolveWork !== "function") {
    throw new TypeError("resolveWork must be a function");
  }
  const binding = Object.freeze({
    ...(options.binding ?? SUBAGENT_COMPUTE_BINDING),
  });
  if (
    !isNonEmptyString(binding.portId) ||
    !isNonEmptyString(binding.scopeId)
  ) {
    throw new TypeError("binding must contain non-empty ids");
  }
  const capability =
    options.capability ?? SUBAGENT_RESEARCH_CAPABILITY;
  if (!isNonEmptyString(capability)) {
    throw new TypeError("capability must be a non-empty string");
  }
  const clock = options.clock ?? (() => Date.now());
  const generateId =
    options.generateId ?? ((prefix: string) => `${prefix}_${randomUUID()}`);
  const generateEpoch =
    options.generateEpoch ?? (() => `epoch_${randomUUID()}`);
  for (const [name, fn] of [
    ["clock", clock],
    ["generateId", generateId],
    ["generateEpoch", generateEpoch],
  ] as const) {
    if (typeof fn !== "function") {
      throw new TypeError(`${name} must be a function`);
    }
  }
  if (options.onError !== undefined && typeof options.onError !== "function") {
    throw new TypeError("onError must be a function");
  }
  const epoch = generateEpoch();
  if (!isNonEmptyString(epoch)) {
    throw new TypeError("generated epoch must be a non-empty string");
  }

  const active = new Map<string, ActiveWorker>();
  const volatileTerminals = new Map<string, ResearchExecutionRecord>();
  const listeners = new Set<
    (event: ExternalExecutionEvent) => void
  >();
  const taskLocks = new Map<string, Promise<unknown>>();

  const withTaskLock = <T>(
    taskId: string,
    fn: () => Promise<T>
  ): Promise<T> => {
    const prior = taskLocks.get(taskId) ?? Promise.resolve();
    const run = prior.then(() => fn());
    const settled = (async () => {
      try {
        await run;
      } catch {
        // The failure stays on `run`; the lock chain always resolves.
      }
    })();
    taskLocks.set(taskId, settled);
    void settled.then(() => {
      if (taskLocks.get(taskId) === settled) {
        taskLocks.delete(taskId);
      }
    });
    return run;
  };

  const reportError = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // Diagnostic sinks never recurse or change execution state.
    }
  };

  const emit = (record: ResearchExecutionRecord): void => {
    const snapshot = snapshotOf(record);
    const event: ExternalExecutionEvent = {
      eventId: generateId("evt"),
      executionId: record.taskId,
      revision: record.revision,
      occurredAt: record.updatedAt,
      type: eventType(record.status as ExecutionTerminalStatus),
      summary: record.summary,
      snapshot,
      ...(record.resultRef === undefined
        ? {}
        : { resultRefs: [record.resultRef] }),
    };
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (error) {
        reportError(error);
      }
    }
  };

  const releaseResources = async (
    resources: DelegatedResearchResources
  ): Promise<void> => {
    try {
      await resources.release();
    } catch (error) {
      reportError(error);
    }
  };

  const terminalRecord = (
    current: ResearchExecutionRecord,
    status: ExecutionStatus,
    summary: string,
    input: {
      failure?: { code: string; message: string };
      artifact?: ResearchArtifact;
      resultRef?: string;
      usage?: ResearchExecutionRecord["usage"];
      diagnostics?: readonly string[];
    }
  ): ResearchExecutionRecord => ({
    ...current,
    revision: current.revision + 1,
    updatedAt: clock(),
    status,
    summary: boundedSummary(summary),
    ...(input.failure === undefined ? {} : { failure: input.failure }),
    ...(input.artifact === undefined ? {} : { artifact: input.artifact }),
    ...(input.resultRef === undefined ? {} : { resultRef: input.resultRef }),
    ...(input.usage === undefined ? {} : { usage: input.usage }),
    ...(input.diagnostics === undefined
      ? {}
      : { diagnostics: input.diagnostics }),
  });

  const finish = async (
    taskId: string,
    workerEpoch: string,
    outcome: ResearchRunOutcome
  ): Promise<void> => {
    await withTaskLock(taskId, async () => {
      let current: ResearchExecutionRecord | null;
      try {
        current = await options.artifacts.get(taskId);
      } catch (error) {
        reportError(error);
        active.delete(taskId);
        return;
      }
      if (
        current === null ||
        isExecutionTerminalStatus(current.status) ||
        current.workerEpoch !== workerEpoch
      ) {
        return;
      }
      const cancelledLate =
        current.cancelRequestedAt !== undefined &&
        outcome.status === "completed";
      let status: ExecutionStatus;
      let failure: { code: string; message: string } | undefined;
      if (outcome.status === "completed" && !cancelledLate) {
        status = "completed";
      } else if (outcome.status === "cancelled" || cancelledLate) {
        status = "cancelled";
      } else {
        status = "failed";
        failure =
          outcome.failure ?? {
            code: outcome.status,
            message: `research ${outcome.status}`,
          };
      }
      const artifactStatus =
        status === "cancelled" ? "cancelled" : outcome.status;
      const artifactBase = {
        taskId: current.taskId,
        revision: current.revision + 1,
        savedAt: clock(),
        status: artifactStatus,
        ...(status === "cancelled" || outcome.report === undefined
          ? {}
          : { report: outcome.report }),
        evidence: outcome.evidence,
        references: outcome.references,
        completeness: outcome.completeness,
        truncated: outcome.truncated,
        ...(outcome.omitted === undefined ? {} : { omitted: outcome.omitted }),
        modelCalls: outcome.modelCalls,
        toolCalls: outcome.toolCalls,
        durationMs: outcome.durationMs,
        usage: outcome.usage,
        ...(outcome.failure === undefined
          ? {}
          : { failure: outcome.failure }),
      };
      const artifact: ResearchArtifact = {
        ...artifactBase,
        contentHash: digest(artifactBase),
      };
      const resultRef =
        status === "completed"
          ? `research:${taskId}:${artifact.revision}`
          : undefined;
      const terminal = terminalRecord(
        current,
        status,
        status === "completed"
          ? "Research completed with a stored report."
          : status === "cancelled"
            ? "Research was cancelled."
            : `Research failed (${failure?.code ?? "failed"}).`,
        {
          ...(failure === undefined ? {} : { failure }),
          artifact,
          ...(resultRef === undefined ? {} : { resultRef }),
          usage: outcome.usage,
          ...(outcome.diagnostics === undefined
            ? {}
            : { diagnostics: outcome.diagnostics }),
        }
      );
      try {
        await options.artifacts.put(terminal);
      } catch (error) {
        reportError(error);
        const failed = terminalRecord(
          current,
          "failed",
          "Research result could not be stored.",
          {
            failure: {
              code: "result_store_failed",
              message: "research result artifact could not be saved",
            },
            usage: outcome.usage,
            ...(outcome.diagnostics === undefined
              ? {}
              : { diagnostics: outcome.diagnostics }),
          }
        );
        try {
          await options.artifacts.put(failed);
        } catch (storeError) {
          reportError(storeError);
          volatileTerminals.set(taskId, failed);
        }
        active.delete(taskId);
        emit(failed);
        return;
      }
      active.delete(taskId);
      emit(terminal);
    });
  };

  return {
    binding,
    epoch,

    async start(request, signal): Promise<ExternalStartReply> {
      if (!isRecord(request as unknown)) {
        return rejected("invalid_request", "request must be an object");
      }
      if (isAborted(signal)) {
        return rejected("cancelled", "start was cancelled");
      }
      if (
        !isNonEmptyString(request.executionId) ||
        !isNonEmptyString(request.requestFingerprint) ||
        !isRecord(request.binding as unknown) ||
        !isNonEmptyString(request.binding.portId) ||
        !isNonEmptyString(request.binding.scopeId) ||
        !isNonEmptyString(request.sessionId) ||
        !isNonEmptyString(request.turnId) ||
        !isNonEmptyString(request.runId) ||
        !isNonEmptyString(request.toolCallId) ||
        !isPlainObject(request.arguments)
      ) {
        return rejected("invalid_request", "request facts are invalid");
      }
      if (request.capability !== capability) {
        return rejected(
          "invalid_capability",
          `unsupported research capability ${request.capability}`
        );
      }
      if (
        request.binding.portId !== binding.portId ||
        request.binding.scopeId !== binding.scopeId
      ) {
        return rejected(
          "binding_mismatch",
          "request belongs to another compute binding"
        );
      }
      let existing: ResearchExecutionRecord | null;
      try {
        existing = await options.artifacts.get(request.executionId);
      } catch (error) {
        reportError(error);
        return rejected(
          "result_store_failed",
          "research acceptance could not be read"
        );
      }
      if (existing !== null) {
        if (
          existing.binding.portId !== binding.portId ||
          existing.binding.scopeId !== binding.scopeId
        ) {
          return rejected(
            "binding_mismatch",
            "execution id belongs to another compute binding"
          );
        }
        if (existing.capability !== capability) {
          return rejected(
            "invalid_capability",
            "execution id was admitted with another capability"
          );
        }
        if (existing.fingerprint !== request.requestFingerprint) {
          return rejected(
            "fingerprint_mismatch",
            "execution id was admitted with another request fingerprint"
          );
        }
        return {
          kind: "accepted",
          snapshot: snapshotOf(existing),
        };
      }
      const task = readResearchTaskInput(request.arguments);
      if (task === undefined) {
        return rejected("invalid_task", "research task input is invalid");
      }

      let spec: ResearchWorkSpec;
      try {
        spec = await options.resolveWork(request);
      } catch (error) {
        return rejected(
          error instanceof SubagentError
            ? error.code
            : "invalid_task",
          error instanceof Error ? error.message : "work resolution failed"
        );
      }
      let profile: ReasoningProfile;
      let budget: ResearchBudget;
      let grant: ResearchGrant;
      try {
        profile = validateReasoningProfile(spec.profile);
        budget = validateResearchBudget(spec.budget);
        grant = validateResearchGrant(spec.grant);
      } catch (error) {
        await releaseResources(spec.resources);
        return rejected(
          "invalid_profile",
          error instanceof Error ? error.message : "work spec is invalid"
        );
      }
      if (
        !isRecord(spec.resources as unknown) ||
        !isNonEmptyString(spec.resources.childSessionId) ||
        !isNonEmptyString(spec.resources.delegationId) ||
        typeof spec.resources.generation !== "number"
      ) {
        await releaseResources(spec.resources);
        return rejected(
          "invalid_task",
          "delegated research resources are invalid"
        );
      }
      if (grant.delegationId !== spec.resources.delegationId) {
        await releaseResources(spec.resources);
        return rejected(
          "invalid_grant",
          "grant does not match the delegated resources"
        );
      }

      const specDigest = digest({
        task,
        fingerprint: request.requestFingerprint,
        capability,
        generation: spec.resources.generation,
        delegationId: grant.delegationId,
        authorizationVersion: grant.authorizationVersion,
        provider: profile.provider,
        model: profile.model,
        budget,
      });
      const now = clock();
      const record: ResearchExecutionRecord = {
        taskId: request.executionId,
        fingerprint: request.requestFingerprint,
        origin: {
          sessionId: request.sessionId,
          turnId: request.turnId,
          runId: request.runId,
          toolCallId: request.toolCallId,
        },
        binding,
        capability,
        acceptedAt: now,
        updatedAt: now,
        revision: 1,
        status: "running",
        workerEpoch: epoch,
        specDigest,
        generation: spec.resources.generation,
        grantDelegationId: grant.delegationId,
        grantAuthorizationVersion: grant.authorizationVersion,
        profileProvider: profile.provider,
        profileModel: profile.model,
        profileMode: profile.mode,
        ...(spec.budgetReservationId === undefined
          ? {}
          : { budgetReservationId: spec.budgetReservationId }),
        summary: "Research accepted.",
      };
      if (isAborted(signal)) {
        await releaseResources(spec.resources);
        return rejected("cancelled", "start was cancelled");
      }
      const admission = await withTaskLock(
        request.executionId,
        async (): Promise<
          | { kind: "new" }
          | { kind: "existing"; record: ResearchExecutionRecord }
          | { kind: "error"; error: unknown }
        > => {
          try {
            const again = await options.artifacts.get(
              request.executionId
            );
            if (again !== null) {
              return { kind: "existing", record: again };
            }
            await options.artifacts.put(record);
            return { kind: "new" };
          } catch (error) {
            return { kind: "error", error };
          }
        }
      );
      if (admission.kind === "error") {
        reportError(admission.error);
        await releaseResources(spec.resources);
        return rejected(
          "result_store_failed",
          "research acceptance could not be stored"
        );
      }
      if (admission.kind === "existing") {
        await releaseResources(spec.resources);
        if (
          admission.record.binding.portId !== binding.portId ||
          admission.record.binding.scopeId !== binding.scopeId
        ) {
          return rejected(
            "binding_mismatch",
            "execution id belongs to another compute binding"
          );
        }
        if (admission.record.capability !== capability) {
          return rejected(
            "invalid_capability",
            "execution id was admitted with another capability"
          );
        }
        if (
          admission.record.fingerprint !== request.requestFingerprint
        ) {
          return rejected(
            "fingerprint_mismatch",
            "execution id was admitted with another request fingerprint"
          );
        }
        return {
          kind: "accepted",
          snapshot: snapshotOf(admission.record),
        };
      }

      const controller = new AbortController();
      active.set(record.taskId, { controller, epoch });
      const runConfig = {
        taskId: record.taskId,
        parent: {
          sessionId: request.sessionId,
          turnId: request.turnId,
          runId: request.runId,
          toolCallId: request.toolCallId,
        },
        profile,
        budget,
        grant,
        generation: spec.resources.generation,
      } as const;
      const handleOutcome = async (
        outcome: ResearchRunOutcome | undefined,
        error: unknown
      ): Promise<void> => {
        try {
          if (outcome !== undefined) {
            await finish(record.taskId, epoch, outcome);
            return;
          }
          reportError(error);
          await releaseResources(spec.resources);
          await finish(record.taskId, epoch, {
            taskId: record.taskId,
            status: "failed",
            evidence: [],
            references: [],
            completeness: "partial",
            truncated: false,
            modelCalls: 0,
            toolCalls: 0,
            durationMs: 0,
            usage: {
              usageReportedCalls: 0,
              usageMissingCalls: 0,
              unsettledCalls: 0,
            },
            failure: {
              code: "worker_error",
              message:
                error instanceof Error
                  ? error.message
                  : "research worker failed",
            },
          });
        } catch (handlingError) {
          reportError(handlingError);
        }
      };
      void Promise.resolve()
        .then(() =>
          options.runner.run({
            task,
            config: runConfig,
            resources: spec.resources,
            signal: controller.signal,
          })
        )
        .then((outcome) => handleOutcome(outcome, undefined))
        .catch((error) => handleOutcome(undefined, error));

      return {
        kind: "accepted",
        snapshot: snapshotOf(record),
      };
    },

    async getStatus(executionId): Promise<ExternalStatusReply> {
      let record: ResearchExecutionRecord | null;
      try {
        record = await options.artifacts.get(executionId);
      } catch (error) {
        reportError(error);
        const volatile = volatileTerminals.get(executionId);
        if (volatile !== undefined) {
          return { kind: "known", snapshot: snapshotOf(volatile) };
        }
        return {
          kind: "unknown",
          reason: "research artifact store is unavailable",
        };
      }
      const volatile = volatileTerminals.get(executionId);
      if (volatile !== undefined) {
        return { kind: "known", snapshot: snapshotOf(volatile) };
      }
      if (
        record === null ||
        record.binding.portId !== binding.portId ||
        record.binding.scopeId !== binding.scopeId
      ) {
        return {
          kind: "unknown",
          reason: "research execution was not found in this compute binding",
        };
      }
      if (isExecutionTerminalStatus(record.status)) {
        return { kind: "known", snapshot: snapshotOf(record) };
      }
      const worker = active.get(executionId);
      if (worker !== undefined && worker.epoch === record.workerEpoch) {
        return { kind: "known", snapshot: snapshotOf(record) };
      }
      return {
        kind: "unknown",
        reason:
          "research worker liveness is not confirmed; do not assume completion or failure",
      };
    },

    async cancel(
      executionId,
      request
    ): Promise<ExternalCancelReply> {
      return withTaskLock(executionId, async () => {
        let record: ResearchExecutionRecord | null;
        try {
          record = await options.artifacts.get(executionId);
        } catch (error) {
          reportError(error);
          return {
            kind: "unsupported",
            reason: "research artifact store is unavailable",
          };
        }
        if (
          record === null ||
          record.binding.portId !== binding.portId ||
          record.binding.scopeId !== binding.scopeId
        ) {
          return {
            kind: "unsupported",
            reason:
              "research execution was not found in this compute binding",
          };
        }
        if (isExecutionTerminalStatus(record.status)) {
          return { kind: "terminal", snapshot: snapshotOf(record) };
        }
        const worker = active.get(executionId);
        if (worker === undefined || worker.epoch !== record.workerEpoch) {
          return {
            kind: "unsupported",
            reason:
              "research worker liveness is not confirmed, so cancellation cannot be delivered",
          };
        }
        const updated: ResearchExecutionRecord = {
          ...record,
          revision: record.revision + 1,
          updatedAt: clock(),
          summary: boundedSummary(
            `Cancellation requested: ${request.reason}`
          ),
          cancelRequestedAt: clock(),
        };
        try {
          await options.artifacts.put(updated);
        } catch (error) {
          reportError(error);
          return {
            kind: "unsupported",
            reason: "cancellation intent could not be persisted",
          };
        }
        worker.controller.abort(new Error("research cancelled"));
        return { kind: "requested" };
      });
    },

    subscribe(listener) {
      if (typeof listener !== "function") {
        throw new TypeError("listener must be a function");
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async declareWorkerLost(
      executionId,
      workerEpoch
    ): Promise<ExecutionSnapshot | null> {
      return withTaskLock(executionId, async () => {
        let record: ResearchExecutionRecord | null;
        try {
          record = await options.artifacts.get(executionId);
        } catch (error) {
          reportError(error);
          const volatile = volatileTerminals.get(executionId);
          return volatile === undefined ? null : snapshotOf(volatile);
        }
        const volatile = volatileTerminals.get(executionId);
        if (volatile !== undefined) {
          return snapshotOf(volatile);
        }
        if (
          record === null ||
          record.binding.portId !== binding.portId ||
          record.binding.scopeId !== binding.scopeId ||
          record.workerEpoch !== workerEpoch
        ) {
          return null;
        }
        if (isExecutionTerminalStatus(record.status)) {
          return snapshotOf(record);
        }
        if (active.has(executionId)) {
          return null;
        }
        const failed = terminalRecord(
          record,
          "failed",
          "Research worker was confirmed lost.",
          {
            failure: {
              code: "worker_lost",
              message:
                "the previous research worker is confirmed stopped; the task was not rerun",
            },
            ...(record.usage === undefined ? {} : { usage: record.usage }),
            ...(record.diagnostics === undefined
              ? {}
              : { diagnostics: record.diagnostics }),
          }
        );
        try {
          await options.artifacts.put(failed);
        } catch (error) {
          reportError(error);
          return null;
        }
        active.delete(executionId);
        emit(failed);
        return snapshotOf(failed);
      });
    },
  };
}
