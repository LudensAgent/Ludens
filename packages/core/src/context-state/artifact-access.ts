import { createHash } from "node:crypto";

import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { MessageId, SessionId } from "@ludensagent/core/protocol/ids.ts";
import {
  isToolResultStatus,
  type MindMessage,
} from "@ludensagent/core/protocol/message.ts";
import type { TokenEstimator } from "@ludensagent/core/context/types.ts";
import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { TranscriptEntry } from "@ludensagent/core/session/types.ts";
import { ContextArtifactError } from "@ludensagent/core/context-state/errors.ts";
import {
  CONTEXT_ARTIFACT_HANDLE_PREFIX,
  CONTEXT_ARTIFACT_PREFIX,
  DEFAULT_CONTEXT_ARTIFACT_LIMITS,
  type ContextArtifactAccess,
  type ContextArtifactAdmissionInput,
  type ContextArtifactAdmissionIssue,
  type ContextArtifactAdmissionResult,
  type ContextArtifactCompleteness,
  type ContextArtifactDescriptor,
  type ContextArtifactLimits,
  type ContextArtifactPage,
  type ContextArtifactReadContext,
  type ContextArtifactReadRequest,
  type ContextArtifactSource,
} from "@ludensagent/core/context-state/types.ts";

const MEDIA_TYPE = "text/plain; charset=utf-8";
const CONTENT_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const ARTIFACT_HANDLE_PATTERN = /^art_[1-9]\d*$/;
const DOC_HANDLE_PATTERN = /^doc_(?:[0-9a-z]{2,8}_)?[1-9]\d*$/;
const SKILL_HANDLE_PATTERN = /^sk_(?:[0-9a-z]{2,8}_)?[1-9]\d*$/;
const CURSOR_HANDLE_PATTERN = /^cur_(?:[0-9a-z]{2,8}_)?[1-9]\d*$/;
const CURSOR_VERSION = 1;
const CURSOR_UNIT = "codepoint";
const MAX_CURSOR_CHARS = 512;
const MAX_PAGE_CACHE_ENTRIES = 32;
const MAX_HANDLE_SESSIONS = 64;
const SEQUENCE_KEY_SEPARATOR = "\u0000";

export function isContextArtifactHandle(value: string): boolean {
  return ARTIFACT_HANDLE_PATTERN.test(value);
}

interface ArtifactIdPayload {
  v: 1;
  s: SessionId;
  m: MessageId;
  h: string;
}

interface CursorPayload {
  v: 1;
  a: string;
  h: string;
  o: number;
  u: typeof CURSOR_UNIT;
}

interface ResolvedArtifact {
  descriptor: ContextArtifactDescriptor;
  content: string;
}

export interface ContextArtifactAccessDeps {
  sessions: SessionManager;
  clock?: () => number;
  tokenEstimator?: TokenEstimator;
  limits?: Partial<ContextArtifactLimits>;

  /** Trusted binding recorded on descriptors produced by this access. */
  worldBindingKey?: string;
}

function invalidRequest(message: string): ContextArtifactError {
  return new ContextArtifactError("invalid_request", message);
}

function contextArtifactError(
  code: ContextArtifactError["code"],
  message: string,
  details?: Record<string, unknown>
): ContextArtifactError {
  return new ContextArtifactError(code, message, {
    ...(details === undefined ? {} : { details }),
  });
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function contentHashOf(content: string): string {
  return `sha256:${sha256Hex(content)}`;
}

function shortArtifactKey(artifactId: string): string {
  return sha256Hex(artifactId).slice(0, 16);
}

function encodePayload(value: ArtifactIdPayload | CursorPayload): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeJson(value: string): unknown {
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

export function encodeArtifactId(
  sessionId: SessionId,
  messageId: MessageId,
  contentHash: string
): string {
  return (
    CONTEXT_ARTIFACT_PREFIX +
    encodePayload({
      v: 1,
      s: sessionId,
      m: messageId,
      h: contentHash,
    })
  );
}

function decodeArtifactId(artifactId: string): ArtifactIdPayload {
  if (
    !isNonEmptyString(artifactId) ||
    !artifactId.startsWith(CONTEXT_ARTIFACT_PREFIX)
  ) {
    throw invalidRequest("artifactRef is not a context artifact reference");
  }
  const parsed = decodeJson(artifactId.slice(CONTEXT_ARTIFACT_PREFIX.length));
  if (
    !isRecord(parsed) ||
    parsed.v !== 1 ||
    !isNonEmptyString(parsed.s) ||
    !isNonEmptyString(parsed.m) ||
    typeof parsed.h !== "string" ||
    !CONTENT_HASH_PATTERN.test(parsed.h)
  ) {
    throw invalidRequest(
      "artifactRef is not a valid context artifact reference"
    );
  }
  return {
    v: 1,
    s: parsed.s,
    m: parsed.m,
    h: parsed.h,
  };
}

function encodeCursor(
  artifactId: string,
  contentHash: string,
  offset: number
): string {
  return encodePayload({
    v: CURSOR_VERSION,
    a: shortArtifactKey(artifactId),
    h: contentHash,
    o: offset,
    u: CURSOR_UNIT,
  });
}

function decodeCursor(
  cursor: string,
  artifactId: string,
  contentHash: string
): number {
  if (!isNonEmptyString(cursor) || cursor.length > MAX_CURSOR_CHARS) {
    throw contextArtifactError("invalid_cursor", "cursor is invalid");
  }
  const parsed = decodeJson(cursor);
  if (
    !isRecord(parsed) ||
    parsed.v !== CURSOR_VERSION ||
    parsed.u !== CURSOR_UNIT ||
    parsed.a !== shortArtifactKey(artifactId) ||
    parsed.h !== contentHash ||
    !isNonNegativeInteger(parsed.o)
  ) {
    throw contextArtifactError(
      "invalid_cursor",
      "cursor does not belong to this artifact and hash"
    );
  }
  return parsed.o;
}

function validateReadContext(
  value: unknown
): asserts value is ContextArtifactReadContext {
  if (!isRecord(value) || !isNonEmptyString(value.sessionId)) {
    throw invalidRequest("artifact read context is invalid");
  }
  if (
    value.worldBindingKey !== undefined &&
    !isNonEmptyString(value.worldBindingKey)
  ) {
    throw invalidRequest("artifact read context.worldBindingKey is invalid");
  }
}

function isPersistedToolMessage(value: unknown): value is MindMessage {
  return (
    isRecord(value) &&
    isNonEmptyString(value.id) &&
    value.role === "tool" &&
    typeof value.content === "string" &&
    (value.toolCallId === undefined ||
      typeof value.toolCallId === "string") &&
    isNonNegativeInteger(value.createdAt)
  );
}

function completenessOf(
  status: ContextArtifactSource["status"],
  metadata: Record<string, unknown> | undefined
): ContextArtifactCompleteness {
  if (status === "running" || status === "unknown") {
    return "unknown";
  }
  for (const flag of [
    "truncated",
    "truncatedByBudget",
    "toolNamesTruncated",
  ]) {
    if (metadata?.[flag] === true) {
      return "partial";
    }
  }
  return "complete";
}

function sourceOf(
  message: MindMessage,
  sequence: number
): ContextArtifactSource {
  const metadata = message.metadata as
    | Record<string, unknown>
    | undefined;
  const status = metadata?.toolResultStatus;
  const externalExecutionId = metadata?.externalExecutionId;
  return {
    messageId: message.id,
    sequence,
    ...(message.toolCallId === undefined
      ? {}
      : { toolCallId: message.toolCallId }),
    status: isToolResultStatus(status) ? status : "unknown",
    ...(isNonEmptyString(externalExecutionId)
      ? { externalExecutionId }
      : {}),
  };
}

export function validateContextArtifactLimits(
  limits: ContextArtifactLimits
): ContextArtifactLimits {
  if (!isNonNegativeInteger(limits.minArtifactChars)) {
    throw invalidRequest("minArtifactChars must be a non-negative integer");
  }
  if (
    !isPositiveInteger(limits.maxPageChars) ||
    limits.maxPageChars > 32_000
  ) {
    throw invalidRequest("maxPageChars must be between 1 and 32000");
  }
  if (
    !isPositiveInteger(limits.maxResponseChars) ||
    limits.maxResponseChars < limits.maxPageChars + 512
  ) {
    throw invalidRequest(
      "maxResponseChars must be a positive integer at least maxPageChars + 512"
    );
  }
  if (!isPositiveInteger(limits.maxResponseTokens)) {
    throw invalidRequest("maxResponseTokens must be a positive integer");
  }
  if (!isPositiveInteger(limits.maxArtifacts)) {
    throw invalidRequest("maxArtifacts must be a positive integer");
  }
  if (!isPositiveInteger(limits.maxRefChars) || limits.maxRefChars < 128) {
    throw invalidRequest("maxRefChars must be an integer of at least 128");
  }
  return limits;
}

/**
 * Transcript-backed artifact access.
 *
 * The Transcript remains the only authoritative body store. An artifact
 * reference is an opaque, verifiable identity derived from
 * `(sessionId, messageId, contentHash)`. Every read and every admission
 * re-reads the persisted message and re-verifies its hash; the in-memory
 * descriptor and sequence indexes are bounded optimizations that may be
 * rebuilt at any time.
 */
export function createContextArtifactAccess(
  deps: ContextArtifactAccessDeps
): ContextArtifactAccess {
  if (
    !isRecord(deps) ||
    deps.sessions === undefined ||
    typeof deps.sessions.getTranscriptEntries !== "function"
  ) {
    throw invalidRequest("sessions must provide getTranscriptEntries");
  }
  if (deps.clock !== undefined && typeof deps.clock !== "function") {
    throw invalidRequest("clock must be a function");
  }
  const clock = deps.clock ?? (() => Date.now());
  const estimator = deps.tokenEstimator ?? createTokenEstimator();
  const limits = validateContextArtifactLimits({
    ...DEFAULT_CONTEXT_ARTIFACT_LIMITS,
    ...deps.limits,
  });

  const descriptors = new Map<string, ContextArtifactDescriptor>();
  const attributesByMessageId = new Map<
    MessageId,
    { artifactId: string; contentHash: string }
  >();
  const sequenceCache = new Map<string, number>();
  const pageCache = new Map<string, ContextArtifactPage>();
  const handlesBySession = new Map<
    SessionId,
    {
      nextId: number;
      refToHandle: Map<string, string>;
      handleToRef: Map<string, string>;
    }
  >();

  const getOrCreateSessionHandles = (sessionId: SessionId) => {
    const existing = handlesBySession.get(sessionId);
    if (existing !== undefined) {
      handlesBySession.delete(sessionId);
      handlesBySession.set(sessionId, existing);
      return existing;
    }
    while (handlesBySession.size >= MAX_HANDLE_SESSIONS) {
      const oldest = handlesBySession.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      handlesBySession.delete(oldest);
    }
    const created = {
      nextId: 1,
      refToHandle: new Map<string, string>(),
      handleToRef: new Map<string, string>(),
    };
    handlesBySession.set(sessionId, created);
    return created;
  };

  const peekHandle = (
    sessionId: SessionId,
    canonicalRef: string
  ): string | undefined =>
    handlesBySession.get(sessionId)?.refToHandle.get(canonicalRef);

  const projectHandle = (
    artifactRef: string,
    context: ContextArtifactReadContext
  ): string => {
    validateReadContext(context);
    if (!isNonEmptyString(artifactRef) || artifactRef.length > limits.maxRefChars) {
      throw invalidRequest("artifactRef is invalid");
    }
    const payload = decodeArtifactId(artifactRef);
    if (payload.s !== context.sessionId) {
      throw contextArtifactError(
        "access_denied",
        "artifact does not belong to the current Session"
      );
    }
    const state = getOrCreateSessionHandles(context.sessionId);
    const existing = state.refToHandle.get(artifactRef);
    if (existing !== undefined) {
      // Refresh LRU position without changing the handle string.
      state.handleToRef.delete(existing);
      state.handleToRef.set(existing, artifactRef);
      return existing;
    }
    while (state.handleToRef.size >= limits.maxArtifacts) {
      const oldestHandle = state.handleToRef.keys().next().value;
      if (oldestHandle === undefined) {
        break;
      }
      const evictedRef = state.handleToRef.get(oldestHandle);
      state.handleToRef.delete(oldestHandle);
      if (evictedRef !== undefined) {
        state.refToHandle.delete(evictedRef);
      }
    }
    const handle = `${CONTEXT_ARTIFACT_HANDLE_PREFIX}${state.nextId}`;
    state.nextId += 1;
    state.refToHandle.set(artifactRef, handle);
    state.handleToRef.set(handle, artifactRef);
    return handle;
  };

  const resolveHandle = (
    artifactRef: string,
    context: ContextArtifactReadContext
  ): string | undefined => {
    validateReadContext(context);
    if (!isNonEmptyString(artifactRef)) {
      return undefined;
    }
    if (isContextArtifactHandle(artifactRef)) {
      const state = handlesBySession.get(context.sessionId);
      const canonical = state?.handleToRef.get(artifactRef);
      if (canonical === undefined || state === undefined) {
        return undefined;
      }
      // Refresh recency on active use.
      state.handleToRef.delete(artifactRef);
      state.handleToRef.set(artifactRef, canonical);
      return canonical;
    }
    if (artifactRef.startsWith(CONTEXT_ARTIFACT_PREFIX)) {
      return artifactRef;
    }
    return undefined;
  };

  const effectivePageChars = (requested: number | undefined): number =>
    Math.min(requested ?? limits.maxPageChars, limits.maxPageChars);

  const pageCacheKey = (
    canonicalRef: string,
    request: ContextArtifactReadRequest,
    context: ContextArtifactReadContext
  ): string | undefined => {
    if (request.cursor !== undefined) {
      return undefined;
    }
    return JSON.stringify([
      context.sessionId,
      context.worldBindingKey ?? "",
      canonicalRef,
      request.contentHash ?? "",
      request.offset ?? 0,
      effectivePageChars(request.maxChars),
    ]);
  };

  const sourceEntryMatches = (
    entry: TranscriptEntry | undefined,
    messageId: string,
    contentHash: string
  ): boolean =>
    entry !== undefined &&
    entry.message.id === messageId &&
    entry.message.role === "tool" &&
    contentHashOf(entry.message.content ?? "") === contentHash;

  const rememberPage = (cacheKey: string, page: ContextArtifactPage): void => {
    if (pageCache.size >= MAX_PAGE_CACHE_ENTRIES) {
      const oldest = pageCache.keys().next().value;
      if (oldest !== undefined) {
        pageCache.delete(oldest);
      }
    }
    pageCache.set(cacheKey, page);
  };

  const clonePage = (page: ContextArtifactPage): ContextArtifactPage => ({
    ...page,
    source: { ...page.source },
    object: { ...page.object },
    page: { ...page.page },
    coverage: { ...page.coverage },
  });

  /**
   * A cache hit still re-reads the one source entry and re-checks its identity
   * and hash. Revoked authorization or a rewritten source therefore misses or
   * fails instead of serving a stale page.
   */
  const cachedPageIsCurrent = async (
    page: ContextArtifactPage,
    context: ContextArtifactReadContext
  ): Promise<boolean> => {
    const entry = (
      await deps.sessions.getTranscriptEntries(context.sessionId, {
        fromSequence: page.source.sequence,
        toSequence: page.source.sequence,
      })
    )[0];
    return sourceEntryMatches(
      entry,
      page.source.messageId,
      page.contentHash
    );
  };

  const sequenceKey = (
    sessionId: SessionId,
    messageId: MessageId
  ): string => `${sessionId}${SEQUENCE_KEY_SEPARATOR}${messageId}`;

  const rememberSequence = (
    sessionId: SessionId,
    messageId: MessageId,
    sequence: number
  ): void => {
    const key = sequenceKey(sessionId, messageId);
    sequenceCache.delete(key);
    sequenceCache.set(key, sequence);
    while (sequenceCache.size > limits.maxArtifacts) {
      const oldest = sequenceCache.keys().next().value as string;
      sequenceCache.delete(oldest);
    }
  };

  const forgetSequence = (
    sessionId: SessionId,
    messageId: MessageId
  ): void => {
    sequenceCache.delete(sequenceKey(sessionId, messageId));
  };

  const resolveSequence = async (
    sessionId: SessionId,
    messageId: MessageId
  ): Promise<number | undefined> => {
    const cached = sequenceCache.get(sequenceKey(sessionId, messageId));
    if (cached !== undefined) {
      return cached;
    }
    const entries = await deps.sessions.getTranscriptEntries(sessionId);
    const entry = entries.find(
      (candidate) => candidate.message.id === messageId
    );
    if (entry === undefined) {
      return undefined;
    }
    rememberSequence(sessionId, messageId, entry.sequence);
    return entry.sequence;
  };

  const rememberDescriptor = (
    descriptor: ContextArtifactDescriptor
  ): void => {
    descriptors.set(descriptor.id, descriptor);
    attributesByMessageId.set(descriptor.source.messageId, {
      artifactId: descriptor.id,
      contentHash: descriptor.contentHash,
    });
    while (descriptors.size > limits.maxArtifacts) {
      // The loop condition guarantees at least one entry, so the first key
      // always exists.
      const oldest = descriptors.keys().next().value as string;
      const evicted = descriptors.get(oldest);
      descriptors.delete(oldest);
      if (
        evicted !== undefined &&
        attributesByMessageId.get(evicted.source.messageId)?.artifactId ===
          oldest
      ) {
        attributesByMessageId.delete(evicted.source.messageId);
      }
    }
  };

  const descriptorFrom = (
    artifactId: string,
    payload: ArtifactIdPayload,
    message: MindMessage,
    sequence: number,
    createdAt: number
  ): ContextArtifactDescriptor => {
    const content = message.content ?? "";
    const metadata = message.metadata as
      | Record<string, unknown>
      | undefined;
    const source = sourceOf(message, sequence);
    return {
      id: artifactId,
      ownerSessionId: payload.s,
      origin: "tool_result",
      contentHash: payload.h,
      mediaType: MEDIA_TYPE,
      byteLength: Buffer.byteLength(content, "utf8"),
      estimatedTokens: estimator.estimateText(content),
      completeness: completenessOf(source.status, metadata),
      createdAt,
      source,
      ...(deps.worldBindingKey === undefined
        ? {}
        : { worldBindingKey: deps.worldBindingKey }),
    };
  };

  const readEntryAt = async (
    sessionId: SessionId,
    sequence: number
  ): Promise<TranscriptEntry | undefined> =>
    (
      await deps.sessions.getTranscriptEntries(sessionId, {
        fromSequence: sequence,
        toSequence: sequence,
      })
    )[0];

  const resolveArtifact = async (
    rawArtifactRef: string,
    context: ContextArtifactReadContext,
    expectedHash: string | undefined
  ): Promise<ResolvedArtifact> => {
    if (rawArtifactRef.length > limits.maxRefChars) {
      throw invalidRequest("artifactRef is too long");
    }
    if (DOC_HANDLE_PATTERN.test(rawArtifactRef)) {
      throw invalidRequest(
        `artifactRef "${rawArtifactRef}" is a document handle (doc_...), not a context artifact handle; use resource__read({ ref: "${rawArtifactRef}" }) instead.`
      );
    }
    if (SKILL_HANDLE_PATTERN.test(rawArtifactRef)) {
      throw invalidRequest(
        `artifactRef "${rawArtifactRef}" is a skill handle (sk_...), not a context artifact handle; use skill__execute({ skill: "${rawArtifactRef}", inputs }) instead.`
      );
    }
    if (CURSOR_HANDLE_PATTERN.test(rawArtifactRef)) {
      throw invalidRequest(
        `artifactRef "${rawArtifactRef}" is a pagination cursor handle (cur_...), not a context artifact handle.`
      );
    }
    let artifactRef = rawArtifactRef;
    if (isContextArtifactHandle(rawArtifactRef)) {
      const resolved = resolveHandle(rawArtifactRef, context);
      if (resolved === undefined) {
        throw contextArtifactError(
          "artifact_not_found",
          `unknown or expired context artifact handle "${rawArtifactRef}" in this Session (handles reset across restarts)`
        );
      }
      artifactRef = resolved;
    }
    const payload = decodeArtifactId(artifactRef);
    if (payload.s !== context.sessionId) {
      throw contextArtifactError(
        "access_denied",
        "artifact does not belong to the current Session"
      );
    }
    if (expectedHash !== undefined && expectedHash !== payload.h) {
      throw contextArtifactError(
        "hash_mismatch",
        "requested content hash does not match the artifact reference"
      );
    }

    const cached = descriptors.get(artifactRef);
    let sequence =
      cached?.source.sequence ??
      (await resolveSequence(context.sessionId, payload.m));
    let entry =
      sequence === undefined
        ? undefined
        : await readEntryAt(context.sessionId, sequence);
    if (
      sequence === undefined ||
      entry === undefined ||
      entry.message.id !== payload.m
    ) {
      // The cached sequence may be stale. Discard it and resolve the message
      // from the authoritative Transcript once more.
      descriptors.delete(artifactRef);
      forgetSequence(context.sessionId, payload.m);
      sequence = await resolveSequence(context.sessionId, payload.m);
      entry =
        sequence === undefined
          ? undefined
          : await readEntryAt(context.sessionId, sequence);
    }
    if (
      sequence === undefined ||
      entry === undefined ||
      entry.message.id !== payload.m
    ) {
      throw contextArtifactError(
        "artifact_not_found",
        "artifact source message does not exist in this Session"
      );
    }
    if (entry.message.role !== "tool") {
      throw contextArtifactError(
        "artifact_unavailable",
        "artifact source is not a tool result"
      );
    }
    const content = entry.message.content ?? "";
    if (contentHashOf(content) !== payload.h) {
      throw contextArtifactError(
        "hash_mismatch",
        "stored artifact content does not match the reference hash"
      );
    }

    const descriptor =
      cached !== undefined &&
      cached.contentHash === payload.h &&
      cached.source.sequence === sequence
        ? { ...cached }
        : descriptorFrom(
            artifactRef,
            payload,
            entry.message,
            sequence,
            entry.appendedAt
          );
    if (
      descriptor.worldBindingKey !== undefined &&
      context.worldBindingKey !== undefined &&
      descriptor.worldBindingKey !== context.worldBindingKey
    ) {
      throw contextArtifactError(
        "access_denied",
        "artifact is bound to a different world"
      );
    }
    rememberDescriptor(descriptor);
    return { descriptor, content };
  };

  const admit = async (
    input: ContextArtifactAdmissionInput
  ): Promise<ContextArtifactAdmissionResult> => {
    if (
      !isRecord(input) ||
      !isNonEmptyString(input.sessionId) ||
      !isPositiveInteger(input.firstSequence) ||
      !Array.isArray(input.calls) ||
      !Array.isArray(input.results) ||
      !Array.isArray(input.messages) ||
      input.messages.length !== input.results.length
    ) {
      throw invalidRequest("artifact admission input is invalid");
    }
    const issues: ContextArtifactAdmissionIssue[] = [];
    let accepted = 0;
    let skipped = 0;
    if (input.signal?.aborted === true) {
      return { accepted: 0, skipped: input.results.length, issues };
    }

    let persistedBySequence: Map<number, TranscriptEntry> | undefined;
    if (input.messages.length > 0) {
      try {
        const entries = await deps.sessions.getTranscriptEntries(
          input.sessionId,
          {
            fromSequence: input.firstSequence,
            toSequence:
              input.firstSequence + input.messages.length - 1,
          }
        );
        persistedBySequence = new Map(
          entries.map((entry) => [entry.sequence, entry])
        );
      } catch {
        persistedBySequence = undefined;
      }
    }
    if (persistedBySequence === undefined && input.messages.length > 0) {
      issues.push({
        code: "index_failed",
        message:
          "persisted results could not be read back; admission used the in-memory batch",
      });
    }

    for (const [index, result] of input.results.entries()) {
      const call = input.calls[index];
      const message = input.messages[index];
      if (
        !isRecord(result) ||
        !isRecord(call) ||
        !isPersistedToolMessage(message) ||
        typeof result.callId !== "string" ||
        typeof result.content !== "string" ||
        call.id !== result.callId ||
        message.toolCallId !== result.callId ||
        message.content !== result.content
      ) {
        issues.push({
          code: "invalid_result",
          message: "persisted tool result does not match its call and message",
          ...(typeof message?.id === "string"
            ? { messageId: message.id }
            : {}),
          ...(typeof result?.callId === "string"
            ? { toolCallId: result.callId }
            : {}),
        });
        continue;
      }
      const metadata = message.metadata as
        | Record<string, unknown>
        | undefined;
      if (
        metadata?.contextArtifactPage === true ||
        (isRecord(result.metadata) &&
          result.metadata.contextArtifactPage === true)
      ) {
        skipped += 1;
        continue;
      }
      const content = result.content;
      if (content.length < limits.minArtifactChars) {
        skipped += 1;
        continue;
      }

      const contentHash = contentHashOf(content);
      const sequence = input.firstSequence + index;
      const stored = persistedBySequence?.get(sequence);
      if (persistedBySequence !== undefined) {
        if (
          stored === undefined ||
          stored.message.id !== message.id ||
          stored.message.role !== "tool"
        ) {
          issues.push({
            code: "invalid_result",
            message:
              "persisted tool message does not match the claimed sequence",
            messageId: message.id,
            toolCallId: result.callId,
          });
          continue;
        }
        if (contentHashOf(stored.message.content ?? "") !== contentHash) {
          issues.push({
            code: "artifact_conflict",
            message:
              "the same message id was persisted with a different content hash",
            messageId: message.id,
            toolCallId: result.callId,
          });
          continue;
        }
      }

      const artifactId = encodeArtifactId(
        input.sessionId,
        message.id,
        contentHash
      );
      const existing = descriptors.get(artifactId);
      if (existing !== undefined && existing.contentHash === contentHash) {
        rememberSequence(input.sessionId, message.id, sequence);
        accepted += 1;
        continue;
      }
      const previous = attributesByMessageId.get(message.id);
      if (previous !== undefined && previous.contentHash !== contentHash) {
        issues.push({
          code: "artifact_conflict",
          message:
            "the same message id was admitted with a different content hash",
          messageId: message.id,
          toolCallId: result.callId,
        });
        continue;
      }

      const descriptor = descriptorFrom(
        artifactId,
        {
          v: 1,
          s: input.sessionId,
          m: message.id,
          h: contentHash,
        },
        message,
        sequence,
        clock()
      );
      rememberDescriptor(descriptor);
      rememberSequence(input.sessionId, message.id, sequence);
      accepted += 1;
    }

    return { accepted, skipped, issues };
  };

  const describe = async (
    request: { artifactRef: string; contentHash?: string },
    context: ContextArtifactReadContext
  ): Promise<ContextArtifactDescriptor> => {
    if (
      !isRecord(request) ||
      !isNonEmptyString(request.artifactRef)
    ) {
      throw invalidRequest("artifact describe request is invalid");
    }
    validateReadContext(context);
    if (
      request.contentHash !== undefined &&
      !CONTENT_HASH_PATTERN.test(request.contentHash)
    ) {
      throw invalidRequest("contentHash is not a valid content hash");
    }
    const { descriptor } = await resolveArtifact(
      request.artifactRef,
      context,
      request.contentHash
    );
    return descriptor;
  };

  const read = async (
    request: ContextArtifactReadRequest,
    context: ContextArtifactReadContext
  ): Promise<ContextArtifactPage> => {
    if (
      !isRecord(request) ||
      !isNonEmptyString(request.artifactRef)
    ) {
      throw invalidRequest("artifact read request is invalid");
    }
    validateReadContext(context);
    if (
      request.contentHash !== undefined &&
      !CONTENT_HASH_PATTERN.test(request.contentHash)
    ) {
      throw invalidRequest("contentHash is not a valid content hash");
    }
    if (
      request.offset !== undefined &&
      !isNonNegativeInteger(request.offset)
    ) {
      throw invalidRequest("offset must be a non-negative integer");
    }
    if (request.offset !== undefined && request.cursor !== undefined) {
      throw invalidRequest("offset and cursor are mutually exclusive");
    }
    if (
      request.maxChars !== undefined &&
      !isPositiveInteger(request.maxChars)
    ) {
      throw invalidRequest("maxChars must be a positive integer");
    }

    const cacheLookupRef = isContextArtifactHandle(request.artifactRef)
      ? resolveHandle(request.artifactRef, context)
      : request.artifactRef;
    const cacheKey =
      cacheLookupRef === undefined
        ? undefined
        : pageCacheKey(cacheLookupRef, request, context);
    if (cacheKey !== undefined) {
      const cached = pageCache.get(cacheKey);
      if (cached !== undefined) {
        pageCache.delete(cacheKey);
        if (await cachedPageIsCurrent(cached, context)) {
          rememberPage(cacheKey, cached);
          const currentHandle = peekHandle(context.sessionId, cached.artifactRef);
          const { artifactHandle: _staleHandle, ...cloned } = clonePage(cached);
          return {
            ...cloned,
            ...(currentHandle === undefined
              ? {}
              : { artifactHandle: currentHandle }),
            cacheHit: true,
          };
        }
      }
    }

    const { descriptor, content } = await resolveArtifact(
      request.artifactRef,
      context,
      request.contentHash
    );
    const assignedHandle = peekHandle(context.sessionId, descriptor.id);
    const codePoints = Array.from(content);
    const contentLength = codePoints.length;

    let offset: number;
    if (request.cursor !== undefined) {
      offset = decodeCursor(
        request.cursor,
        descriptor.id,
        descriptor.contentHash
      );
    } else {
      offset = request.offset ?? 0;
    }
    if (offset > contentLength) {
      throw contextArtifactError(
        "range_invalid",
        "offset is beyond the end of the artifact",
        { offset, contentLength }
      );
    }

    const requested = effectivePageChars(request.maxChars);
    let take = Math.min(requested, contentLength - offset);
    let pageContent = codePoints.slice(offset, offset + take).join("");
    let endOffset = offset + take;
    let truncatedByBudget = false;

    const envelope = (): ContextArtifactPage => {
      const truncated = endOffset < contentLength || truncatedByBudget;
      const source = descriptor.source;
      return {
        artifactRef: descriptor.id,
        ...(assignedHandle === undefined
          ? {}
          : { artifactHandle: assignedHandle }),
        contentHash: descriptor.contentHash,
        mediaType: descriptor.mediaType,
        byteLength: descriptor.byteLength,
        estimatedTokens: descriptor.estimatedTokens,
        source: { ...source },
        object: {
          complete: descriptor.completeness === "complete",
          completeness: descriptor.completeness,
        },
        page: {
          offset,
          endOffset,
          length: endOffset - offset,
          content: pageContent,
          estimatedTokens: estimator.estimateText(pageContent),
          truncated,
          truncatedByBudget,
        },
        coverage: {
          complete: !truncated,
          ...(truncated
            ? {
                reason: truncatedByBudget
                  ? ("response_budget" as const)
                  : ("page_limit" as const),
              }
            : {}),
        },
        ...(endOffset < contentLength
          ? {
              nextCursor: encodeCursor(
                descriptor.id,
                descriptor.contentHash,
                endOffset
              ),
            }
          : {}),
      };
    };

    let serialized = JSON.stringify(envelope());
    const exceedsBudget = (): boolean =>
      serialized.length > limits.maxResponseChars ||
      estimator.estimateText(serialized) > limits.maxResponseTokens;
    while (exceedsBudget() && take > 0) {
      truncatedByBudget = true;
      const charExcess = Math.max(
        0,
        serialized.length - limits.maxResponseChars
      );
      const tokenExcess = Math.max(
        0,
        estimator.estimateText(serialized) - limits.maxResponseTokens
      );
      const shrink = Math.max(1, charExcess, tokenExcess);
      take = take > 1 ? Math.max(1, take - shrink) : 0;
      pageContent = codePoints.slice(offset, offset + take).join("");
      endOffset = offset + take;
      serialized = JSON.stringify(envelope());
    }
    if (take === 0 && offset < contentLength) {
      // A page must always make progress; an empty page with a cursor at the
      // same offset would create a read loop.
      throw contextArtifactError(
        "budget_exceeded",
        "artifact read budget cannot fit any content for this page",
        {
          offset,
          contentLength,
          maxResponseChars: limits.maxResponseChars,
          maxResponseTokens: limits.maxResponseTokens,
        }
      );
    }
    if (exceedsBudget()) {
      throw contextArtifactError(
        "budget_exceeded",
        "artifact read envelope exceeds the response budget",
        {
          responseChars: serialized.length,
          estimatedTokens: estimator.estimateText(serialized),
          maxResponseChars: limits.maxResponseChars,
          maxResponseTokens: limits.maxResponseTokens,
        }
      );
    }
    const result = envelope();
    if (cacheKey !== undefined) {
      rememberPage(cacheKey, result);
      return { ...clonePage(result), cacheHit: false };
    }
    // Cursor reads are not cache-eligible; do not report them as misses.
    return result;
  };

  return {
    admit,
    describe,
    read,
    projectHandle,
    resolveHandle,
  };
}
