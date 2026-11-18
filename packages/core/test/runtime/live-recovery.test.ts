import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const CHILD = resolve(
  import.meta.dirname,
  "../fixtures/live-recovery-child.ts",
);

interface Scenario {
  readonly skill: "base" | "derived" | "loop" | "three";
  readonly crashAt?: string;
  readonly supportsStatusQuery?: boolean;
  readonly resultStatus?: "completed" | "unknown" | "failed";
  readonly revokeOnRecovery?: boolean;
  readonly environmentRevisionOnRecovery?: string;
  readonly environmentErrorOnRecovery?: boolean;
  readonly newSessionOnRecovery?: boolean;
  readonly cancelAfterDispatch?: boolean;
  readonly effects?: Array<{ effectKey: string; amount: number }>;
  readonly consumedEffects?: Array<{ effectKey: string; amount: number }>;
  readonly crashAfterSettleBeforeMaterial?: boolean;
  readonly corruptEffectBeforeRecovery?: boolean;
  readonly lookupPlan?: Record<
    string,
    Array<
      { status: "unknown" } | {
        status: "known";
        effectsKnown: boolean;
        wrongOperationId?: boolean;
      }
    >
  >;
  readonly recoveryStarts?: number;
  readonly repeatRecoveryAfterTerminal?: boolean;
  readonly recoveryCrashAt?: string;
  readonly recoveryCrashRun?: number;
  readonly crashRecoveryAfterSettle?: boolean;
}

interface ChildResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface EffectEvidence {
  readonly operationId: string;
  readonly reserved: Array<{ effectKey: string; amount: number }>;
  readonly consumed: Array<{ effectKey: string; amount: number }>;
  readonly outcome: string | null;
  readonly reserveCalls: number;
  readonly settleCalls: number;
  readonly appliedReservations: number;
  readonly appliedSettlements: number;
  readonly settled: boolean;
}

interface Evidence {
  readonly pid?: number;
  readonly runIndex?: number;
  readonly executionId: string | null;
  readonly materialRef: string | null;
  readonly l4Outcome: Record<string, unknown> | null;
  readonly recoverySteps: Array<{
    readonly start: number;
    readonly outcome: Record<string, unknown>;
    readonly material: {
      readonly status: string;
      readonly calls: string[];
      readonly callPaths: Array<{ callId: string; path: string }>;
      readonly programCallCount: number;
      readonly ledgerOperations: number;
      readonly pendingOperationId: string | null;
      readonly observedEffects: Array<{ effectKey: string; amount: number }>;
      readonly untriedPaths?: string[];
    } | null;
  }>;
  readonly restoreError: string | null;
  readonly material: {
    readonly status: string;
    readonly completeness: string;
    readonly errorCode?: string | null;
    readonly output?: unknown;
    readonly observedEffects?: Array<{ effectKey: string; amount: number }>;
    readonly pendingOperationId?: string | null;
    readonly untriedPaths?: string[];
    readonly budgetConsumed?: {
      readonly loopIterations: number;
      readonly calls: number;
      readonly effects?: Record<
        string,
        { readonly reserved: number; readonly consumed: number }
      >;
    };
    readonly budget?: {
      readonly loopIterations: number;
      readonly calls: number;
      readonly effects: Record<
        string,
        { readonly reserved: number; readonly consumed: number }
      >;
    };
    readonly calls: Array<{ operationId?: string | null; callId: string }>;
  } | null;
  readonly materialByRef: {
    readonly executionId: string | null;
    readonly status: string;
    readonly phase: string;
  } | null;
  readonly pendingMaterials: Array<{
    readonly executionId: string | null;
    readonly status: string;
  }>;
  readonly journal: {
    readonly phase: string;
    readonly knowledge: string;
    readonly lastKnownStatus: string | null;
    readonly cancelIntent: string | null;
    readonly notificationStages: string[];
  } | null;
  readonly observedNotices: number | null;
  readonly syntheticToolResults: Array<{
    readonly toolCallId: string | null;
    readonly toolResultStatus: string | null;
  }>;
  readonly journalRecordCount: number;
  readonly corruptEffectRaw: string | null;
  readonly ledger: Array<{
    readonly operationId: string;
    readonly invocations: number;
    readonly executions: number;
    readonly executed: boolean;
    readonly hasResult: boolean;
  }>;
  readonly ledgerBeforeRecovery: Array<{
    readonly operationId: string;
    readonly invocations: number;
    readonly executions: number;
    readonly executed: boolean;
    readonly hasResult: boolean;
  }>;
  readonly effects: EffectEvidence[];
  readonly effectsBeforeRecovery: EffectEvidence[];
  readonly status: { readonly status?: string; readonly executionStatus?: string } | null;
  readonly result: { readonly status?: string; readonly content?: string } | null;
  readonly crossSession: {
    readonly status?: string | null;
    readonly statusError?: string | null;
    readonly result?: string | null;
    readonly resultError?: string | null;
  } | null;
}

function spawnChild(
  mode: "writer" | "recovery",
  dir: string,
  scenario: Scenario,
  runIndex = 0,
): Promise<ChildResult> {
  const encoded = Buffer.from(JSON.stringify(scenario), "utf8").toString(
    "base64",
  );
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      [CHILD, mode, dir, encoded, String(runIndex)],
      {
        cwd: resolve(import.meta.dirname, "../../../.."),
        env: process.env,
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error(`child ${mode} timed out\n${stderr}`));
    }, 60_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

function parseEvidence(stdout: string): Evidence {
  const lines = stdout.trim().split("\n").filter((line) => line.length > 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]!) as Evidence;
    } catch {
      // Not the evidence line; keep looking.
    }
  }
  throw new Error(`no JSON evidence in stdout:\n${stdout}`);
}

async function readState(dir: string): Promise<{
  sessionId?: string;
  executionId?: string;
  materialRef?: string;
  operationIds?: string[];
  pendingOperationId?: string;
}> {
  return JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as {
    sessionId?: string;
    executionId?: string;
    materialRef?: string;
    operationIds?: string[];
    pendingOperationId?: string;
  };
}

interface ScenarioFixture {
  readonly scenario: Scenario;
  readonly state: {
    readonly sessionId?: string;
    readonly executionId?: string;
    readonly materialRef?: string;
    readonly operationIds?: string[];
    readonly pendingOperationId?: string;
  };
  readonly evidence: Evidence;
}

async function runScenario(scenario: Scenario): Promise<ScenarioFixture> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-recovery-"));
  const evidenceKey = JSON.stringify(scenario)
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .slice(0, 120);
  const evidenceDir = join(
    tmpdir(),
    "ludens-l6-6-e-evidence",
    evidenceKey,
  );
  await mkdir(evidenceDir, { recursive: true });
  try {
    const writer = await spawnChild("writer", dir, scenario);
    assert.equal(
      writer.code,
      scenario.crashAt === undefined ? 0 : 70,
      writer.stderr,
    );
    if (scenario.crashAt !== undefined) {
      assert.match(writer.stdout, /"crashed":true/);
      assert.match(writer.stdout, new RegExp(`"stage":"${scenario.crashAt}"`));
    }
    const state = await readState(dir);
    const recovery = await spawnChild("recovery", dir, scenario);
    assert.equal(recovery.code, 0, recovery.stderr);
    const evidence = parseEvidence(recovery.stdout);
    // Keep cross-process evidence outside the scenario directory so a failed
    // run remains auditable after temp cleanup.
    await writeFile(
      join(evidenceDir, "writer.json"),
      `${JSON.stringify({ ...writer, scenario }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(evidenceDir, "recovery.json"),
      `${JSON.stringify({ ...recovery, scenario }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(evidenceDir, "state.json"),
      `${JSON.stringify({ ...state, scenario }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(evidenceDir, "evidence.json"),
      `${JSON.stringify(evidence, null, 2)}\n`,
      "utf8",
    );
    if (state.executionId !== undefined) {
      assert.equal(
        evidence.executionId,
        state.executionId,
        "recovery must keep the original executionId",
      );
      assert.equal(
        evidence.journalRecordCount,
        1,
        "recovery must not create a second P6 execution",
      );
    }
    if (state.materialRef !== undefined) {
      assert.equal(
        evidence.materialRef,
        state.materialRef,
        "recovery must keep the original materialRef",
      );
    }
    if (state.operationIds !== undefined) {
      for (const original of state.operationIds) {
        if (evidence.ledger.length > 0) {
          assert.ok(
            evidence.ledger.some(
              (entry) => entry.operationId === original,
            ),
            "recovery must keep the original operationId",
          );
        }
        if (evidence.effects.length > 0) {
          assert.ok(
            evidence.effects.some(
              (effect) => effect.operationId === original,
            ),
            "effect settlement must keep the original operationId",
          );
        }
        if (evidence.effectsBeforeRecovery.length > 0) {
          assert.ok(
            evidence.effectsBeforeRecovery.some(
              (effect) => effect.operationId === original,
            ),
            "the Adapter ledger must keep the original operationId",
          );
        }
      }
    }
    if (
      state.pendingOperationId !== undefined &&
      evidence.material?.pendingOperationId != null
    ) {
      assert.equal(
        evidence.material.pendingOperationId,
        state.pendingOperationId,
        "pending recovery must keep the original operationId",
      );
    }
    assert.ok(
      evidence.ledger.every((entry) => entry.executions <= 1),
      "no operation may execute more than once",
    );
    if (evidence.material?.status === "completed") {
      assert.ok(
        evidence.ledger.every((entry) => entry.executions === 1),
        "every completed operation executed exactly once",
      );
    }
    // P6 and L4 must not contradict each other about terminal completion.
    if (evidence.material?.status === "completed") {
      assert.equal(
        evidence.journal?.lastKnownStatus,
        "completed",
        "P6 must reflect the completed L4 result",
      );
    }
    if (evidence.journal?.lastKnownStatus === "completed") {
      assert.equal(
        evidence.material?.status,
        "completed",
        "P6 must not report completion without a completed L4 report",
      );
    }
    return { scenario, state, evidence };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("E3: Adapter result recorded but L4 not saved reconciles without replay", async () => {
  const { state, evidence } = await runScenario({
    skill: "base",
    crashAt: "after-result",
  });
  assert.equal(evidence.executionId, state.executionId);
  assert.equal(evidence.materialRef, state.materialRef);
  assert.equal(evidence.material?.status, "completed");
  assert.equal(evidence.material?.completeness, "complete");
  assert.equal(evidence.journal?.lastKnownStatus, "completed");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.ledger[0]?.hasResult, true);
  assert.equal(
    evidence.ledger[0]?.operationId,
    evidence.material?.calls[0]?.operationId,
  );
  assert.equal(evidence.status?.status, "completed");
  assert.equal(evidence.status?.executionStatus, "completed");
  assert.equal(evidence.result?.status, "completed");
  assert.equal(
    (evidence.result as { executionStatus?: string } | null)?.executionStatus,
    "completed",
  );
});

test("E3: side effect without an Adapter result stays unknown and is not replayed", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-execute",
  });
  assert.equal(evidence.material?.status, "unknown");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.executed, true);
  assert.equal(evidence.ledger[0]?.hasResult, false);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.material?.calls.length, 0);
});

test("E3: an Adapter-recorded unknown result stays unknown after lookup", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-result",
    resultStatus: "unknown",
  });
  assert.equal(evidence.material?.status, "unknown");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.hasResult, true);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.material?.pendingOperationId !== null, true);
});

test("E3: no Adapter status query keeps an unconfirmed dispatch unknown", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-result",
    supportsStatusQuery: false,
  });
  assert.equal(evidence.material?.status, "unknown");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.hasResult, true);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.material?.calls.length, 0);
});

test("E3: prepared operation is retried with the same operationId", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-prepared",
  });
  assert.equal(evidence.material?.status, "completed");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.ledger[0]?.hasResult, true);
});

test("E3: dispatching without a result is queried, not replayed", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-dispatching",
  });
  assert.equal(evidence.material?.status, "unknown");
  // The crash happened before the Adapter received the request, so the
  // ledger is empty and nothing may be replayed. The original operationId is
  // retained in the pending checkpoint.
  assert.equal(evidence.ledger.length, 0);
  assert.equal(evidence.material?.calls.length, 0);
  assert.match(evidence.material?.pendingOperationId ?? "", /^op_/);
});

test("E3: L4 running checkpoint resumes the original operation once", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-running-phase",
  });
  assert.equal(evidence.material?.status, "completed");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
});

test("E3: L4 terminal result advances the original P6 execution", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-l4-terminal",
  });
  assert.equal(evidence.material?.status, "completed");
  assert.equal(evidence.journal?.lastKnownStatus, "completed");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
});

test("E3: P6 terminal record is recovered without a new execution", async () => {
  const { state, evidence } = await runScenario({
    skill: "base",
    crashAt: "after-p6-terminal",
  });
  assert.equal(evidence.journal?.lastKnownStatus, "completed");
  assert.equal(evidence.status?.executionStatus, "completed");
  assert.equal(evidence.executionId, state.executionId);
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  // The terminal Notice is recovered (observed or already settled) and the
  // L7 status/result read uses the same execution afterwards (#11/#12).
  assert.ok(
    (evidence.observedNotices ?? 0) >= 1 ||
      (evidence.journal?.notificationStages.length ?? 0) >= 1,
    "the P6 terminal Notice must be recovered",
  );
});

test("E3: orphan material never creates a P6 execution or side effect", async () => {
  const { state, evidence } = await runScenario({
    skill: "base",
    crashAt: "after-material-create",
  });
  assert.equal(state.executionId, undefined);
  assert.equal(evidence.executionId, null);
  assert.equal(evidence.material, null);
  assert.equal(evidence.journal, null);
  assert.equal(evidence.ledger.length, 0);
  assert.equal(evidence.pendingMaterials.length, 1);
  assert.equal(evidence.pendingMaterials[0]?.executionId, null);
  assert.equal(evidence.pendingMaterials[0]?.status, "queued");
});

test("E3: P6 prepared record stays queued and is not dispatched by recovery", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-journal-reserve",
  });
  assert.equal(evidence.journal?.phase, "prepared");
  assert.equal(
    (evidence.l4Outcome as { kind?: string } | null)?.kind,
    "skipped",
  );
  assert.equal(evidence.ledger.length, 0);
  assert.equal(evidence.materialByRef?.executionId, null);
  assert.equal(evidence.materialByRef?.status, "queued");
});

test("E3: Derived Skill resumes remaining IR after the first call is saved", async () => {
  const { evidence } = await runScenario({
    skill: "derived",
    crashAt: "after-first-call",
  });
  assert.equal(evidence.material?.status, "completed");
  assert.equal(evidence.material?.calls.length, 2);
  assert.deepEqual(
    evidence.material?.calls.map((call) => call.callId),
    ["first", "second"],
  );
  assert.equal(evidence.ledger.length, 2);
  assert.deepEqual(
    evidence.ledger.map((entry) => entry.invocations),
    [1, 1],
  );
  assert.deepEqual(evidence.material?.output, {
    first: "oak",
    second: "birch",
  });
});

test("E3: a loop iteration crash resumes without replaying the dispatched call", async () => {
  const { evidence } = await runScenario({
    skill: "loop",
    crashAt: "after-first-call",
  });
  assert.equal(evidence.material?.status, "completed");
  assert.equal(evidence.material?.calls.length, 2);
  assert.deepEqual(evidence.material?.output, { result: "looped" });
  assert.equal(evidence.ledger.length, 2);
  assert.deepEqual(
    evidence.ledger.map((entry) => entry.invocations),
    [1, 1],
  );
  // L4-CG-07 accepted limitation: the unfinished first iteration is charged
  // a second time (2 executed iterations + 1 re-count), while the dispatched
  // side effect is never replayed.
  assert.equal(evidence.material?.budgetConsumed?.loopIterations, 3);
  assert.equal(evidence.material?.budgetConsumed?.calls, 2);
});

test("E3: a cancellation racing dispatch stays requested and unknown", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-cancel-request",
    cancelAfterDispatch: true,
  });
  assert.equal(evidence.journal?.cancelIntent, "requested");
  assert.equal(evidence.journal?.knowledge, "unknown");
  assert.equal(evidence.material?.status, "unknown");
  assert.equal(evidence.material?.calls.length, 0);
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.ledger[0]?.hasResult, false);
  // P1 closes the dangling Tool Call with a synthetic unknown Tool Result,
  // so restore succeeds without fabricating a completed or failed outcome.
  assert.equal(evidence.restoreError, null);
  assert.equal(evidence.status?.status, "completed");
  assert.equal(evidence.status?.executionStatus, "unknown");
  assert.equal(evidence.result?.status, "completed");
  assert.ok(
    evidence.syntheticToolResults.some(
      (entry) =>
        entry.toolCallId === "call_recovery_cancel" &&
        entry.toolResultStatus === "unknown",
    ),
    "P1 must close the dangling call with an unknown synthetic result",
  );
});

test("E3: a changed environment refuses to settle the old operation", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-result",
    environmentRevisionOnRecovery: "env-live-r2",
  });
  assert.equal(
    (evidence.l4Outcome as { code?: string } | null)?.code,
    "stale_environment",
  );
  assert.equal(evidence.material?.status, "running");
  assert.equal(evidence.material?.calls.length, 0);
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
});

test("E3: a disconnected Adapter keeps the dispatch unknown", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-result",
    environmentErrorOnRecovery: true,
  });
  assert.equal(
    (evidence.l4Outcome as { code?: string } | null)?.code,
    "adapter_unavailable",
  );
  assert.equal(evidence.material?.status, "running");
  assert.equal(evidence.material?.calls.length, 0);
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
});

test("E3: a rebuilt Session cannot inherit the original execution", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-result",
    newSessionOnRecovery: true,
  });
  assert.equal(evidence.restoreError, null);
  assert.equal(evidence.material?.status, "completed");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.status?.status, "completed");
  assert.equal(evidence.crossSession?.status, "failed");
  assert.equal(evidence.crossSession?.statusError, "permission_denied");
  assert.equal(evidence.crossSession?.result, "failed");
  assert.equal(evidence.crossSession?.resultError, "result_unavailable");
});

test("E3: a revoked grant blocks remaining Derived child calls", async () => {
  const { evidence } = await runScenario({
    skill: "derived",
    crashAt: "after-first-call",
    revokeOnRecovery: true,
  });
  assert.equal(
    (evidence.l4Outcome as { code?: string } | null)?.code,
    "permission_denied",
  );
  assert.equal(evidence.material?.status, "running");
  assert.equal(evidence.material?.calls.length, 1);
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  // The revoked call is the last step, so no untried sibling remains.
  assert.deepEqual(evidence.material?.untriedPaths, []);
});

const EFFECT = [{ effectKey: "block_break", amount: 1 }];

test("FX-01: crash before reservation leaves no effect or invoke state", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-running-phase",
    effects: EFFECT,
    consumedEffects: EFFECT,
  });
  assert.equal(evidence.ledgerBeforeRecovery.length, 0);
  assert.equal(evidence.effectsBeforeRecovery.length, 0);
  assert.equal(evidence.material?.status, "completed");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.effects.length, 1);
  assert.equal(evidence.effects[0]?.reserveCalls, 1);
  assert.equal(evidence.effects[0]?.settleCalls, 1);
  assert.equal(evidence.effects[0]?.appliedReservations, 1);
  assert.equal(evidence.effects[0]?.appliedSettlements, 1);
  assert.deepEqual(evidence.effects[0]?.consumed, EFFECT);
  assert.deepEqual(evidence.material?.observedEffects, EFFECT);
  assert.deepEqual(
    evidence.material?.budget?.effects?.block_break,
    { reserved: 0, consumed: 1 },
  );
});

test("FX-02: a reserved but unprepared operation reuses the reservation", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-effect-reserve",
    effects: EFFECT,
    consumedEffects: EFFECT,
  });
  assert.equal(evidence.effectsBeforeRecovery.length, 1);
  assert.equal(evidence.effectsBeforeRecovery[0]?.reserveCalls, 1);
  assert.equal(evidence.effectsBeforeRecovery[0]?.settleCalls, 0);
  assert.equal(evidence.ledgerBeforeRecovery.length, 0);
  assert.equal(evidence.material?.status, "completed");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.effects[0]?.reserveCalls, 2);
  assert.equal(evidence.effects[0]?.settleCalls, 1);
  assert.equal(evidence.effects[0]?.appliedReservations, 1);
  assert.equal(evidence.effects[0]?.appliedSettlements, 1);
  assert.equal(evidence.effects[0]?.settled, true);
  assert.deepEqual(evidence.material?.observedEffects, EFFECT);
  assert.deepEqual(
    evidence.material?.budget?.effects?.block_break,
    { reserved: 0, consumed: 1 },
  );
});

test("FX-03: a prepared retry reuses the operationId and reservation", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-prepared",
    effects: EFFECT,
    consumedEffects: EFFECT,
  });
  assert.equal(evidence.effectsBeforeRecovery[0]?.reserveCalls, 1);
  assert.equal(evidence.material?.status, "completed");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.effects[0]?.reserveCalls, 2);
  assert.equal(evidence.effects[0]?.settleCalls, 1);
  assert.equal(evidence.effects[0]?.appliedReservations, 1);
  assert.equal(evidence.effects[0]?.appliedSettlements, 1);
  assert.deepEqual(evidence.material?.observedEffects, EFFECT);
  assert.deepEqual(
    evidence.material?.budget?.effects?.block_break,
    { reserved: 0, consumed: 1 },
  );
});

test("FX-04: an unconfirmed dispatch is never settled", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-result",
    resultStatus: "unknown",
    effects: EFFECT,
    consumedEffects: EFFECT,
  });
  assert.equal(evidence.material?.status, "unknown");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.ledger[0]?.executions, 1);
  assert.equal(evidence.effects[0]?.reserveCalls, 1);
  assert.equal(evidence.effects[0]?.settleCalls, 0);
  assert.equal(evidence.effects[0]?.appliedReservations, 1);
  assert.equal(evidence.effects[0]?.appliedSettlements, 0);
  assert.equal(evidence.effects[0]?.settled, false);
  assert.deepEqual(evidence.effects[0]?.consumed, []);
  assert.deepEqual(
    evidence.material?.budget?.effects?.block_break,
    { reserved: 1, consumed: 0 },
  );
});

test("FX-05: a confirmed result settles exactly once", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-result",
    effects: EFFECT,
    consumedEffects: EFFECT,
  });
  assert.equal(evidence.material?.status, "completed");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.effects[0]?.settleCalls, 1);
  assert.equal(evidence.effects[0]?.appliedReservations, 1);
  assert.equal(evidence.effects[0]?.appliedSettlements, 1);
  assert.equal(evidence.effects[0]?.settled, true);
  assert.deepEqual(evidence.effects[0]?.consumed, EFFECT);
  assert.deepEqual(evidence.material?.observedEffects, EFFECT);
  assert.deepEqual(
    evidence.material?.budget?.effects?.block_break,
    { reserved: 0, consumed: 1 },
  );
});

test("FX-06/07: settlement after a material-write crash is idempotent", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-adapter-settle-before-material",
    crashAfterSettleBeforeMaterial: true,
    effects: EFFECT,
    consumedEffects: EFFECT,
  });
  assert.equal(evidence.effectsBeforeRecovery[0]?.settleCalls, 1);
  assert.equal(evidence.effectsBeforeRecovery[0]?.settled, true);
  assert.equal(evidence.material?.status, "completed");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.effects[0]?.settleCalls, 2);
  assert.equal(evidence.effects[0]?.appliedReservations, 1);
  assert.equal(evidence.effects[0]?.appliedSettlements, 1);
  assert.equal(evidence.effects[0]?.settled, true);
  assert.deepEqual(evidence.effects[0]?.consumed, EFFECT);
  assert.deepEqual(evidence.material?.observedEffects, EFFECT);
  assert.deepEqual(
    evidence.material?.budget?.effects?.block_break,
    { reserved: 0, consumed: 1 },
  );
});

test("FX-09: unknown effects stay unconsumed and unsettled", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-execute",
    effects: EFFECT,
    consumedEffects: EFFECT,
  });
  assert.equal(evidence.material?.status, "unknown");
  assert.equal(evidence.material?.pendingOperationId?.startsWith("op_"), true);
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.executions, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.effects[0]?.settleCalls, 0);
  assert.equal(evidence.effects[0]?.appliedReservations, 1);
  assert.equal(evidence.effects[0]?.appliedSettlements, 0);
  assert.equal(evidence.effects[0]?.settled, false);
  assert.deepEqual(evidence.effects[0]?.consumed, []);
  assert.deepEqual(
    evidence.material?.budget?.effects?.block_break,
    { reserved: 1, consumed: 0 },
  );
});

test("FX-10: a corrupt effect record fails closed without invoking", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-effect-reserve",
    effects: EFFECT,
    consumedEffects: EFFECT,
    corruptEffectBeforeRecovery: true,
  });
  assert.equal(evidence.material?.status, "failed");
  assert.equal(evidence.material?.errorCode, "adapter_unavailable");
  assert.equal(evidence.ledger.length, 0);
  assert.equal(evidence.effects.length, 0);
  assert.match(evidence.corruptEffectRaw ?? "", /^\{corrupt$/);
});

const THREE_UNKNOWN_THEN_KNOWN = {
  "2": [
    { status: "unknown" as const },
    { status: "known" as const, effectsKnown: true },
  ],
};

test("DN-01..04: nested unknown then confirmed resumes remaining IR", async () => {
  const { state, evidence } = await runScenario({
    skill: "three",
    crashAt: "after-result#2",
    lookupPlan: THREE_UNKNOWN_THEN_KNOWN,
    recoveryStarts: 2,
  });
  assert.equal(evidence.recoverySteps.length, 2);
  const first = evidence.recoverySteps[0]!;
  const second = evidence.recoverySteps[1]!;
  assert.equal(first.material?.status, "unknown");
  assert.deepEqual(first.material?.calls, ["first"]);
  assert.match(first.material?.pendingOperationId ?? "", /^op_/);
  assert.equal(
    first.material?.untriedPaths?.includes("root/steps[2]"),
    true,
    "the unconfirmed nested call must leave C in untriedPaths",
  );
  assert.equal(first.material?.ledgerOperations, 2, "C was not invoked");
  assert.equal(first.material?.programCallCount, 1);
  assert.equal(second.material?.status, "completed");
  assert.deepEqual(second.material?.calls, [
    "first",
    "second",
    "third",
  ]);
  assert.deepEqual(second.material?.callPaths, [
    { callId: "first", path: "root/steps[0]" },
    { callId: "second", path: "root/steps[1]" },
    { callId: "third", path: "root/steps[2]" },
  ]);
  assert.equal(second.material?.programCallCount, 3);
  assert.equal(second.material?.ledgerOperations, 3);
  assert.equal(evidence.ledger.length, 3);
  assert.deepEqual(
    evidence.ledger.map((entry) => entry.invocations),
    [1, 1, 1],
  );
  const original = state.operationIds ?? [];
  assert.equal(original.length, 2);
  assert.ok(
    original.every((operationId) =>
      evidence.ledger.some((entry) => entry.operationId === operationId),
    ),
    "A and B keep their original operationIds",
  );
  assert.equal(evidence.status?.executionStatus, "completed");
  assert.equal(evidence.result?.status, "completed");
});

test("DN-05/06: effects-unknown confirmation cannot resume IR early", async () => {
  const { evidence } = await runScenario({
    skill: "three",
    crashAt: "after-result#2",
    lookupPlan: {
      "2": [
        { status: "unknown" },
        { status: "known", effectsKnown: false },
        { status: "known", effectsKnown: true },
      ],
    },
    recoveryStarts: 3,
  });
  assert.equal(evidence.recoverySteps.length, 3);
  assert.equal(evidence.recoverySteps[0]?.material?.status, "unknown");
  assert.deepEqual(evidence.recoverySteps[0]?.material?.calls, ["first"]);
  // The confirmed operation is folded into the original call path, but the
  // unconfirmed effect boundary keeps the Derived root unknown, so C still
  // does not run.
  assert.equal(evidence.recoverySteps[1]?.material?.status, "unknown");
  assert.deepEqual(evidence.recoverySteps[1]?.material?.calls, [
    "first",
    "second",
  ]);
  assert.match(
    evidence.recoverySteps[1]?.material?.pendingOperationId ?? "",
    /^op_/,
  );
  assert.equal(evidence.recoverySteps[2]?.material?.status, "completed");
  assert.deepEqual(evidence.recoverySteps[2]?.material?.calls, [
    "first",
    "second",
    "third",
  ]);
  assert.equal(evidence.ledger.length, 3);
});

test("DN-07/08: an unrecognized lookup result fails closed before C", async () => {
  const { evidence } = await runScenario({
    skill: "three",
    crashAt: "after-result#2",
    lookupPlan: {
      "2": [
        { status: "known", effectsKnown: true, wrongOperationId: true },
      ],
    },
    recoveryStarts: 2,
  });
  assert.equal(evidence.recoverySteps[0]?.material?.status, "unknown");
  assert.deepEqual(evidence.recoverySteps[0]?.material?.calls, ["first"]);
  assert.deepEqual(evidence.recoverySteps[1]?.material?.calls, ["first"]);
  assert.equal(evidence.ledger.length, 2);
  assert.equal(evidence.material?.status, "unknown");
});

test("DN-09: a changed environment refuses the nested reconciliation", async () => {
  const { evidence } = await runScenario({
    skill: "three",
    crashAt: "after-result#2",
    environmentRevisionOnRecovery: "env-live-r2",
    effects: EFFECT,
    consumedEffects: EFFECT,
  });
  assert.equal(
    (evidence.l4Outcome as { code?: string } | null)?.code,
    "stale_environment",
  );
  assert.deepEqual(evidence.material?.calls.map((call) => call.callId), [
    "first",
  ]);
  assert.equal(evidence.ledger.length, 2);
  const pendingId = evidence.material?.pendingOperationId;
  const pendingEffect = evidence.effects.find(
    (effect) => effect.operationId === pendingId,
  );
  assert.equal(pendingEffect?.settleCalls, 0);
  assert.equal(pendingEffect?.appliedSettlements, 0);
  assert.deepEqual(
    evidence.material?.budget?.effects?.block_break,
    { reserved: 1, consumed: 1 },
  );
});

test("DN-10: a revoked grant still reconciles B but does not run C", async () => {
  const { evidence } = await runScenario({
    skill: "three",
    crashAt: "after-result#2",
    lookupPlan: {
      "2": [{ status: "known", effectsKnown: true }],
    },
    revokeOnRecovery: true,
  });
  assert.equal(
    (evidence.l4Outcome as { code?: string } | null)?.code,
    "permission_denied",
  );
  assert.equal(evidence.ledger.length, 2);
  assert.deepEqual(
    evidence.ledger.map((entry) => entry.invocations),
    [1, 1],
  );
  assert.ok(
    (evidence.material?.calls.length ?? 0) <= 2,
    "C must not run after the grant is revoked",
  );
});

test("DN-12b: repeated starts after terminal are idempotent in one process", async () => {
  const { evidence } = await runScenario({
    skill: "base",
    crashAt: "after-result",
    effects: EFFECT,
    consumedEffects: EFFECT,
    recoveryStarts: 2,
    repeatRecoveryAfterTerminal: true,
  });
  assert.equal(evidence.recoverySteps.length, 2);
  assert.equal(evidence.recoverySteps[0]?.material?.status, "completed");
  assert.equal(evidence.recoverySteps[1]?.material?.status, "completed");
  assert.equal(evidence.ledger.length, 1);
  assert.equal(evidence.ledger[0]?.executions, 1);
  assert.equal(evidence.ledger[0]?.invocations, 1);
  assert.equal(evidence.effects[0]?.appliedReservations, 1);
  assert.equal(evidence.effects[0]?.appliedSettlements, 1);
});

interface MultiRecoveryResult {
  readonly state: {
    readonly sessionId?: string;
    readonly executionId?: string;
    readonly materialRef?: string;
    readonly operationIds?: string[];
  };
  readonly first: ChildResult;
  readonly firstEvidence: Evidence | null;
  readonly second: Evidence;
}

async function runAcrossRecoveries(
  scenario: Scenario,
): Promise<MultiRecoveryResult> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-recovery-multi-"));
  try {
    const writer = await spawnChild("writer", dir, scenario);
    assert.equal(
      writer.code,
      scenario.crashAt === undefined ? 0 : 70,
      writer.stderr,
    );
    const state = await readState(dir);
    const first = await spawnChild("recovery", dir, scenario, 1);
    assert.equal(
      first.code,
      scenario.recoveryCrashAt === undefined ? 0 : 70,
      first.stderr,
    );
    const firstEvidence =
      first.code === 0 ? parseEvidence(first.stdout) : null;
    const secondRun = await spawnChild("recovery", dir, scenario, 2);
    assert.equal(secondRun.code, 0, secondRun.stderr);
    const second = parseEvidence(secondRun.stdout);
    const evidenceDir = join(
      tmpdir(),
      "ludens-l6-6-e-evidence",
      `multi-${JSON.stringify(scenario)
        .replace(/[^a-zA-Z0-9_-]+/g, "_")
        .slice(0, 120)}`,
    );
    await mkdir(evidenceDir, { recursive: true });
    await writeFile(
      join(evidenceDir, "writer.json"),
      `${JSON.stringify({ ...writer, scenario }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(evidenceDir, "recovery-1.json"),
      `${JSON.stringify({ ...first, scenario }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(evidenceDir, "recovery-2.json"),
      `${JSON.stringify({ ...secondRun, scenario, evidence: second }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      join(evidenceDir, "state.json"),
      `${JSON.stringify({ ...state, scenario }, null, 2)}\n`,
      "utf8",
    );
    return { state, first, firstEvidence, second };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("DN-11: nested confirmed then material-write crash is recovered by a second process", async () => {
  const scenario: Scenario = {
    skill: "three",
    crashAt: "after-result#2",
    lookupPlan: {
      "2": [{ status: "known", effectsKnown: true }],
    },
    recoveryCrashAt: "after-adapter-settle-before-material",
    recoveryCrashRun: 1,
    crashRecoveryAfterSettle: true,
    effects: EFFECT,
    consumedEffects: EFFECT,
  };
  const { state, first, second } = await runAcrossRecoveries(scenario);
  assert.match(first.stdout, /after-adapter-settle-before-material/);
  assert.notEqual(parseEvidence(first.stdout).pid, second.pid);
  assert.equal(second.executionId, state.executionId);
  assert.equal(second.materialRef, state.materialRef);
  assert.equal(second.journalRecordCount, 1);
  assert.equal(second.material?.status, "completed");
  assert.deepEqual(
    second.material?.calls.map((call) => call.callId),
    ["first", "second", "third"],
  );
  assert.equal(second.ledger.length, 3);
  assert.ok(second.ledger.every((entry) => entry.executions === 1));
  const bOperationId = state.operationIds?.[1];
  assert.equal(typeof bOperationId, "string");
  const bEffect = second.effects.find(
    (effect) => effect.operationId === bOperationId,
  );
  assert.equal(bEffect?.settleCalls, 2);
  assert.equal(bEffect?.appliedSettlements, 1);
  assert.equal(bEffect?.settled, true);
});

test("DN-12: a second recovery OS process does not replay a completed execution", async () => {
  const scenario: Scenario = {
    skill: "base",
    crashAt: "after-result",
    effects: EFFECT,
    consumedEffects: EFFECT,
  };
  const { state, firstEvidence, second } =
    await runAcrossRecoveries(scenario);
  assert.equal(firstEvidence?.executionId, state.executionId);
  assert.equal(firstEvidence?.material?.status, "completed");
  assert.notEqual(firstEvidence?.pid, second.pid);
  assert.equal(second.executionId, state.executionId);
  assert.equal(second.materialRef, state.materialRef);
  assert.equal(second.journalRecordCount, 1);
  assert.equal(second.material?.status, "completed");
  assert.equal(second.ledger.length, 1);
  assert.equal(second.ledger[0]?.executions, 1);
  assert.equal(second.ledger[0]?.invocations, 1);
  assert.equal(second.effects[0]?.appliedSettlements, 1);
});
