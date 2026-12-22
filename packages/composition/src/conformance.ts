/**
 * Game-agnostic adapter conformance suite.
 *
 * `runAdapterConformance` proves the parts of the `GameAdapterModule` contract
 * that can be checked without a specific game: identity reconciliation,
 * manifest/implementation agreement, operation-result honesty, progress
 * replay, cancellation, effect idempotency, fact-only event normalization,
 * explicit unsupported capabilities, bounded synchronous work, no game writes
 * without an invoke, and data-only learning-signal declarations.
 *
 * The suite never invents a game action, target, or strategy. Every operation
 * fixture is supplied by the adapter's own test harness. A check that needs a
 * fixture the harness did not supply reports `skip` with the reason instead of
 * passing silently.
 */

import { performance } from "node:perf_hooks";

import {
  BLUEPRINT_CAPABILITY,
  EVALUATION_CAPABILITY,
  createAdapterModuleValidator,
  validateAdapterBlueprintDeclaration,
  validateAdapterEvaluationDeclaration,
} from "@ludensagent/composition/adapter-module";
import type {
  AdapterHostInput,
  AdapterLease,
  AdapterWorldIdentity,
  GameAdapterHost,
  GameAdapterModule,
} from "@ludensagent/composition/adapter-module";
import { createLeaseManager } from "@ludensagent/composition/lease";
import { createPackageLoader } from "@ludensagent/composition/packages";
import type { InstallPlan } from "@ludensagent/composition/packages/types";
import { EVENT_HANDLINGS } from "@ludensagent/core/events";
import type { GameEventNormalizer, GameSignal } from "@ludensagent/core/events";
import { ADAPTER_OPERATION_STATUSES } from "@ludensagent/execution/contracts";
import type {
  AdapterOperationProgressReplay,
  AdapterOperationProgressReplayPage,
  AdapterOperationResult,
  AdapterOperationStatus,
  BaseImplementationIdentity,
  BaseSkillImplementation,
  ExecutionBindingRef,
} from "@ludensagent/execution";

export const CONFORMANCE_CHECK_IDS = [
  "C1",
  "C2",
  "C3",
  "C4",
  "C5",
  "C6",
  "C7",
  "C8",
  "C9",
  "C10",
  "C11",
] as const;

export type ConformanceCheckId = (typeof CONFORMANCE_CHECK_IDS)[number];

export type ConformanceCheckStatus = "pass" | "fail" | "skip";

export interface ConformanceCheckResult {
  readonly id: ConformanceCheckId;
  readonly title: string;
  readonly status: ConformanceCheckStatus;
  /** Failure detail, or the reason a check was skipped. Empty on pass. */
  readonly messages: readonly string[];
}

export interface AdapterConformanceReport {
  readonly checks: readonly ConformanceCheckResult[];
  /**
   * True only when no check failed. Skips do not hide a failure, but a caller
   * that needs every property verified must also require `complete`.
   */
  readonly passed: boolean;
  /** True only when every check passed (no skip and no failure). */
  readonly complete: boolean;
}

/**
 * One operation fixture. The harness commits to the inputs and the expected
 * terminal status; the suite only observes the adapter's result.
 */
export interface ConformanceOperationCase {
  readonly name: string;
  /** Selects the trusted implementation by its manifest binding key. */
  readonly bindingKey: string;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly expectedStatus: AdapterOperationStatus;
  readonly expectedErrorCode?: string;
  /**
   * Abort timing. `before` aborts before dispatch; `after_start` aborts as
   * soon as the adapter accepts the invocation.
   */
  readonly abort?: "before" | "after_start";
  /** Delay before aborting an `after_start` case. Defaults to 0. */
  readonly abortAfterMs?: number;
  /** Per-case bound; defaults to the harness bound. */
  readonly timeoutMs?: number;
  /** Prepares host state (for example a one-shot fault). */
  prepare?(host: GameAdapterHost): void | Promise<void>;
}

export interface ConformanceEventCase {
  readonly name: string;
  /** One adapter-native fact, exactly as the event source emits it. */
  readonly raw: unknown;
  /**
   * Changes host/Agent state between two normalizations of the same fact.
   * The handling hint must not change with it.
   */
  prepare?(host: GameAdapterHost): void | Promise<void>;
}

export interface AdapterConformanceHarness {
  readonly module: GameAdapterModule;
  /** L4 binding used for every lease in the suite. */
  readonly binding: ExecutionBindingRef;
  /** Adapter-private persistent directory. */
  readonly dataDir: string;
  readonly worldIdentity: AdapterWorldIdentity;
  /** Connection value validated by `module.createHost`. */
  readonly connection: unknown;
  /** Trusted L6 catalog, one entry per manifest base skill. */
  readonly implementations: readonly BaseSkillImplementation[];
  readonly operations?: readonly ConformanceOperationCase[];
  readonly events?: readonly ConformanceEventCase[];
  /**
   * Declared event type -> declared fact field names. Required only to check
   * `learningSignals` declarations (C11).
   */
  readonly eventFields?: Readonly<Record<string, readonly string[]>>;
  /**
   * Number of game-action transport writes since the previous read. Protocol
   * keep-alive and handshake traffic must not be counted. Used by C10.
   */
  readonly transportWrites?: () => number;
  readonly clock?: () => number;
  /** Default per-operation bound in milliseconds. Defaults to 5000. */
  readonly operationTimeoutMs?: number;
}

interface ExecutedCase {
  readonly operationId: string;
  readonly result: AdapterOperationResult;
  readonly syncMs: number;
  /** The harness aborted before dispatch, so no record is expected. */
  readonly abortedBeforeDispatch: boolean;
}

interface PreparedRun {
  readonly host: GameAdapterHost;
  readonly lease: AdapterLease;
}

const DEFAULT_OPERATION_TIMEOUT_MS = 5_000;

function check(
  id: ConformanceCheckId,
  title: string,
  status: ConformanceCheckStatus,
  messages: readonly string[] = []
): ConformanceCheckResult {
  return { id, title, status, messages };
}

function fail(
  id: ConformanceCheckId,
  title: string,
  messages: readonly string[]
): ConformanceCheckResult {
  return check(id, title, "fail", messages);
}

function skip(
  id: ConformanceCheckId,
  title: string,
  reason: string
): ConformanceCheckResult {
  return check(id, title, "skip", [reason]);
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function identityFor(
  implementations: readonly BaseSkillImplementation[],
  bindingKey: string
): BaseImplementationIdentity {
  const entry = implementations.find(
    (candidate) => candidate.identity.bindingKey === bindingKey
  );
  if (entry === undefined) {
    throw new Error(`no trusted implementation has bindingKey ${bindingKey}`);
  }
  return entry.identity;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => void
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error(`${label} did not settle within ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function forbiddenPortMessages(
  port: object,
  subject: string
): readonly string[] {
  const messages: string[] = [];
  if ("getEventSource" in port) {
    messages.push(`${subject} must not implement getEventSource`);
  }
  if ("getExecutionPort" in port) {
    messages.push(`${subject} must not implement getExecutionPort`);
  }
  return messages;
}

async function openRun(
  harness: AdapterConformanceHarness
): Promise<PreparedRun & { close(): Promise<void> }> {
  const input: AdapterHostInput = {
    connection: harness.connection,
    dataDir: harness.dataDir,
    worldIdentity: harness.worldIdentity,
    baseImplementations: { entries: harness.implementations },
    ...(harness.clock === undefined ? {} : { clock: harness.clock }),
  };
  const host = await harness.module.createHost(input);
  const manager = createLeaseManager(host);
  const lease = manager.acquire(harness.binding);
  try {
    await lease.gameAdapterPort.initialize?.();
  } catch (error) {
    await Promise.allSettled([lease.gameAdapterPort.shutdown?.()]);
    await Promise.allSettled([manager.close()]);
    throw error;
  }
  return {
    host,
    lease,
    async close() {
      await Promise.allSettled([lease.gameAdapterPort.shutdown?.()]);
      await Promise.allSettled([manager.close()]);
    },
  };
}

function manifestIdentityOf(plan: InstallPlan) {
  return {
    packageId: plan.packageId,
    packageVersion: plan.packageVersion,
    adapter: {
      adapterId: plan.adapterId,
      runtimeVersion: plan.runtimeVersion,
      runtime: { moduleId: plan.moduleId },
    },
    game: { gameId: plan.gameId },
  };
}

async function checkIdentity(
  module: GameAdapterModule,
  plan: InstallPlan,
  host: GameAdapterHost,
  lease: AdapterLease,
  binding: ExecutionBindingRef,
  rawLeases: AdapterLease[]
): Promise<ConformanceCheckResult> {
  const id: ConformanceCheckId = "C1";
  const title = "identity reconciliation and lease surface";
  const messages: string[] = [];
  // The package loader already reconciles the module descriptor with the
  // manifest and fails closed on a mismatch. C1 reconciles the remaining
  // runtime view (the lease) and lets the validator recheck all three.
  const portManifest = lease.gameAdapterPort.manifest;
  const manifestPairs = [
    ["adapterId", portManifest.adapterId, plan.adapterId],
    ["gameId", portManifest.gameId, plan.gameId],
    ["extensionVersion", portManifest.extensionVersion, plan.runtimeVersion],
  ] as const;
  for (const [field, left, right] of manifestPairs) {
    if (left !== right) {
      messages.push(
        `${field} mismatch: lease manifest=${left} package manifest=${right}`
      );
    }
  }
  messages.push(
    ...forbiddenPortMessages(
      lease.gameAdapterPort,
      "lease.gameAdapterPort"
    )
  );
  // Inspect the adapter's own lease view too: the composition lease manager
  // copies only known fields, so a forbidden method on the adapter view would
  // otherwise be hidden here. The caller releases these raw views.
  const raw = host.openLease(binding);
  rawLeases.push(raw);
  messages.push(
    ...forbiddenPortMessages(raw.gameAdapterPort, "the adapter lease view")
  );
  if (lease.skillAdapterPort.binding.portId !== binding.portId) {
    messages.push("lease.skillAdapterPort.binding.portId does not match");
  }
  if (lease.skillAdapterPort.binding.scopeId !== binding.scopeId) {
    messages.push("lease.skillAdapterPort.binding.scopeId does not match");
  }
  const validation = createAdapterModuleValidator().validate({
    module,
    manifest: manifestIdentityOf(plan),
    host,
    lease,
    binding,
  });
  if (!validation.valid) {
    messages.push(`validator rejected the module: ${validation.code}: ${validation.reason}`);
  }
  return messages.length === 0
    ? check(id, title, "pass")
    : fail(id, title, messages);
}

async function checkImplementations(
  module: GameAdapterModule,
  plan: InstallPlan,
  lease: AdapterLease,
  implementations: readonly BaseSkillImplementation[]
): Promise<ConformanceCheckResult> {
  const id: ConformanceCheckId = "C2";
  const title = "manifest base skills have exact implementations";
  const messages: string[] = [];
  if (
    module.capabilities.supported.includes("skill") &&
    plan.baseSkills.length === 0
  ) {
    messages.push(
      "the module declares skill support but the package declares no base skill"
    );
  }
  const declared = new Set(
    plan.baseSkills.map(
      (base) =>
        `${base.asset.bindingKey}\u0000${base.asset.implementationId}\u0000${base.asset.implementationVersion}`
    )
  );
  for (const base of plan.baseSkills) {
    const bindingKey = base.asset.bindingKey;
    const entry = implementations.find(
      (candidate) =>
        candidate.identity.bindingKey === bindingKey &&
        candidate.identity.implementationId === base.asset.implementationId &&
        candidate.identity.implementationVersion ===
          base.asset.implementationVersion
    );
    if (entry === undefined) {
      messages.push(
        `manifest base skill ${bindingKey} has no matching trusted implementation`
      );
      continue;
    }
    const returned = await lease.skillAdapterPort.getBaseImplementation(
      entry.identity
    );
    if (returned === null) {
      messages.push(
        `the lease did not return the trusted implementation for ${bindingKey}`
      );
      continue;
    }
    const fields = [
      "registrationId",
      "providerRegistrationRevision",
      "bindingKey",
      "implementationId",
      "implementationVersion",
    ] as const;
    const mismatched = fields.filter(
      (field) => returned.identity[field] !== entry.identity[field]
    );
    if (mismatched.length > 0) {
      messages.push(
        `implementation identity mismatch for ${bindingKey}: ${mismatched.join(
          ", "
        )}`
      );
    }
  }
  for (const entry of implementations) {
    const key = `${entry.identity.bindingKey}\u0000${entry.identity.implementationId}\u0000${entry.identity.implementationVersion}`;
    if (!declared.has(key)) {
      messages.push(
        `trusted implementation ${entry.identity.bindingKey} has no manifest base skill`
      );
    }
  }
  return messages.length === 0
    ? check(id, title, "pass")
    : fail(id, title, messages);
}

async function executeCase(
  run: PreparedRun,
  implementations: readonly BaseSkillImplementation[],
  testCase: ConformanceOperationCase,
  index: number,
  defaultTimeoutMs: number
): Promise<ExecutedCase> {
  await testCase.prepare?.(run.host);
  const identity = identityFor(implementations, testCase.bindingKey);
  const implementation = await run.lease.skillAdapterPort.getBaseImplementation(
    identity
  );
  if (implementation === null) {
    throw new Error(
      `the lease returned no implementation for ${testCase.bindingKey}`
    );
  }
  const operationId = `conformance-${index}-${testCase.name}`;
  const controller = new AbortController();
  if (testCase.abort === "before") controller.abort();
  const startedAt = performance.now();
  const pending = implementation.invoke({
    operationId,
    implementation: identity,
    inputs: testCase.inputs,
    reservedEffects: [],
    signal: controller.signal,
  });
  const syncMs = performance.now() - startedAt;
  let abortTimer: NodeJS.Timeout | undefined;
  if (testCase.abort === "after_start") {
    const delay = testCase.abortAfterMs ?? 0;
    if (delay === 0) {
      controller.abort();
    } else {
      abortTimer = setTimeout(() => controller.abort(), delay);
    }
  }
  const timeoutMs = testCase.timeoutMs ?? defaultTimeoutMs;
  try {
    const result = await withTimeout(
      pending,
      timeoutMs,
      `operation ${testCase.name}`,
      () => controller.abort()
    );
    return {
      operationId,
      result,
      syncMs,
      abortedBeforeDispatch: testCase.abort === "before",
    };
  } finally {
    if (abortTimer !== undefined) clearTimeout(abortTimer);
  }
}

function checkResults(
  cases: readonly ConformanceOperationCase[],
  executed: readonly (ExecutedCase | undefined)[],
  executionErrors: readonly (string | undefined)[]
): ConformanceCheckResult {
  const id: ConformanceCheckId = "C3";
  const title = "operation results cover statuses and distinguish failures";
  const messages: string[] = [];
  const statuses = new Set<AdapterOperationStatus>();
  const codesBySummary = new Map<string, Set<string>>();
  for (let index = 0; index < cases.length; index += 1) {
    const testCase = cases[index]!;
    const outcome = executed[index];
    if (outcome === undefined) {
      messages.push(
        `case ${testCase.name}: the operation did not settle${
          executionErrors[index] === undefined
            ? ""
            : `: ${executionErrors[index]}`
        }`
      );
      continue;
    }
    const rawResult: unknown = outcome.result;
    if (
      typeof rawResult !== "object" ||
      rawResult === null ||
      Array.isArray(rawResult)
    ) {
      messages.push(
        `case ${testCase.name}: the adapter returned a malformed result`
      );
      continue;
    }
    const result = rawResult as AdapterOperationResult;
    statuses.add(result.status);
    if (result.status !== testCase.expectedStatus) {
      messages.push(
        `case ${testCase.name}: expected ${testCase.expectedStatus}, got ${result.status} (${result.summary})`
      );
    }
    if (result.operationId !== outcome.operationId) {
      messages.push(
        `case ${testCase.name}: result operationId ${result.operationId} does not match the request`
      );
    }
    if (result.status === "completed") {
      if (result.error !== undefined) {
        messages.push(`case ${testCase.name}: completed result carries an error`);
      }
      if (!Array.isArray(result.evidence) || result.evidence.length === 0) {
        messages.push(
          `case ${testCase.name}: completed result carries no observable evidence`
        );
      }
    } else {
      // `unknown` describes the completion claim; `effectsKnown` describes
      // the effect boundary. An adapter may know the boundary (for example,
      // the target was re-read unchanged) while the completion stays unknown.
      const code = result.error?.code;
      if (typeof code !== "string" || code.length === 0) {
        messages.push(
          `case ${testCase.name}: ${String(
            result.status
          )} result has no distinguishable error code`
        );
      } else {
        if (
          testCase.expectedErrorCode !== undefined &&
          code !== testCase.expectedErrorCode
        ) {
          messages.push(
            `case ${testCase.name}: expected error code ${testCase.expectedErrorCode}, got ${code}`
          );
        }
        const summary = String(result.summary);
        const codes = codesBySummary.get(summary) ?? new Set<string>();
        codes.add(code);
        codesBySummary.set(summary, codes);
      }
    }
  }
  for (const [summary, codes] of codesBySummary) {
    if (codes.size > 1) {
      messages.push(
        `the same summary maps to multiple error codes (${[...codes].join(
          ", "
        )}): ${summary}`
      );
    }
  }
  const missing = ADAPTER_OPERATION_STATUSES.filter(
    (status) => !statuses.has(status)
  );
  if (missing.length > 0) {
    messages.push(
      `no operation case exercises ${missing.join(
        ", "
      )}; supply a fixture or record why the adapter cannot produce it`
    );
  }
  return messages.length === 0
    ? check(id, title, "pass")
    : fail(id, title, messages);
}

async function checkProgress(
  lease: AdapterLease,
  executed: readonly (ExecutedCase | undefined)[]
): Promise<ConformanceCheckResult> {
  const id: ConformanceCheckId = "C4";
  const title = "progress ordering, paging and retention reporting";
  const read = lease.skillAdapterPort.readOperationProgress;
  if (read === undefined) {
    return skip(id, title, "the adapter does not implement readOperationProgress");
  }
  const messages: string[] = [];
  const settled = executed.filter(
    (entry): entry is ExecutedCase => entry !== undefined
  );
  if (settled.length === 0) {
    return skip(id, title, "no operation case produced a replayable result");
  }
  let eventCount = 0;
  for (const entry of settled) {
    let after = 0;
    let cursor: string | null = null;
    let previous = 0;
    let pagingComplete = false;
    let replayable = false;
    const sequences: number[] = [];
    for (let pageIndex = 0; pageIndex < 512; pageIndex += 1) {
      const replay: AdapterOperationProgressReplay =
        pageIndex === 0
          ? await read({ operationId: entry.operationId, limit: 16 })
          : await read({
              operationId: entry.operationId,
              cursor: cursor as string,
              limit: 16,
            });
      if (replay.kind !== "page") {
        // An operation rejected or cancelled before dispatch legitimately has
        // no ledger record. A dispatched outcome must remain replayable.
        const neverDispatched =
          replay.kind === "unknown_operation" &&
          (entry.abortedBeforeDispatch ||
            entry.result.status === "rejected" ||
            entry.result.status === "cancelled");
        if (!neverDispatched) {
          messages.push(
            `operation ${entry.operationId}: page ${pageIndex} returned ${replay.kind}: ${replay.reason}`
          );
        }
        break;
      }
      replayable = true;
      const rawPage: unknown = replay.page;
      if (
        typeof rawPage !== "object" ||
        rawPage === null ||
        Array.isArray(rawPage)
      ) {
        messages.push(
          `operation ${entry.operationId}: page ${pageIndex} is malformed`
        );
        break;
      }
      const page: AdapterOperationProgressReplayPage = replay.page;
      if (page.operationId !== entry.operationId) {
        messages.push(`operation ${entry.operationId}: page names another operation`);
      }
      if (!Array.isArray(page.events)) {
        messages.push(
          `operation ${entry.operationId}: the replay page carries no event array`
        );
        break;
      }
      for (const event of page.events) {
        const rawEvent: unknown = event;
        if (
          typeof rawEvent !== "object" ||
          rawEvent === null ||
          Array.isArray(rawEvent)
        ) {
          messages.push(
            `operation ${entry.operationId}: a progress event is malformed`
          );
          continue;
        }
        if (!Number.isSafeInteger(event.sequence) || event.sequence < 1) {
          messages.push(
            `operation ${entry.operationId}: sequence ${String(
              event.sequence
            )} is not a positive integer`
          );
        }
        if (typeof event.eventId !== "string" || event.eventId.length === 0) {
          messages.push(`operation ${entry.operationId}: an event has no eventId`);
        }
        if (
          typeof event.environmentRevision !== "string" ||
          event.environmentRevision.length === 0
        ) {
          messages.push(
            `operation ${entry.operationId}: an event has no environmentRevision`
          );
        }
        if (event.sequence <= previous) {
          messages.push(
            `operation ${entry.operationId}: sequence ${event.sequence} is not greater than ${previous}`
          );
        }
        previous = Math.max(previous, event.sequence);
        sequences.push(event.sequence);
        eventCount += 1;
      }
      const expectedGap =
        page.firstRetainedSequence !== null &&
        after < page.firstRetainedSequence - 1;
      if (page.retentionGap !== expectedGap) {
        messages.push(
          `operation ${entry.operationId}: retentionGap=${page.retentionGap} does not match after=${after} and firstRetainedSequence=${String(
            page.firstRetainedSequence
          )}`
        );
      }
      if (page.firstRetainedSequence !== null) {
        if (
          !Number.isSafeInteger(page.firstRetainedSequence) ||
          page.firstRetainedSequence < 1
        ) {
          messages.push(
            `operation ${entry.operationId}: firstRetainedSequence is not a positive integer`
          );
        }
      }
      if (
        !Number.isSafeInteger(page.latestSequence) ||
        page.latestSequence < previous
      ) {
        messages.push(
          `operation ${entry.operationId}: latestSequence is not a valid sequence at or above the last page event`
        );
      }
      if (!page.hasMore) {
        pagingComplete = true;
        if (page.nextCursor !== null) {
          messages.push(
            `operation ${entry.operationId}: nextCursor is set without hasMore`
          );
        }
        break;
      }
      if (page.nextCursor === null) {
        messages.push(
          `operation ${entry.operationId}: hasMore is true but no cursor was returned`
        );
        break;
      }
      cursor = page.nextCursor;
      after = previous;
    }
    if (replayable && !pagingComplete) {
      messages.push(
        `operation ${entry.operationId}: paging did not terminate within 512 pages`
      );
    }
    if (new Set(sequences).size !== sequences.length) {
      messages.push(`operation ${entry.operationId}: paging repeated an event`);
    }
  }
  if (messages.length === 0 && eventCount === 0) {
    return skip(
      id,
      title,
      "the adapter retained no progress events, so ordering and paging could not be verified"
    );
  }
  if (messages.length === 0) {
    // The contract requires the request to carry one position, not both; the
    // exact rejection kind (invalid_request or invalid_cursor) is adapter
    // defined. Only a successful page is wrong.
    // Probe an operation that actually reached the ledger; a pre-dispatch
    // rejection may legitimately be absent, which would mask the request-shape
    // rule behind an unknown_operation reply.
    const probe =
      settled.find(
        (entry) =>
          entry.result.status === "completed" ||
          entry.result.status === "failed" ||
          entry.result.status === "unknown"
      ) ?? settled[0]!;
    const invalid = await read({
      operationId: probe.operationId,
      afterSequence: 0,
      cursor: "conformance-cursor",
    });
    if (
      invalid.kind !== "invalid_request" &&
      invalid.kind !== "invalid_cursor"
    ) {
      messages.push(
        `replay with both afterSequence and cursor returned ${invalid.kind}, expected a rejected request`
      );
    }
  }
  return messages.length === 0
    ? check(id, title, "pass")
    : fail(id, title, messages);
}

function checkCancellation(
  cases: readonly ConformanceOperationCase[],
  executed: readonly (ExecutedCase | undefined)[]
): ConformanceCheckResult {
  const id: ConformanceCheckId = "C5";
  const title = "cancellation reaches cancelled or unknown within the bound";
  const indices = cases
    .map((testCase, index) => (testCase.abort === undefined ? -1 : index))
    .filter((index) => index >= 0);
  if (indices.length === 0) {
    return skip(id, title, "no cancellation case was supplied");
  }
  const messages: string[] = [];
  for (const index of indices) {
    const testCase = cases[index]!;
    const outcome = executed[index];
    if (outcome === undefined) {
      messages.push(`case ${testCase.name}: the operation did not settle`);
      continue;
    }
    if (
      outcome.result.status !== "cancelled" &&
      outcome.result.status !== "unknown"
    ) {
      messages.push(
        `case ${testCase.name}: cancellation produced ${outcome.result.status}, expected cancelled or unknown`
      );
    }
  }
  return messages.length === 0
    ? check(id, title, "pass")
    : fail(id, title, messages);
}

async function checkEffectIdempotency(
  lease: AdapterLease,
  implementations: readonly BaseSkillImplementation[],
  cases: readonly ConformanceOperationCase[]
): Promise<ConformanceCheckResult> {
  const id: ConformanceCheckId = "C6";
  const title = "effect reservation and settlement are idempotent";
  const reserve = lease.skillAdapterPort.reserveEffect;
  if (reserve === undefined) {
    return skip(id, title, "the adapter does not implement reserveEffect");
  }
  const messages: string[] = [];
  const testCase = cases.find((entry) => entry.abort === undefined) ?? cases[0];
  const identity =
    testCase === undefined
      ? implementations[0]?.identity
      : identityFor(implementations, testCase.bindingKey);
  if (identity === undefined) {
    return fail(id, title, ["no trusted implementation is available"]);
  }
  const implementation = await lease.skillAdapterPort.getBaseImplementation(
    identity
  );
  if (implementation === null) {
    return fail(id, title, ["the lease returned no implementation"]);
  }
  const effects =
    implementation.declareEffects?.(testCase?.inputs ?? {}) ?? [];
  const operationId = "conformance-effects";
  const request = { operationId, implementation: identity, effects };
  const first = await reserve(request);
  if (first.kind === "unsupported") {
    return skip(
      id,
      title,
      `the adapter cannot strictly reserve effects: ${first.reason}`
    );
  }
  if (first.kind === "rejected") {
    return skip(
      id,
      title,
      `the adapter rejected the reservation, so idempotency could not be verified: ${first.reason}`
    );
  }
  const second = await reserve(request);
  if (JSON.stringify(first) !== JSON.stringify(second)) {
    messages.push(
      `reserveEffect replied differently for the same operation: ${JSON.stringify(
        first
      )} vs ${JSON.stringify(second)}`
    );
  }
  const settle = lease.skillAdapterPort.settleEffect;
  if (settle !== undefined) {
    try {
      await settle({
        operationId,
        reserved: effects,
        consumed: [],
        outcome: "cancelled",
      });
      await settle({
        operationId,
        reserved: effects,
        consumed: [],
        outcome: "cancelled",
      });
    } catch (error) {
      messages.push(`settleEffect was not idempotent: ${describeError(error)}`);
    }
  }
  return messages.length === 0
    ? check(id, title, "pass")
    : fail(id, title, messages);
}

function signalFacts(signal: GameSignal): string {
  return JSON.stringify({
    category: signal.category,
    type: signal.type,
    urgency: signal.urgency,
    summary: signal.summary,
    gameId: signal.gameId,
    source: signal.source,
    handlingHint: signal.handlingHint ?? null,
  });
}

function signalFactsOf(
  value: GameSignal | GameSignal[]
): readonly string[] {
  return (Array.isArray(value) ? value : [value]).map(signalFacts);
}

function normalizerFor(
  run: PreparedRun,
  sessionId: string
): GameEventNormalizer | undefined {
  const eventSource = run.host.eventSource;
  if (eventSource === undefined) return undefined;
  return eventSource.createNormalizer(sessionId);
}

async function checkFactOnlyNormalization(
  run: PreparedRun,
  events: readonly ConformanceEventCase[]
): Promise<ConformanceCheckResult> {
  const id: ConformanceCheckId = "C7";
  const title = "event handling hints depend only on facts";
  const first = normalizerFor(run, "conformance.session.a");
  const second = normalizerFor(run, "conformance.session.b");
  if (first === undefined || second === undefined) {
    return skip(id, title, "the host does not expose an event source");
  }
  if (events.length === 0) {
    return skip(id, title, "no event fixture was supplied");
  }
  if (!events.some((eventCase) => eventCase.prepare !== undefined)) {
    return skip(
      id,
      title,
      "no Agent-state change fixture was supplied"
    );
  }
  const allowed = new Set<string>(EVENT_HANDLINGS);
  const messages: string[] = [];
  for (const eventCase of events) {
    const left = first.normalize(eventCase.raw);
    const right = second.normalize(eventCase.raw);
    if (left === null || right === null) {
      messages.push(`case ${eventCase.name}: the normalizer discarded the fact`);
      continue;
    }
    if (eventCase.prepare !== undefined) {
      await eventCase.prepare(run.host);
      const afterState = first.normalize(eventCase.raw);
      if (
        afterState === null ||
        JSON.stringify(signalFactsOf(afterState)) !==
          JSON.stringify(signalFactsOf(left))
      ) {
        messages.push(
          `case ${eventCase.name}: the handling changed with host state`
        );
      }
    }
    const leftSignals = Array.isArray(left) ? left : [left];
    const rightSignals = Array.isArray(right) ? right : [right];
    if (leftSignals.length === 0) {
      messages.push(`case ${eventCase.name}: the normalizer produced no signals`);
      continue;
    }
    if (leftSignals.length !== rightSignals.length) {
      messages.push(
        `case ${eventCase.name}: the same fact produced a different number of signals`
      );
      continue;
    }
    for (let index = 0; index < leftSignals.length; index += 1) {
      const leftSignal = leftSignals[index]!;
      const rightSignal = rightSignals[index]!;
      if (leftSignal.sessionId !== "conformance.session.a") {
        messages.push(
          `case ${eventCase.name}: the normalizer did not use the trusted Session id`
        );
      }
      if (rightSignal.sessionId !== "conformance.session.b") {
        messages.push(
          `case ${eventCase.name}: the normalizer did not use the trusted Session id`
        );
      }
      if (leftSignal.summary.trim().length === 0) {
        messages.push(`case ${eventCase.name}: the signal has no factual summary`);
      }
      if (
        leftSignal.handlingHint !== undefined &&
        !allowed.has(leftSignal.handlingHint)
      ) {
        messages.push(
          `case ${eventCase.name}: handlingHint ${String(
            leftSignal.handlingHint
          )} is not a contract value`
        );
      }
      if (signalFacts(leftSignal) !== signalFacts(rightSignal)) {
        messages.push(
          `case ${eventCase.name}: the same fact produced different handling for another Session`
        );
      }
    }
  }
  return messages.length === 0
    ? check(id, title, "pass")
    : fail(id, title, messages);
}

function checkCapabilities(
  module: GameAdapterModule,
  host: GameAdapterHost
): ConformanceCheckResult {
  const id: ConformanceCheckId = "C8";
  const title = "unsupported optional concepts stay explicit";
  const messages: string[] = [];
  const supported = new Set(module.capabilities.supported);
  const unsupported = new Set(module.capabilities.unsupported);
  for (const name of supported) {
    if (name.length === 0) messages.push("a supported capability name is empty");
    if (unsupported.has(name)) {
      messages.push(`capability ${name} is declared both supported and unsupported`);
    }
  }
  for (const name of unsupported) {
    if (name.length === 0) messages.push("an unsupported capability name is empty");
  }
  if (supported.has("spatial") && host.spatialFacts === undefined) {
    messages.push("spatial is declared supported but the host exposes no spatialFacts");
  }
  if (unsupported.has("spatial") && host.spatialFacts !== undefined) {
    messages.push("spatial is declared unsupported but the host exposes spatialFacts");
  }
  if (supported.has("event") && host.eventSource === undefined) {
    messages.push("event is declared supported but the host exposes no eventSource");
  }
  if (unsupported.has("event") && host.eventSource !== undefined) {
    messages.push("event is declared unsupported but the host exposes an eventSource");
  }
  if (
    supported.has("observation") &&
    host.subscribeObservations === undefined
  ) {
    messages.push(
      "observation is declared supported but the host exposes no observation stream"
    );
  }
  if (
    unsupported.has("observation") &&
    host.subscribeObservations !== undefined
  ) {
    messages.push(
      "observation is declared unsupported but the host exposes an observation stream"
    );
  }
  if (!(supported.has(BLUEPRINT_CAPABILITY) && unsupported.has(BLUEPRINT_CAPABILITY))) {
    const blueprintIssue = validateAdapterBlueprintDeclaration(module);
    if (blueprintIssue !== undefined) {
      messages.push(blueprintIssue);
    }
  }
  if (!(supported.has(EVALUATION_CAPABILITY) && unsupported.has(EVALUATION_CAPABILITY))) {
    const evaluationIssue = validateAdapterEvaluationDeclaration(module);
    if (evaluationIssue !== undefined) {
      messages.push(evaluationIssue);
    }
  }
  // `GameAdapterHost` has no clock surface. A module that claims clock support
  // would be advertising a capability the shared contract cannot express.
  if (supported.has("clock")) {
    messages.push(
      "clock is declared supported but the host contract exposes no clock surface"
    );
  }
  return messages.length === 0
    ? check(id, title, "pass")
    : fail(id, title, messages);
}

async function checkNoWritesWithoutInvoke(
  harness: AdapterConformanceHarness
): Promise<ConformanceCheckResult> {
  const id: ConformanceCheckId = "C10";
  const title = "no game write happens without an invoke";
  if (harness.transportWrites === undefined) {
    return skip(id, title, "the harness supplies no transport write counter");
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  const writes = harness.transportWrites();
  return writes === 0
    ? check(id, title, "pass")
    : fail(id, title, [
        `${writes} game-action write(s) observed after initialization without an invoke`,
      ]);
}

function checkSyncBound(
  executed: readonly (ExecutedCase | undefined)[]
): ConformanceCheckResult {
  const id: ConformanceCheckId = "C9";
  const title = "one base call stays below the synchronous bound";
  const settled = executed.filter(
    (entry): entry is ExecutedCase => entry !== undefined
  );
  if (settled.length === 0) {
    return skip(id, title, "no operation case was supplied");
  }
  const slowest = settled.reduce(
    (max, entry) => (entry.syncMs > max.syncMs ? entry : max),
    settled[0]!
  );
  return slowest.syncMs < 50
    ? check(id, title, "pass")
    : fail(id, title, [
        `the synchronous segment took ${slowest.syncMs.toFixed(
          1
        )}ms (bound 50ms)`,
      ]);
}

function checkLearningSignals(
  module: GameAdapterModule,
  eventFields: Readonly<Record<string, readonly string[]>> | undefined
): ConformanceCheckResult {
  const id: ConformanceCheckId = "C11";
  const title = "learning signals reference declared facts only";
  const signals = module.learningSignals ?? [];
  if (signals.length === 0) {
    return skip(id, title, "the module declares no learning signals");
  }
  if (eventFields === undefined) {
    return skip(
      id,
      title,
      "the harness supplies no declared event fields for the learning signals"
    );
  }
  // The loader already enforces the declaration shape (category, severity,
  // magnitude rule and declared scalar fields) against the package event
  // contracts. C11 verifies that the runtime declaration still points at
  // facts the harness says the events carry.
  const messages: string[] = [];
  for (const signal of signals) {
    const fields = eventFields[signal.eventType];
    if (fields === undefined) {
      messages.push(
        `learning signal references undeclared event type ${signal.eventType}`
      );
      continue;
    }
    const named = [
      ...(signal.magnitudeField === undefined ? [] : [signal.magnitudeField]),
      ...(signal.factFields ?? []),
    ];
    for (const field of named) {
      if (!fields.includes(field)) {
        messages.push(
          `learning signal ${signal.eventType}: field ${field} is not declared by the event`
        );
      }
    }
  }
  return messages.length === 0
    ? check(id, title, "pass")
    : fail(id, title, messages);
}

/**
 * Runs the suite once. The caller decides how to surface the report; this
 * function never throws for an adapter finding, only for a harness defect
 * (for example a missing manifest).
 */
export async function runAdapterConformance(
  harness: AdapterConformanceHarness
): Promise<AdapterConformanceReport> {
  const checks: ConformanceCheckResult[] = [];
  const planOutcome = await createPackageLoader().plan(harness.module);
  if (!planOutcome.ok) {
    checks.push(
      fail("C1", "identity reconciliation and lease surface", [
        `the package loader rejected the module assets: ${planOutcome.code}: ${planOutcome.reason}`,
      ])
    );
    return { checks, passed: false, complete: false };
  }
  const plan = planOutcome.plan;
  const run = await openRun(harness);
  const rawLeases: AdapterLease[] = [];
  // Baseline the transport counter immediately after the host is open so
  // writes during identity checks are not hidden.
  harness.transportWrites?.();
  try {
    checks.push(
      await checkIdentity(
        harness.module,
        plan,
        run.host,
        run.lease,
        harness.binding,
        rawLeases
      )
    );
    checks.push(
      await checkImplementations(
        harness.module,
        plan,
        run.lease,
        harness.implementations
      )
    );
    checks.push(checkCapabilities(harness.module, run.host));
    checks.push(await checkNoWritesWithoutInvoke(harness));

    const cases = harness.operations ?? [];
    const executed: (ExecutedCase | undefined)[] = [];
    const executionErrors: (string | undefined)[] = [];
    for (let index = 0; index < cases.length; index += 1) {
      try {
        executed.push(
          await executeCase(
            run,
            harness.implementations,
            cases[index]!,
            index,
            harness.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS
          )
        );
        executionErrors.push(undefined);
      } catch (error) {
        executed.push(undefined);
        executionErrors.push(describeError(error));
      }
    }
    checks.push(checkResults(cases, executed, executionErrors));
    checks.push(checkSyncBound(executed));
    checks.push(await checkProgress(run.lease, executed));
    checks.push(checkCancellation(cases, executed));
    checks.push(
      await checkEffectIdempotency(
        run.lease,
        harness.implementations,
        cases
      )
    );
    checks.push(
      await checkFactOnlyNormalization(run, harness.events ?? [])
    );
    checks.push(checkLearningSignals(harness.module, harness.eventFields));
  } finally {
    await Promise.allSettled(
      rawLeases.map((raw) => raw.gameAdapterPort.shutdown?.())
    );
    await run.close();
  }
  return {
    checks,
    passed: checks.every((entry) => entry.status !== "fail"),
    complete: checks.every((entry) => entry.status === "pass"),
  };
}

/** Human-readable report for test failure output. */
export function formatAdapterConformanceReport(
  report: AdapterConformanceReport
): string {
  const header = `passed=${report.passed} complete=${report.complete}`;
  const lines = report.checks.map((entry) => {
    const detail =
      entry.messages.length === 0 ? "" : `\n  ${entry.messages.join("\n  ")}`;
    return `${entry.id} ${entry.status.toUpperCase()} ${entry.title}${detail}`;
  });
  return [header, ...lines].join("\n");
}
