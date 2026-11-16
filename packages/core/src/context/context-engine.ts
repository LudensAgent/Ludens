import { randomUUID } from "node:crypto";

import { errorMessage } from "@ludens/core/protocol/errors.ts";
import {
  isAbortSignal,
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
} from "@ludens/core/protocol/guards.ts";
import type { MindMessage } from "@ludens/core/protocol/message.ts";
import type { ModelRequest } from "@ludens/core/protocol/model.ts";
import { SessionError } from "@ludens/core/session/errors.ts";
import type { SessionManager } from "@ludens/core/session/session-manager.ts";
import { validateMindTrigger } from "@ludens/core/session/session-validation.ts";
import type {
  ActiveContextSnapshot,
  ExecutionRef,
  MindSession,
  TranscriptEntry,
} from "@ludens/core/session/types.ts";
import { isCancelled } from "@ludens/core/context/abort.ts";
import { assembleContext } from "@ludens/core/context/assembler.ts";
import {
  createContextCompactor,
  type ContextCompactor,
} from "@ludens/core/context/compactor.ts";
import { ContextError, isContextError } from "@ludens/core/context/errors.ts";
import { createTruncatingExtractor } from "@ludens/core/context/extractor.ts";
import { mergeRuntimeGuidance } from "@ludens/core/context/guidance.ts";
import { groupMessages } from "@ludens/core/context/groups.ts";
import { pruneEntries } from "@ludens/core/context/pruner.ts";
import {
  applyProjectionPlan,
  validateProjectionPlan,
  validateProjectionReceipt,
} from "@ludens/core/context/projection.ts";
import {
  createContextRetriever,
  type ContextRetriever,
} from "@ludens/core/context/retriever.ts";
import { selectContext } from "@ludens/core/context/selector.ts";
import { createDeterministicSummaryGenerator } from "@ludens/core/context/summary.ts";
import {
  createTokenEstimator,
  estimateEntryTokens,
} from "@ludens/core/context/token-estimator.ts";
import {
  applyTrackerSections,
  createContextTracker,
} from "@ludens/core/context/tracker.ts";
import { validateContextFocus } from "@ludens/core/context/validation.ts";
import { createContextValidator } from "@ludens/core/context/validator.ts";
import type {
  ContextRetrievalSourceDiagnostics,
  CompactionRequest,
  CompactionResult,
  ContextBuildRequest,
  ContextBuildResult,
  ContextBuildTrace,
  ContextEngine,
  ContextEngineDeps,
  ContextEntry,
  ContextRetrievalResult,
  ContextValidationInput,
  ContextValidationResult,
  DocumentReference,
  SequenceCoverage,
} from "@ludens/core/context/types.ts";

const MAX_RUNTIME_GUIDANCE_CHARS = 16_000;

function invalidRequest(message: string): ContextError {
  return new ContextError("invalid_request", message);
}

function budgetExhausted(message: string, details: Record<string, unknown>): ContextError {
  return new ContextError("budget_exhausted", message, { details });
}

function cloneDiagnostics(
  diagnostics: ContextRetrievalSourceDiagnostics[] | undefined
): ContextRetrievalSourceDiagnostics[] | undefined {
  return diagnostics?.map((item) => ({
    ...item,
    failedProviderIds: [...item.failedProviderIds],
    notQueriedProviderIds: [...item.notQueriedProviderIds],
    issues: item.issues.map((issue) => ({ ...issue })),
  }));
}

function mergeDocumentRefs(
  ...groups: DocumentReference[][]
): DocumentReference[] {
  const byId = new Map<string, DocumentReference>();
  for (const group of groups) {
    for (const reference of group) {
      if (!byId.has(reference.id)) {
        byId.set(reference.id, reference);
      }
    }
  }
  return [...byId.values()];
}

/**
 * Keeps only references tied to content still present in the request.
 * Active Context references survive because summaries preserve them.
 */
function usedDocumentRefs(
  activeRefs: DocumentReference[],
  retrieval: Pick<ContextRetrievalResult, "references">,
  extraction: Pick<ContextRetrievalResult, "references">,
  selected: ContextEntry[]
): DocumentReference[] {
  const selectedIds = new Set(selected.map((entry) => entry.id));
  const retrievalRefs = retrieval.references.filter((reference) =>
    selected.some(
      (entry) =>
        entry.origin === "retrieval" &&
        ((entry.source === reference.source &&
          entry.sourceId === reference.documentId) ||
          entry.references?.includes(reference.documentId) === true)
    )
  );
  const extractionRefs = extraction.references.filter((reference) => {
    const prefix = "docref:";
    return (
      reference.id.startsWith(prefix) &&
      selectedIds.has(reference.id.slice(prefix.length))
    );
  });
  return mergeDocumentRefs(activeRefs, retrievalRefs, extractionRefs);
}

/**
 * Reads the post-anchor transcript. Without an Active Context, reads only a
 * recent window and expands it backwards to a user message and a complete
 * leading tool group. The unread range is reported instead of pretending the
 * older history does not exist.
 */
async function readTail(
  sessions: SessionManager,
  sessionId: string,
  session: MindSession,
  active: ActiveContextSnapshot,
  maxHistoryMessages: number,
  requireUserMessage: boolean
): Promise<{ entries: TranscriptEntry[]; unreadHistory?: SequenceCoverage }> {
  if (active.version > 0 || active.items.length > 0) {
    return {
      entries: await sessions.getTranscriptEntries(sessionId, {
        fromSequence: active.transcriptAnchor + 1,
      }),
    };
  }

  const lastSequence = session.transcriptVersion;
  if (lastSequence === 0) {
    return { entries: [] };
  }
  const windowSize = Math.max(1, maxHistoryMessages);
  let fromSequence = Math.max(1, lastSequence - windowSize + 1);
  let entries = await sessions.getTranscriptEntries(sessionId, {
    fromSequence,
    toSequence: lastSequence,
  });

  const needsExpansion = (): boolean =>
    entries.length > 0 &&
    (entries[0].message.role === "tool" ||
      (requireUserMessage &&
        !entries.some((entry) => entry.message.role === "user")));

  while (fromSequence > 1 && needsExpansion()) {
    const nextStart = Math.max(1, fromSequence - windowSize);
    const earlier = await sessions.getTranscriptEntries(sessionId, {
      fromSequence: nextStart,
      toSequence: fromSequence - 1,
    });
    entries = [...earlier, ...entries];
    fromSequence = nextStart;
  }

  return {
    entries,
    ...(fromSequence > 1
      ? {
          unreadHistory: {
            fromSequence: 1,
            toSequence: fromSequence - 1,
          },
        }
      : {}),
  };
}

function executionFacts(openRefs: ExecutionRef[]) {
  return openRefs.map((reference) => ({
    externalExecutionId: reference.externalExecutionId,
    status: reference.status,
    capability: reference.capability,
  }));
}

function validateBuildRequest(input: unknown): asserts input is ContextBuildRequest {
  if (!isRecord(input)) {
    throw invalidRequest("context build request must be an object");
  }
  for (const field of [
    "sessionId",
    "turnId",
    "runId",
    "modelCallId",
    "model",
  ] as const) {
    if (!isNonEmptyString(input[field])) {
      throw invalidRequest(`context build request.${field} is invalid`);
    }
  }
  if (
    !isRecord(input.profile) ||
    !isRecord(input.profile.budget) ||
    !isPositiveInteger(input.profile.budget.maxInputTokens) ||
    !isPositiveInteger(input.profile.budget.maxOutputTokens) ||
    !isNonNegativeInteger(input.profile.maxHistoryMessages)
  ) {
    throw invalidRequest("context build request.profile is invalid");
  }
  validateContextFocus(input.focus);
  try {
    validateMindTrigger(input.trigger);
  } catch (error) {
    throw new ContextError(
      "invalid_request",
      "context build request.trigger is invalid",
      { cause: error }
    );
  }
  if (input.signals !== undefined && !Array.isArray(input.signals)) {
    throw invalidRequest("context build request.signals is invalid");
  }
  if (input.tools !== undefined && !Array.isArray(input.tools)) {
    throw invalidRequest("context build request.tools is invalid");
  }
  if (
    input.runtimeGuidance !== undefined &&
    typeof input.runtimeGuidance !== "string"
  ) {
    throw invalidRequest(
      "context build request.runtimeGuidance is invalid"
    );
  }
  if (
    typeof input.runtimeGuidance === "string" &&
    input.runtimeGuidance.length > MAX_RUNTIME_GUIDANCE_CHARS
  ) {
    throw invalidRequest(
      `context build request.runtimeGuidance exceeds ${MAX_RUNTIME_GUIDANCE_CHARS} characters`
    );
  }
  if (
    input.retrievalPlan !== undefined &&
    !isRecord(input.retrievalPlan)
  ) {
    throw invalidRequest("context build request.retrievalPlan is invalid");
  }
  if (input.projection !== undefined) {
    validateProjectionPlan(input.projection);
  }
}

function sessionUnavailable(error: unknown, sessionId: string): ContextError {
  if (isContextError(error)) {
    return error;
  }
  if (error instanceof SessionError) {
    return new ContextError("session_unavailable", error.message, {
      cause: error,
      details: { sessionId },
    });
  }
  return new ContextError(
    "session_unavailable",
    `session ${sessionId} context is unavailable: ${errorMessage(error)}`,
    { cause: error }
  );
}

/**
 * P3 facade: loads session context, retrieves only planned sources, selects
 * within budget, assembles a provider-neutral request, and delegates
 * validation/compaction. `buildRequest` is read-only: it never writes the
 * transcript, chooses goals/tools/modes, or calls a model. `compact` is the
 * only operation that writes, and it does so through the P1 checkpoint API.
 */
export function createContextEngine(deps: ContextEngineDeps): ContextEngine {
  if (typeof deps.validateModelRequest !== "function") {
    throw invalidRequest("validateModelRequest must be a function");
  }
  const estimator = deps.tokenEstimator ?? createTokenEstimator();
  const clock = deps.clock ?? (() => Date.now());
  const generateMessageId =
    deps.generateMessageId ??
    ((prefix: "ctx" | "sum") => `${prefix}_${randomUUID()}`);
  const extractor = deps.extractor ?? createTruncatingExtractor(estimator);
  const summaryGenerator =
    deps.summaryGenerator ?? createDeterministicSummaryGenerator(estimator);

  const retriever: ContextRetriever = createContextRetriever({
    ports: deps.ports,
    transcript: {
      search: (sessionId, query, limit, signal) =>
        deps.sessions.searchTranscript(sessionId, query, limit),
    },
    clock,
  });
  const compactor: ContextCompactor = createContextCompactor({
    sessions: deps.sessions,
    tokenEstimator: estimator,
    summaryGenerator,
    clock,
    generateMessageId,
  });
  const validator = createContextValidator({
    sessions: deps.sessions,
    tokenEstimator: estimator,
    validateModelRequest: deps.validateModelRequest,
    ...(deps.projectionVerifier === undefined
      ? {}
      : { projectionVerifier: deps.projectionVerifier }),
  });

  return {
    async buildRequest(
      input: unknown,
      signal?: AbortSignal
    ): Promise<ContextBuildResult> {
      validateBuildRequest(input);
      if (
        input.projection !== undefined &&
        deps.projectionVerifier === undefined
      ) {
        throw invalidRequest(
          "projection requires a trusted projection verifier"
        );
      }
      if (signal !== undefined && !isAbortSignal(signal)) {
        throw invalidRequest("signal must be an AbortSignal");
      }
      if (isCancelled(signal)) {
        throw new ContextError("cancelled", "context build was cancelled");
      }

      const startedAt = clock();
      const now = startedAt;
      const sessionId = input.sessionId;

      let session: MindSession | null;
      let active: ActiveContextSnapshot;
      let tail: TranscriptEntry[];
      let unreadHistory: SequenceCoverage | undefined;
      let openRefs: ExecutionRef[];
      try {
        session = await deps.sessions.get(sessionId);
        if (session === null || session.status === "closed") {
          throw new ContextError(
            "session_unavailable",
            `session ${sessionId} is unavailable`
          );
        }
        active = await deps.sessions.getActiveContext(sessionId);
        const tailRead = await readTail(
          deps.sessions,
          sessionId,
          session,
          active,
          input.profile.maxHistoryMessages,
          input.trigger.type === "user_input"
        );
        tail = tailRead.entries;
        unreadHistory = tailRead.unreadHistory;
        openRefs = await deps.sessions.listOpenExecutionRefs(sessionId);
      } catch (error) {
        throw sessionUnavailable(error, sessionId);
      }

      if (active.transcriptAnchor > session.transcriptVersion) {
        throw new ContextError(
          "invalid_context",
          "active context anchor is beyond the transcript version"
        );
      }
      // P1 validates snapshots on write; a read snapshot that violates its own
      // anchor is corrupt and must be rejected rather than silently merged.
      for (const item of active.items) {
        if (
          item.transcriptSequence !== undefined &&
          item.transcriptSequence > active.transcriptAnchor
        ) {
          throw new ContextError(
            "invalid_context",
            "active context message is beyond the transcript anchor"
          );
        }
      }
      if (isCancelled(signal)) {
        throw new ContextError("cancelled", "context build was cancelled");
      }

      const groups = groupMessages({
        entries: [
          ...active.items.map((item) => ({
            message: item.message,
            ...(item.transcriptSequence === undefined
              ? {}
              : { transcriptSequence: item.transcriptSequence }),
            ...(item.coversSequences === undefined
              ? {}
              : { coversSequences: item.coversSequences }),
          })),
          ...tail.map((entry) => ({
            message: entry.message,
            transcriptSequence: entry.sequence,
          })),
        ],
        estimator,
        currentTurnId: input.turnId,
        trigger: input.trigger,
      });

      const systemPrompt = deps.prompts.systemPrompt({
        profile: input.profile,
        focus: input.focus,
      });
      const baseRuntimeInstructions = deps.prompts.runtimeInstructions({
        profile: input.profile,
        focus: input.focus,
      });
      if (
        !isNonEmptyString(systemPrompt) ||
        typeof baseRuntimeInstructions !== "string"
      ) {
        throw invalidRequest("prompt source returned invalid content");
      }
      // Tool disclosure guidance is caller-derived usage information, not an
      // observation. It shares the runtime message so it is budgeted and
      // remains subordinate to the stable system prompt.
      const runtimeInstructions = mergeRuntimeGuidance(
        baseRuntimeInstructions,
        input.runtimeGuidance ?? ""
      );

      const tools = input.tools ?? deps.tools?.definitions() ?? [];
      if (
        input.profile.maxToolDefinitions !== undefined &&
        tools.length > input.profile.maxToolDefinitions
      ) {
        throw budgetExhausted(
          "tool definitions exceed maxToolDefinitions",
          {
            maxToolDefinitions: input.profile.maxToolDefinitions,
            toolNames: tools.map((tool) => tool.name),
          }
        );
      }

      const fixedMessages: MindMessage[] = [
        {
          id: "ctx_system",
          role: "system",
          content: systemPrompt,
          createdAt: now,
        },
        ...(runtimeInstructions.length === 0
          ? []
          : [
              {
                id: "ctx_runtime",
                role: "system" as const,
                content: runtimeInstructions,
                createdAt: now,
              },
            ]),
      ];
      const fixedTokens =
        fixedMessages.reduce(
          (total, message) => total + estimator.estimateMessage(message),
          0
        ) +
        tools.reduce(
          (total, tool) => total + estimator.estimateTool(tool),
          0
        );
      if (fixedTokens > input.profile.budget.maxInputTokens) {
        throw budgetExhausted(
          "fixed prompt and tool tokens exceed the input budget",
          {
            budget: input.profile.budget.maxInputTokens,
            fixedTokens,
          }
        );
      }

      const retrieval = await retriever.retrieve({
        sessionId,
        plan: input.retrievalPlan,
        signal,
      });

      const pruned = pruneEntries(retrieval.entries, {
        now,
        maxEntries: input.profile.maxDynamicEntries,
        preserve: {
          goals: true,
          constraints: true,
          activeExecutions: true,
          decisions: true,
          references: true,
        },
      });
      const remaining =
        input.profile.budget.maxInputTokens - fixedTokens;
      const extraction = await extractor.extract(
        {
          entries: pruned.entries,
          targetTokens: remaining,
          preserveReferences: true,
        },
        signal
      );
      if (isCancelled(signal)) {
        throw new ContextError("cancelled", "context build was cancelled");
      }

      const receipt =
        input.projection === undefined
          ? undefined
          : await deps.projectionVerifier!.verify({
              sessionId,
              plan: input.projection,
            });
      if (input.projection !== undefined && receipt !== undefined) {
        validateProjectionReceipt(receipt, input.projection);
      }
      const projection =
        input.projection === undefined
          ? undefined
          : applyProjectionPlan(groups, input.projection, estimator);
      const effectiveGroups = projection?.groups ?? groups;

      const selection = selectContext({
        profile: input.profile,
        trigger: input.trigger,
        currentTurnId: input.turnId,
        focus: input.focus,
        signals: input.signals ?? [],
        groups: effectiveGroups,
        activeExecutions: executionFacts(openRefs),
        retrievedEntries: extraction.entries,
        estimator,
        fixedTokens,
        now,
      });

      const assembled = assembleContext(
        {
          sessionId,
          turnId: input.turnId,
          runId: input.runId,
          modelCallId: input.modelCallId,
          model: input.model,
          profile: input.profile,
          systemPrompt,
          runtimeInstructions,
          history: selection.history,
          dynamicEntries: selection.dynamicEntries,
          tools,
          ...(input.reasoning === undefined
            ? {}
            : { reasoning: input.reasoning }),
          estimator,
          validateModelRequest: deps.validateModelRequest,
          generateMessageId,
          now,
        },
        signal
      );

      const selectedIds = new Set(
        selection.history.map((message) => message.id)
      );
      const finalProjected =
        projection === undefined
          ? []
          : projection.projected.filter((item) =>
              selectedIds.has(item.messageId)
            );
      const finalProjectionTrace =
        projection === undefined
          ? undefined
          : {
              entries: projection.trace.entries,
              applied: finalProjected.length,
              referenceViews: finalProjected.filter(
                (item) => item.presentation === "reference"
              ).length,
              distilledViews: finalProjected.filter(
                (item) => item.presentation === "distilled"
              ).length,
              sourceTokens: finalProjected.reduce(
                (total, item) => total + item.sourceTokens,
                0
              ),
              projectedTokens: finalProjected.reduce(
                (total, item) => total + item.projectedTokens,
                0
              ),
              savedTokens: finalProjected.reduce(
                (total, item) =>
                  total + item.sourceTokens - item.projectedTokens,
                0
              ),
              ...(receipt === undefined ? {} : { receipt }),
            };
      let protocolTokens = 0;
      let readBodyTokens = 0;
      let recentTokens = 0;
      for (const message of selection.history) {
        const skeleton = estimator.estimateMessage({
          ...message,
          content: "",
          reasoningContent: undefined,
        });
        const body = estimator.estimateMessage(message) - skeleton;
        protocolTokens += skeleton;
        if (message.role === "tool") {
          readBodyTokens += body;
        } else {
          recentTokens += body;
        }
      }
      const fixedCost =
        assembled.breakdown.system +
        assembled.breakdown.runtime +
        assembled.breakdown.tools;
      const focusDynamicTokens = selection.dynamicEntries
        .filter((entry) => entry.origin === "focus")
        .reduce(
          (total, entry) => total + estimateEntryTokens(entry, estimator),
          0
        );
      const otherDynamicEntryTokens = selection.dynamicEntries
        .filter((entry) => entry.origin !== "focus")
        .reduce(
          (total, entry) => total + estimateEntryTokens(entry, estimator),
          0
        );
      const dynamicEntryTokens =
        focusDynamicTokens + otherDynamicEntryTokens;
      const workspaceCost =
        dynamicEntryTokens === 0
          ? 0
          : Math.round(
              (assembled.breakdown.dynamic * focusDynamicTokens) /
                dynamicEntryTokens
            );
      const otherDynamicCost =
        assembled.breakdown.dynamic - workspaceCost;

      const tracker = createContextTracker();
      for (const entry of selection.dynamicEntries) {
        tracker.recordEntry(entry, {
          included: true,
          reason: "selected",
          tokenCount: estimateEntryTokens(entry, estimator),
        });
      }
      const dropped = new Map<string, { entry: ContextEntry; reason: string }>();
      const recordDropped = (
        entries: ContextEntry[],
        items: ReadonlyArray<{ id: string; reason: string }>
      ): void => {
        for (const item of items) {
          const entry = entries.find((candidate) => candidate.id === item.id);
          if (entry !== undefined) {
            dropped.set(item.id, { entry, reason: item.reason });
          }
        }
      };
      recordDropped(retrieval.entries, pruned.dropped);
      recordDropped(pruned.entries, extraction.dropped ?? []);
      for (const item of selection.droppedEntries) {
        dropped.set(item.entry.id, item);
      }
      for (const item of dropped.values()) {
        tracker.recordEntry(item.entry, {
          included: false,
          reason: item.reason,
          tokenCount: estimateEntryTokens(item.entry, estimator),
        });
      }
      for (const groupId of selection.selectedGroupIds) {
        tracker.recordSelectedGroup(groupId);
      }
      for (const group of selection.droppedGroups) {
        tracker.recordDroppedGroup(group.groupId, group.reason);
      }
      for (const trace of retrieval.traces) {
        tracker.recordRetrieval(trace);
      }

      const builtAt = clock();
      const baseTrace: Omit<
        ContextBuildTrace,
        | "entries"
        | "droppedToolNames"
        | "droppedTools"
        | "selectedGroupIds"
        | "droppedGroups"
        | "retrieval"
      > = {
        sessionId,
        turnId: input.turnId,
        runId: input.runId,
        modelCallId: input.modelCallId,
        profileMode: input.profile.mode,
        activeContextVersion: active.version,
        transcriptAnchor: active.transcriptAnchor,
        ...(unreadHistory === undefined ? {} : { unreadHistory }),
        ...(retrieval.diagnostics === undefined
          ? {}
          : {
              retrievalDiagnostics: cloneDiagnostics(
                retrieval.diagnostics
              ),
            }),
        budget: input.profile.budget,
        breakdown: assembled.breakdown,
        cost: {
          fixed: fixedCost,
          protocol: protocolTokens,
          workspace: workspaceCost,
          readBodies: readBodyTokens,
          recent: recentTokens,
          otherDynamic: otherDynamicCost,
          projection: {
            referenceViews: finalProjected.filter(
              (item) => item.presentation === "reference"
            ).length,
            distilledViews: finalProjected.filter(
              (item) => item.presentation === "distilled"
            ).length,
            sourceTokens: finalProjected.reduce(
              (total, item) => total + item.sourceTokens,
              0
            ),
            projectedTokens: finalProjected.reduce(
              (total, item) => total + item.projectedTokens,
              0
            ),
            savedTokens: finalProjected.reduce(
              (total, item) =>
                total + item.sourceTokens - item.projectedTokens,
              0
            ),
          },
          total:
            fixedCost +
            protocolTokens +
            workspaceCost +
            otherDynamicCost +
            readBodyTokens +
            recentTokens,
        },
        ...(finalProjectionTrace === undefined
          ? {}
          : { projection: finalProjectionTrace }),
        builtAt,
        durationMs: Math.max(0, builtAt - startedAt),
      };
      const trace = applyTrackerSections(tracker, baseTrace);

      return {
        request: assembled.request,
        breakdown: assembled.breakdown,
        documentRefs: usedDocumentRefs(
          active.documentRefs,
          retrieval,
          extraction,
          selection.dynamicEntries
        ),
        selectedEntryIds: selection.dynamicEntries.map((entry) => entry.id),
        droppedEntryIds: [...dropped.keys()],
        trimmedMessageIds: selection.trimmedMessageIds,
        unavailableSources: retrieval.unavailableSources,
        ...(retrieval.diagnostics === undefined
          ? {}
          : {
              retrievalDiagnostics: cloneDiagnostics(
                retrieval.diagnostics
              ),
            }),
        trace,
      };
    },

    async compact(
      input: CompactionRequest,
      signal?: AbortSignal
    ): Promise<CompactionResult> {
      return compactor.compact(input, signal);
    },

    async validate(
      input: ContextValidationInput
    ): Promise<ContextValidationResult> {
      return validator.validate(input);
    },
  };
}
