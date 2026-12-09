import { isDeepStrictEqual } from "node:util";

import {
  isNonEmptyString,
  isNonNegativeInteger,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import { isSummaryMessage } from "@ludensagent/core/protocol/message.ts";
import { parseActiveContextSnapshot } from "@ludensagent/core/session/active-context-store.ts";
import { isCheckpointReason } from "@ludensagent/core/session/checkpoint-utils.ts";
import { SessionError, invalidInput } from "@ludensagent/core/session/errors.ts";
import { checkToolPairing } from "@ludensagent/core/session/message-validation.ts";
import { assertSafePathSegment } from "@ludensagent/core/session/session-io.ts";
import type { CheckpointStore, SessionStores, TranscriptLookup } from "@ludensagent/core/session/storage.ts";
import type {
  ActiveContextItem,
  ActiveContextSnapshot,
  CheckpointDraft,
  CheckpointId,
  ContextCheckpoint,
  DiagnosticNote,
  DocumentReference,
  MindMessage,
  MindSession,
  SessionId,
  TranscriptEntry,
} from "@ludensagent/core/session/types.ts";

export type RestoreRepair = DiagnosticNote;

type TranscriptMessages = TranscriptEntry[] | Pick<TranscriptLookup, "has" | "get">;

function messagesById(transcript: TranscriptMessages) {
  if (!Array.isArray(transcript)) return transcript;
  const messages = new Map<string, TranscriptEntry>();
  for (const entry of transcript) messages.set(entry.message.id, entry);
  return messages;
}

function invalidMessage(message: string): SessionError {
  return new SessionError("invalid_message", message);
}


export function sameMessageCopy(
  item: MindMessage,
  transcript: MindMessage
): boolean {
  const itemMeta = item.metadata;
  const transcriptMeta = transcript.metadata;
  return (
    item.role === transcript.role &&
    item.content === transcript.content &&
    item.reasoningContent === transcript.reasoningContent &&
    item.toolCallId === transcript.toolCallId &&
    item.createdAt === transcript.createdAt &&
    isDeepStrictEqual(item.toolCalls ?? [], transcript.toolCalls ?? []) &&
    itemMeta?.toolResultStatus === transcriptMeta?.toolResultStatus &&
    itemMeta?.externalExecutionId === transcriptMeta?.externalExecutionId &&
    itemMeta?.synthetic === transcriptMeta?.synthetic &&
    itemMeta?.kind === transcriptMeta?.kind &&
    itemMeta?.contextArtifactPage === transcriptMeta?.contextArtifactPage
  );
}

export async function nextActiveContextVersion(
  stores: SessionStores,
  sessionId: SessionId,
  currentVersion: number
): Promise<number> {
  const maxCheckpointVersion = await stores.checkpoints.maxVersion(sessionId);
  return Math.max(currentVersion, maxCheckpointVersion) + 1;
}

function validateDocumentRefs(refs: DocumentReference[]): void {
  const ids = new Set<string>();
  for (const [index, ref] of refs.entries()) {
    if (ids.has(ref.id)) {
      throw invalidMessage(`documentRefs[${index}] has duplicate id ${ref.id}`);
    }
    ids.add(ref.id);
    if (!isNonEmptyString(ref.id)) {
      throw invalidMessage(`documentRefs[${index}].id is invalid`);
    }
    if (!isNonEmptyString(ref.documentId)) {
      throw invalidMessage(
        `documentRefs[${index}].documentId is invalid`
      );
    }
    if (!isNonEmptyString(ref.contentHash)) {
      throw invalidMessage(
        `documentRefs[${index}].contentHash is invalid`
      );
    }
    if (
      ref.source !== "skill" &&
      ref.source !== "knowledge" &&
      ref.source !== "file"
    ) {
      throw invalidMessage(`documentRefs[${index}].source is invalid`);
    }
  }
}

function validateSummaryCoverage(items: ActiveContextItem[]): void {
  const ranges: Array<{ from: number; to: number; id: string }> = [];
  for (const item of items) {
    if (item.coversSequences === undefined) {
      continue;
    }
    const { fromSequence, toSequence } = item.coversSequences;
    if (fromSequence > toSequence) {
      throw invalidMessage(
        `summary ${item.message.id} coversSequences is inverted`
      );
    }
    for (const range of ranges) {
      if (fromSequence <= range.to && range.from <= toSequence) {
        throw invalidMessage(
          `summary ${item.message.id} coverage overlaps ${range.id}`
        );
      }
    }
    ranges.push({
      from: fromSequence,
      to: toSequence,
      id: item.message.id,
    });
  }
}

export async function validateActiveContextSnapshot(
  snapshot: ActiveContextSnapshot,
  session: MindSession,
  transcriptEntries: TranscriptMessages,
  checkpoints: CheckpointStore,
  options: { allowCheckpointId?: CheckpointId } = {}
): Promise<void> {
  if (snapshot.sessionId !== session.id) {
    throw invalidMessage("snapshot.sessionId does not match the session");
  }
  if (
    !isNonNegativeInteger(snapshot.transcriptAnchor) ||
    snapshot.transcriptAnchor > session.transcriptVersion
  ) {
    throw invalidMessage("snapshot.transcriptAnchor is out of range");
  }

  const transcriptById = messagesById(transcriptEntries);

  const itemIds = new Set<string>();
  for (const [index, item] of snapshot.items.entries()) {
    const label = `items[${index}]`;
    const message = item.message;
    if (itemIds.has(message.id)) {
      throw invalidMessage(`${label} has duplicate message id ${message.id}`);
    }
    itemIds.add(message.id);

    if (message.metadata?.sessionId !== undefined &&
        message.metadata.sessionId !== session.id) {
      throw invalidMessage(
        `${label}.message metadata.sessionId does not match the session`
      );
    }

    if (isSummaryMessage(message)) {
      if (message.metadata?.kind !== "summary") {
        throw invalidMessage(
          `${label} uses the summary id prefix without kind summary`
        );
      }
      if (message.metadata.synthetic !== true) {
        throw invalidMessage(`${label} summary message must be synthetic`);
      }
      if (!message.id.startsWith("sum_")) {
        throw invalidMessage(`${label} summary message must use the sum_ prefix`);
      }
      if (transcriptById.has(message.id)) {
        throw invalidMessage(`${label} summary message appears in the transcript`);
      }
      if (item.transcriptSequence !== undefined) {
        throw invalidMessage(`${label} summary must not have transcriptSequence`);
      }
      if (item.coversSequences !== undefined) {
        const { fromSequence, toSequence } = item.coversSequences;
        if (
          fromSequence < 1 ||
          toSequence > snapshot.transcriptAnchor ||
          fromSequence > toSequence
        ) {
          throw invalidMessage(`${label} coversSequences is out of range`);
        }
      }
    } else {
      if (item.transcriptSequence === undefined) {
        throw invalidMessage(`${label} must have transcriptSequence`);
      }
      if (item.transcriptSequence > snapshot.transcriptAnchor) {
        throw invalidMessage(
          `${label} transcriptSequence is beyond the snapshot anchor`
        );
      }
      if (item.coversSequences !== undefined) {
        throw invalidMessage(
          `${label} only summary messages may have coversSequences`
        );
      }
      const entry = transcriptById.get(message.id);
      if (entry === undefined) {
        throw invalidMessage(`${label} references a missing transcript message`);
      }
      if (entry.sequence !== item.transcriptSequence) {
        throw invalidMessage(
          `${label} transcriptSequence does not match message ${message.id}`
        );
      }
      if (!sameMessageCopy(message, entry.message)) {
        throw invalidMessage(
          `${label} content does not match transcript message ${message.id}`
        );
      }
    }
  }

  if (snapshot.checkpointId !== undefined) {
    if (snapshot.checkpointId !== options.allowCheckpointId) {
      const checkpoint = await checkpoints.get(
        session.id,
        snapshot.checkpointId
      );
      if (checkpoint === null) {
        throw new SessionError(
          "checkpoint_not_found",
          `checkpoint ${snapshot.checkpointId} does not exist`
        );
      }
    }
  }

  validateDocumentRefs(snapshot.documentRefs);
  validateSummaryCoverage(snapshot.items);
  if (
    snapshot.tokenCount !== undefined &&
    !isNonNegativeInteger(snapshot.tokenCount)
  ) {
    throw invalidMessage("snapshot.tokenCount is invalid");
  }
  if (
    snapshot.budgetTokens !== undefined &&
    !isNonNegativeInteger(snapshot.budgetTokens)
  ) {
    throw invalidMessage("snapshot.budgetTokens is invalid");
  }

  const pairing = checkToolPairing(snapshot.items);
  if (!pairing.valid) {
    throw new SessionError("tool_pairing", pairing.issues.join("; "));
  }
}

function validateDraftShape(draft: unknown): CheckpointDraft {
  if (!isRecord(draft)) {
    throw invalidInput("checkpoint draft must be an object");
  }
  if (!isCheckpointReason(draft.reason)) {
    throw invalidInput("checkpoint draft.reason is invalid");
  }
  if (
    draft.parentCheckpointId !== undefined &&
    !isNonEmptyString(draft.parentCheckpointId)
  ) {
    throw invalidInput("checkpoint draft.parentCheckpointId is invalid");
  }
  if (!isRecord(draft.snapshot)) {
    throw invalidInput("checkpoint draft.snapshot must be an object");
  }
  if (!Array.isArray(draft.snapshot.items)) {
    throw invalidInput("checkpoint draft.snapshot.items must be an array");
  }
  if (!Array.isArray(draft.snapshot.documentRefs)) {
    throw invalidInput("checkpoint draft.snapshot.documentRefs must be an array");
  }
  if (!isNonNegativeInteger(draft.snapshot.transcriptAnchor)) {
    throw invalidInput("checkpoint draft.snapshot.transcriptAnchor is invalid");
  }
  for (const field of ["tokenCount", "budgetTokens"] as const) {
    if (
      draft.snapshot[field] !== undefined &&
      !isNonNegativeInteger(draft.snapshot[field])
    ) {
      throw invalidInput(`checkpoint draft.snapshot.${field} is invalid`);
    }
  }
  if (!isStringArray(draft.removedMessageIds)) {
    throw invalidInput("checkpoint draft.removedMessageIds must be a string array");
  }
  if (
    draft.summaryMessageId !== undefined &&
    !isNonEmptyString(draft.summaryMessageId)
  ) {
    throw invalidInput("checkpoint draft.summaryMessageId is invalid");
  }
  if (!isStringArray(draft.preservedReferences)) {
    throw invalidInput("checkpoint draft.preservedReferences must be a string array");
  }
  if (!isNonNegativeInteger(draft.tokensBefore)) {
    throw invalidInput("checkpoint draft.tokensBefore is invalid");
  }
  if (!isNonNegativeInteger(draft.tokensAfter)) {
    throw invalidInput("checkpoint draft.tokensAfter is invalid");
  }

  return {
    reason: draft.reason,
    snapshot: draft.snapshot as CheckpointDraft["snapshot"],
    removedMessageIds: draft.removedMessageIds,
    preservedReferences: draft.preservedReferences,
    tokensBefore: draft.tokensBefore,
    tokensAfter: draft.tokensAfter,
    ...(draft.parentCheckpointId === undefined
      ? {}
      : { parentCheckpointId: draft.parentCheckpointId }),
    ...(draft.summaryMessageId === undefined
      ? {}
      : { summaryMessageId: draft.summaryMessageId }),
  };
}

export async function commitCheckpoint(
  session: MindSession,
  draftInput: unknown,
  stores: SessionStores,
  transcriptEntries: TranscriptMessages,
  options: {
    expectedVersion?: number;
    clock: () => number;
    generateId: (prefix: "ckpt") => string;
  }
): Promise<ContextCheckpoint> {
  const draft = validateDraftShape(draftInput);

  const currentSnapshot = await stores.activeContext.load(session.id);
  const currentVersion = currentSnapshot?.version ?? 0;
  if (currentVersion !== session.activeContextVersion) {
    throw new SessionError(
      "session_corrupt",
      "active context version does not match the session"
    );
  }
  if (
    options.expectedVersion !== undefined &&
    options.expectedVersion !== currentVersion
  ) {
    throw new SessionError(
      "version_conflict",
      `expected active context version ${options.expectedVersion}, found ${currentVersion}`
    );
  }

  if (
    draft.parentCheckpointId !== undefined &&
    draft.parentCheckpointId !== currentSnapshot?.checkpointId
  ) {
    const parent = await stores.checkpoints.get(
      session.id,
      draft.parentCheckpointId
    );
    if (parent === null) {
      throw new SessionError(
        "checkpoint_not_found",
        `checkpoint ${draft.parentCheckpointId} does not exist`
      );
    }
    throw new SessionError(
      "checkpoint_invalid",
      "parentCheckpointId must match the current snapshot checkpoint"
    );
  }
  const parentCheckpointId =
    draft.parentCheckpointId ?? currentSnapshot?.checkpointId;

  const transcriptById = messagesById(transcriptEntries);
  const removed = new Set<string>();
  for (const id of draft.removedMessageIds) {
    if (removed.has(id)) {
      throw invalidMessage(`removedMessageIds contains duplicate ${id}`);
    }
    removed.add(id);
    if (!transcriptById.has(id)) {
      throw invalidMessage(`removed message ${id} is not in the transcript`);
    }
  }

  const now = options.clock();
  const id = options.generateId("ckpt");
  assertSafePathSegment(id, "checkpointId");

  const version = await nextActiveContextVersion(
    stores,
    session.id,
    currentVersion
  );
  const fullSnapshotInput: unknown = {
    sessionId: session.id,
    version,
    transcriptAnchor: draft.snapshot.transcriptAnchor,
    items: draft.snapshot.items,
    documentRefs: draft.snapshot.documentRefs,
    ...(draft.snapshot.tokenCount === undefined
      ? {}
      : { tokenCount: draft.snapshot.tokenCount }),
    ...(draft.snapshot.budgetTokens === undefined
      ? {}
      : { budgetTokens: draft.snapshot.budgetTokens }),
    createdAt: now,
    updatedAt: now,
    checkpointId: id,
  };

  let snapshot: ActiveContextSnapshot;
  try {
    snapshot = parseActiveContextSnapshot(fullSnapshotInput);
  } catch (error) {
    if (error instanceof SessionError) {
      throw invalidMessage(error.message);
    }
    throw error;
  }

  await validateActiveContextSnapshot(
    snapshot,
    session,
    transcriptById,
    stores.checkpoints,
    { allowCheckpointId: id }
  );

  for (const item of snapshot.items) {
    if (removed.has(item.message.id)) {
      throw invalidMessage(
        `removed message ${item.message.id} is still present in the new snapshot`
      );
    }
  }

  if (draft.summaryMessageId !== undefined) {
    const item = snapshot.items.find(
      (candidate) => candidate.message.id === draft.summaryMessageId
    );
    if (item === undefined || !isSummaryMessage(item.message)) {
      throw invalidMessage(
        "summaryMessageId must reference a summary in the new snapshot"
      );
    }
  }

  const preserved = new Set<string>();
  for (const reference of draft.preservedReferences) {
    if (!isNonEmptyString(reference)) {
      throw invalidMessage("preservedReferences must contain non-empty strings");
    }
    if (preserved.has(reference)) {
      throw invalidMessage(
        `preservedReferences contains duplicate ${reference}`
      );
    }
    preserved.add(reference);
  }

  const checkpoint: ContextCheckpoint = {
    id,
    sessionId: session.id,
    reason: draft.reason,
    snapshot,
    removedMessageIds: draft.removedMessageIds,
    preservedReferences: draft.preservedReferences,
    tokensBefore: draft.tokensBefore,
    tokensAfter: draft.tokensAfter,
    createdAt: now,
    ...(parentCheckpointId === undefined
      ? {}
      : { parentCheckpointId }),
    ...(draft.summaryMessageId === undefined
      ? {}
      : { summaryMessageId: draft.summaryMessageId }),
  };

  await stores.checkpoints.insert(checkpoint);
  await stores.activeContext.save(snapshot);
  await stores.sessions.update({
    ...session,
    activeContextVersion: version,
    updatedAt: now,
  });

  return checkpoint;
}

export interface LatestValidCheckpointResult {
  checkpoint: ContextCheckpoint | null;
  repairs: RestoreRepair[];
}

export async function latestValidCheckpoint(
  session: MindSession,
  stores: SessionStores,
  transcriptEntries: TranscriptEntry[]
): Promise<LatestValidCheckpointResult> {
  const summaries = await stores.checkpoints.list(session.id);
  const repairs: RestoreRepair[] = [];
  const seenVersions = new Set<number>();
  const ordered = [...summaries].sort(
    (a, b) =>
      b.version - a.version ||
      b.createdAt - a.createdAt ||
      b.id.localeCompare(a.id)
  );

  for (const summary of ordered) {
    if (seenVersions.has(summary.version)) {
      repairs.push({
        code: "duplicate_checkpoint_version",
        message: `duplicate checkpoint version ${summary.version}`,
        refs: [summary.id],
      });
    }
    seenVersions.add(summary.version);

    const checkpoint = await stores.checkpoints.get(session.id, summary.id);
    if (checkpoint === null) {
      repairs.push({
        code: "orphan_checkpoint_ignored",
        message: `checkpoint ${summary.id} is not readable`,
        refs: [summary.id],
      });
      continue;
    }
    try {
      await validateActiveContextSnapshot(
        checkpoint.snapshot,
        session,
        transcriptEntries,
        stores.checkpoints
      );
    } catch (error) {
      if (error instanceof SessionError) {
        repairs.push({
          code: "orphan_checkpoint_ignored",
          message: `checkpoint ${summary.id} failed validation: ${error.message}`,
          refs: [summary.id],
        });
        continue;
      }
      throw error;
    }
    return { checkpoint, repairs };
  }

  return { checkpoint: null, repairs };
}
