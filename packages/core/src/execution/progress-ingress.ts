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

import { normalizeProgressGaps } from "@ludens/core/execution/progress-gaps.ts";
import type {
  ExecutionProgressIngressShutdownResult,
  ExecutionProgressSequenceGap,
  ExternalExecutionEvent,
} from "@ludens/core/execution/types.ts";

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
const MAX_TERMINAL_PRE_FLUSH = 8;
const MAX_CAS_RETRIES = 3;
const MAX_TERMINAL_ATTEMPTS = 3;
const YIELD_EVERY = 8;
const MAX_GAP_RANGES = 4;
const MAX_CLOSED_EXECUTIONS = 1_024;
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
  /**
   * Terminal-admitted executions, bounded. This only suppresses new ordinary
   * progress in this process; P6's terminal fence remains authoritative if an
   * entry is evicted.
   */
  const closedExecutions = new Map<string, boolean>();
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

  function mailboxFor(executionId: string): Mailbox | undefined {
    const existing = mailboxes.get(executionId);
    if (existing !== undefined) return existing;
    if (mailboxes.size >= MAX_MAILBOXES) {
      // An idle shell is safe to recreate on demand; a live one is not.
      for (const [id, candidate] of mailboxes) {
        if (!hasWork(candidate) && !candidate.running) {
          mailboxes.delete(id);
          break;
        }
      }
      if (mailboxes.size >= MAX_MAILBOXES) return undefined;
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
    return mailbox;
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

  function pump(): void {
    while (activeWriters < MAX_ACTIVE_WRITERS && runnable.length > 0) {
      const mailbox = runnable.shift()!;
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
    while (true) {
      if (shuttingDown && !hasWork(mailbox)) return;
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
        if (!persisted) {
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
        dropped += 1;
        emit();
        return;
      }
      const mailbox = mailboxFor(event.executionId);
      if (mailbox === undefined) {
        dropped += 1;
        options.report(
          new Error(
            `progress ingress mailbox capacity reached for ${event.executionId}`,
          ),
          event,
        );
        emit();
        return;
      }
      if (event.type === "important_event") {
        if (
          mailbox.important.length >= MAX_IMPORTANT_EVENTS ||
          pendingImportant >= MAX_PENDING_IMPORTANT
        ) {
          dropped += 1;
          options.report(
            new Error(
              `progress ingress important lane is full for ${mailbox.executionId}`,
            ),
            event,
          );
          emit();
          return;
        }
        mailbox.important.push(event);
        pendingImportant += 1;
        schedule(mailbox);
        emit();
        return;
      }
      if (event.progress !== undefined) {
        const reported = closedExecutions.get(event.executionId);
        if (reported !== undefined || mailbox.closing) {
          // Terminal admission fences every later ordinary progress event.
          rejectedAfterTerminal += 1;
          if (reported !== true) {
            closedExecutions.set(event.executionId, true);
            while (closedExecutions.size > MAX_CLOSED_EXECUTIONS) {
              const oldest = closedExecutions.keys().next().value;
              if (oldest === undefined) break;
              closedExecutions.delete(oldest);
            }
            options.report(
              new Error(
                `progress rejected after terminal admission for ${event.executionId}`,
              ),
              event,
            );
          }
          emit();
          return;
        }
        addProgress(mailbox, event);
        return;
      }
      if (isTerminalEvent(event) && mailbox.terminal === undefined) {
        if (!closedExecutions.has(event.executionId)) {
          closedExecutions.set(event.executionId, false);
          while (closedExecutions.size > MAX_CLOSED_EXECUTIONS) {
            const oldest = closedExecutions.keys().next().value;
            if (oldest === undefined) break;
            closedExecutions.delete(oldest);
          }
        }
        mailbox.terminal = event;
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
