import { randomUUID } from "node:crypto";

import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import {
  isAbortSignal,
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { ModelRequest } from "@ludensagent/core/protocol/model.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import { validateMindTrigger } from "@ludensagent/core/session/session-validation.ts";
import type {
  ActiveContextSnapshot,
  ExecutionRef,
  MindSession,
  SessionId,
  TranscriptEntry,
} from "@ludensagent/core/session/types.ts";
import { isCancelled } from "@ludensagent/core/context/abort.ts";
import { assembleContextForBuild, type RunObservationPin } from "@ludensagent/core/context/assembler.ts";
import { createCacheTrace, type FingerprintMemo } from "@ludensagent/core/context/cache-fingerprint.ts";
import {
  createContextCompactor,
  type ContextCompactor,
} from "@ludensagent/core/context/compactor.ts";
import { ContextError, isContextError } from "@ludensagent/core/context/errors.ts";
import {
  contextProfileFieldIssue,
  resolveWatermarks,
} from "@ludensagent/core/context/profile.ts";
import { createTruncatingExtractor } from "@ludensagent/core/context/extractor.ts";
import {
  estimateRuntimeMessageTokens,
  hasMalformedTextEncoding,
  MAX_RUNTIME_GUIDANCE_CHARS,
  MAX_THINKING_GUIDANCE_CHARS,
  resolveActiveThinkingGuidance,
} from "@ludensagent/core/context/guidance.ts";
import { groupMessages } from "@ludensagent/core/context/groups.ts";
import { buildSlidHistoryBridge } from "@ludensagent/core/context/history-bridge.ts";
import { messagesForContextSizing } from "@ludensagent/core/context/message-sizing.ts";
import { pruneEntries } from "@ludensagent/core/context/pruner.ts";
import {
  applyProjectionPlan,
  validateProjectionPlan,
  validateProjectionReceipt,
} from "@ludensagent/core/context/projection.ts";
import {
  createContextRetriever,
  type ContextRetriever,
} from "@ludensagent/core/context/retriever.ts";
import { selectContext } from "@ludensagent/core/context/selector.ts";
import {
  historyWindowStart,
  readTail,
} from "@ludensagent/core/context/tail.ts";
import { createDeterministicSummaryGenerator } from "@ludensagent/core/context/summary.ts";
import {
  createRequestSizing,
  createTokenEstimator,
  estimateEntryTokens,
} from "@ludensagent/core/context/token-estimator.ts";
import { scaleTokenEstimator } from "@ludensagent/core/context/token-calibration.ts";
import {
  applyTrackerSections,
  createContextTracker,
} from "@ludensagent/core/context/tracker.ts";
import { validateContextFocus } from "@ludensagent/core/context/validation.ts";
import { createContextValidator } from "@ludensagent/core/context/validator.ts";
import type {
  ContextCacheSegments,
  ContextRetrievalSourceDiagnostics,
  CompactionRequest,
  CompactionResult,
  ContextBuildRequest,
  ContextBuildResult,
  ContextBuildTrace,
  ContextEngine,
  ContextHistoryTrace,
  ContextHistoryTrimReasonKind,
  ContextEngineDeps,
  ContextEntry,
  ContextRetrievalResult,
  ContextRunTailEntrySnapshot,
  ContextValidationInput,
  ContextValidationResult,
  DocumentReference,
  RetrievalSnapshotStatus,
  SequenceCoverage,
} from "@ludensagent/core/context/types.ts";

/**
 * Cache attribution keeps one previous request per session. The bound is
 * independent of session lifetime: an evicted session simply starts a new
 * baseline on its next build.
 */
const MAX_TRACKED_CACHE_SESSIONS = 64;
const MAX_TRACKED_RETRIEVAL_SNAPSHOTS = 64;
const MAX_TRACKED_EPOCH_ANCHORS = 64;
const MAX_EPOCH_ANCHORS_PER_SESSION = 3;
const MAX_TRACKED_HISTORY_STARTS = 64;
const MAX_EPOCH_DELTA_RATIO = 0.65;
const SLID_HISTORY_BRIDGE_READ_LIMIT = 24;
const MAX_SLID_HISTORY_BRIDGE_READ_LIMIT = 96;

/** Inserts or promotes an entry in a bounded least-recently-used map. */
function rememberBounded<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  limit: number
): void {
  if (!map.has(key) && map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.delete(key);
  map.set(key, value);
}

function isPostCall1RunMessage(message: MindMessage, runId: string): boolean {
  return message.role !== "user" && message.metadata?.runId === runId;
}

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

async function executionFacts(
  openRefs: ExecutionRef[],
  resolveExecutionStatus?: ContextEngineDeps["resolveExecutionStatus"]
) {
  if (resolveExecutionStatus === undefined || openRefs.length === 0) {
    return openRefs.map((reference) => ({
      externalExecutionId: reference.externalExecutionId,
      status: reference.status,
      capability: reference.capability,
    }));
  }
  return Promise.all(
    openRefs.map(async (reference) => {
      const resolved =
        reference.status === "running"
          ? await resolveExecutionStatus(reference.externalExecutionId).catch(
              () => undefined
            )
          : undefined;
      return {
        externalExecutionId: reference.externalExecutionId,
        status: resolved ?? reference.status,
        capability: reference.capability,
      };
    })
  );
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
  const profileIssue = contextProfileFieldIssue(input.profile);
  if (profileIssue !== undefined) {
    throw invalidRequest(`context build request.profile: ${profileIssue}`);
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
  if (input.thinkingGuidance !== undefined) {
    if (
      typeof input.thinkingGuidance !== "string" ||
      hasMalformedTextEncoding(input.thinkingGuidance)
    ) {
      throw invalidRequest(
        "context build request.thinkingGuidance is invalid"
      );
    }
    if (input.thinkingGuidance.length > MAX_THINKING_GUIDANCE_CHARS) {
      throw invalidRequest(
        `context build request.thinkingGuidance exceeds ${MAX_THINKING_GUIDANCE_CHARS} characters`
      );
    }
  }
  if (input.retrievalPlan !== undefined) {
    if (
      !isRecord(input.retrievalPlan) ||
      !Array.isArray(input.retrievalPlan.sources) ||
      (input.retrievalPlan.requiredSources !== undefined &&
        !Array.isArray(input.retrievalPlan.requiredSources))
    ) {
      throw invalidRequest("context build request.retrievalPlan is invalid");
    }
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
  const baseEstimator = deps.tokenEstimator ?? createTokenEstimator();
  const clock = deps.clock ?? (() => Date.now());
  const generateMessageId =
    deps.generateMessageId ??
    ((prefix: "ctx" | "sum") => `${prefix}_${randomUUID()}`);
  const extractor = deps.extractor ?? createTruncatingExtractor(baseEstimator);
  const summaryGenerator =
    deps.summaryGenerator ??
    createDeterministicSummaryGenerator(baseEstimator);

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
    tokenEstimator: baseEstimator,
    summaryGenerator,
    clock,
    generateMessageId,
  });
  const validator = createContextValidator({
    sessions: deps.sessions,
    tokenEstimator: baseEstimator,
    validateModelRequest: deps.validateModelRequest,
    ...(deps.projectionVerifier === undefined
      ? {}
      : { projectionVerifier: deps.projectionVerifier }),
  });
  interface RetrievalSnapshot {
    planKey: string;
    result: ContextRetrievalResult;
  }
  interface EpochAnchorSnapshot {
    readonly originRunId: string;
    readonly activeContextVersion: number;
    readonly anchorFirstHistoryId?: string;
    readonly anchorAfterMessageId?: string;
    readonly content: string;
    readonly entriesById: ReadonlyMap<string, ContextRunTailEntrySnapshot>;
    /** Frozen append-only pins rendered after the primary anchor. */
    readonly overlayPins?: ReadonlyArray<{
      readonly splitHistoryAt: number;
      readonly content: string;
    }>;
    readonly lastDeltaRenderedById?: ReadonlyMap<string, string>;
    readonly retrievedEntries: readonly ContextEntry[];
    readonly retrievedReferences: readonly DocumentReference[];
  }
  const retrievalSnapshots = new Map<string, RetrievalSnapshot>();
  const epochAnchors = new Map<SessionId, Map<string, EpochAnchorSnapshot>>();
  const cacheFingerprints = new Map<string, {
    segments: ContextCacheSegments;
    memo: FingerprintMemo;
    runPin?: RunObservationPin;
  }>();
  const historyStarts = new Map<string, string>();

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
      const calibrationFactor =
        deps.tokenCalibration?.factor(sessionId) ?? 1;
      const sizing = createRequestSizing(baseEstimator);
      const initialEstimator = scaleTokenEstimator(
        sizing.initial,
        calibrationFactor
      );

      let session: MindSession | null;
      let active: ActiveContextSnapshot;
      let tail: TranscriptEntry[];
      let unreadHistory: SequenceCoverage | undefined;
      let slidHistoryBridge: ContextEntry | undefined;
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
        // Active Context items (summary + retained messages) count toward the
        // same high/low watermarks as transcript messages. This keeps the
        // loaded history at or below the high watermark in the common case;
        // backward expansion or unusually large active contexts can still
        // leave the selector to trim further.
        const watermarks = resolveWatermarks(
          input.profile.maxHistoryMessages,
          input.profile.historyRetainMessages,
          active.items.length
        );
        const tailRead = await readTail(
          deps.sessions,
          sessionId,
          session,
          active,
          {
            windowStartSequence: historyWindowStart({
              anchor: active.transcriptAnchor,
              lastSequence: session.transcriptVersion,
              highWatermark: watermarks.high,
              lowWatermark: watermarks.low,
            }),
            maxHistoryMessages: input.profile.maxHistoryMessages,
            requireUserMessage: input.trigger.type === "user_input",
            currentTurnId: input.turnId,
          }
        );
        tail = tailRead.entries;
        unreadHistory = tailRead.unreadHistory;
        if (isCancelled(signal)) {
          throw new ContextError("cancelled", "context build was cancelled");
        }
        if (unreadHistory !== undefined) {
          const blockStride = Math.max(0, watermarks.high - watermarks.low);
          const bridgeReadLimit = Math.max(
            SLID_HISTORY_BRIDGE_READ_LIMIT,
            Math.min(MAX_SLID_HISTORY_BRIDGE_READ_LIMIT, blockStride - 10)
          );
          const skipped = await deps.sessions.getTranscriptEntries(sessionId, {
            fromSequence: Math.max(
              unreadHistory.fromSequence,
              unreadHistory.toSequence - bridgeReadLimit + 1
            ),
            toSequence: unreadHistory.toSequence,
          });
          slidHistoryBridge = buildSlidHistoryBridge(unreadHistory, skipped);
        }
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
        estimator: initialEstimator,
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
      // Tool disclosure guidance is caller-derived usage information for the
      // currently visible tool packages. It is composed into `system2` so it
      // stays inside the cached prefix across steady-state calls and only
      // changes when visible tool packages change.
      const runtimeGuidance = input.runtimeGuidance ?? "";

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

      const systemTokens = initialEstimator.estimateMessage({
        id: "ctx_system",
        role: "system",
        content: systemPrompt,
        createdAt: now,
      });
      const runtimeTokens = estimateRuntimeMessageTokens(
        baseRuntimeInstructions,
        runtimeGuidance,
        initialEstimator
      );
      const fixedTokens =
        systemTokens +
        runtimeTokens +
        tools.reduce(
          (total, tool) => total + initialEstimator.estimateTool(tool),
          0
        );
      if (fixedTokens > input.profile.budget.maxInputTokens) {
        throw budgetExhausted(
          "fixed prompt, tool, and guidance tokens exceed the input budget",
          {
            budget: input.profile.budget.maxInputTokens,
            fixedTokens,
          }
        );
      }

      // Retrieval is a Run snapshot: every Model Call in one Run sees the same
      // retrieved facts. New information reaches the Agent through its own
      // tool results, which append to history. A new Run or a different plan
      // retrieves again. An empty plan is a no-op and is not reported or
      // cached. A failed or cancelled build never defines the Run snapshot.
      const sourceCount =
        (input.retrievalPlan?.sources.length ?? 0) +
        (input.retrievalPlan?.requiredSources?.length ?? 0);
      // validateBuildRequest has already ensured both fields are arrays.
      const hasRetrievalSources = sourceCount > 0;
      const retrievalKey = `${sessionId}\u0000${input.runId}`;
      const planKey = JSON.stringify(input.retrievalPlan ?? null);
      // Model and reasoning settings partition the provider's cached prefixes.
      const cacheModelKey = JSON.stringify([
        input.model,
        input.reasoning?.enabled ?? false,
        input.reasoning?.effort ?? null,
      ]);
      const sessionAnchors = epochAnchors.get(sessionId);
      const cachedEpoch = sessionAnchors?.get(cacheModelKey);
      const hasLoadedSameRunMessage =
        active.items.some((item) =>
          isPostCall1RunMessage(item.message, input.runId)
        ) ||
        tail.some((entry) => isPostCall1RunMessage(entry.message, input.runId));
      let warmEpoch: EpochAnchorSnapshot | undefined;
      if (!hasRetrievalSources && input.retrievalPlan !== undefined && sessionAnchors !== undefined) {
        // Layouts are per key, but explicit zero-source calls can reuse the
        // session's latest recall. A discarded Call 1 may have used another key.
        const recent = [...sessionAnchors.values()].reverse();
        const isSameRunRetryBeforeHistory =
          !hasLoadedSameRunMessage && recent.some((epoch) => epoch.originRunId === input.runId);
        if (!isSameRunRetryBeforeHistory) {
          warmEpoch = recent.find((epoch) =>
            epoch.activeContextVersion === active.version && epoch.retrievedEntries.length > 0
          );
        }
      }
      const cachedRetrieval = hasRetrievalSources
        ? retrievalSnapshots.get(retrievalKey)
        : undefined;
      let retrieval: ContextRetrievalResult;
      let retrievalSnapshotStatus: RetrievalSnapshotStatus | undefined;
      if (
        cachedRetrieval !== undefined &&
        cachedRetrieval.planKey === planKey
      ) {
        retrieval = cachedRetrieval.result;
        retrievalSnapshotStatus = "reused";
      } else if (warmEpoch !== undefined) {
        retrieval = {
          entries: warmEpoch.retrievedEntries.map((entry) => ({ ...entry })),
          references: [...warmEpoch.retrievedReferences],
          unavailableSources: [],
          traces: [],
        };
        retrievalSnapshotStatus = undefined;
      } else {
        retrieval = await retriever.retrieve({
          sessionId,
          plan: input.retrievalPlan,
          signal,
        });
        retrievalSnapshotStatus = hasRetrievalSources ? "fresh" : undefined;
      }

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
          : applyProjectionPlan(groups, input.projection, initialEstimator);
      const effectiveGroups = projection?.groups ?? groups;

      const resolvedExecutions = await executionFacts(
        openRefs,
        deps.resolveExecutionStatus
      );
      // Retrieval, extraction and execution lookups above yield to callers that can
      // edit their tools. Only the remaining synchronous pass can memoize by identity.
      const buildEstimator = scaleTokenEstimator(sizing.estimator, calibrationFactor);
      const previousHistoryStart = historyStarts.get(sessionId);
      const activeThinkingGuidance = resolveActiveThinkingGuidance(
        input.reasoning,
        input.thinkingGuidance
      );
      const selection = selectContext({
        profile: input.profile,
        trigger: input.trigger,
        currentTurnId: input.turnId,
        focus: input.focus,
        signals: input.signals ?? [],
        groups: effectiveGroups,
        activeExecutions: resolvedExecutions,
        // Transcript quotes share the optional evidence budget and untrusted rendering.
        retrievedEntries: slidHistoryBridge === undefined
          ? extraction.entries
          : [slidHistoryBridge, ...extraction.entries],
        estimator: buildEstimator,
        fixedTokens,
        ...(previousHistoryStart === undefined
          ? {}
          : { previousHistoryStartGroupId: previousHistoryStart }),
        ...(activeThinkingGuidance === undefined
          ? {}
          : { thinkingGuidance: activeThinkingGuidance }),
        ...(hasLoadedSameRunMessage ? { isContinuationCall: true } : {}),
        now,
      });

      let intraRunStart = selection.history.length;
      while (
        intraRunStart > 0 &&
        isPostCall1RunMessage(
          selection.history[intraRunStart - 1]!,
          input.runId
        )
      ) {
        intraRunStart -= 1;
      }
      const hasPriorSameRunMessage = selection.history
        .slice(0, intraRunStart)
        .some((message) => isPostCall1RunMessage(message, input.runId));
      const isCall1OfRun =
        !hasPriorSameRunMessage && intraRunStart === selection.history.length;
      const isSameRunCall1Retry =
        isCall1OfRun && cachedEpoch?.originRunId === input.runId;
      const isCrossRunBoundary =
        isCall1OfRun &&
        cachedEpoch !== undefined &&
        cachedEpoch.originRunId !== input.runId;
      let priorRunsHistoryEnd = intraRunStart;
      while (
        priorRunsHistoryEnd > 0 &&
        selection.history[priorRunsHistoryEnd - 1]?.metadata?.runId ===
          input.runId
      ) {
        priorRunsHistoryEnd -= 1;
      }
      let anchorSplitAt: number | undefined;
      if (
        cachedEpoch !== undefined &&
        !isSameRunCall1Retry &&
        !hasPriorSameRunMessage &&
        cachedEpoch.activeContextVersion === active.version
      ) {
        if (cachedEpoch.anchorAfterMessageId === undefined) {
          if (
            unreadHistory === undefined &&
            selection.trimmedMessageIds.length === 0 &&
            selection.history.length > 0 &&
            selection.history[0]?.role === "assistant" &&
            selection.history[0]?.metadata?.runId === cachedEpoch.originRunId &&
            (!isCrossRunBoundary || priorRunsHistoryEnd >= 2)
          ) {
            anchorSplitAt = 0;
          }
        } else if (
          selection.history[0]?.id === cachedEpoch.anchorFirstHistoryId
        ) {
          const anchorIndex = selection.history.findIndex(
            (message) => message.id === cachedEpoch.anchorAfterMessageId
          );
          const candidateSplitAt = anchorIndex + 1;
          if (
            anchorIndex >= 0 &&
            candidateSplitAt < selection.history.length &&
            selection.history[candidateSplitAt]?.role === "assistant" &&
            (!isCrossRunBoundary ||
              priorRunsHistoryEnd - candidateSplitAt >= 2)
          ) {
            anchorSplitAt = candidateSplitAt;
          }
        }
      }

      // A valid split can still exceed this call's budget. Keep it available
      // for later calls, including when the Epoch opened with empty history.
      const canReplaceMidRunAnchor =
        anchorSplitAt === undefined &&
        !isCall1OfRun &&
        !hasPriorSameRunMessage &&
        cachedEpoch !== undefined;
      const isMidRunEpochReset =
        canReplaceMidRunAnchor &&
        (cachedEpoch.activeContextVersion !== active.version ||
          cachedEpoch.anchorFirstHistoryId !== selection.history[0]?.id);
      const isMidRunAnchorRetry =
        canReplaceMidRunAnchor &&
        cachedEpoch.originRunId === input.runId &&
        cachedEpoch.anchorAfterMessageId === selection.history.at(-1)?.id;

      // The protocol validator is read-only. A host validator receives a mutable
      // request, so its post-validation estimates need fresh message and tool views.
      const shareAssemblySizing = deps.validateModelRequest === validateModelRequest;
      const previousCache = cacheFingerprints.get(sessionId);
      const assembled = assembleContextForBuild(
        {
          sessionId,
          turnId: input.turnId,
          runId: input.runId,
          modelCallId: input.modelCallId,
          model: input.model,
          profile: input.profile,
          systemPrompt,
          runtimeInstructions: baseRuntimeInstructions,
          ...(runtimeGuidance.length === 0 ? {} : { runtimeGuidance }),
          history: selection.history,
          dynamicEntries: selection.dynamicEntries,
          splitVolatileTail: true,
          ...(anchorSplitAt !== undefined && cachedEpoch !== undefined
            ? {
                runAnchor: {
                  splitHistoryAt: anchorSplitAt,
                  content: cachedEpoch.content,
                  entriesById: cachedEpoch.entriesById,
                  ...(cachedEpoch.overlayPins === undefined
                    ? {}
                    : { overlayPins: cachedEpoch.overlayPins }),
                  previousDeltaRenderedById: cachedEpoch.lastDeltaRenderedById,
                  ...(isCrossRunBoundary
                    ? {
                        maxDeltaRatio: MAX_EPOCH_DELTA_RATIO,
                        captureSnapshotOnFallback: true,
                      }
                    : {}),
                },
              }
            : {}),
          tools,
          ...(input.reasoning === undefined
            ? {}
            : { reasoning: input.reasoning }),
          ...(input.thinkingGuidance === undefined
            ? {}
            : { thinkingGuidance: input.thinkingGuidance }),
          estimator: shareAssemblySizing ? buildEstimator : initialEstimator,
          validateModelRequest: deps.validateModelRequest,
          generateMessageId,
          now,
        },
        signal,
        shareAssemblySizing ? sizing.historicalViews : undefined,
        previousCache?.runPin
      );

      const sizedMessages = messagesForContextSizing(assembled.request.messages, sizing.historicalViews);
      const memo = previousCache?.memo ?? {};
      const cache = createCacheTrace({
        request: assembled.request,
        sizedMessages,
        memo,
        serializeJson: sizing.serializeJson,
        layout: assembled.layout,
        estimator: buildEstimator,
        ...(previousCache === undefined ? {} : { previous: previousCache.segments }),
      });
      // Calibration compares provider usage with the sum before per-item scaling and rounding.
      const baseEstimatedInputTokens = buildEstimator === sizing.estimator
        ? cache.totalTokens
        : sizedMessages.reduce((total, message) => total + sizing.estimator.estimateMessage(message), 0) +
          assembled.request.tools.reduce((total, tool) => total + sizing.estimator.estimateTool(tool), 0);
      assembled.request.metadata = {
        ...assembled.request.metadata,
        estimatedInputTokens: baseEstimatedInputTokens,
      };
      rememberBounded(
        cacheFingerprints,
        sessionId,
        { segments: cache.segments, memo, runPin: assembled.runPin },
        MAX_TRACKED_CACHE_SESSIONS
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
      for (const message of messagesForContextSizing(selection.history, sizing.historicalViews)) {
        const full = buildEstimator.estimateMessage(message);
        const skeleton = sizing.heuristic && !message.content && !message.reasoningContent
          ? full
          : buildEstimator.estimateMessage({
              ...message,
              content: "",
              reasoningContent: undefined,
            });
        const body = full - skeleton;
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
          (total, entry) => total + estimateEntryTokens(entry, buildEstimator),
          0
        );
      const otherDynamicEntryTokens = selection.dynamicEntries
        .filter((entry) => entry.origin !== "focus")
        .reduce(
          (total, entry) => total + estimateEntryTokens(entry, buildEstimator),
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
          tokenCount: estimateEntryTokens(entry, buildEstimator),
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
          tokenCount: estimateEntryTokens(item.entry, buildEstimator),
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

      const droppedById = new Map(
        selection.droppedGroups.map((item) => [item.groupId, item.reason]),
      );
      const trimCounts = new Map<ContextHistoryTrimReasonKind, number>();
      for (const group of groups) {
        const reason = droppedById.get(group.id);
        if (reason === undefined) {
          continue;
        }
        trimCounts.set(
          reason,
          (trimCounts.get(reason) ?? 0) + group.messages.length,
        );
      }
      const sequenceById = new Map<string, number>();
      for (const item of active.items) {
        if (item.transcriptSequence !== undefined) {
          sequenceById.set(item.message.id, item.transcriptSequence);
        }
      }
      for (const entry of tail) {
        sequenceById.set(entry.message.id, entry.sequence);
      }
      const firstHistoryMessage = selection.history[0];
      const firstHistorySequence =
        firstHistoryMessage === undefined
          ? undefined
          : sequenceById.get(firstHistoryMessage.id);
      const historyTrace: ContextHistoryTrace = {
        ...(firstHistoryMessage === undefined
          ? {}
          : { firstMessageId: firstHistoryMessage.id }),
        ...(firstHistorySequence === undefined
          ? {}
          : { firstTranscriptSequence: firstHistorySequence }),
        messageCount: selection.history.length,
        trimmedMessageCount: selection.trimmedMessageIds.length,
        ...(trimCounts.size === 0
          ? {}
          : {
              trimReasons: [...trimCounts.entries()].map(
                ([reason, messageCount]) => ({ reason, messageCount }),
              ),
            }),
      };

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
        history: historyTrace,
        ...(retrievalSnapshotStatus === undefined
          ? {}
          : { retrievalSnapshotStatus }),
        ...(calibrationFactor === 1
          ? {}
          : {
              tokenCalibration: {
                factor: calibrationFactor,
                estimatedInputTokens: baseEstimatedInputTokens,
              },
            }),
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
        cache,
        builtAt,
        durationMs: Math.max(0, builtAt - startedAt),
      };
      const trace = applyTrackerSections(tracker, baseTrace);

      // Only a successful build defines the Run's retrieval snapshot, so a
      // failed or cancelled attempt cannot freeze partial results.
      if (retrievalSnapshotStatus !== undefined) {
        rememberBounded(
          retrievalSnapshots,
          retrievalKey,
          { planKey, result: retrieval },
          MAX_TRACKED_RETRIEVAL_SNAPSHOTS
        );
      }
      const snapshotRetrieval = () => ({
        retrievedEntries: extraction.entries.map((entry) => ({ ...entry })),
        retrievedReferences: mergeDocumentRefs(retrieval.references, extraction.references),
      });
      const pruneStaleAnchors = () => {
        if (sessionAnchors === undefined) return;
        const firstHistoryId = selection.history[0]?.id;
        for (const [key, epoch] of sessionAnchors) {
          if (
            epoch.activeContextVersion !== active.version ||
            (firstHistoryId !== undefined &&
              epoch.anchorFirstHistoryId !== undefined &&
              epoch.anchorFirstHistoryId !== firstHistoryId)
          ) {
            sessionAnchors.delete(key);
          }
        }
      };
      const rememberEpoch = (epoch: EpochAnchorSnapshot) => {
        const anchors = sessionAnchors ?? new Map<string, EpochAnchorSnapshot>();
        rememberBounded(anchors, cacheModelKey, epoch, MAX_EPOCH_ANCHORS_PER_SESSION);
        rememberBounded(epochAnchors, sessionId, anchors, MAX_TRACKED_EPOCH_ANCHORS);
      };
      // A new split already has a layout.runAnchor on the call that opens the Epoch.
      if (assembled.tailSnapshot !== undefined) {
        pruneStaleAnchors();
        rememberEpoch({
          originRunId: input.runId,
          activeContextVersion: active.version,
          ...(selection.history.length === 0
            ? {}
            : {
                anchorFirstHistoryId: selection.history[0]!.id,
                anchorAfterMessageId: selection.history.at(-1)!.id,
              }),
          ...assembled.tailSnapshot,
          ...snapshotRetrieval(),
        });
      } else if (
        cachedEpoch !== undefined &&
        anchorSplitAt !== undefined &&
        assembled.layout.runAnchor === assembled.layout.historyStart + anchorSplitAt
      ) {
        // A temporary fallback can also emit an anchor, but at the end of history.
        const appendedPin = assembled.appendedOverlayPin;
        let entriesById = cachedEpoch.entriesById;
        let overlayPins = cachedEpoch.overlayPins;
        if (appendedPin !== undefined) {
          const mergedEntries = new Map(cachedEpoch.entriesById);
          for (const [entryId, snapshot] of appendedPin.pinnedEntriesById) {
            mergedEntries.set(entryId, snapshot);
          }
          for (const entryId of appendedPin.clearedIds ?? []) {
            mergedEntries.delete(entryId);
          }
          entriesById = mergedEntries;
          overlayPins = [
            ...(cachedEpoch.overlayPins ?? []),
            {
              splitHistoryAt: appendedPin.splitHistoryAt,
              content: appendedPin.content,
            },
          ];
        }
        // Promoting a layout must not make its older recall the newest one again.
        const recall = hasRetrievalSources ? snapshotRetrieval() : warmEpoch ?? cachedEpoch;
        rememberEpoch({
          ...cachedEpoch,
          entriesById,
          ...(overlayPins === undefined ? {} : { overlayPins }),
          lastDeltaRenderedById: assembled.reusedAnchorDeltaById,
          retrievedEntries: recall.retrievedEntries,
          retrievedReferences: recall.retrievedReferences,
        });
      } else if (isCall1OfRun || isMidRunEpochReset || isMidRunAnchorRetry) {
        sessionAnchors?.delete(cacheModelKey);
        pruneStaleAnchors();
        if (sessionAnchors?.size === 0) epochAnchors.delete(sessionId);
      } else if (cachedEpoch?.lastDeltaRenderedById !== undefined) {
        // A temporary fallback keeps the anchor but breaks consecutive delta observations.
        sessionAnchors?.set(cacheModelKey, { ...cachedEpoch, lastDeltaRenderedById: undefined });
      }
      // The token boundary is in-memory. After a restart the first build
      // recomputes it from the full candidates by trimming to the low
      // watermark; later builds hold the returned start.
      if (selection.historyStartGroupId === undefined) {
        historyStarts.delete(sessionId);
      } else {
        rememberBounded(
          historyStarts,
          sessionId,
          selection.historyStartGroupId,
          MAX_TRACKED_HISTORY_STARTS
        );
      }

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
