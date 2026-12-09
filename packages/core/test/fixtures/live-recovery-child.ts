/**
 * Independent-process writer/recovery harness for L6.6-E.
 *
 * Usage:
 *   node live-recovery-child.ts writer|recovery <dir> <base64-scenario> [runIndex]
 *
 * The writer composes the real MindRuntime over file-backed stores and exits
 * with code 70 at a named crash checkpoint. The recovery process reopens the
 * same durable stores in a new OS process, reconciles the original
 * executionId/materialRef, and prints JSON evidence on stdout. `runIndex`
 * distinguishes successive recovery processes for multi-process scenarios.
 */

import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type {
  AdapterEffectDeclaration,
  AdapterEnvironmentSnapshot,
  ExecutionMaterialStore,
} from "@ludensagent/execution";
import type { ExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import { createFileExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import { createFileExecutionMaterialStore } from "@ludensagent/execution";
import { createFileSessionStorage } from "@ludensagent/core/session/file-storage.ts";
import {
  controlledEnvironment,
  createControlledGrant,
  createLiveComposition,
  createLiveSkillCatalog,
  LIVE_IMPLEMENTATION,
  type LiveComposition,
} from "./live-skill-composition.ts";
import {
  createQueuedProvider,
  executeArgs,
  runWhenIdle,
  toolCall,
} from "./live-skill-test-helpers.ts";
import { textResponse, toolResponse } from "../agent/helpers.ts";
import {
  createFileOperationLedger,
  type DurableEffectRecord,
} from "./durable-operation-ledger.ts";
import {
  createDurableControlledAdapter,
  type DurableControlledAdapter,
} from "./durable-controlled-adapter.ts";

interface Scenario {
  readonly skill: "base" | "derived" | "loop" | "three";
  readonly crashAt?: string;
  readonly supportsStatusQuery?: boolean;
  readonly resultStatus?: "completed" | "unknown" | "failed";
  readonly revokeOnRecovery?: boolean;
  readonly environmentRevisionOnRecovery?: string;
  readonly environmentErrorOnRecovery?: boolean;
  readonly newSessionOnRecovery?: boolean;
  /** Keep the Adapter operation in flight and request cancellation. */
  readonly cancelAfterDispatch?: boolean;
  /** Declared/consumed effects for the durable base implementation. */
  readonly effects?: readonly AdapterEffectDeclaration[];
  readonly consumedEffects?: readonly AdapterEffectDeclaration[];
  /** Crash after the Adapter settled but before L4 writes the material. */
  readonly crashAfterSettleBeforeMaterial?: boolean;
  /** Corrupt the durable effect record before recovery starts. */
  readonly corruptEffectBeforeRecovery?: boolean;
  /** Per-dispatch lookup script for nested Unknown → Confirmed recovery. */
  readonly lookupPlan?: Readonly<
    Record<
      string,
      ReadonlyArray<
        { readonly status: "unknown" } | {
          readonly status: "known";
          readonly effectsKnown: boolean;
          readonly wrongOperationId?: boolean;
        }
      >
    >
  >;
  /** Number of consecutive L4 reconciliation starts in the recovery process. */
  readonly recoveryStarts?: number;
  /** Keep issuing starts even after the material is terminal (recovery idempotence). */
  readonly repeatRecoveryAfterTerminal?: boolean;
  /** Named checkpoint for the recovery process (writer uses `crashAt`). */
  readonly recoveryCrashAt?: string;
  /** 1-based recovery process index that uses `recoveryCrashAt`. */
  readonly recoveryCrashRun?: number;
  /** Crash after the Adapter settles inside a recovery process. */
  readonly crashRecoveryAfterSettle?: boolean;
}

interface State {
  sessionId?: string;
  executionId?: string;
  materialRef?: string;
  operationIds?: string[];
  pendingOperationId?: string;
  skill: "base" | "derived" | "loop" | "three";
}

const mode = process.argv[2];
const dir = process.argv[3];
const scenario = JSON.parse(
  Buffer.from(process.argv[4] ?? "", "base64").toString("utf8"),
) as Scenario;
const runIndex = Number(process.argv[5] ?? "0");
const statePath = join(dir, "state.json");

function paths(): {
  registryFile: string;
  sessionDir: string;
  journalDir: string;
  materialDir: string;
  ledgerDir: string;
} {
  return {
    registryFile: join(dir, "registry.json"),
    sessionDir: join(dir, "session"),
    journalDir: join(dir, "journal"),
    materialDir: join(dir, "material"),
    ledgerDir: join(dir, "ledger"),
  };
}

async function readState(): Promise<State> {
  try {
    return JSON.parse(await readFile(statePath, "utf8")) as State;
  } catch {
    return { skill: scenario.skill };
  }
}

async function saveState(state: State): Promise<void> {
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function checkpointForRun(): string | undefined {
  if (mode === "writer") {
    return scenario.crashAt;
  }
  if (
    scenario.recoveryCrashAt === undefined ||
    (scenario.recoveryCrashRun ?? 1) !== runIndex
  ) {
    return undefined;
  }
  return scenario.recoveryCrashAt;
}

function crashAt(name: string): void {
  if (checkpointForRun() === name) {
    process.stdout.write(
      `${JSON.stringify({
        role: mode,
        pid: process.pid,
        runIndex,
        stage: name,
        crashed: true,
      })}\n`,
    );
    process.exit(70);
  }
}

function wrapMaterialStore(
  store: ExecutionMaterialStore,
  state: State,
  crashAfterSettle?: () => boolean,
): ExecutionMaterialStore {
  const capture = async (material: {
    materialRef: string;
    executionId: string | null;
  }): Promise<void> => {
    if (state.materialRef === undefined) {
      state.materialRef = material.materialRef;
    }
    if (material.executionId !== null) {
      state.executionId = material.executionId;
    }
    await saveState(state);
  };
  return {
    create: async (material) => {
      const outcome = await store.create(material);
      if (outcome.kind === "created" || outcome.kind === "existing") {
        await capture(outcome.material);
      }
      if (outcome.kind === "created") {
        crashAt("after-material-create");
      }
      return outcome;
    },
    get: (ref) => store.get(ref),
    findByExecutionId: (id) => store.findByExecutionId(id),
    update: async (material, expectedVersion) => {
      if (crashAfterSettle?.() === true) {
        crashAt("after-adapter-settle-before-material");
      }
      await store.update(material, expectedVersion);
      await capture(material);
      const pending = material.program.pendingOperation;
      if (pending !== undefined) {
        state.pendingOperationId = pending.operationId;
        await saveState(state);
      }
      if (pending?.status === "prepared") {
        crashAt("after-prepared");
      }
      if (pending?.status === "dispatching") {
        crashAt("after-dispatching");
      }
      if (
        material.report.status === "running" &&
        material.report.calls.length === 0 &&
        pending === undefined
      ) {
        crashAt("after-running-phase");
      }
      if (
        material.report.status === "running" &&
        material.report.calls.length === 1
      ) {
        crashAt("after-first-call");
      }
      if (
        material.report.status === "completed" ||
        material.report.status === "failed" ||
        material.report.status === "cancelled" ||
        material.report.status === "unknown"
      ) {
        crashAt("after-l4-terminal");
      }
    },
    listPending: (limit) => store.listPending(limit),
    delete: (ref) => store.delete(ref),
  };
}

function wrapJournal(journal: ExecutionJournal, state: State): ExecutionJournal {
  return {
    reserve: async (record) => {
      const outcome = await journal.reserve(record);
      state.executionId = record.executionId;
      await saveState(state);
      crashAt("after-journal-reserve");
      return outcome;
    },
    get: (id) => journal.get(id),
    findByKey: (binding, sessionId, key) =>
      journal.findByKey(binding, sessionId, key),
    compareAndSet: async (record, expectedVersion) => {
      await journal.compareAndSet(record, expectedVersion);
      if (record.cancelIntent?.state === "requested") {
        crashAt("after-cancel-request");
      }
      if (
        record.lastKnown?.status === "completed" ||
        record.lastKnown?.status === "failed" ||
        record.lastKnown?.status === "cancelled"
      ) {
        crashAt("after-p6-terminal");
      }
    },
    listPending: (input) => journal.listPending(input),
  };
}

function environmentFor(
  scenarioValue: Scenario,
  recovery: boolean,
): AdapterEnvironmentSnapshot {
  return controlledEnvironment(
    !recovery || scenarioValue.environmentRevisionOnRecovery === undefined
      ? {}
      : {
          environmentRevision: scenarioValue.environmentRevisionOnRecovery,
        },
  );
}

async function compose(
  scenarioValue: Scenario,
  state: State,
  crash: boolean,
): Promise<{
  composition: LiveComposition;
  durable: DurableControlledAdapter;
  grant: ReturnType<typeof createControlledGrant>;
  provider: ReturnType<typeof createQueuedProvider>;
  sessionStorage: ReturnType<typeof createFileSessionStorage>;
}> {
  const p = paths();
  const sessionStorage = createFileSessionStorage({ dataDir: p.sessionDir });
  await sessionStorage.init();
  const rawMaterialStore = createFileExecutionMaterialStore({
    dataDir: p.materialDir,
  });
  const rawJournal = createFileExecutionJournal({ dataDir: p.journalDir });
  const settleState = { done: false };
  const recoveryCrash =
    !crash &&
    scenarioValue.crashRecoveryAfterSettle === true &&
    (scenarioValue.recoveryCrashRun ?? 1) === runIndex;
  const crashOnSettle =
    crash ||
    recoveryCrash;
  const materialStore = crashOnSettle
    ? wrapMaterialStore(
        rawMaterialStore,
        state,
        () =>
          settleState.done &&
          (scenarioValue.crashAfterSettleBeforeMaterial === true ||
            recoveryCrash),
      )
    : rawMaterialStore;
  const journal = crash ? wrapJournal(rawJournal, state) : rawJournal;
  const ledger = createFileOperationLedger(p.ledgerDir);
  const durable = createDurableControlledAdapter({
    ledger,
    environment: environmentFor(scenarioValue, !crash),
    identity: {
      ...LIVE_IMPLEMENTATION,
      providerRegistrationRevision: "1",
    },
    ...(scenarioValue.supportsStatusQuery === undefined
      ? {}
      : { supportsStatusQuery: scenarioValue.supportsStatusQuery }),
    ...(scenarioValue.resultStatus === undefined
      ? {}
      : { resultStatus: scenarioValue.resultStatus }),
    ...(scenarioValue.effects === undefined
      ? {}
      : { effects: scenarioValue.effects }),
    ...(scenarioValue.consumedEffects === undefined
      ? {}
      : { consumedEffects: scenarioValue.consumedEffects }),
    ...(scenarioValue.lookupPlan === undefined
      ? {}
      : { lookupPlan: scenarioValue.lookupPlan }),
    ...(crashOnSettle
      ? {
          onSettled: () => {
            settleState.done = true;
          },
          ...(crash
            ? {
                onOperation: async (operationId: string) => {
                  state.operationIds ??= [];
                  if (!state.operationIds.includes(operationId)) {
                    state.operationIds.push(operationId);
                    await saveState(state);
                  }
                },
              }
            : {}),
        }
      : {}),
    ...(!crash && scenarioValue.environmentErrorOnRecovery === true
      ? { environmentError: true }
      : {}),
    ...(crash && scenarioValue.cancelAfterDispatch === true
      ? { slowMs: 5_000 }
      : {}),
    clock: () => Date.now(),
    ...(crash
      ? {
          onCheckpoint: (checkpoint: string) => {
            crashAt(checkpoint);
          },
        }
      : {}),
  });
  const catalog = await createLiveSkillCatalog({
    registryFile: p.registryFile,
    initialize: crash,
    includeLoop: scenarioValue.skill === "loop",
    includeThreeCall: scenarioValue.skill === "three",
  });
  const grant = createControlledGrant();
  if (!crash && scenarioValue.revokeOnRecovery === true) {
    grant.deny();
  }
  const provider = createQueuedProvider();
  const composition = await createLiveComposition({
    catalog,
    storage: sessionStorage,
    materialStore,
    journal,
    adapterPort: durable.port,
    grant,
    provider,
    clock: () => Date.now(),
  });
  return { composition, durable, grant, provider, sessionStorage };
}

function isTerminal(status: string): boolean {
  return ["completed", "failed", "cancelled", "unknown"].includes(status);
}

function effectEvidence(record: DurableEffectRecord) {
  return {
    operationId: record.operationId,
    reserved: record.reserved,
    consumed: record.consumed,
    outcome: record.outcome ?? null,
    reserveCalls: record.reserveCalls,
    settleCalls: record.settleCalls,
    appliedReservations: record.appliedReservations,
    appliedSettlements: record.appliedSettlements,
    settled: record.settled,
  };
}

async function writer(): Promise<never | void> {
  const state = await readState();
  const { composition, provider, sessionStorage } = await compose(
    scenario,
    state,
    true,
  );
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-recovery",
    });
    state.sessionId = session.id;
    await saveState(state);
    const ref =
      scenario.skill === "base"
        ? composition.catalog.baseRef
        : scenario.skill === "loop" &&
            composition.catalog.loopRef !== undefined
          ? composition.catalog.loopRef
          : scenario.skill === "three" &&
              composition.catalog.threeRef !== undefined
            ? composition.catalog.threeRef
            : composition.catalog.derivedRef;
    provider.push(
        toolResponse([
          toolCall(
            "call_recovery_execute",
            "skill__execute",
            executeArgs(ref, { target: "oak" }),
          ),
        ]),
      );
    await composition.runtime.run({
      trigger: { type: "user_input", content: "run recovery scenario" },
    });
    if (state.executionId === undefined) {
      const entries = await composition.storage.read(async (stores) =>
        stores.transcript.read(session.id),
      );
      const tool = entries
        .map((entry) => entry.message)
        .find((message) => message.role === "tool");
      const executionId = tool?.metadata?.externalExecutionId;
      if (executionId !== undefined) {
        state.executionId = executionId;
        await saveState(state);
      }
    }
    if (
      scenario.cancelAfterDispatch === true &&
      state.executionId !== undefined &&
      state.sessionId !== undefined
    ) {
      provider.push(
        toolResponse([
          toolCall("call_recovery_cancel", "skill__cancel", {
            executionId: state.executionId,
          }),
        ]),
        textResponse("done"),
      );
      await runWhenIdle(composition, {
        sessionId: state.sessionId,
        trigger: { type: "user_input", content: "cancel" },
      });
    }
    // No crash configured: wait for a terminal L4 state then report.
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const material =
        state.executionId === undefined
          ? null
          : await composition.materialStore.findByExecutionId(
              state.executionId,
            );
      if (material !== null && isTerminal(material.report.status)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    process.stdout.write(
      `${JSON.stringify({
        role: "writer",
        pid: process.pid,
        runIndex,
        sessionId: state.sessionId,
        executionId: state.executionId ?? null,
        materialRef: state.materialRef ?? null,
      })}\n`,
    );
  } finally {
    await composition.shutdown();
    await sessionStorage.close();
  }
}

async function recovery(): Promise<void> {
  const state = await readState();
  const p = paths();
  await rm(`${p.registryFile}.lock`, { force: true });
  const { composition, durable, grant, provider, sessionStorage } =
    await compose(scenario, state, false);
  try {
    const ledgerBeforeRecovery = await createFileOperationLedger(
      p.ledgerDir,
    ).list();
    const effectsBeforeRecovery = await createFileOperationLedger(
      p.ledgerDir,
    ).listEffects();
    if (scenario.corruptEffectBeforeRecovery === true) {
      const names = await readdir(p.ledgerDir);
      const effectFile = names.find((name) => name.startsWith("effect-"));
      if (effectFile !== undefined) {
        await writeFile(join(p.ledgerDir, effectFile), "{corrupt", "utf8");
      }
    }
    let l4Outcome: unknown = null;
    const recoverySteps: unknown[] = [];
    const p6Before = state.executionId === undefined
      ? null
      : await composition.journal.get(state.executionId);
    const starts = Math.max(1, scenario.recoveryStarts ?? 1);
    for (let start = 0; start < starts; start += 1) {
      if (
        state.executionId === undefined ||
        state.materialRef === undefined
      ) {
        break;
      }
      if (start === 0 && p6Before?.phase === "prepared") {
        l4Outcome = {
          kind: "skipped",
          reason: "P6 record is prepared; recovery keeps it queued",
        };
        break;
      }
      try {
        l4Outcome = await composition.l4.start({
          executionId: state.executionId,
          materialRef: state.materialRef,
          adapter: durable.port,
          grantAuthority: grant.authority,
        });
      } catch (error) {
        l4Outcome = {
          kind: "threw",
          message: error instanceof Error ? error.message : String(error),
        };
      }
      if (
        (l4Outcome as { status?: string } | null)?.status === "running"
      ) {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const current = await composition.materialStore.findByExecutionId(
            state.executionId,
          );
          if (current !== null && isTerminal(current.report.status)) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
      const snapshot = await composition.materialStore.findByExecutionId(
        state.executionId,
      );
      recoverySteps.push({
        start: start + 1,
        outcome: l4Outcome,
        material:
          snapshot === null
            ? null
            : {
                status: snapshot.report.status,
                calls: snapshot.report.calls.map((call) => call.callId),
                callPaths: snapshot.report.calls.map((call) => ({
                  callId: call.callId,
                  path: call.path,
                })),
                programCallCount: Object.keys(
                  snapshot.program.calls,
                ).length,
                ledgerOperations: (
                  await createFileOperationLedger(p.ledgerDir).list()
                ).length,
                pendingOperationId:
                  snapshot.program.pendingOperation?.operationId ?? null,
                observedEffects: snapshot.report.observedEffects,
                untriedPaths: snapshot.report.untriedPaths,
              },
      });
      if (
        scenario.repeatRecoveryAfterTerminal !== true &&
        snapshot !== null &&
        (snapshot.report.status === "completed" ||
          snapshot.report.status === "failed" ||
          snapshot.report.status === "cancelled")
      ) {
        break;
      }
    }

    let restore: unknown = null;
    let restoreError: string | null = null;
    let activeSessionId = state.sessionId;
    if (state.sessionId !== undefined) {
      try {
        restore = await composition.runtime.restoreSession(state.sessionId);
      } catch (error) {
        restoreError = error instanceof Error ? error.message : String(error);
      }
    }

    const syntheticToolResults =
      activeSessionId === undefined
        ? []
        : (
            await composition.storage.read(async (stores) =>
              stores.transcript.read(activeSessionId!),
            )
          )
            .map((entry) => entry.message)
            .filter(
              (message) =>
                message.role === "tool" &&
                message.metadata?.synthetic === true,
            )
            .map((message) => ({
              toolCallId: message.toolCallId ?? null,
              toolResultStatus:
                message.metadata?.toolResultStatus ?? null,
            }));
    let status: unknown = null;
    let result: unknown = null;
    let crossSession: unknown = null;
    if (
      scenario.newSessionOnRecovery === true &&
      state.executionId !== undefined
    ) {
      const storageB = createFileSessionStorage({
        dataDir: join(dir, "session-b"),
      });
      await storageB.init();
      const providerB = createQueuedProvider();
      const compositionB = await createLiveComposition({
        catalog: composition.catalog,
        storage: storageB,
        materialStore: composition.materialStore,
        journal: composition.journal,
        adapterPort: durable.port,
        grant,
        provider: providerB,
        clock: () => Date.now(),
      });
      try {
        const sessionB = await compositionB.runtime.createSession({
          worldSessionId: "world-live-recovery-b",
        });
        providerB.push(
          toolResponse([
            toolCall("call_b_status", "skill__status", {
              executionId: state.executionId,
            }),
            toolCall("call_b_result", "skill__result", {
              executionId: state.executionId,
            }),
          ]),
          textResponse("done"),
        );
        await runWhenIdle(compositionB, {
          sessionId: sessionB.id,
          trigger: { type: "user_input", content: "read another session" },
        });
        const entriesB = await storageB.read(async (stores) =>
          stores.transcript.read(sessionB.id),
        );
        const messagesB = entriesB.map((entry) => entry.message);
        const readB = (callId: string) => {
          const message = messagesB.find(
            (item) => item.toolCallId === callId,
          );
          return (message?.metadata ?? {}) as Record<string, unknown>;
        };
        crossSession = {
          status: readB("call_b_status").toolResultStatus ?? null,
          statusError: readB("call_b_status").errorCode ?? null,
          result: readB("call_b_result").toolResultStatus ?? null,
          resultError: readB("call_b_result").errorCode ?? null,
        };
      } finally {
        await compositionB.runtime.shutdown();
        await compositionB.l4.shutdown();
        await storageB.close();
      }
    }

    if (
      state.executionId !== undefined &&
      activeSessionId !== undefined &&
      restoreError === null
    ) {
      provider.push(
        toolResponse([
          toolCall("call_recovery_status", "skill__status", {
            executionId: state.executionId,
          }),
          toolCall("call_recovery_result", "skill__result", {
            executionId: state.executionId,
            maxBytes: 8_000,
          }),
        ]),
        textResponse("done"),
      );
      try {
        await runWhenIdle(composition, {
          sessionId: activeSessionId,
          trigger: { type: "user_input", content: "read recovery evidence" },
        });
        const entries = await composition.storage.read(async (stores) =>
          stores.transcript.read(activeSessionId!),
        );
        const messages = entries.map((entry) => entry.message);
        const statusMessage = messages.find(
          (message) => message.toolCallId === "call_recovery_status",
        );
        const resultMessage = messages.find(
          (message) => message.toolCallId === "call_recovery_result",
        );
        const statusMeta = (statusMessage?.metadata ?? {}) as Record<
          string,
          unknown
        >;
        const resultMeta = (resultMessage?.metadata ?? {}) as Record<
          string,
          unknown
        >;
        status = {
          status: statusMeta.toolResultStatus,
          executionStatus: statusMeta.executionStatus,
          errorCode: statusMeta.errorCode,
        };
        result = {
          status: resultMeta.toolResultStatus,
          executionStatus: resultMeta.executionStatus,
          errorCode: resultMeta.errorCode,
          content: resultMessage?.content?.slice(0, 2_000),
        };
      } catch (error) {
        restoreError = `${restoreError ?? ""} ${
          error instanceof Error ? error.message : String(error)
        }`.trim();
      }
    }

    const material =
      state.executionId === undefined
        ? null
        : await composition.materialStore.findByExecutionId(
            state.executionId,
          );
    const materialByRef =
      state.materialRef === undefined
        ? null
        : await composition.materialStore.get(state.materialRef);
    const journal =
      state.executionId === undefined
        ? null
        : await composition.journal.get(state.executionId);
    const pendingMaterials =
      state.executionId === undefined
        ? (await composition.materialStore.listPending(10)).map(
            (item) => ({
              executionId: item.executionId,
              materialRef: item.materialRef,
              status: item.report.status,
              phase: item.program.phase,
            }),
          )
        : [];
    const ledger = await createFileOperationLedger(p.ledgerDir).list();
    const effects =
      scenario.corruptEffectBeforeRecovery === true
        ? []
        : await createFileOperationLedger(p.ledgerDir).listEffects();
    let corruptEffectRaw: string | null = null;
    if (scenario.corruptEffectBeforeRecovery === true) {
      const names = await readdir(p.ledgerDir);
      const effectFile = names.find((name) => name.startsWith("effect-"));
      if (effectFile !== undefined) {
        corruptEffectRaw = await readFile(
          join(p.ledgerDir, effectFile),
          "utf8",
        );
      }
    }
    const journalNames = await readdir(p.journalDir);
    const journalRecordCount = journalNames.filter((name) =>
      name.endsWith(".json"),
    ).length;
    const storeExecutionId =
      journal?.executionId ?? material?.executionId ?? null;
    const storeMaterialRef =
      material?.materialRef ??
      materialByRef?.materialRef ??
      pendingMaterials[0]?.materialRef ??
      null;

    process.stdout.write(
      `${JSON.stringify({
        role: "recovery",
        pid: process.pid,
        runIndex,
        sessionId: activeSessionId ?? null,
        executionId: storeExecutionId,
        materialRef: storeMaterialRef,
        stateExecutionId: state.executionId ?? null,
        stateMaterialRef: state.materialRef ?? null,
        l4Outcome,
        recoverySteps,
        restoreError,
        restore,
        material: material === null
          ? null
          : {
              executionId: material.executionId,
              materialRef: material.materialRef,
              status: material.report.status,
              completeness: material.report.completeness,
              stopReason: material.report.stopReason ?? null,
              errorCode: material.report.error?.code ?? null,
              output: material.report.output ?? null,
              observedEffects: material.report.observedEffects,
              budget: material.budget,
              pendingOperationId:
                material.program.pendingOperation?.operationId ?? null,
              untriedPaths: material.report.untriedPaths,
              budgetConsumed: material.report.budgetConsumed,
              calls: material.report.calls.map((call) => ({
                callId: call.callId,
                path: call.path,
                operationId: call.operationId ?? null,
                status: call.status,
              })),
            },
        pendingMaterials,
        materialByRef:
          materialByRef === null
            ? null
            : {
                executionId: materialByRef.executionId,
                materialRef: materialByRef.materialRef,
                status: materialByRef.report.status,
                phase: materialByRef.program.phase,
              },
        journal: journal === null
          ? null
          : {
              executionId: journal.executionId,
              phase: journal.phase,
              knowledge: journal.knowledge,
              lastKnownStatus: journal.lastKnown?.status ?? null,
              cancelIntent: journal.cancelIntent?.state ?? null,
              notificationStages: journal.notifications.map(
                (notice) => notice.stage,
              ),
            },
        ledger: ledger.map((entry) => ({
          operationId: entry.operationId,
          status: entry.status,
          invocations: entry.invocations,
          executions: entry.executions,
          executed: entry.executed,
          hasResult: entry.result !== undefined,
        })),
        ledgerBeforeRecovery: ledgerBeforeRecovery.map((entry) => ({
          operationId: entry.operationId,
          status: entry.status,
          invocations: entry.invocations,
          executions: entry.executions,
          executed: entry.executed,
          hasResult: entry.result !== undefined,
        })),
        effects: effects.map(effectEvidence),
        effectsBeforeRecovery: effectsBeforeRecovery.map(effectEvidence),
        journalRecordCount,
        corruptEffectRaw,
        observedNotices:
          (restore as { observedNotices?: number } | null)?.observedNotices ??
          null,
        syntheticToolResults,
        status,
        result,
        crossSession,
      })}\n`,
    );
  } finally {
    await composition.shutdown();
    await sessionStorage.close();
  }
}

async function main(): Promise<void> {
  if (mode === "writer") {
    await writer();
    return;
  }
  if (mode === "recovery") {
    await recovery();
    return;
  }
  throw new Error(`unknown mode ${mode}`);
}

void main();
