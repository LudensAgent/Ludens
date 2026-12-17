import type { SessionId, TurnId } from "@ludensagent/core/protocol/ids.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { TranscriptEntry } from "@ludensagent/core/session/types.ts";
import { resolveWatermarks } from "@ludensagent/core/context/profile.ts";
import {
  historyWindowStart,
  readTail,
} from "@ludensagent/core/context/tail.ts";
import {
  contentHashOf,
  encodeArtifactId,
} from "@ludensagent/core/context-state/artifact-access.ts";
import { retainedConclusionIssue } from "@ludensagent/core/context-state/projection-conclusions.ts";
import {
  CONTEXT_STATE_TOOL_NAMES,
  type ContextArtifactAccess,
} from "@ludensagent/core/context-state/types.ts";
import type {
  WorkingContext,
  WorkingContextStore,
} from "@ludensagent/core/context-state/workspace-types.ts";
import {
  projectedContentIsBounded,
  renderProjectedToolContent,
  MAX_PROJECTION_CONSTRAINTS,
  MAX_PROJECTION_FINDINGS,
  MAX_PROJECTION_NOTES,
  MAX_PROJECTION_REFS,
  MAX_PROJECTION_RANGES,
  MAX_PROJECTION_UNCERTAINTIES,
} from "@ludensagent/core/context/projection.ts";
import type {
  ContextProjectedFreshness,
  ContextProjectionDecisionStore,
  ContextProjectionEntry,
  ContextProjectionPlan,
} from "@ludensagent/core/context/types.ts";

export const DEFAULT_BOUNDARY_KEEP_RECENT_MESSAGES = 8;

const MAX_TRACKED_BOUNDARY_SESSIONS = 64;

/**
 * Tracks monotonic history-window boundaries per `(sessionId, highWatermark)`
 * so deferred projection only folds older tool results when that window
 * geometry's start advances (which already rebuilds its history prefix at
 * `history@0`). Keying by `highWatermark` ensures a narrow `fast` Run's window
 * shift never folds messages inside a wider `deliberate` Run's unshifted cache.
 */
export interface ProjectionBoundaryTracker {
  resolveCutoff(input: {
    readonly sessionId: SessionId;
    readonly highWatermark: number;
    readonly windowStartSequence: number;
    readonly lastSequence: number;
    readonly keepRecentMessages: number;
  }): number;
}

export function createProjectionBoundaryTracker(): ProjectionBoundaryTracker {
  const states = new Map<
    string,
    { maxWindowStart: number; cutoffSequence: number }
  >();
  return {
    resolveCutoff({
      sessionId,
      highWatermark,
      windowStartSequence,
      lastSequence,
      keepRecentMessages,
    }) {
      const keep = Math.max(0, Math.floor(keepRecentMessages));
      const key = `${sessionId}\u0000${highWatermark}`;
      const existing = states.get(key);
      if (existing === undefined) {
        // Cold start already past sequence 1 (e.g. session restore) starts a
        // fresh cache prefix, so older history beyond the recent tail can fold
        // immediately and stay frozen until the next window slide.
        const initialCutoff =
          windowStartSequence > 1
            ? Math.max(0, lastSequence - keep)
            : 0;
        if (states.size >= MAX_TRACKED_BOUNDARY_SESSIONS) {
          const oldest = states.keys().next().value;
          if (oldest !== undefined) {
            states.delete(oldest);
          }
        }
        states.set(key, {
          maxWindowStart: windowStartSequence,
          cutoffSequence: initialCutoff,
        });
        return initialCutoff;
      }
      // Promote in LRU order.
      states.delete(key);
      if (windowStartSequence > existing.maxWindowStart) {
        const nextCutoff = Math.max(
          existing.cutoffSequence,
          Math.max(0, lastSequence - keep)
        );
        states.set(key, {
          maxWindowStart: windowStartSequence,
          cutoffSequence: nextCutoff,
        });
        return nextCutoff;
      }
      states.set(key, existing);
      return existing.cutoffSequence;
    },
  };
}

export interface ProjectionBoundaryOptions {
  readonly minProjectedChars: number;
  readonly keepRecentMessages?: number;
  readonly tracker: ProjectionBoundaryTracker;
}

export interface ProjectionPlanOptions {
  minProjectedChars: number;
  maxEntries: number;
  boundary?: ProjectionBoundaryOptions;

  /**
   * First-seen decisions for this Session. Present means a message is
   * projected the same way on every later build while the decision remains
   * verifiable; absent keeps the stateless behavior.
   */
  decisions?: ContextProjectionDecisionStore;
}

export interface ProjectionPlanDeps {
  sessions: Pick<
    SessionManager,
    "get" | "getTranscriptEntries" | "getActiveContext"
  >;
  workspace?: Pick<
    WorkingContextStore,
    "getActive" | "hasPublishedOperation"
  >;
  artifactAccess?: Pick<ContextArtifactAccess, "projectHandle">;
  options: ProjectionPlanOptions;

  /**
   * Same tail window P3 uses when there is no Active Context. Defaults match
   * the fast profile; the runtime always passes its resolved profile value.
   */
  window?: {
    maxHistoryMessages?: number;
    historyRetainMessages?: number;
    requireUserMessage?: boolean;
    currentTurnId?: TurnId;
  };
}

/**
 * An explicit stop when the request's eligible projection set exceeds the
 * configured bound. The build must not silently restore older bodies to
 * compensate; the caller can compact, hand off, or raise the bound.
 */
export class ProjectionPlanLimitError extends Error {
  readonly code = "projection_limit";
  readonly eligible: number;
  readonly limit: number;

  constructor(eligible: number, limit: number) {
    super(
      `projection candidates exceed the configured limit (${eligible} > ${limit})`
    );
    this.name = "ProjectionPlanLimitError";
    this.eligible = eligible;
    this.limit = limit;
  }
}

function coverageCovers(
  workspace: WorkingContext | null,
  artifactRef: string,
  contentHash: string,
  range: { offset: number; endOffset: number }
): boolean {
  return (workspace?.coverage?.reviewedRefs ?? []).some(
    (ref) =>
      ref.ref === artifactRef &&
      (ref.contentHash === undefined || ref.contentHash === contentHash) &&
      (ref.ranges ?? []).some(
        (candidate) =>
          candidate.offset <= range.offset &&
          candidate.endOffset >= range.endOffset
      )
  );
}

function findingEntries(
  workspace: WorkingContext,
  artifactRef: string
) {
  return workspace.findings
    .filter((finding) => finding.evidenceRefs.includes(artifactRef))
    .slice(0, MAX_PROJECTION_FINDINGS)
    .map((finding) => ({
      id: finding.id,
      statement: finding.statement,
      kind: finding.kind,
      evidenceRefs: finding.evidenceRefs.slice(0, MAX_PROJECTION_REFS),
      evidence: (
        (finding.evidence ??
          finding.evidenceRefs.map((ref) => ({ ref }))) as Array<{
          ref: string;
          contentHash?: string;
          ranges?: Array<{ offset: number; endOffset: number }>;
          freshness?: ContextProjectedFreshness;
        }>
      )
        .slice(0, MAX_PROJECTION_REFS)
        .map((ref) => ({
          ref: ref.ref,
          ...(ref.contentHash === undefined
            ? {}
            : { contentHash: ref.contentHash }),
          ...(ref.ranges === undefined
            ? {}
            : { ranges: ref.ranges.slice(0, MAX_PROJECTION_RANGES) }),
          ...(ref.freshness === undefined
            ? {}
            : { freshness: ref.freshness }),
        })),
      ...(finding.assumptions === undefined
        ? {}
        : {
            assumptions: finding.assumptions.slice(0, MAX_PROJECTION_NOTES),
          }),
      ...(finding.applicability === undefined
        ? {}
        : {
            applicability: finding.applicability.slice(
              0,
              MAX_PROJECTION_NOTES
            ),
          }),
    }));
}

function constraintEntries(
  workspace: WorkingContext,
  artifactRef: string
) {
  return workspace.constraints
    .filter((constraint) => constraint.evidenceRefs.includes(artifactRef))
    .slice(0, MAX_PROJECTION_CONSTRAINTS)
    .map((constraint) => ({
      id: constraint.id,
      text: constraint.text,
      evidenceRefs: constraint.evidenceRefs.slice(0, MAX_PROJECTION_REFS),
      evidence: (
        (constraint.evidence ??
          constraint.evidenceRefs.map((ref) => ({ ref }))) as Array<{
          ref: string;
          contentHash?: string;
          ranges?: Array<{ offset: number; endOffset: number }>;
          freshness?: ContextProjectedFreshness;
        }>
      )
        .slice(0, MAX_PROJECTION_REFS)
        .map((ref) => ({
          ref: ref.ref,
          ...(ref.contentHash === undefined
            ? {}
            : { contentHash: ref.contentHash }),
          ...(ref.ranges === undefined
            ? {}
            : { ranges: ref.ranges.slice(0, MAX_PROJECTION_RANGES) }),
          ...(ref.freshness === undefined
            ? {}
            : { freshness: ref.freshness }),
        })),
    }));
}

function createDistilledEntry(
  base: Omit<ContextProjectionEntry, "presentation">,
  workspace: WorkingContext,
  findings: ReturnType<typeof findingEntries>,
  constraints: ReturnType<typeof constraintEntries>,
  message: MindMessage,
  contentLength: number
): ContextProjectionEntry | undefined {
  const candidate: ContextProjectionEntry = {
    ...base,
    presentation: "distilled",
    workspaceId: workspace.workspaceId,
    workspaceRevision: workspace.revision,
    findings,
    constraints,
    uncertainties: workspace.uncertainties.slice(
      0,
      MAX_PROJECTION_UNCERTAINTIES
    ),
  };
  const rendered = renderProjectedToolContent(candidate, message);
  return projectedContentIsBounded(rendered) &&
    rendered.length < contentLength
    ? candidate
    : undefined;
}

function createReferenceEntry(
  base: Omit<ContextProjectionEntry, "presentation">,
  message: MindMessage,
  contentLength: number
): ContextProjectionEntry | undefined {
  const candidate: ContextProjectionEntry = {
    ...base,
    presentation: "reference",
  };
  return renderProjectedToolContent(candidate, message).length < contentLength
    ? candidate
    : undefined;
}

function decisionStillVerified(
  entry: ContextProjectionEntry,
  workspace: WorkingContext | null,
  isPage: boolean
): boolean {
  const workspaceMatches =
    workspace !== null &&
    entry.workspaceId !== undefined &&
    entry.workspaceId === workspace.workspaceId;
  if (isPage) {
    if (!workspaceMatches || workspace === null) {
      return false;
    }
    if (
      entry.artifactContentHash === undefined ||
      entry.pageRange === undefined
    ) {
      return false;
    }
    if (
      !coverageCovers(
        workspace,
        entry.artifactRef,
        entry.artifactContentHash,
        entry.pageRange
      )
    ) {
      return false;
    }
  }
  if (entry.presentation !== "distilled") {
    return true;
  }
  if (!workspaceMatches || workspace === null) {
    return false;
  }
  if (
    !isPage &&
    workspace.releaseCandidates?.includes(entry.artifactRef) !== true
  ) {
    return false;
  }
  return retainedConclusionIssue(entry, workspace) === undefined;
}

/**
 * Reuses the first-seen projection while it stays verifiable. A workspace
 * revision advance only refreshes the verification field, not the rendered
 * content. If the workspace no longer supports the decision (for example a
 * removed finding), the fresh projection replaces it.
 */
function applyDecision(input: {
  decisions: ContextProjectionDecisionStore | undefined;
  messageId: string;
  sourceContentHash: string;
  sourceSequence: number;
  workspace: WorkingContext | null;
  computed: ContextProjectionEntry | undefined;
}): ContextProjectionEntry | undefined {
  const decisions = input.decisions;
  if (decisions === undefined) {
    return input.computed;
  }
  const stored = decisions.get(input.messageId);
  if (
    stored !== undefined &&
    stored.sourceContentHash === input.sourceContentHash &&
    stored.sourceSequence === input.sourceSequence &&
    decisionStillVerified(
      stored,
      input.workspace,
      stored.pageRange !== undefined
    )
  ) {
    // Pages carry a workspace revision regardless of presentation; the
    // verifier requires it to equal the active revision on every page entry.
    const needsRevision =
      stored.presentation === "distilled" || stored.pageRange !== undefined;
    return needsRevision && input.workspace !== null
      ? { ...stored, workspaceRevision: input.workspace.revision }
      : stored;
  }
  if (input.computed !== undefined) {
    decisions.set(input.messageId, input.computed);
  }
  return input.computed;
}

/**
 * Builds one bounded projection snapshot from the same candidate messages P3
 * groups: the Active Context plus P3's shared readTail window. Every eligible
 * large result is projected; the configured bound is an explicit failure, not
 * a silent reason to restore a previously reduced body.
 *
 * Context-management results are excluded except a Reader page whose range is
 * already covered by published workspace coverage and whose read happened in
 * an earlier Model Call than the Assistant Tool Call that issued a published
 * commit. That page is consumed: its body was read, a later model step
 * committed covering conclusions, and the projection can point back to the
 * original artifact without creating a new artifact. A same-batch
 * read-and-commit never consumes the page the batch itself produced.
 */
export async function buildProjectionPlan(
  deps: ProjectionPlanDeps,
  sessionId: SessionId
): Promise<ContextProjectionPlan | undefined> {
  const session = await deps.sessions.get(sessionId);
  if (session === null) {
    return undefined;
  }
  const active = await deps.sessions.getActiveContext(sessionId);
  const requestedHigh = deps.window?.maxHistoryMessages ?? 10;
  const watermarks = resolveWatermarks(
    requestedHigh,
    deps.window?.historyRetainMessages,
    active.items.length
  );
  const windowStartSequence = historyWindowStart({
    anchor: active.transcriptAnchor,
    lastSequence: session.transcriptVersion,
    highWatermark: watermarks.high,
    lowWatermark: watermarks.low,
  });
  const boundary = deps.options.boundary;
  const boundaryCutoff =
    boundary !== undefined
      ? boundary.tracker.resolveCutoff({
          sessionId,
          highWatermark: watermarks.high,
          windowStartSequence,
          lastSequence: session.transcriptVersion,
          keepRecentMessages:
            boundary.keepRecentMessages ?? DEFAULT_BOUNDARY_KEEP_RECENT_MESSAGES,
        })
      : 0;
  const tailRead = await readTail(deps.sessions, sessionId, session, active, {
    windowStartSequence,
    maxHistoryMessages: requestedHigh,
    requireUserMessage: deps.window?.requireUserMessage ?? false,
    currentTurnId: deps.window?.currentTurnId,
  });
  const tail = tailRead.entries;
  const byMessageId = new Map<string, TranscriptEntry>();
  for (const item of active.items) {
    if (item.transcriptSequence === undefined) {
      continue;
    }
    byMessageId.set(item.message.id, {
      sequence: item.transcriptSequence,
      message: item.message,
      appendedAt: 0,
    });
  }
  for (const entry of tail) {
    byMessageId.set(entry.message.id, entry);
  }
  const candidates = [...byMessageId.values()].sort(
    (left, right) => right.sequence - left.sequence
  );
  const workspace =
    deps.workspace === undefined
      ? null
      : await deps.workspace.getActive(sessionId);
  const commitCallSequences = new Map<string, number>();
  for (const entry of candidates) {
    if (entry.message.role !== "assistant") {
      continue;
    }
    for (const call of entry.message.toolCalls ?? []) {
      if (call.name === CONTEXT_STATE_TOOL_NAMES.commit) {
        commitCallSequences.set(call.id, entry.sequence);
      }
    }
  }
  const commitSequences: number[] = [];
  if (workspace !== null) {
    for (const entry of candidates) {
      const message = entry.message;
      const metadata = message.metadata;
      if (
        message.role !== "tool" ||
        metadata?.toolName !== CONTEXT_STATE_TOOL_NAMES.commit ||
        metadata.toolResultStatus !== "completed" ||
        metadata.status !== "accepted_pending_commit" ||
        metadata.workspaceId !== workspace.workspaceId ||
        typeof message.toolCallId !== "string"
      ) {
        continue;
      }
      const callSequence = commitCallSequences.get(message.toolCallId);
      if (callSequence === undefined) {
        continue;
      }
      const published = await deps.workspace?.hasPublishedOperation(
        sessionId,
        workspace.workspaceId,
        message.toolCallId
      );
      // Only a commit whose operation reached the workspace operation log and
      // whose Assistant Tool Call was made in a later Model Call can consume a
      // page; a pending/retired candidate or a same-batch commit cannot.
      if (published === true) {
        commitSequences.push(callSequence);
      }
    }
  }
  const entries: ContextProjectionEntry[] = [];
  const artifactHandleOf = (artifactRef: string): string | undefined =>
    deps.artifactAccess?.projectHandle?.(artifactRef, { sessionId });
  const recordDecision = (
    messageId: string,
    sourceContentHash: string,
    sourceSequence: number,
    computed: ContextProjectionEntry | undefined
  ): void => {
    const decided = applyDecision({
      decisions: deps.options.decisions,
      messageId,
      sourceContentHash,
      sourceSequence,
      workspace,
      computed,
    });
    if (decided !== undefined) {
      entries.push(decided);
    }
  };
  for (const entry of candidates) {
    const message = entry.message;
    if (message.role !== "tool") {
      continue;
    }
    if (message.metadata?.toolResultStatus !== "completed") {
      continue;
    }
    const content = message.content ?? "";
    const effectiveMinChars =
      boundaryCutoff > 0 &&
      boundary !== undefined &&
      entry.sequence <= boundaryCutoff
        ? boundary.minProjectedChars
        : deps.options.minProjectedChars;
    if (content.length < effectiveMinChars) {
      // Preserve previously recorded first-seen projections monotonically even
      // when another mode's boundary cutoff raises effectiveMinChars, so
      // cross-mode switches never un-fold a reference back to full inline and
      // invalidate the shared KV-cache prefix.
      const stored = deps.options.decisions?.get(message.id);
      if (stored !== undefined) {
        recordDecision(
          message.id,
          contentHashOf(content),
          entry.sequence,
          undefined
        );
      }
      continue;
    }
    const metadata = message.metadata;
    const isPage = metadata?.contextArtifactPage === true;
    if (isPage) {
      const artifactRef = metadata.artifactId;
      const artifactContentHash = metadata.contentHash;
      const pageOffset = metadata.pageOffset;
      const pageEndOffset = metadata.pageEndOffset;
      if (
        typeof artifactRef !== "string" ||
        typeof artifactContentHash !== "string" ||
        typeof pageOffset !== "number" ||
        typeof pageEndOffset !== "number" ||
        workspace === null ||
        !coverageCovers(workspace, artifactRef, artifactContentHash, {
          offset: pageOffset,
          endOffset: pageEndOffset,
        })
      ) {
        // Not covered yet: this is still the page the Agent just read.
        continue;
      }
      const consumedAfterSequence = commitSequences
        .filter((sequence) => sequence > entry.sequence)
        .sort((left, right) => right - left)[0];
      if (consumedAfterSequence === undefined) {
        // A new read after the last published commit must be presented in
        // full at least once; a later commit may consume it.
        continue;
      }
      const artifactHandle = artifactHandleOf(artifactRef);
      const base: Omit<ContextProjectionEntry, "presentation"> = {
        sourceMessageId: message.id,
        sourceSequence: entry.sequence,
        sourceContentHash: contentHashOf(content),
        artifactRef,
        ...(artifactHandle === undefined ? {} : { artifactHandle }),
        artifactContentHash,
        pageRange: { offset: pageOffset, endOffset: pageEndOffset },
        consumedAfterSequence,
        readTool: CONTEXT_STATE_TOOL_NAMES.read,
        workspaceId: workspace.workspaceId,
        workspaceRevision: workspace.revision,
      };
      const findings = findingEntries(workspace, artifactRef);
      const constraints = constraintEntries(workspace, artifactRef);
      const distilled =
        findings.length > 0 || constraints.length > 0
          ? createDistilledEntry(
              base,
              workspace,
              findings,
              constraints,
              message,
              content.length
            )
          : undefined;
      const projected =
        distilled ??
        createReferenceEntry(base, message, content.length);
      recordDecision(
        message.id,
        base.sourceContentHash,
        entry.sequence,
        projected
      );
      continue;
    }
    const toolName = metadata?.toolName;
    if (
      toolName === CONTEXT_STATE_TOOL_NAMES.read ||
      toolName === CONTEXT_STATE_TOOL_NAMES.workspace ||
      toolName === CONTEXT_STATE_TOOL_NAMES.commit
    ) {
      continue;
    }
    const contentHash = contentHashOf(content);
    const artifactRef = encodeArtifactId(sessionId, message.id, contentHash);
    const artifactHandle = artifactHandleOf(artifactRef);
    const base: Omit<ContextProjectionEntry, "presentation"> = {
      sourceMessageId: message.id,
      sourceSequence: entry.sequence,
      sourceContentHash: contentHash,
      artifactRef,
      ...(artifactHandle === undefined ? {} : { artifactHandle }),
      readTool: CONTEXT_STATE_TOOL_NAMES.read,
    };
    let projected: ContextProjectionEntry | undefined;
    if (
      workspace !== null &&
      workspace.releaseCandidates?.includes(artifactRef) === true
    ) {
      const findings = findingEntries(workspace, artifactRef);
      const constraints = constraintEntries(workspace, artifactRef);
      if (findings.length > 0 || constraints.length > 0) {
        projected = createDistilledEntry(
          base,
          workspace,
          findings,
          constraints,
          message,
          content.length
        );
      }
    }
    projected ??= createReferenceEntry(base, message, content.length);
    recordDecision(message.id, contentHash, entry.sequence, projected);
  }
  if (entries.length > deps.options.maxEntries) {
    throw new ProjectionPlanLimitError(
      entries.length,
      deps.options.maxEntries
    );
  }
  if (entries.length === 0) {
    return undefined;
  }
  return {
    version: 1,
    ...(workspace === null
      ? {}
      : {
          workspaceId: workspace.workspaceId,
          workspaceRevision: workspace.revision,
        }),
    entries,
  };
}
