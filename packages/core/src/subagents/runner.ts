import { randomUUID } from "node:crypto";

import { createAgentLoop } from "@ludensagent/core/agent/agent-loop.ts";
import { createContextAgentRequestBuilder } from "@ludensagent/core/agent/context-request-builder.ts";
import type {
  AgentRunBudget,
  AgentRunResult,
} from "@ludensagent/core/agent/types.ts";
import { createContextEngine } from "@ludensagent/core/context/context-engine.ts";
import type {
  ContextProfile,
  ContextPromptSource,
} from "@ludensagent/core/context/types.ts";
import type { ModelRequest, ModelResponse } from "@ludensagent/core/protocol/model.ts";
import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";
import {
  isNonEmptyString,
  isNonNegativeInteger,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import {
  toAgentRunBudget,
  validateReasoningProfile,
} from "@ludensagent/core/reasoning/profiles.ts";
import type { ReasoningProfile } from "@ludensagent/core/reasoning/types.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { IdPrefix } from "@ludensagent/core/session/session-manager.ts";
import { createToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import type {
  ToolAccessDecision,
  ToolAccessRequest,
} from "@ludensagent/core/tools/dispatcher.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import {
  attachEvidence,
  createEvidenceLedger,
} from "@ludensagent/core/subagents/evidence.ts";
import {
  createReportBatchGuard,
  createReportTool,
  REPORT_TOOL_NAME,
  type ReportToolState,
} from "@ludensagent/core/subagents/report-tool.ts";
import {
  readResearchTaskInput,
  validateResearchBudget,
  validateResearchGrant,
} from "@ludensagent/core/subagents/delegation.ts";
import {
  SubagentError,
  type DelegatedResearchResources,
  type IsolatedResearchRunner,
  type ResearchConclusionInput,
  type ResearchEvidenceReceipt,
  type ResearchReportInput,
  type ResearchRunConfig,
  type ResearchRunOutcome,
  type ResearchRunStatus,
  type ResearchTaskInput,
  type ResearchUsageSummary,
} from "@ludensagent/core/subagents/types.ts";
import type {
  DocumentReference,
  MindRun,
  MindSession,
  MindTurn,
} from "@ludensagent/core/session/types.ts";

const RESEARCH_SYSTEM_PROMPT = [
  "You are an isolated research worker for a parent agent.",
  "You can only read resources through the provided tools. You cannot act on the game, change goals, delegate further, or write long-term memory.",
  "Every supported conclusion must cite evidence ids that appeared in your tool results or in supplied context.",
  "If evidence is insufficient, say so explicitly instead of guessing.",
  "When finished, call subagent__report exactly once with summary, conclusions, and limitations. Do not use any other final format.",
].join(" ");

export interface IsolatedResearchRunnerOptions {
  provider: ModelProvider;
  clock?: () => number;
  monotonicNow?: () => number;
  generateId?: (prefix: string) => string;
}

interface TokenTracker {
  inputTokens: number;
  outputTokens: number;
  budgetInputTokens: number;
  budgetOutputTokens: number;
  callsWithUsage: number;
  callsWithoutUsage: number;
  exceeded: boolean;
}

function emptyUsage(
  tracker: TokenTracker,
  modelCalls = 0
): ResearchUsageSummary {
  const settled = tracker.callsWithUsage + tracker.callsWithoutUsage;
  return {
    ...(tracker.callsWithUsage === 0
      ? {}
      : {
          reportedInputTokens: tracker.inputTokens,
          reportedOutputTokens: tracker.outputTokens,
        }),
    usageReportedCalls: tracker.callsWithUsage,
    usageMissingCalls: tracker.callsWithoutUsage,
    unsettledCalls: Math.max(0, modelCalls - settled),
  };
}

function failedOutcome(
  taskId: string,
  code: string,
  message: string,
  tracker: TokenTracker
): ResearchRunOutcome {
  return {
    taskId,
    status: "failed",
    evidence: [],
    references: [],
    completeness: "partial",
    truncated: false,
    modelCalls: 0,
    toolCalls: 0,
    durationMs: 0,
    usage: emptyUsage(tracker),
    failure: { code, message },
  };
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    isRecord(value) &&
    typeof value.aborted === "boolean" &&
    typeof value.addEventListener === "function"
  );
}

function userContent(
  task: ResearchTaskInput,
  suppliedEvidenceId: string | undefined
): string {
  const parts = [`Research task:\n${task.task}`];
  if (task.instructions !== undefined) {
    parts.push(`Instructions:\n${task.instructions}`);
  }
  if (task.inputRefs !== undefined && task.inputRefs.length > 0) {
    parts.push(
      `Input references (not yet read; use the read-only tools):\n${task.inputRefs
        .map(
          (ref) =>
            `- ${ref.providerId}/${ref.documentId}${
              ref.version === undefined ? "" : `@${ref.version}`
            }`
        )
        .join("\n")}`
    );
  }
  if (task.contextExcerpt !== undefined && suppliedEvidenceId !== undefined) {
    parts.push(
      `Supplied context [evidence ${suppliedEvidenceId}]:\n${task.contextExcerpt}`
    );
  }
  return parts.join("\n\n");
}

function cappedContextProfile(
  profile: ReasoningProfile,
  budget: { maxInputTokensPerCall: number; maxOutputTokensPerCall: number }
): ContextProfile {
  return {
    ...profile.context,
    mode: profile.mode,
    budget: {
      maxInputTokens: Math.min(
        profile.context.budget.maxInputTokens,
        budget.maxInputTokensPerCall
      ),
      maxOutputTokens: Math.min(
        profile.context.budget.maxOutputTokens,
        budget.maxOutputTokensPerCall
      ),
    },
    retrieval: "minimal",
  };
}

function runBudget(
  profile: ReasoningProfile,
  budget: ResearchRunConfig["budget"]
): AgentRunBudget {
  return toAgentRunBudget(profile, {
    maxModelCalls: budget.maxModelCalls,
    maxToolCalls: budget.maxToolCalls,
    maxDurationMs: budget.maxDurationMs,
    maxOutputTokens: Math.min(
      profile.maxOutputTokens,
      budget.maxOutputTokensPerCall
    ),
  });
}

function budgetedProvider(
  inner: ModelProvider,
  budget: ResearchRunConfig["budget"],
  tracker: TokenTracker
): ModelProvider {
  return {
    id: inner.id,
    async generate(
      request: ModelRequest,
      signal?: AbortSignal
    ): Promise<ModelResponse> {
      const reservedInput = budget.maxInputTokensPerCall;
      const reservedOutput = budget.maxOutputTokensPerCall;
      if (
        tracker.budgetInputTokens + reservedInput >
          budget.maxTotalInputTokens ||
        tracker.budgetOutputTokens + reservedOutput >
          budget.maxTotalOutputTokens
      ) {
        tracker.exceeded = true;
        throw new SubagentError(
          "budget_exhausted",
          "research token budget cannot cover another call"
        );
      }
      const response = await inner.generate(request, signal);
      if (response.usage === undefined) {
        tracker.callsWithoutUsage += 1;
        tracker.budgetInputTokens += reservedInput;
        tracker.budgetOutputTokens += reservedOutput;
        return response;
      }
      tracker.callsWithUsage += 1;
      tracker.inputTokens += response.usage.inputTokens;
      tracker.outputTokens += response.usage.outputTokens;
      tracker.budgetInputTokens += response.usage.inputTokens;
      tracker.budgetOutputTokens += response.usage.outputTokens;
      if (
        tracker.budgetInputTokens > budget.maxTotalInputTokens ||
        tracker.budgetOutputTokens > budget.maxTotalOutputTokens
      ) {
        tracker.exceeded = true;
      }
      return response;
    },
  };
}

function mapStatus(
  status: ResearchRunStatus
): "completed" | "interrupted" | "failed" {
  if (status === "completed") {
    return "completed";
  }
  return status === "cancelled" ? "interrupted" : "failed";
}

function boundOutcome(
  outcome: ResearchRunOutcome,
  budget: ResearchRunConfig["budget"]
): ResearchRunOutcome {
  const report = outcome.report;
  let evidence = [...outcome.evidence];
  let references = [...outcome.references];
  let truncated = outcome.truncated;
  let summary = report?.summary;
  let conclusions = report === undefined ? [] : [...report.conclusions];
  let limitations = report === undefined ? [] : [...report.limitations];
  const omitted = {
    conclusions: 0,
    evidence: 0,
    references: 0,
    limitations: 0,
  };

  const build = (): ResearchRunOutcome => ({
    ...outcome,
    ...(report === undefined
      ? {}
      : {
          report: {
            summary: summary ?? "",
            conclusions,
            limitations,
          },
        }),
    evidence,
    references,
    truncated,
    ...(omitted.conclusions +
      omitted.evidence +
      omitted.references +
      omitted.limitations ===
    0
      ? {}
      : { omitted: { ...omitted } }),
  });

  const dropUnreferencedEvidence = (): void => {
    const referenced = new Set<string>();
    for (const conclusion of conclusions) {
      for (const id of conclusion.evidenceIds) {
        referenced.add(id);
      }
    }
    const kept: typeof evidence = [];
    for (const receipt of evidence) {
      if (
        referenced.has(receipt.id) ||
        receipt.source === "supplied_context"
      ) {
        kept.push(receipt);
      } else {
        omitted.evidence += 1;
      }
    }
    evidence = kept;
  };

  while (
    Buffer.byteLength(JSON.stringify(build())) > budget.maxResultBytes
  ) {
    if (conclusions.length > 0) {
      conclusions = conclusions.slice(0, -1);
      omitted.conclusions += 1;
      truncated = true;
      dropUnreferencedEvidence();
      continue;
    }
    if (limitations.length > 0) {
      limitations = limitations.slice(0, -1);
      omitted.limitations += 1;
      truncated = true;
      continue;
    }
    if (evidence.length > 0) {
      evidence = evidence.slice(0, -1);
      omitted.evidence += 1;
      truncated = true;
      continue;
    }
    if (references.length > 0) {
      references = references.slice(0, -1);
      omitted.references += 1;
      truncated = true;
      continue;
    }
    if (summary !== undefined && summary.length > 0) {
      summary = summary.slice(0, Math.floor(summary.length / 2));
      truncated = true;
      continue;
    }
    break;
  }

  const bounded = build();
  if (Buffer.byteLength(JSON.stringify(bounded)) > budget.maxResultBytes) {
    return {
      taskId: outcome.taskId,
      status: "failed",
      evidence: [],
      references: [],
      completeness: "partial",
      truncated: true,
      modelCalls: outcome.modelCalls,
      toolCalls: outcome.toolCalls,
      durationMs: outcome.durationMs,
      usage: outcome.usage,
      failure:
        outcome.failure ??
        {
          code: "result_too_large",
          message: "byte budget exceeded",
        },
    };
  }
  return bounded;
}

/**
 * Isolated, bounded research executor. It uses real P1/P2/P3 instances with a
 * private in-memory Session, a fixed Reasoning Profile, read-only child tools,
 * and a private report tool. It never reads the parent transcript, writes the
 * parent Session, starts another subagent, or chooses a new strategy.
 */
export function createIsolatedResearchRunner(
  options: IsolatedResearchRunnerOptions
): IsolatedResearchRunner {
  if (!isRecord(options)) {
    throw new TypeError("runner options must be an object");
  }
  const provider = options.provider;
  if (
    !isRecord(provider as unknown) ||
    !isNonEmptyString(provider.id) ||
    typeof provider.generate !== "function"
  ) {
    throw new TypeError("provider must implement ModelProvider");
  }
  const clock = options.clock ?? (() => Date.now());
  if (typeof clock !== "function") {
    throw new TypeError("clock must be a function");
  }
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  if (typeof monotonicNow !== "function") {
    throw new TypeError("monotonicNow must be a function");
  }
  const generateId =
    options.generateId ?? ((prefix: string) => `${prefix}_${randomUUID()}`);
  if (typeof generateId !== "function") {
    throw new TypeError("generateId must be a function");
  }
  const ids = (prefix: string): string => generateId(prefix);

  return {
    async run(input) {
      const tracker: TokenTracker = {
        inputTokens: 0,
        outputTokens: 0,
        budgetInputTokens: 0,
        budgetOutputTokens: 0,
        callsWithUsage: 0,
        callsWithoutUsage: 0,
        exceeded: false,
      };
      const taskId =
        isRecord(input) &&
        isRecord(input.config) &&
        isNonEmptyString(input.config.taskId)
          ? input.config.taskId
          : "unknown";

      if (!isRecord(input) || !isRecord(input.config)) {
        return failedOutcome(taskId, "invalid_task", "run input is invalid", tracker);
      }
      const config = input.config as ResearchRunConfig;
      const resources = input.resources as DelegatedResearchResources;
      if (
        !isRecord(resources) ||
        !isNonEmptyString(resources.childSessionId) ||
        !isNonEmptyString(resources.delegationId) ||
        !isNonNegativeInteger(resources.generation) ||
        !isRecord(resources.tools) ||
        typeof resources.tools.get !== "function" ||
        typeof resources.tools.list !== "function" ||
        typeof resources.release !== "function"
      ) {
        return failedOutcome(taskId, "invalid_task", "delegated resources are invalid", tracker);
      }
      let releaseFailure: string | undefined;
      const releaseQuietly = async (): Promise<void> => {
        try {
          await resources.release();
        } catch (error) {
          releaseFailure =
            error instanceof Error ? error.message : "resource release failed";
        }
      };
      const failureOutcome = (
        code: string,
        message: string
      ): ResearchRunOutcome => ({
        ...failedOutcome(taskId, code, message, tracker),
        ...(releaseFailure === undefined
          ? {}
          : { diagnostics: ["resource_release_failed"] }),
      });
      if (!isAbortSignal(input.signal)) {
        await releaseQuietly();
        return failureOutcome("invalid_task", "signal is invalid");
      }
      if (input.signal.aborted) {
        await releaseQuietly();
        return {
          ...failureOutcome("cancelled", "run was cancelled"),
          status: "cancelled",
        };
      }
      const task = readResearchTaskInput(input.task);
      if (task === undefined) {
        await releaseQuietly();
        return failureOutcome("invalid_task", "research task is invalid");
      }
      if (
        !isNonEmptyString(config.taskId) ||
        !isRecord(config.parent) ||
        !isNonEmptyString(config.parent.sessionId) ||
        !isNonEmptyString(config.parent.turnId) ||
        !isNonEmptyString(config.parent.runId) ||
        !isNonEmptyString(config.parent.toolCallId) ||
        !isNonNegativeInteger(config.generation)
      ) {
        await releaseQuietly();
        return failureOutcome("invalid_task", "research config is invalid");
      }

      let budget: ResearchRunConfig["budget"];
      let grant: ResearchRunConfig["grant"];
      let profile: ReasoningProfile;
      try {
        budget = validateResearchBudget(config.budget);
        grant = validateResearchGrant(config.grant);
        profile = validateReasoningProfile(config.profile);
      } catch (error) {
        await releaseQuietly();
        return failureOutcome(
          "invalid_profile",
          error instanceof Error ? error.message : "invalid research config"
        );
      }
      if (profile.provider !== provider.id) {
        await releaseQuietly();
        return failureOutcome(
          "invalid_profile",
          "profile provider does not match the runner provider"
        );
      }
      if (config.generation !== resources.generation) {
        await releaseQuietly();
        return failureOutcome(
          "invalid_task",
          "config generation does not match the delegated resources"
        );
      }
      if (config.parent.sessionId === resources.childSessionId) {
        await releaseQuietly();
        return failureOutcome(
          "invalid_task",
          "child Session must differ from the parent Session"
        );
      }
      if (grant.delegationId !== resources.delegationId) {
        await releaseQuietly();
        return failureOutcome(
          "invalid_task",
          "grant does not match the delegated resources"
        );
      }
      if (grant.ownerSessionId !== config.parent.sessionId) {
        await releaseQuietly();
        return failureOutcome(
          "invalid_task",
          "grant owner does not match the parent Session"
        );
      }
      const storage = createInMemorySessionStorage();
      await storage.init();
      let childIdAssigned = false;
      const sessions = createSessionManager({
        storage,
        clock,
        generateId: (prefix: IdPrefix) => {
          if (prefix === "ses" && !childIdAssigned) {
            childIdAssigned = true;
            return resources.childSessionId;
          }
          return ids(prefix);
        },
      });
      const startedAt = monotonicNow();
      const ledger = createEvidenceLedger({
        maxEvidenceItems: budget.maxEvidenceItems,
        clock,
        generateId: () => ids("ev"),
      });
      const supplied =
        task.contextExcerpt === undefined
          ? undefined
          : ledger.recordSuppliedContext(task.contextExcerpt);
      const content = userContent(task, supplied?.id);
      const reportState: ReportToolState = { submitted: false };
      let toolFailures = 0;
      let degraded = false;
      let sourceTruncated = false;
      let toolCalls = 0;
      const targetRefs = [...(task.inputRefs ?? [])];
      const readRefs: Array<{
        providerId: string;
        documentId: string;
        version?: string;
      }> = [];

      let child: MindSession;
      let turn: MindTurn;
      let run: MindRun;
      try {
        child = await sessions.create(`analysis:${config.taskId}`);
        if (child.id !== resources.childSessionId) {
          await releaseQuietly();
          return failureOutcome(
            "invalid_task",
            "child Session does not match the delegated resources"
          );
        }
        turn = await sessions.createTurn(child.id, {
          type: "user_input",
          content,
        });
        await sessions.updateTurnStatus(child.id, turn.id, "running");
        await sessions.appendMessages(child.id, [
          {
            id: ids("msg"),
            role: "user",
            content,
            createdAt: clock(),
            metadata: { sessionId: child.id },
          },
        ]);
        run = await sessions.createRun(child.id, turn.id, profile.mode);
      } catch (error) {
        await releaseQuietly();
        throw error;
      }

      try {
        const contextProfile = cappedContextProfile(profile, budget);
        const prompts: ContextPromptSource = {
          systemPrompt: () => RESEARCH_SYSTEM_PROMPT,
          runtimeInstructions: () => "",
        };
        const requested =
          task.requestedToolNames === undefined
            ? undefined
            : new Set(task.requestedToolNames);
        const registry = createToolRegistry();
        for (const tool of attachEvidence(
          resources.tools
            .list()
            .filter(
              (candidate) =>
                candidate.name === REPORT_TOOL_NAME ||
                requested === undefined ||
                requested.has(candidate.name)
            ),
          ledger,
          (name) => name === REPORT_TOOL_NAME
        )) {
          registry.register(tool);
        }
        const reportTool: RegisteredTool = createReportTool({
          ledger,
          budget,
          childSessionId: child.id,
          state: reportState,
        });
        registry.register(reportTool);

        const engine = createContextEngine({
          sessions,
          prompts,
          tools: registry,
          validateModelRequest,
          clock,
          generateMessageId: (prefix) => ids(prefix),
        });
        const requestBuilder = createContextAgentRequestBuilder({
          engine,
          model: profile.model,
          profile: contextProfile,
          trigger: { type: "user_input", content },
          focus: {},
          reasoning: profile.reasoning,
          ...(profile.thinkingGuidance === undefined
            ? {}
            : { thinkingGuidance: profile.thinkingGuidance }),
          autoCompact: false,
          generateModelCallId: () => ids("mc"),
        });
        const accessPolicy = {
          async check(
            request: ToolAccessRequest
          ): Promise<ToolAccessDecision> {
            if (request.context.sessionId !== child.id) {
              return {
                allowed: false,
                code: "permission_denied",
                reason: "tool call does not belong to the child Session",
              };
            }
            if (request.tool.name === REPORT_TOOL_NAME) {
              return { allowed: true };
            }
            if (
              request.tool.sideEffect === "none" &&
              request.tool.executionMode === "immediate"
            ) {
              return { allowed: true };
            }
            return {
              allowed: false,
              code: "permission_denied",
              reason: "only read-only delegated tools are allowed",
            };
          },
        };
        const dispatcher = createReportBatchGuard(
          createToolDispatcher({ registry, accessPolicy })
        );
        const loop = createAgentLoop({
          sessions,
          tools: registry,
          dispatcher,
          provider: budgetedProvider(provider, budget, tracker),
          requestBuilder,
          afterToolBatchCommitted: ({ calls, results }) => {
            ledger.commitToolCalls(results.map((result) => result.callId));
            const resultsById = new Map(
              results.map((result) => [result.callId, result])
            );
            const committedEvidence = ledger.list();
            for (const call of calls) {
              if (
                call.name !== "resource__read" ||
                resultsById.get(call.id)?.status !== "completed"
              ) {
                continue;
              }
              for (const receipt of committedEvidence) {
                if (
                  receipt.toolCallId === call.id &&
                  receipt.ref !== undefined
                ) {
                  readRefs.push(receipt.ref);
                }
              }
            }
            for (const result of results) {
              if (result.status === "failed" || result.status === "cancelled") {
                toolFailures += 1;
              }
              if (result.metadata?.completeness === "partial") {
                degraded = true;
              }
              if (result.metadata?.truncated === true) {
                sourceTruncated = true;
              }
            }
            toolCalls += results.length;
            const reportCall = calls.find(
              (call) => call.name === REPORT_TOOL_NAME
            );
            if (reportCall === undefined) {
              return undefined;
            }
            const reportResult = results.find(
              (result) => result.callId === reportCall.id
            );
            return reportResult?.status === "completed" &&
              reportState.submitted
              ? { endRun: true }
              : undefined;
          },
          clock,
          generateMessageId: () => ids("msg"),
        });

        const result: AgentRunResult = await loop.run(
          {
            sessionId: child.id,
            turnId: turn.id,
            runId: run.id,
            reasoningMode: profile.mode,
            budget: runBudget(profile, budget),
          },
          input.signal
        );
        await releaseQuietly();
        const durationMs = Math.max(0, monotonicNow() - startedAt);

        let status: ResearchRunStatus;
        let failure: ResearchRunOutcome["failure"];
        if (tracker.exceeded) {
          status = "budget_exhausted";
          failure = {
            code: "budget_exhausted",
            message: "research token budget was exhausted",
          };
        } else if (
          result.endReason === "task_report" &&
          reportState.submitted
        ) {
          status = "completed";
        } else if (result.status === "completed") {
          status = "failed";
          failure = {
            code: "missing_report",
            message: "research ended without a valid structured report",
          };
        } else if (result.status === "budget_exhausted") {
          status = "budget_exhausted";
          failure = {
            code: "budget_exhausted",
            message: "research call budget was exhausted",
          };
        } else if (result.endReason === "timeout") {
          status = "timeout";
          failure = { code: "timeout", message: "research timed out" };
        } else if (result.status === "interrupted" || input.signal.aborted) {
          status = "cancelled";
          failure = { code: "cancelled", message: "research was cancelled" };
        } else {
          status = "failed";
          failure = {
            code: result.endReason,
            message: "research run failed",
          };
        }

        const turnStatus = mapStatus(status);
        await sessions.updateTurnStatus(
          child.id,
          turn.id,
          turnStatus,
          turnStatus === "failed" && failure !== undefined
            ? failure
            : undefined
        );

        const report: ResearchReportInput | undefined =
          status === "completed" ? reportState.report : undefined;
        const evidence = ledger.list();
        const outcome: ResearchRunOutcome = {
          taskId: config.taskId,
          status,
          ...(report === undefined ? {} : { report }),
          evidence,
          references: ledger.references(),
          completeness:
            status === "completed" &&
            toolFailures === 0 &&
            !degraded &&
            targetRefs.every((target) =>
              readRefs.some(
                (read) =>
                  read.providerId === target.providerId &&
                  read.documentId === target.documentId &&
                  (target.version === undefined ||
                    read.version === target.version)
              )
            )
              ? "complete"
              : "partial",
          truncated: sourceTruncated,
          modelCalls: result.modelCallCount,
          toolCalls: Math.max(result.toolCallCount, toolCalls),
          durationMs,
          usage: emptyUsage(tracker, result.modelCallCount),
          ...(releaseFailure === undefined
            ? {}
            : { diagnostics: ["resource_release_failed"] }),
          ...(failure === undefined ? {} : { failure }),
        };
        return boundOutcome(outcome, budget);
      } catch (error) {
        await releaseQuietly();
        throw error;
      }
    },
  };
}
