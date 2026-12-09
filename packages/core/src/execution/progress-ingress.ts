/**
 * Bounded P6 progress ingress.
 *
 * The port subscription is a trusted in-process seam. Without an explicit
 * queue, every callback would start an independent async journal write and a
 * sustained progress source could accumulate an unbounded number of pending
 * promises, closures and payloads. This module keeps the accepted work in a
 * bounded per-execution mailbox, coalesces ordinary progress under pressure,
 * reserves a control lane for important/terminal events, and limits journal
 * writers.
 *
 * It never fabricates progress: a coalesced record carries the real first and
 * latest sequence, the received-event count and an explicit sequence gap.
 * Dropped events are counted and reported; they are not represented as
 * persisted progress.
 */

import { normalizeProgressGaps } from "@ludensagent/core/execution/progress-gaps.ts";
import { EXECUTION_LIMITS } from "@ludensagent/core/execution/validation.ts";
import type {
  ExecutionProgressIngressShutdownResult,
  ExecutionProgressSequenceGap,
  ExternalExecutionEvent,
} from "@ludensagent/core/execution/types.ts";

export type { ExecutionProgressIngressShutdownResult };

export interface ExecutionProgressIngressMetrics {
  pendingEvents: number;
  pendingBytes: number;
  pendingExecutions: number;
  highWaterEvents: number;
  highWaterBytes: number;
  accepted: number;
  persistedEvents: number;
  ignoredEvents: number;
  ignoredByReason: Readonly<Record<ExecutionProgressIgnoreReason, number>>;
  failedEvents: number;
  coalesced: number;
  dropped: number;
  writeRetries: number;
  writeFailures: number;
  terminalFailures: number;
  rejectedAfterTerminal: number;
  /**
   * True once terminal closure could not be guaranteed (unresolved-terminal
   * bound or terminal admission allowance exhausted); the global fence
   * rejects new ordinary progress until restart.
   */
  terminalFenceClosed: boolean;
  /** Rejections caused by the global fence, not by this execution's terminal. */
  rejectedByTerminalFence: number;
  /** Terminals dropped before admission (allowance full or after shutdown). */
  terminalAdmissionFailures: number;
  /** Terminals admitted beyond the ordinary mailbox bound. */
  terminalOverflowAdmissions: number;
  activeWriters: number;
  drained: number;
  undrainedAtShutdown: number;
}

/** Why a progress event was accepted but not persisted. */
export type ExecutionProgressIgnoreReason =
  | "duplicate"
  | "terminal"
  | "identity_conflict"
  | "stale"
  | "watermark_limit"
  | "other";

/** Outcome of one progress write, used for honest persistence metrics. */
export type ExecutionProgressIngressOutcome =
  | { readonly kind: "persisted" }
  | {
      readonly kind: "ignored";
      readonly reason: ExecutionProgressIgnoreReason;
    };

export interface ExecutionProgressIngressOptions {
  processProgress(
    event: ExternalExecutionEvent,
  ): Promise<ExecutionProgressIngressOutcome>;
  processControl(event: ExternalExecutionEvent): Promise<void>;
  report(error: unknown, event: ExternalExecutionEvent): void;
  onMetrics?: (metrics: ExecutionProgressIngressMetrics) => void;
  shutdownDrainTimeoutMs?: number;
  /**
   * Unresolved terminal admissions kept without eviction. When the bound is
   * reached the ingress fences all new ordinary progress until a restart,
   * because dropping a failed terminal's closing fact would let late progress
   * reopen it. Tests set this lower; production uses the default.
   */
  maxUnresolvedTerminals?: number;
  /**
   * Durably persisted terminal admissions kept for the first-rejection
   * diagnostic. Evicting one is safe because P6 owns the durable fence; tests
   * set this lower to exercise eviction.
   */
  maxResolvedTerminals?: number;
  /**
   * Ordinary mailbox bound. Tests set this lower; production uses 128.
   * Non-positive values fall back to the default.
   */
  maxMailboxes?: number;
  /**
   * Extra mailboxes reserved for terminal admissions beyond the ordinary
   * bound. 0 explicitly disables the allowance; omitted uses 128.
   */
  maxTerminalOverflowMailboxes?: number;
}

export interface ExecutionProgressIngress {
  push(event: ExternalExecutionEvent): void;
  shutdown(): Promise<ExecutionProgressIngressShutdownResult>;
  metrics(): ExecutionProgressIngressMetrics;
}

/** Initial bounds; tests measure the real high-water marks. */
const MAX_PENDING_EVENTS = 512;
const MAX_PENDING_EVENTS_PER_EXECUTION = 64;
const MAX_PENDING_BYTES = 1_048_576;
const MAX_PENDING_BYTES_PER_EXECUTION = 131_072;
const MAX_ACTIVE_WRITERS = 4;
const MAX_IMPORTANT_EVENTS = 32;
const MAX_PENDING_IMPORTANT = 256;
const MAX_MAILBOXES = 128;
const MAX_TERMINAL_MAILBOXES = 128;
const MAX_TERMINAL_PRE_FLUSH = 8;
const MAX_CAS_RETRIES = EXECUTION_LIMITS.maxCasRetries;
const MAX_TERMINAL_ATTEMPTS = 3;
const YIELD_EVERY = 8;
/**
 * One writer turn. This bounds loop iterations, not journal writes: a single
 * iteration may flush a pre-terminal backlog. After this many iterations an
 * ordinary mailbox yields its writer and is rescheduled.
 */
const MAX_DRAIN_QUANTUM = 32;
const MAX_GAP_RANGES = 4;
const MAX_CLOSED_EXECUTIONS = 1_024;
const MAX_UNRESOLVED_TERMINALS = 1_024;
const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 1_000;

interface PendingProgress {
  event: ExternalExecutionEvent;
  readonly operationId: string;
  firstSequence: number;
  latestSequence: number;
  firstOccurredAt: number;
  latestOccurredAt: number;
  coalescedCount: number;
  gaps: ExecutionProgressSequenceGap[];
  gapsTruncated: boolean;
  bytes: number;
  afterClosing: boolean;
}

interface Mailbox {
  readonly executionId: string;
  progress: PendingProgress[];
  important: ExternalExecutionEvent[];
  terminal?: ExternalExecutionEvent;
  terminalDone: boolean;
  terminalFailures: number;
  status?: ExternalExecutionEvent;
  closing: boolean;
  bytes: number;
  running: boolean;
  scheduled: boolean;
}

const normalizeGaps = (
  gaps: readonly ExecutionProgressSequenceGap[],
): { gaps: ExecutionProgressSequenceGap[]; truncated: boolean } =>
  // The earliest MAX_GAP_RANGES exact ranges are kept; later missing ranges
  // are summarized by the truncation marker rather than silently forgotten.
  normalizeProgressGaps(gaps, MAX_GAP_RANGES);

/** A received sequence is no longer missing; split or remove its range. */
function removeGapSequence(
  gaps: readonly ExecutionProgressSequenceGap[],
  sequence: number,
): ExecutionProgressSequenceGap[] {
  const next: ExecutionProgressSequenceGap[] = [];
  for (const gap of gaps) {
    if (sequence < gap.fromSequence || sequence > gap.toSequence) {
      next.push({ ...gap });
      continue;
    }
    if (gap.fromSequence < sequence) {
      next.push({
        fromSequence: gap.fromSequence,
        toSequence: sequence - 1,
      });
    }
    if (sequence < gap.toSequence) {
      next.push({
        fromSequence: sequence + 1,
        toSequence: gap.toSequence,
      });
    }
  }
  return next;
}

/** Deterministic JSON (sorted object keys) for identity comparison. */
function canonicalValue(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalValue).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalValue(record[key])}`)
    .join(",")}}`;
}

/** Canonical identity content for a terminal fact. */
function terminalIdentityDigest(event: ExternalExecutionEvent): string {
  return canonicalValue({
    type: event.type,
    summary: event.summary,
    revision: event.revision,
    occurredAt: event.occurredAt,
    resultRefs: event.resultRefs ?? null,
    snapshot: event.snapshot ?? null,
  });
}

function isTerminalEvent(event: ExternalExecutionEvent): boolean {
  return (
    event.type === "completed" ||
    event.type === "failed" ||
    event.type === "cancelled"
  );
}

function isStaleSnapshot(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "stale_snapshot"
  );
}

function eventBytes(event: ExternalExecutionEvent): number {
  return Buffer.byteLength(JSON.stringify(event), "utf8");
}

export function createProgressIngress(
  options: ExecutionProgressIngressOptions,
): ExecutionProgressIngress {
  const mailboxes = new Map<string, Mailbox>();
  const runnable: Mailbox[] = [];
  const activeTasks = new Set<Promise<void>>();
  const unresolvedLimit =
    Number.isInteger(options.maxUnresolvedTerminals) &&
    (options.maxUnresolvedTerminals as number) > 0
      ? Math.min(
          options.maxUnresolvedTerminals as number,
          MAX_UNRESOLVED_TERMINALS
        )
      : MAX_UNRESOLVED_TERMINALS;
  const mailboxLimit =
    Number.isInteger(options.maxMailboxes) && (options.maxMailboxes as number) > 0
      ? Math.min(options.maxMailboxes as number, MAX_MAILBOXES)
      : MAX_MAILBOXES;
  const terminalOverflowLimit =
    Number.isInteger(options.maxTerminalOverflowMailboxes) &&
    (options.maxTerminalOverflowMailboxes as number) >= 0
      ? Math.min(
          options.maxTerminalOverflowMailboxes as number,
          MAX_TERMINAL_MAILBOXES
        )
      : MAX_TERMINAL_MAILBOXES;
  const resolvedLimit =
    Number.isInteger(options.maxResolvedTerminals) &&
    (options.maxResolvedTerminals as number) > 0
      ? Math.min(
          options.maxResolvedTerminals as number,
          MAX_CLOSED_EXECUTIONS
        )
      : MAX_CLOSED_EXECUTIONS;
  /** Bounded FIFO eviction; used by evictable diagnostic indexes. */
  function evictOldest<T>(map: Map<string, T>, limit: number): void {
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  /**
   * Terminals whose persistence succeeded. P6's durable terminal fence is the
   * authority for these, so the in-process entry may be evicted.
   */
  const resolvedClosed = new Map<string, true>();
  /**
   * Terminals admitted but not yet durably persisted. These must never be
   * evicted: P6 has no fence for them yet, so forgetting one would let late
   * progress reopen a closed execution. When this bound is reached the
   * ingress fences all new ordinary progress until restart (fail closed).
   */
  const unresolvedTerminals = new Map<string, true>();
  /** First-rejection diagnostic per execution; evictable, always safe. */
  const reportedRejections = new Map<string, true>();
  /**
   * First admitted terminal identity per execution: event id plus a canonical
   * content digest (type, summary, revision, occurredAt, refs, snapshot).
   * Closure facts outlive the mailbox shell, so an exact duplicate arriving
   * after the shell was dropped is recognized without a new admission while a
   * same-id/different-content payload is an identity conflict. Bounded by the
   * resolved-terminal limit; the progress fence deliberately does not consult
   * this map (P6 owns the durable terminal fence for resolved executions). If
   * this index is evicted while the unresolved fence was already saturated, a
   * later terminal may be delivered to P6 again; recovery re-queries the true
   * outcome.
   */
  const admittedTerminalEvents = new Map<
    string,
    {
      readonly eventId: string;
      /** Canonical content digest of the first terminal for this id. */
      readonly digest: string;
    }
  >();
  /** One terminal identity-conflict diagnostic per execution; evictable. */
  const reportedTerminalIdentityConflicts = new Map<string, true>();
  /** One duplicate-drop diagnostic per execution; evictable. */
  const reportedDuplicateDrops = new Map<string, true>();
  let terminalFenceClosed = false;
  let activeWriters = 0;
  let pendingEvents = 0;
  let pendingBytes = 0;
  let highWaterEvents = 0;
  let highWaterBytes = 0;
  let accepted = 0;
  let persistedEvents = 0;
  let ignoredEvents = 0;
  const ignoredByReason: Record<ExecutionProgressIgnoreReason, number> = {
    duplicate: 0,
    terminal: 0,
    identity_conflict: 0,
    stale: 0,
    watermark_limit: 0,
    other: 0,
  };
  let failedEvents = 0;
  let pendingImportant = 0;
  let coalesced = 0;
  let dropped = 0;
  let writeRetries = 0;
  let writeFailures = 0;
  let terminalFailures = 0;
  let rejectedAfterTerminal = 0;
  let rejectedByTerminalFence = 0;
  let terminalAdmissionFailures = 0;
  let terminalOverflowAdmissions = 0;
  let reportedAdmissionFailure = false;
  let drained = 0;
  let undrainedAtShutdown = 0;
  let shuttingDown = false;
  let shutdownResult: Promise<ExecutionProgressIngressShutdownResult> | undefined;

  const metrics = (): ExecutionProgressIngressMetrics => ({
    pendingEvents,
    pendingBytes,
    pendingExecutions: [...mailboxes.values()].filter(
      (mailbox) =>
        mailbox.progress.length > 0 ||
        mailbox.important.length > 0 ||
        mailbox.terminal !== undefined ||
        mailbox.status !== undefined,
    ).length,
    highWaterEvents,
    highWaterBytes,
    accepted,
    persistedEvents,
    ignoredEvents,
    ignoredByReason: { ...ignoredByReason },
    failedEvents,
    coalesced,
    dropped,
    writeRetries,
    writeFailures,
    terminalFailures,
    rejectedAfterTerminal,
    terminalFenceClosed,
    rejectedByTerminalFence,
    terminalAdmissionFailures,
    terminalOverflowAdmissions,
    activeWriters,
    drained,
    undrainedAtShutdown,
  });

  const emit = (): void => {
    try {
      options.onMetrics?.(metrics());
    } catch {
      // An observer must not change event handling.
    }
  };

  const observeHighWater = (): void => {
    if (pendingEvents > highWaterEvents) highWaterEvents = pendingEvents;
    if (pendingBytes > highWaterBytes) highWaterBytes = pendingBytes;
  };

  interface MailboxAdmission {
    readonly mailbox: Mailbox;
    /** True only when this call created a terminal mailbox past the bound. */
    readonly overflowed: boolean;
  }

  function mailboxFor(
    executionId: string,
    admission: "ordinary" | "terminal",
  ): MailboxAdmission | undefined {
    const existing = mailboxes.get(executionId);
    if (existing !== undefined) return { mailbox: existing, overflowed: false };
    let overflowed = false;
    if (mailboxes.size >= mailboxLimit) {
      // An idle shell is safe to recreate on demand; a live one is not.
      for (const [id, candidate] of mailboxes) {
        if (!hasWork(candidate) && !candidate.running) {
          mailboxes.delete(id);
          break;
        }
      }
      if (mailboxes.size >= mailboxLimit) {
        // A terminal admission must not be dropped merely because ordinary
        // mailboxes are saturated; it may use its own bounded allowance.
        if (
          admission !== "terminal" ||
          mailboxes.size >= mailboxLimit + terminalOverflowLimit
        ) {
          return undefined;
        }
        overflowed = true;
      }
    }
    const mailbox: Mailbox = {
      executionId,
      progress: [],
      important: [],
      terminalDone: false,
      terminalFailures: 0,
      closing: false,
      bytes: 0,
      running: false,
      scheduled: false,
    };
    mailboxes.set(executionId, mailbox);
    return { mailbox, overflowed };
  }

  /** Count and diagnose one event that could not be admitted. */
  function dropUnadmitted(
    event: ExternalExecutionEvent,
    error: Error,
  ): void {
    dropped += 1;
    options.report(error, event);
    emit();
  }

  function adjustPending(
    mailbox: Mailbox,
    count: number,
    bytes: number,
  ): void {
    mailbox.bytes += bytes;
    pendingBytes += bytes;
    pendingEvents += count;
    if (mailbox.bytes < 0) mailbox.bytes = 0;
    if (pendingBytes < 0) pendingBytes = 0;
    if (pendingEvents < 0) pendingEvents = 0;
  }

  function mergeProgress(
    mailbox: Mailbox,
    existing: PendingProgress,
    event: ExternalExecutionEvent,
    bytes: number,
  ): void {
    const evidence = event.progress!;
    const sequence = evidence.operationSequence;
    adjustPending(mailbox, 0, bytes - existing.bytes);
    existing.bytes = bytes;
    existing.coalescedCount += 1;
    coalesced += 1;
    // The received sequence is no longer missing, even if it arrives after a
    // jump created a gap for it. Splitting can increase the range count, so
    // re-apply the bound and keep the truncation marker honest.
    const afterRemoval = normalizeGaps(
      removeGapSequence(existing.gaps, sequence),
    );
    existing.gaps = afterRemoval.gaps;
    existing.gapsTruncated =
      existing.gapsTruncated || afterRemoval.truncated;
    if (sequence > existing.latestSequence) {
      if (sequence > existing.latestSequence + 1) {
        const normalized = normalizeGaps([
          ...existing.gaps,
          {
            fromSequence: existing.latestSequence + 1,
            toSequence: sequence - 1,
          },
        ]);
        existing.gaps = normalized.gaps;
        existing.gapsTruncated =
          existing.gapsTruncated || normalized.truncated;
      }
      existing.latestSequence = sequence;
      existing.latestOccurredAt = evidence.occurredAt;
      existing.event = event;
    } else {
      existing.firstSequence = Math.min(
        existing.firstSequence,
        sequence,
      );
      existing.firstOccurredAt = Math.min(
        existing.firstOccurredAt,
        evidence.occurredAt,
      );
    }
    // An older coalesced event only proves a received event inside the
    // range; the latest real event stays authoritative.
  }

  function addProgress(
    mailbox: Mailbox,
    event: ExternalExecutionEvent,
  ): void {
    const evidence = event.progress!;
    const bytes = eventBytes(event);
    const overLimit =
      mailbox.progress.length + 1 > MAX_PENDING_EVENTS_PER_EXECUTION ||
      mailbox.bytes + bytes > MAX_PENDING_BYTES_PER_EXECUTION ||
      pendingEvents + 1 > MAX_PENDING_EVENTS ||
      pendingBytes + bytes > MAX_PENDING_BYTES;
    if (!overLimit) {
      accepted += 1;
      const entry: PendingProgress = {
        event,
        operationId: evidence.operationId,
        firstSequence: evidence.operationSequence,
        latestSequence: evidence.operationSequence,
        firstOccurredAt: evidence.occurredAt,
        latestOccurredAt: evidence.occurredAt,
        coalescedCount: 1,
        gaps: [],
        gapsTruncated: false,
        bytes,
        afterClosing: mailbox.closing,
      };
      mailbox.progress.push(entry);
      adjustPending(mailbox, 1, bytes);
      observeHighWater();
      emit();
      schedule(mailbox);
      return;
    }
    // Under pressure only same-operation events are merged; different
    // operations are never combined.
    for (let index = mailbox.progress.length - 1; index >= 0; index -= 1) {
      const candidate = mailbox.progress[index]!;
      if (candidate.operationId !== evidence.operationId) continue;
      // Never merge across the terminal boundary: a post-terminal event must
      // not be persisted as if it preceded the terminal.
      if (candidate.afterClosing !== mailbox.closing) continue;
      accepted += 1;
      mergeProgress(mailbox, candidate, event, bytes);
      observeHighWater();
      emit();
      schedule(mailbox);
      return;
    }
    dropped += 1;
    options.report(
      new Error(
        `progress ingress overflow: dropped ${evidence.eventId} for ${mailbox.executionId}`,
      ),
      event,
    );
    emit();
    schedule(mailbox);
  }

  function schedule(mailbox: Mailbox): void {
    if (mailbox.running) return;
    if (mailbox.scheduled) return;
    mailbox.scheduled = true;
    runnable.push(mailbox);
    pump();
  }

  /**
   * Global terminal priority: a mailbox holding an unprocessed terminal is
   * chosen before ordinary runnable work, so terminal facts cannot starve
   * behind other executions' continuous important/progress streams.
   *
   * This is a latency bound, not preemption: the first writer to release its
   * turn picks a pending terminal, so the wait is at most one quantum plus
   * that writer's in-flight write. Precondition: a mailbox holds at most one
   * terminal slot; later terminal facts travel through the control lane.
   */
  function takeNextRunnable(): Mailbox | undefined {
    const terminalIndex = runnable.findIndex(
      (mailbox) => mailbox.terminal !== undefined && !mailbox.terminalDone,
    );
    if (terminalIndex === -1) return runnable.shift();
    return runnable.splice(terminalIndex, 1)[0];
  }

  function pump(): void {
    while (activeWriters < MAX_ACTIVE_WRITERS && runnable.length > 0) {
      const mailbox = takeNextRunnable();
      if (mailbox === undefined) return;
      mailbox.scheduled = false;
      mailbox.running = true;
      activeWriters += 1;
      emit();
      const task = drain(mailbox)
        .catch((error) => {
          options.report(error, {
            eventId: `ingress:${mailbox.executionId}`,
            executionId: mailbox.executionId,
            revision: 0,
            occurredAt: 0,
            type: "progress",
            summary: "progress ingress drain failed",
          });
        })
        .finally(() => {
          mailbox.running = false;
          activeWriters -= 1;
          if (hasWork(mailbox)) {
            schedule(mailbox);
          } else {
            // An idle mailbox is recreated on the next event; P6 owns the
            // durable terminal fence, so dropping the in-memory shell is safe.
            mailboxes.delete(mailbox.executionId);
          }
          emit();
          pump();
        });
      activeTasks.add(task);
      void task.then(
        () => activeTasks.delete(task),
        () => activeTasks.delete(task),
      );
    }
  }

  function hasWork(mailbox: Mailbox): boolean {
    return (
      mailbox.progress.length > 0 ||
      mailbox.important.length > 0 ||
      mailbox.terminal !== undefined ||
      mailbox.status !== undefined
    );
  }

  function coalescedEvent(entry: PendingProgress): ExternalExecutionEvent {
    const evidence = entry.event.progress!;
    const normalized = normalizeGaps(entry.gaps);
    return {
      ...entry.event,
      progress: {
        ...evidence,
        operationSequence: entry.latestSequence,
        firstOperationSequence: entry.firstSequence,
        coalescedCount: entry.coalescedCount,
        ...(normalized.gaps.length === 0
          ? {}
          : { gaps: Object.freeze([...normalized.gaps]) }),
        ...(entry.gapsTruncated || normalized.truncated
          ? { gapSummaryTruncated: true }
          : {}),
      },
    };
  }

  async function flushEntry(
    mailbox: Mailbox,
    entry: PendingProgress,
  ): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      try {
        const outcome = await options.processProgress(coalescedEvent(entry));
        drained += 1;
        if (outcome.kind === "persisted") {
          persistedEvents += entry.coalescedCount;
        } else {
          ignoredEvents += entry.coalescedCount;
          ignoredByReason[outcome.reason] += entry.coalescedCount;
        }
        return;
      } catch (error) {
        lastError = error;
        if (!isStaleSnapshot(error)) break;
        writeRetries += 1;
        emit();
      }
    }
    writeFailures += 1;
    failedEvents += entry.coalescedCount;
    options.report(lastError, entry.event);
    emit();
  }

  function mergeByOperation(
    entries: readonly PendingProgress[],
  ): PendingProgress[] {
    const order: string[] = [];
    const merged = new Map<string, PendingProgress>();
    for (const entry of entries) {
      const existing = merged.get(entry.operationId);
      if (existing === undefined) {
        merged.set(entry.operationId, entry);
        order.push(entry.operationId);
        continue;
      }
      const latest =
        entry.latestSequence >= existing.latestSequence ? entry : existing;
      const earlier =
        existing.firstSequence <= entry.firstSequence ? existing : entry;
      const later = earlier === existing ? entry : existing;
      // Entries that are merged as one record must retain the fact that the
      // sequences between them were not individually received.
      const between =
        earlier.latestSequence + 1 < later.firstSequence
          ? {
              fromSequence: earlier.latestSequence + 1,
              toSequence: later.firstSequence - 1,
            }
          : undefined;
      const combined = normalizeGaps([
        ...existing.gaps,
        ...entry.gaps,
        ...(between === undefined ? [] : [between]),
      ]);
      merged.set(entry.operationId, {
        ...latest,
        firstSequence: earlier.firstSequence,
        firstOccurredAt: Math.min(
          existing.firstOccurredAt,
          entry.firstOccurredAt,
        ),
        latestSequence: later.latestSequence,
        latestOccurredAt: Math.max(
          existing.latestOccurredAt,
          entry.latestOccurredAt,
        ),
        coalescedCount: existing.coalescedCount + entry.coalescedCount,
        gaps: combined.gaps,
        gapsTruncated:
          existing.gapsTruncated ||
          entry.gapsTruncated ||
          combined.truncated,
        bytes: existing.bytes + entry.bytes,
      });
    }
    return order.map((operationId) => merged.get(operationId)!);
  }

  async function settlePreTerminal(mailbox: Mailbox): Promise<void> {
    const preClosing = mailbox.progress.filter(
      (entry) => !entry.afterClosing,
    );
    if (preClosing.length === 0) return;
    mailbox.progress = mailbox.progress.filter(
      (entry) => entry.afterClosing,
    );
    mailbox.bytes = mailbox.progress.reduce(
      (sum, entry) => sum + entry.bytes,
      0,
    );
    adjustPending(mailbox, -preClosing.length, 0);
    const immediate = preClosing.slice(0, MAX_TERMINAL_PRE_FLUSH);
    const rest = preClosing.slice(MAX_TERMINAL_PRE_FLUSH);
    const flush = async (entry: PendingProgress): Promise<void> => {
      // The entry was already removed from mailbox.bytes; only the global
      // pending byte count still includes it.
      pendingBytes -= entry.bytes;
      if (pendingBytes < 0) pendingBytes = 0;
      await flushEntry(mailbox, entry);
    };
    for (const entry of immediate) await flush(entry);
    if (rest.length > 0) {
      for (const entry of mergeByOperation(rest)) await flush(entry);
    }
  }

  /**
   * Remember that an execution's terminal was admitted but is not yet
   * durable. The set is bounded but never evicts: once full, the ingress
   * stops accepting all new ordinary progress (fail closed) until restart,
   * because an evicted entry would let late progress reopen a closed
   * execution that P6 cannot fence yet.
   */
  function rememberUnresolvedTerminal(
    executionId: string,
    event: ExternalExecutionEvent,
  ): void {
    if (resolvedClosed.has(executionId) || unresolvedTerminals.has(executionId)) {
      return;
    }
    if (unresolvedTerminals.size >= unresolvedLimit) {
      if (!terminalFenceClosed) {
        terminalFenceClosed = true;
        options.report(
          new Error(
            `unresolved terminal fence exhausted at ${unresolvedLimit}; new ordinary progress is rejected until restart`,
          ),
          event,
        );
      }
      return;
    }
    unresolvedTerminals.set(executionId, true);
  }

  function rememberResolvedTerminal(executionId: string): void {
    unresolvedTerminals.delete(executionId);
    resolvedClosed.delete(executionId);
    resolvedClosed.set(executionId, true);
    evictOldest(resolvedClosed, resolvedLimit);
  }

  async function drain(mailbox: Mailbox): Promise<void> {
    let processedSinceYield = 0;
    const maybeYield = async (): Promise<void> => {
      processedSinceYield += 1;
      if (processedSinceYield < YIELD_EVERY) return;
      processedSinceYield = 0;
      // A continuous control/progress stream must let timers (and therefore
      // newly arriving terminal facts) run; otherwise the microtask loop can
      // starve the event loop.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    };
    let processed = 0;
    while (true) {
      if (shuttingDown && !hasWork(mailbox)) return;
      if (processed >= MAX_DRAIN_QUANTUM) {
        // A terminal always finishes within the current turn; ordinary work
        // yields the writer so another execution (especially one holding a
        // terminal) can run. The finally block reschedules this mailbox.
        if (mailbox.terminal !== undefined && !mailbox.terminalDone) {
          processed = 0;
        } else {
          return;
        }
      }
      processed += 1;
      // Terminal outranks ordinary important events: a sustained important
      // stream must not starve the execution's terminal fact.
      if (mailbox.terminal !== undefined && !mailbox.terminalDone) {
        await settlePreTerminal(mailbox);
        const terminal = mailbox.terminal;
        let lastError: unknown;
        let persisted = false;
        for (let attempt = 0; attempt < MAX_TERMINAL_ATTEMPTS; attempt += 1) {
          try {
            await options.processControl(terminal);
            persisted = true;
            break;
          } catch (error) {
            lastError = error;
          }
        }
        mailbox.terminal = undefined;
        mailbox.terminalDone = true;
        if (persisted) {
          rememberResolvedTerminal(mailbox.executionId);
        } else {
          // The admission fact stays in `unresolvedTerminals`; recovery must
          // re-query the true outcome.
          mailbox.terminalFailures += 1;
          terminalFailures += 1;
          options.report(
            new Error(
              `terminal persistence failed for ${mailbox.executionId}; recovery must re-query the true outcome: ${
                lastError instanceof Error ? lastError.message : String(lastError)
              }`,
              { cause: lastError },
            ),
            terminal,
          );
        }
        await maybeYield();
        continue;
      }
      const important = mailbox.important.shift();
      if (important !== undefined) {
        pendingImportant = Math.max(0, pendingImportant - 1);
        try {
          await options.processControl(important);
        } catch (error) {
          options.report(error, important);
        }
        await maybeYield();
        continue;
      }
      if (mailbox.status !== undefined) {
        const status = mailbox.status;
        mailbox.status = undefined;
        try {
          await options.processControl(status);
        } catch (error) {
          options.report(error, status);
        }
        await maybeYield();
        continue;
      }
      const entry = mailbox.progress.shift();
      if (entry === undefined) return;
      adjustPending(mailbox, -1, -entry.bytes);
      await flushEntry(mailbox, entry);
      await maybeYield();
    }
  }

  async function shutdownImpl(): Promise<ExecutionProgressIngressShutdownResult> {
    shuttingDown = true;
    for (const mailbox of mailboxes.values()) {
      if (hasWork(mailbox)) schedule(mailbox);
    }
    const timeoutMs =
      options.shutdownDrainTimeoutMs ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    while (
      (pendingEvents > 0 || activeWriters > 0 || runnable.length > 0) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const incomplete =
      pendingEvents > 0 || runnable.length > 0 || activeWriters > 0;
    if (incomplete) {
      undrainedAtShutdown = pendingEvents + activeWriters;
      for (const mailbox of mailboxes.values()) {
        undrainedAtShutdown += mailbox.important.length;
        if (mailbox.terminal !== undefined) undrainedAtShutdown += 1;
        if (mailbox.status !== undefined) undrainedAtShutdown += 1;
        mailbox.progress = [];
        mailbox.important = [];
        mailbox.terminal = undefined;
        mailbox.status = undefined;
        mailbox.bytes = 0;
      }
      pendingEvents = 0;
      pendingBytes = 0;
      pendingImportant = 0;
      runnable.length = 0;
      mailboxes.clear();
    }
    emit();
    // In-flight writers cannot be cancelled at the journal CAS boundary.
    // The result states that explicitly and lets an owner that releases the
    // journal wait for the declared post-shutdown writes.
    const writers = [...activeTasks];
    const result: {
      status: "drained" | "incomplete";
      undrainedEvents: number;
      activeWriters: number;
      settled: boolean;
      whenSettled: Promise<void>;
    } = {
      status: incomplete ? "incomplete" : "drained",
      undrainedEvents: incomplete ? undrainedAtShutdown : 0,
      activeWriters,
      settled: !incomplete,
      whenSettled: Promise.resolve(),
    };
    result.whenSettled = Promise.allSettled(writers).then(() => {
      result.settled = true;
    });
    return result;
  }

  const ingress: ExecutionProgressIngress = {
    push(event) {
      if (shuttingDown) {
        if (isTerminalEvent(event)) {
          // Shutdown already declared incomplete drain; a terminal still must
          // not disappear as an anonymous drop. Count it and report once so
          // recovery re-queries the true outcome.
          terminalAdmissionFailures += 1;
          if (!reportedAdmissionFailure) {
            reportedAdmissionFailure = true;
            dropUnadmitted(
              event,
              new Error(
                "terminal rejected during ingress shutdown; recovery must re-query the true outcome",
              ),
            );
          } else {
            dropped += 1;
            emit();
          }
        } else {
          dropped += 1;
          emit();
        }
        return;
      }
      const terminal = isTerminalEvent(event);
      if (event.type === "important_event") {
        // Important events keep the ordinary capacity policy and never use
        // the terminal allowance.
        const admission = mailboxFor(event.executionId, "ordinary");
        if (admission === undefined) {
          dropUnadmitted(
            event,
            new Error(
              `progress ingress mailbox capacity reached for ${event.executionId}`,
            ),
          );
          return;
        }
        const mailbox = admission.mailbox;
        if (
          mailbox.important.length >= MAX_IMPORTANT_EVENTS ||
          pendingImportant >= MAX_PENDING_IMPORTANT
        ) {
          dropUnadmitted(
            event,
            new Error(
              `progress ingress important lane is full for ${mailbox.executionId}`,
            ),
          );
          return;
        }
        mailbox.important.push(event);
        pendingImportant += 1;
        schedule(mailbox);
        emit();
        return;
      }
      if (event.progress !== undefined) {
        // Fence decisions come first: a rejected progress event must not
        // create a mailbox, and the global fence must reject even when
        // ordinary mailbox capacity is already exhausted.
        const existing = mailboxes.get(event.executionId);
        const closed =
          existing?.closing === true ||
          resolvedClosed.has(event.executionId) ||
          unresolvedTerminals.has(event.executionId);
        if (closed || terminalFenceClosed) {
          // Terminal admission fences every later ordinary progress event.
          // A resolved terminal is backed by P6's durable fence; an
          // unresolved one must be remembered here until it either persists
          // or the process restarts. The global fence covers executions whose
          // closure fact could not be retained and is counted separately.
          if (closed) rejectedAfterTerminal += 1;
          else rejectedByTerminalFence += 1;
          if (!reportedRejections.has(event.executionId)) {
            reportedRejections.set(event.executionId, true);
            evictOldest(reportedRejections, MAX_CLOSED_EXECUTIONS);
            options.report(
              new Error(
                closed
                  ? `progress rejected after terminal admission for ${event.executionId}`
                  : "progress rejected because the unresolved-terminal fence is closed",
              ),
              event,
            );
          }
          emit();
          return;
        }
        const admission = mailboxFor(event.executionId, "ordinary");
        if (admission === undefined) {
          dropUnadmitted(
            event,
            new Error(
              `progress ingress mailbox capacity reached for ${event.executionId}`,
            ),
          );
          return;
        }
        addProgress(admission.mailbox, event);
        return;
      }
      if (terminal) {
        // Duplicate/conflict decisions are closure facts and must precede
        // mailbox admission: a redundant terminal must not consume the
        // terminal allowance or latch fail-closed under saturation. An exact
        // duplicate event is ignored; any other later terminal is delivered
        // through the control lane so P6 can apply its revision/conflict
        // rules instead of being silently suppressed here.
        const knownTerminal = admittedTerminalEvents.get(event.executionId);
        const existing = mailboxes.get(event.executionId);
        const closed =
          resolvedClosed.has(event.executionId) ||
          unresolvedTerminals.has(event.executionId) ||
          existing?.closing === true;
        if (knownTerminal !== undefined || closed) {
          if (knownTerminal?.eventId === event.eventId) {
            // The event id is the identity. Reusing it for different content
            // (within the retention window of this bounded index) is an
            // identity conflict, not an ignorable duplicate and not a new
            // terminal fact for P6.
            if (
              knownTerminal.digest !== terminalIdentityDigest(event)
            ) {
              if (!reportedTerminalIdentityConflicts.has(event.executionId)) {
                reportedTerminalIdentityConflicts.set(event.executionId, true);
                evictOldest(
                  reportedTerminalIdentityConflicts,
                  MAX_CLOSED_EXECUTIONS,
                );
                options.report(
                  new Error(
                    `terminal identity conflict for ${event.executionId}: event ${event.eventId} was reused with different content`,
                  ),
                  event,
                );
              }
            }
            emit();
            return;
          }
          const duplicate =
            existing ?? mailboxFor(event.executionId, "ordinary")?.mailbox;
          if (duplicate === undefined) {
            dropped += 1;
            if (!reportedDuplicateDrops.has(event.executionId)) {
              reportedDuplicateDrops.set(event.executionId, true);
              evictOldest(reportedDuplicateDrops, MAX_CLOSED_EXECUTIONS);
              options.report(
                new Error(
                  `duplicate terminal could not be queued for ${event.executionId}`,
                ),
                event,
              );
            }
            emit();
            return;
          }
          duplicate.closing = true;
          if (
            duplicate.important.length >= MAX_IMPORTANT_EVENTS ||
            pendingImportant >= MAX_PENDING_IMPORTANT
          ) {
            dropped += 1;
            if (!reportedDuplicateDrops.has(event.executionId)) {
              reportedDuplicateDrops.set(event.executionId, true);
              evictOldest(reportedDuplicateDrops, MAX_CLOSED_EXECUTIONS);
              options.report(
                new Error(
                  `duplicate terminal lane is full for ${event.executionId}`,
                ),
                event,
              );
            }
            emit();
            return;
          }
          duplicate.important.push(event);
          pendingImportant += 1;
          schedule(duplicate);
          emit();
          return;
        }
      }
      const admission = mailboxFor(
        event.executionId,
        terminal ? "terminal" : "ordinary",
      );
      if (admission?.overflowed === true) {
        terminalOverflowAdmissions += 1;
      }
      const mailbox = admission?.mailbox;
      if (mailbox === undefined) {
        if (terminal) {
          // The terminal allowance is exhausted too. Latch the global fence:
          // ordinary progress must stop because a closure fact could not be
          // admitted, and recovery must re-query the true outcome. The
          // diagnostic is reported once; the counter records every loss.
          terminalFenceClosed = true;
          terminalAdmissionFailures += 1;
          if (!reportedAdmissionFailure) {
            reportedAdmissionFailure = true;
            dropUnadmitted(
              event,
              new Error(
                `terminal admission capacity exhausted; recovery must re-query the true outcome`,
              ),
            );
          } else {
            dropped += 1;
            emit();
          }
        } else {
          dropUnadmitted(
            event,
            new Error(
              `progress ingress mailbox capacity reached for ${event.executionId}`,
            ),
          );
        }
        return;
      }
      if (terminal) {
        rememberUnresolvedTerminal(event.executionId, event);
        mailbox.terminal = event;
        admittedTerminalEvents.set(event.executionId, {
          eventId: event.eventId,
          digest: terminalIdentityDigest(event),
        });
        evictOldest(admittedTerminalEvents, resolvedLimit);
        mailbox.closing = true;
        schedule(mailbox);
        emit();
        return;
      }
      mailbox.status = event;
      schedule(mailbox);
      emit();
    },
    shutdown() {
      shutdownResult ??= shutdownImpl();
      return shutdownResult;
    },
    metrics,
  };
  return ingress;
}
