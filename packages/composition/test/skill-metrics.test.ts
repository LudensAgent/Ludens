import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, open, readFile, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type { FixedExecutionDescription } from "@ludensagent/capabilities/resolution/fixed-description";
import type { ModelResponse } from "@ludensagent/core/protocol";
import type { ModelProvider } from "@ludensagent/core/providers";
import type { RegisteredTool, ToolCallContext, ToolHandlerResult } from "@ludensagent/core/tools";
import type {
  CallOutput,
  ExecutionCallReport,
  ExecutionMaterial,
  SkillExecutionStatus,
} from "@ludensagent/execution";

import {
  createAdapterCatalog,
  createPackageLifecycle,
  createPackageStateStore,
} from "@ludensagent/composition/packages";
import {
  createContinuationQueue,
  createQueueNextTool,
} from "@ludensagent/composition/continuation";
import {
  CompositionStoreError,
  createProfileStore,
  createSessionSpecStore,
  validateSessionSpec,
} from "@ludensagent/composition/profiles";
import { createSessionService } from "@ludensagent/composition/session-service";
import { createSessionStateStore } from "@ludensagent/composition/session-state";
import {
  aggregateSkillMetrics,
  extractMaterialSkillRecords,
  createSkillMetricsRecorder,
  type SkillMetricRecord,
} from "@ludensagent/composition/skill-metrics";
import { createDeploymentStores } from "@ludensagent/composition/stores";
import type { GridworldHost } from "@ludensagent/gridworld-adapter";
import { REFERENCE } from "./packages-fixtures.ts";

const NOW = 1_700_000_000_000;

function skillRef(
  namespace: string,
  skillId: string,
  version = "1.0.0",
  contentHash = `hash_${skillId}`
): SkillRef {
  return { namespace, skillId, version, contentHash };
}

function fakeMaterial(options: {
  readonly materialRef?: string;
  readonly executionId?: string | null;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly turnId?: string;
  readonly toolCallId?: string;
  readonly root: SkillRef;
  readonly rootKind?: "base" | "derived";
  readonly sequenceTarget?: SkillRef;
  readonly status: SkillExecutionStatus;
  readonly phase?: ExecutionMaterial["program"]["phase"];
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly error?: { readonly code: string; readonly message: string };
  readonly calls?: readonly ExecutionCallReport[];
  readonly programCalls?: Readonly<Record<string, CallOutput>>;
}): ExecutionMaterial {
  const rootKind = options.rootKind ?? "base";
  const seqTarget = options.sequenceTarget ?? skillRef("gridworld", "move.step");
  const rootNode =
    rootKind === "base"
      ? {
          kind: "base" as const,
          ref: options.root,
          inputContract: { id: "c", version: "1.0.0" },
          outputContract: { id: "c", version: "1.0.0" },
          base: {
            registrationId: "reg-1",
            providerRegistrationRevision: "rev-1",
            implementation: {
              bindingKey: "bk",
              implementationId: "impl",
              implementationVersion: "1.0.0",
            },
          },
        }
      : {
          kind: "derived" as const,
          ref: options.root,
          inputContract: { id: "c", version: "1.0.0" },
          outputContract: { id: "c", version: "1.0.0" },
          derived: {
            ir: {
              format: "ludens.skill-ir" as const,
              schemaVersion: 1 as const,
              root: {
                type: "sequence" as const,
                steps: [
                  {
                    type: "call" as const,
                    callId: "s1",
                    target: seqTarget,
                    inputs: {},
                  },
                ],
              },
              outputs: {},
            },
          },
        };

  const description = {
    format: "ludens.fixed-execution",
    schemaVersion: 1,
    fingerprint: "fp",
    closureFingerprint: "cfp",
    root: options.root,
    inputs: {},
    nodes: [rootNode],
    order: [options.root],
    environment: {
      gameVersion: { scheme: "exact", value: "1.0" },
      environmentRevision: "e1",
    },
    authorization: {
      grantRef: "session:s1",
      allowedNamespaces: ["gridworld"],
    },
    budget: {
      budgetRef: "b1",
      request: { maxClosureNodes: 8, maxDepth: 4, maxCalls: 8, maxLoopIterations: 4 },
      granted: { maxClosureNodes: 8, maxDepth: 4, maxCalls: 8, maxLoopIterations: 4 },
    },
    validator: { validatorId: "v", validatorVersion: "1" },
  } as unknown as FixedExecutionDescription;

  const materialRef = options.materialRef ?? "mat_1";
  const startedAt = options.startedAt ?? NOW;
  return {
    format: "ludens.execution-material",
    schemaVersion: 1,
    materialRef,
    executionId: options.executionId === undefined ? "exec_1" : options.executionId,
    sessionId: options.sessionId ?? "ses_1",
    origin: {
      sessionId: options.sessionId ?? "ses_1",
      turnId: options.turnId ?? "turn_1",
      runId: options.runId ?? "run_1",
      toolCallId: options.toolCallId ?? "call_1",
    },
    description,
    descriptionFingerprint: "fp",
    binding: { portId: "p1", scopeId: "w1" },
    environment: {
      adapterId: "gridworld",
      gameVersion: { scheme: "exact", value: "1.0" },
      environmentRevision: "e1",
    },
    interpreterVersion: "l4-ir-schema-1",
    expectedEffects: [],
    program: {
      phase: options.phase ?? "completed",
      programCounter: [],
      calls: options.programCalls ?? {},
      cancellationRequested: false,
    },
    budget: { calls: 1, loopIterations: 0, maxDepthObserved: 0, effects: {} },
    report: {
      executionId: options.executionId ?? "exec_1",
      materialRef,
      root: options.root,
      descriptionFingerprint: "fp",
      interpreterVersion: "l4-ir-schema-1",
      startedAt,
      ...(options.endedAt === undefined ? {} : { endedAt: options.endedAt }),
      status: options.status,
      ...(options.error === undefined ? {} : { error: options.error }),
      calls: options.calls ?? [],
      observedEffects: [],
      expectedEffects: [],
      domainValidations: [],
      budgetRequested: {
        closureNodes: 8,
        maxDepth: 4,
        maxCalls: 8,
        maxLoopIterations: 4,
        runtimeEnforcementRequired: false,
      },
      budgetGranted: { budgetRef: "b1", maxClosureNodes: 8, maxDepth: 4, maxCalls: 8, maxLoopIterations: 4 },
      budgetConsumed: { calls: 1, loopIterations: 0, maxDepthObserved: 0, effects: {} },
      validator: { validatorId: "v", validatorVersion: "1" },
      effectEnforcement: "none",
      completeness: "complete",
      evidenceRefs: [],
      untriedPaths: [],
      environment: {
        adapterId: "gridworld",
        gameVersion: { scheme: "exact", value: "1.0" },
        environmentRevision: "e1",
      },
      binding: { portId: "p1", scopeId: "w1" },
    },
    version: 1,
    createdAt: startedAt,
    updatedAt: options.endedAt ?? startedAt,
  };
}

function fakeTool(
  name: string,
  handler: (args: Record<string, unknown>, context: ToolCallContext) => Promise<ToolHandlerResult>
): RegisteredTool {
  return {
    name,
    description: name,
    parameters: { type: "object" },
    category: "capability",
    executionMode: "immediate",
    sideEffect: "session",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    handler,
  };
}

const CALL_CONTEXT: ToolCallContext = {
  sessionId: "ses_1" as ToolCallContext["sessionId"],
  turnId: "turn_1" as ToolCallContext["turnId"],
  runId: "run_1" as ToolCallContext["runId"],
  toolCallId: "tc_1" as ToolCallContext["toolCallId"],
  signal: new AbortController().signal,
};

describe("SessionDebugConfig skillMetrics validation", () => {
  it("accepts boolean debug.skillMetrics alongside debug.llmTrace and rejects invalid values", () => {
    const base = {
      sessionKey: "s1",
      profileId: "alpha",
      profileRevision: 1,
      packageId: "pkg",
      connection: {},
      worldKey: "w1",
      limits: {},
      grants: { allowedNamespaces: ["ns"] },
      driver: {},
    };
    const cases: readonly {
      readonly label: string;
      readonly debug: unknown;
      readonly expected?: { readonly llmTrace?: boolean; readonly skillMetrics?: boolean };
      readonly invalid?: boolean;
    }[] = [
      { label: "skillMetrics true only", debug: { skillMetrics: true }, expected: { skillMetrics: true } },
      { label: "both true and false", debug: { llmTrace: false, skillMetrics: true }, expected: { llmTrace: false, skillMetrics: true } },
      { label: "empty debug object", debug: {}, expected: {} },
      { label: "non-boolean skillMetrics", debug: { skillMetrics: "yes" }, invalid: true },
      { label: "unknown debug key", debug: { skillMetrics: true, extra: true }, invalid: true },
    ];

    for (const tc of cases) {
      if (tc.invalid === true) {
        assert.throws(
          () => validateSessionSpec({ ...base, debug: tc.debug }),
          CompositionStoreError,
          tc.label
        );
      } else {
        const spec = validateSessionSpec({ ...base, debug: tc.debug });
        assert.deepEqual(spec.debug, tc.expected, tc.label);
      }
    }
  });
});

describe("aggregateSkillMetrics pure math and grouping", () => {
  it("attributes JS material without calls to its derived root", () => {
    for (const namespace of ["fixture", "ludens.sequence"]) {
      const material = fakeMaterial({ root: skillRef(namespace, "count"), rootKind: "derived", status: "completed" });
      const nodes = material.description.nodes.map((node) => node.kind === "base" ? node : {
        ...node,
        derived: {
          kind: "js" as const, artifactId: "count", artifactVersion: "1", jsSchemaVersion: 1 as const,
          js: { format: "ludens.skill-js" as const, schemaVersion: 1 as const, dependencies: {}, code: "return {};" },
          outputSchema: { type: "object" as const, fields: {} }, dependencyInputSchemas: {},
          maxDepth: 1, callSites: 0, maxCalls: 1, maxDurationMs: 1000,
        },
      });
      const records = extractMaterialSkillRecords({ ...material, description: { ...material.description, nodes } });
      assert.deepEqual(records.map(({ namespace, skillId, kind }) => [namespace, skillId, kind]),
        [[namespace, "count", "derived"]], namespace);
    }
  });

  it("computes counts, failureRate, per-Run breakdown, topErrors, and scope/run filtering", () => {
    const records: readonly SkillMetricRecord[] = [
      {
        id: "r1",
        atMs: 1_000,
        coreSessionId: "ses_old",
        runId: "run_old",
        namespace: "gw",
        skillId: "move.goto",
        version: "1.0.0",
        kind: "base",
        source: "execute",
        status: "completed",
        durationMs: 50,
      },
      {
        id: "r2",
        atMs: 2_000,
        coreSessionId: "ses_cur",
        runId: "run_1",
        namespace: "gw",
        skillId: "move.goto",
        version: "1.0.0",
        kind: "base",
        source: "execute",
        status: "failed",
        durationMs: 120,
        errorCode: "blocked",
        errorMessage: "path blocked by wall",
      },
      {
        id: "r3",
        atMs: 2_500,
        coreSessionId: "ses_cur",
        runId: "run_1",
        namespace: "gw",
        skillId: "craft.make",
        version: "1.0.0",
        kind: "base",
        source: "execute",
        status: "rejected",
        errorCode: "invalid_input",
        errorMessage: "missing recipe",
      },
      {
        id: "r4",
        atMs: 3_000,
        coreSessionId: "ses_cur",
        runId: "run_2",
        namespace: "gw",
        skillId: "move.goto",
        version: "1.0.0",
        kind: "base",
        source: "sequence",
        stepCallId: "step_1",
        status: "unknown",
        errorCode: "operation_unknown",
        errorMessage: "socket dropped",
      },
      {
        id: "r5",
        atMs: 3_500,
        coreSessionId: "ses_cur",
        runId: "run_2",
        namespace: "gw",
        skillId: "gather.mine",
        version: "1.0.0",
        kind: "base",
        source: "execute",
        status: "cancelled",
      },
      // Duplicate id must be deduplicated cleanly; latest reconciled status wins.
      {
        id: "r4",
        atMs: 3_200,
        coreSessionId: "ses_cur",
        runId: "run_2",
        namespace: "gw",
        skillId: "move.goto",
        version: "1.0.0",
        kind: "base",
        source: "sequence",
        stepCallId: "step_1",
        status: "unknown",
        errorCode: "operation_unknown",
        errorMessage: "socket dropped",
      },
      {
        id: "r2",
        atMs: 2_000,
        coreSessionId: "ses_cur",
        runId: "run_1",
        namespace: "gw",
        skillId: "move.goto",
        version: "1.0.0",
        kind: "base",
        source: "execute",
        status: "failed",
        errorCode: "blocked",
        errorMessage: "path blocked by wall",
      },
    ];

    const all = aggregateSkillMetrics(records, {
      scope: "all",
      coreSessionId: "ses_cur",
    });
    assert.equal(all.totalRecorded, 5);
    assert.deepEqual(all.summary, {
      total: 5,
      decided: 3,
      completed: 1,
      failed: 1,
      rejected: 1,
      unknown: 1,
      cancelled: 1,
      failureCount: 2,
      failureRate: 2 / 3,
    });
    assert.equal(all.runs.length, 3);
    assert.equal(all.runs[0]?.runId, "run_2");
    assert.equal(all.runs[0]?.failureRate, null, "only unknown+cancelled has null failureRate");
    assert.equal(all.runs[1]?.runId, "run_1");
    assert.equal(all.runs[1]?.failureRate, 1);
    assert.deepEqual(all.runs[1]?.failedSkills, ["gw.craft.make", "gw.move.goto"]);

    const moveSkill = all.skills.find((s) => s.skillId === "move.goto");
    assert.ok(moveSkill);
    assert.equal(moveSkill.total, 3);
    assert.equal(moveSkill.decided, 2);
    assert.equal(moveSkill.failureCount, 1);
    assert.equal(moveSkill.failureRate, 0.5);
    assert.deepEqual(moveSkill.topErrors, [
      { code: "blocked", count: 1 },
      { code: "operation_unknown", count: 1 },
    ]);
    assert.equal(moveSkill.lastInvokedAt, 3_200);
    assert.equal(moveSkill.lastFailedAt, 2_000);

    // Filter to current coreSessionId AND run_1
    const run1Only = aggregateSkillMetrics(records, {
      scope: "current",
      coreSessionId: "ses_cur",
      runId: "run_1",
    });
    assert.equal(run1Only.totalRecorded, 4, "totalRecorded reflects current coreSessionId");
    assert.equal(run1Only.runs.length, 2, "runs list retains both runs of current session");
    assert.equal(run1Only.summary.total, 2, "summary reflects run_1");
    assert.equal(run1Only.summary.failureCount, 2);
    assert.equal(run1Only.failures.length, 2);
    assert.equal(run1Only.failures[0]?.skillId, "craft.make");

    // Current scope with missing coreSessionId returns empty
    const noCore = aggregateSkillMetrics(records, { scope: "current" });
    assert.equal(noCore.totalRecorded, 0);
    assert.equal(noCore.summary.failureRate, null);

    // Reconciling an earlier `unknown` record to `completed` or `failed` with the same id replaces `unknown`
    const reconciled = aggregateSkillMetrics([
      {
        id: "exec_rec:call:root",
        atMs: 1_000,
        runId: "run_r",
        namespace: "gw",
        skillId: "move.goto",
        version: "1.0.0",
        kind: "base",
        source: "execute",
        status: "unknown",
        errorCode: "operation_unknown",
      },
      {
        id: "exec_rec:call:root",
        atMs: 1_800,
        runId: "run_r",
        namespace: "gw",
        skillId: "move.goto",
        version: "1.0.0",
        kind: "base",
        source: "execute",
        status: "completed",
        durationMs: 800,
      },
    ]);
    assert.equal(reconciled.totalRecorded, 1);
    assert.equal(reconciled.summary.unknown, 0);
    assert.equal(reconciled.summary.completed, 1);
    assert.equal(reconciled.summary.failureRate, 0);
    assert.equal(reconciled.failures.length, 0);
  });
});

describe("SkillMetricsRecorder material decomposition, tool wrapping, and isolation", () => {
  it("reads the replacement tail when a truncation overtakes a backward read", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-metrics-truncate-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const directory = join(dir, "sessions", "s", "skill-metrics");
    await mkdir(directory, { recursive: true });
    const path = join(directory, "invocations.jsonl");
    const line = JSON.stringify({
      id: "after", atMs: 5, namespace: "test", skillId: "move", version: "1",
      kind: "base", source: "execute", status: "failed",
    }) + "\n";
    await writeFile(path, "obsolete\n".repeat(40_000));
    const probe = await open(path);
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    const stat = prototype.stat;
    await probe.close();
    t.mock.method(prototype, "stat", async function (this: FileHandle, ...args: Parameters<typeof stat>) {
      const before = await stat.call(this, ...args);
      await writeFile(path, line);
      return before;
    }, { times: 1 });
    const reader = createSkillMetricsRecorder({ dataDir: dir, sessionKey: "s", maxReadRecords: 1 });
    assert.deepEqual((await reader.query()).failures.map((f) => f.id), ["after"]);
    await appendFile(path, line.replace("after", "newer"));
    t.mock.method(prototype, "read", () => Promise.reject(new Error("unavailable")), { times: 1 });
    assert.equal((await reader.query()).totalRecorded, 0);
    assert.deepEqual((await reader.query()).failures.map((f) => f.id), ["newer"]);
  });

  it("reads the bounded valid JSONL tail and reuses it across queries and appends", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-metric-tail-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const options = { dataDir: dir, sessionKey: "s", maxReadRecords: 3 };
    const recorder = createSkillMetricsRecorder(options);
    const directory = join(dir, "sessions", "s", "skill-metrics");
    await mkdir(directory, { recursive: true });
    const path = join(directory, "invocations.jsonl");
    const entry = (id: string, atMs: number): SkillMetricRecord => ({
      id, atMs, namespace: "test", skillId: "move", version: "1", kind: "base",
      source: "execute", status: "failed",
    });
    const oldLine = JSON.stringify({ ...entry("discarded", 0), summary: "x".repeat(2048) });
    const unicode = { ...entry("三", 3), summary: "雪".repeat(100_000) };
    const suffix = [JSON.stringify(entry("one", 1)), "  ", "not-json", JSON.stringify(entry("two", 2)),
      JSON.stringify(unicode)].join("\r\n");
    await writeFile(path, (oldLine + "\n").repeat(2048) + suffix);
    const probe = await open(path);
    const reads = t.mock.method(Object.getPrototypeOf(probe) as FileHandle, "read");
    await probe.close();
    const parses = t.mock.method(JSON, "parse");
    const first = await recorder.query();
    assert.deepEqual(first.failures.map((f) => f.id), ["三", "two", "one"]);
    assert.equal(first.failures[0]?.summary, unicode.summary);
    assert.ok(parses.mock.callCount() <= 4, "cold query parsed records before the third valid line");
    assert.ok(reads.mock.callCount() > 0 && reads.mock.callCount() < 8, "cold query must read bounded chunks");
    parses.mock.resetCalls();
    reads.mock.resetCalls();
    assert.deepEqual(await createSkillMetricsRecorder(options).query(), first);
    assert.equal(parses.mock.callCount(), 0);
    assert.equal(reads.mock.callCount(), 0);
    Reflect.set(first.failures[0]!, "id", "reader mutation");
    assert.deepEqual((await recorder.query()).failures.map((f) => f.id), ["三", "two", "one"]);
    const query = { failureLimit: 1 };
    assert.deepEqual((await recorder.query(query)).failures.map((f) => f.id), ["三"]);
    query.failureLimit = 2;
    assert.deepEqual((await recorder.query(query)).failures.map((f) => f.id), ["三", "two"]);

    // Extending a formerly valid unterminated line can invalidate it.
    await appendFile(path, 'oops\n{"id":"partial');
    assert.deepEqual((await recorder.query()).failures.map((f) => f.id), ["two", "one", "discarded"]);
    await appendFile(path, JSON.stringify(entry("partial", 4)).slice('{"id":"partial'.length) + "\n");
    assert.deepEqual((await recorder.query()).failures.map((f) => f.id), ["partial", "two", "one"]);
    parses.mock.resetCalls();
    reads.mock.resetCalls();
    recorder.record(entry("local", 5));
    await recorder.flush();
    assert.deepEqual((await createSkillMetricsRecorder(options).query()).failures.map((f) => f.id), ["local", "partial", "two"]);
    assert.ok(parses.mock.callCount() <= 1, "local append reparsed historical records");
    const bytesRead = await Promise.all(reads.mock.calls.map((call) => call.result));
    assert.ok(bytesRead.reduce((n, result) => n + result!.bytesRead, 0) < 2048, "local append reread history");

    // A longer in-place rewrite can share both the old head and the old EOF.
    const one = JSON.stringify(entry("abc", 6));
    const two = JSON.stringify(entry("def", 7));
    const three = JSON.stringify(entry("ghi", 8));
    await writeFile(path, [one, two, three, ""].join("\n"));
    assert.deepEqual((await recorder.query()).failures.map((f) => f.id), ["ghi", "def", "abc"]);
    await writeFile(path, [one, two.replace("def", "xyz"), three, "", ""].join("\n"));
    assert.deepEqual((await recorder.query()).failures.map((f) => f.id), ["ghi", "xyz", "abc"]);
    await writeFile(path, two);
    assert.deepEqual((await recorder.query()).failures.map((f) => f.id), ["def"]);
    await writeFile(path, two.replace("def", "new"));
    assert.deepEqual((await recorder.query()).failures.map((f) => f.id), ["new"]);
    await writeFile(path + ".replacement", three);
    await rename(path + ".replacement", path);
    assert.deepEqual((await recorder.query()).failures.map((f) => f.id), ["ghi"]);
    await rm(path);
    assert.equal((await recorder.query()).totalRecorded, 0);
    await writeFile(path, [one, two, ""].join("\n"));
    await recorder.query();
    parses.mock.resetCalls();
    await appendFile(path, three + "\n");
    assert.deepEqual((await recorder.query()).failures.map((f) => f.id), ["ghi", "def", "abc"]);
    assert.equal(parses.mock.callCount(), 1, "foreign append reparsed previously validated records");
    const fresh = [10, 11, 12, 13].map((n) => JSON.stringify(entry(String(n), n))).join("\n") + "\n";
    reads.mock.resetCalls();
    await appendFile(path, fresh);
    assert.deepEqual((await recorder.query()).failures.map((f) => f.id), ["13", "12", "11"]);
    const freshReads = await Promise.all(reads.mock.calls.map((call) => call.result));
    assert.ok(freshReads.reduce((n, result) => n + result!.bytesRead, 0) <= Buffer.byteLength(fresh),
      "a foreign append that replaces the entire window read older bytes");
    await rm(path);
    recorder.record(entry("recreated", 9));
    await recorder.flush();
    assert.deepEqual((await recorder.query()).failures.map((f) => f.id), ["recreated"]);
    for (let i = 0; i < 9; i++) {
      const other = createSkillMetricsRecorder({ ...options, sessionKey: `s-${i}` });
      other.record(entry(`elsewhere-${i}`, i));
      await other.flush();
      assert.equal((await other.query()).failures[0]?.id, `elsewhere-${i}`);
    }
    assert.deepEqual((await recorder.query()).failures.map((f) => f.id), ["recreated"]);
  });

  it("records a thrown skill failure once and preserves the thrown error", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-skill-throw-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const recorder = createSkillMetricsRecorder({ dataDir: dir, sessionKey: "s1" });
    const error = new TypeError("unusable input");
    for (const name of ["skill__execute", "skill__sequence"]) {
      const [tool] = recorder.wrapTools([fakeTool(name, async () => { throw error; })]);
      const args = name === "skill__execute"
        ? { skill: "sample" }
        : { steps: [{ id: "first", skill: "sample" }] };
      await assert.rejects(
        tool!.handler(args, { ...CALL_CONTEXT, toolCallId: name }),
        (thrown) => thrown === error
      );
    }
    await recorder.flush();
    const jsonl = await readFile(join(dir, "sessions", "s1", "skill-metrics", "invocations.jsonl"), "utf8");
    assert.equal(jsonl.trimEnd().split("\n").length, 2);
    const { failures, totalRecorded } = await recorder.query();
    assert.equal(totalRecorded, 2);
    for (const failure of failures) {
      assert.equal(failure.skillId, "sample");
      assert.equal(failure.errorCode, "TypeError");
      assert.equal(failure.errorMessage, "unusable input");
      assert.equal(failure.status, "rejected");
    }
  });

  it("decomposes base, sequence, derived, admission-rejected, and unconfirmed-cancel materials while ignoring non-terminal ones", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-skill-metrics-"));
    try {
      const recorder = createSkillMetricsRecorder({
        dataDir: dir,
        sessionKey: "s1",
        clock: () => NOW,
      });

      // 1. Non-terminal running material is ignored
      recorder.recordMaterial(
        fakeMaterial({
          materialRef: "mat_running",
          executionId: "exec_running",
          root: skillRef("gw", "move.step"),
          status: "running",
        })
      );

      // 2. Sequence material excludes synthetic ludens.sequence root and records steps
      const step1 = skillRef("gw", "move.step");
      const step2 = skillRef("gw", "mine.dig");
      recorder.recordMaterial(
        fakeMaterial({
          materialRef: "mat_seq",
          executionId: "exec_seq",
          runId: "run_seq",
          root: skillRef("ludens.sequence", "seq-123"),
          rootKind: "derived",
          status: "failed",
          startedAt: 100,
          endedAt: 250,
          error: { code: "tool_broken", message: "pickaxe broke" },
          calls: [
            {
              path: "root/steps[0]",
              callId: "s1",
              ref: step1,
              kind: "base",
              status: "completed",
              summary: "moved",
              observedAt: 150,
              evidence: [],
              consumedEffects: [],
            },
            {
              path: "root/steps[1]",
              callId: "s2",
              ref: step2,
              kind: "base",
              status: "failed",
              summary: "dig failed",
              observedAt: 250,
              evidence: [],
              consumedEffects: [],
            },
          ],
          programCalls: {
            "root/steps[1]": {
              path: "root/steps[1]",
              callId: "s2",
              ref: step2,
              status: "failed",
              summary: "dig failed",
              observedAt: 250,
              evidence: [],
              consumedEffects: [],
              error: { code: "tool_broken", message: "pickaxe broke" },
            },
          },
        })
      );

      // 3. Derived root records both derived root and nested base call (including unconfirmed cancel -> unknown)
      const derivedRoot = skillRef("gw", "routine.gather", "1.1.0");
      recorder.recordMaterial(
        fakeMaterial({
          materialRef: "mat_der",
          executionId: "exec_der",
          runId: "run_der",
          root: derivedRoot,
          rootKind: "derived",
          status: "unknown",
          startedAt: 300,
          endedAt: 500,
          error: { code: "operation_unknown", message: "unconfirmed" },
          calls: [
            {
              path: "root/steps[0]",
              callId: "gather_step",
              ref: step2,
              kind: "base",
              status: "cancelled",
              summary: "cancelled mid-swing",
              observedAt: 480,
              evidence: [],
              consumedEffects: [],
            },
          ],
          programCalls: {
            "root/steps[0]": {
              path: "root/steps[0]",
              callId: "gather_step",
              ref: step2,
              status: "cancelled",
              effectsKnown: false,
              summary: "cancelled mid-swing",
              observedAt: 480,
              evidence: [],
              consumedEffects: [],
            },
          },
        })
      );

      // 4. L4 start admission rejection on sequence material extracts first target skill
      recorder.recordMaterial(
        fakeMaterial({
          materialRef: "mat_rej",
          executionId: null,
          runId: "run_seq",
          root: skillRef("ludens.sequence", "seq-rej"),
          rootKind: "derived",
          sequenceTarget: step1,
          status: "queued",
        }),
        {
          executionId: "exec_rej",
          rejected: { code: "grant_denied", reason: "namespace denied" },
        }
      );

      await recorder.flush();
      const snapshot = await recorder.query({ scope: "all" });
      assert.equal(
        snapshot.skills.some((s) => s.namespace === "ludens.sequence"),
        false,
        "synthetic sequence root must never appear as a skill"
      );
      assert.equal(snapshot.totalRecorded, 5);
      const derivedStat = snapshot.skills.find((s) => s.skillId === "routine.gather");
      assert.equal(derivedStat?.kind, "derived");
      assert.equal(derivedStat?.unknown, 1);
      const digStat = snapshot.skills.find((s) => s.skillId === "mine.dig");
      assert.equal(digStat?.failed, 1);
      assert.equal(digStat?.unknown, 1);
      const stepStat = snapshot.skills.find((s) => s.skillId === "move.step");
      assert.equal(stepStat?.completed, 1);
      assert.equal(stepStat?.rejected, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("wraps skill tools to capture pre-admission rejections without altering return values or double-counting L4 executions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-skill-metrics-"));
    try {
      const recorder = createSkillMetricsRecorder({
        dataDir: dir,
        sessionKey: "s1",
        clock: () => NOW,
      });
      const knownRef = skillRef("gw", "craft.table", "1.0.0");
      const otherTool = fakeTool("resource__query", async () => ({
        status: "failed",
        content: "unrelated failure",
      }));
      const execTool = fakeTool("skill__execute", async (args) => {
        if (args.admitted === true) {
          return {
            status: "failed",
            content: "L4 failed after admission",
            externalExecutionId: "exec_admitted" as ToolHandlerResult["externalExecutionId"],
            metadata: { errorCode: "operation_failed" },
          };
        }
        return {
          status: "failed",
          content: "invalid inputs.count: expected integer",
          metadata: { errorCode: "invalid_input" },
        };
      });
      const seqTool = fakeTool("skill__sequence", async () => ({
        status: "failed",
        content: 'skill resolution invalid: bad_input at steps[1].count (step "s2", skill: gw/mine.dig@1.0.0)',
        metadata: { errorCode: "invalid_input" },
      }));
      const queueTool = fakeTool("skill__queue_next", async (args) => ({
        status: "failed",
        content: `invalid queue op ${String(args.operation)}`,
        metadata: { errorCode: "invalid_input" },
      }));

      const wrapped = recorder.wrapTools(
        [otherTool, execTool, seqTool, queueTool],
        (id) => (id === "sk_1" ? knownRef : undefined)
      );
      assert.equal(wrapped[0], otherTool, "non-skill tools are untouched");

      // Unrelated tool failure is not recorded
      await wrapped[0]!.handler({}, CALL_CONTEXT);
      // Admitted L4 failure (has externalExecutionId) is NOT recorded by tool wrapper
      const admittedRes = await wrapped[1]!.handler(
        { skill: "sk_1", admitted: true },
        CALL_CONTEXT
      );
      assert.equal(admittedRes.externalExecutionId, "exec_admitted");

      // Pre-admission skill__execute rejection IS recorded
      const rejRes = await wrapped[1]!.handler(
        { skill: "sk_1", inputs: {} },
        { ...CALL_CONTEXT, toolCallId: "tc_pre_1" as ToolCallContext["toolCallId"] }
      );
      assert.equal(rejRes.status, "failed");

      // Pre-admission skill__sequence rejection extracts failing step & skill
      await wrapped[2]!.handler(
        { steps: [{ id: "s1", skill: "sk_1", inputs: {} }] },
        { ...CALL_CONTEXT, toolCallId: "tc_pre_2" as ToolCallContext["toolCallId"] }
      );

      // skill__queue_next read/clear ignored, set recorded
      await wrapped[3]!.handler(
        { operation: "read" },
        { ...CALL_CONTEXT, toolCallId: "tc_q_read" as ToolCallContext["toolCallId"] }
      );
      await wrapped[3]!.handler(
        { operation: "set", skill: "unknown.skill", inputs: {} },
        { ...CALL_CONTEXT, toolCallId: "tc_q_set" as ToolCallContext["toolCallId"] }
      );

      await recorder.flush();
      const snapshot = await recorder.query();
      assert.equal(snapshot.totalRecorded, 3);
      assert.deepEqual(
        snapshot.failures.map((f) => ({
          skillId: f.skillId,
          source: f.source,
          status: f.status,
          stepCallId: f.stepCallId,
        })),
        [
          { skillId: "craft.table", source: "execute", status: "rejected", stepCallId: undefined },
          { skillId: "mine.dig", source: "sequence", status: "rejected", stepCallId: "s2" },
          { skillId: "unknown.skill", source: "queued", status: "rejected", stepCallId: undefined },
        ]
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("swallows disk write failures and malformed JSONL lines without affecting callers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-skill-metrics-"));
    const notADir = join(dir, "blocker-file");
    await writeFile(notADir, "not a directory", "utf8");
    try {
      const broken = createSkillMetricsRecorder({
        dataDir: notADir,
        sessionKey: "s1",
      });
      const incomplete = fakeMaterial({ root: skillRef("gw", "move.step"), status: "failed" });
      Reflect.deleteProperty(incomplete, "report");
      assert.doesNotThrow(() => broken.recordMaterial(incomplete));
      assert.doesNotThrow(() => broken.recordInvalidArguments?.(
        { id: "bad", name: "skill__execute", arguments: { skill: "unresolved" } },
        CALL_CONTEXT, "invalid input", () => { throw new Error("catalog unavailable"); },
      ));
      broken.recordMaterial(
        fakeMaterial({
          root: skillRef("gw", "move.step"),
          status: "failed",
          error: { code: "blocked", message: "blocked" },
        })
      );
      await broken.flush();
      const empty = await broken.query();
      assert.equal(empty.totalRecorded, 0);

      // Malformed lines alongside valid lines
      const metricsDir = join(dir, "sessions", "s2", "skill-metrics");
      await mkdir(metricsDir, { recursive: true });
      await writeFile(
        join(metricsDir, "invocations.jsonl"),
        [
          "not valid json",
          "[]",
          JSON.stringify({ id: "bad_status", status: "invented" }),
          JSON.stringify({
            id: "ok_1",
            atMs: NOW,
            runId: "run_1",
            namespace: "gw",
            skillId: "move.step",
            version: "1.0.0",
            kind: "base",
            source: "execute",
            status: "failed",
            errorCode: "blocked",
          }),
        ].join("\n") + "\n",
        "utf8"
      );
      const reader = createSkillMetricsRecorder({
        dataDir: dir,
        sessionKey: "s2",
      });
      const snap = await reader.query();
      assert.equal(snap.totalRecorded, 1);
      assert.equal(snap.summary.failed, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("covers standing_order/queued origins, conditional/loop IR targets, object/qualified skill args, kind upgrades, and recorder options", async () => {
    assert.throws(
      () => createSkillMetricsRecorder({ dataDir: "", sessionKey: "s1" }),
      TypeError
    );
    const dir = await mkdtemp(join(tmpdir(), "ludens-skill-metrics-extra-"));
    try {
      const recorder = createSkillMetricsRecorder({
        dataDir: dir,
        sessionKey: "s-extra",
        clock: () => NOW,
        maxReadRecords: 6,
      });

      // Standing order & queued execution materials sanitize synthetic origin IDs
      const standingMat = fakeMaterial({
        materialRef: "mat_st",
        executionId: "standing_ses_1_ord1_1",
        runId: "agent_standing_order:ord1:1",
        turnId: "agent_standing_order:ord1",
        toolCallId: "standing:ord1:1",
        root: skillRef("gw", "shield.raise"),
        status: "failed",
        phase: "admitted",
        error: { code: "grant_denied", message: "not allowed" },
      });
      recorder.recordMaterial(standingMat);

      // Sequence material with nested if + repeat IR nodes and synthetic ludens.sequence call entry
      const targetRef = skillRef("gw", "harvest.crop", "2.0.0");
      const baseDer = fakeMaterial({
        materialRef: "mat_if_loop",
        executionId: "queued_ses_1_q1",
        runId: "agent_queued_next:q1",
        turnId: "agent_queued_next:q1",
        toolCallId: "queued:q1",
        root: skillRef("ludens.sequence", "seq-if"),
        rootKind: "derived",
        sequenceTarget: targetRef,
        status: "failed",
        startedAt: 10,
        endedAt: 40,
        error: { code: "step_err", message: "crop missing" },
        calls: [
          {
            path: "root",
            callId: "root",
            ref: skillRef("ludens.sequence", "seq-if"),
            kind: "derived",
            status: "failed",
            summary: "seq",
            observedAt: 40,
            evidence: [],
            consumedEffects: [],
          },
          {
            path: "root/body",
            callId: "c1",
            ref: targetRef,
            kind: "base",
            status: "failed",
            summary: "crop missing",
            observedAt: 40,
            evidence: [],
            consumedEffects: [],
          },
        ],
      });
      const customIfRoot = {
        type: "if" as const,
        condition: { type: "literal" as const, value: true },
        then: {
          type: "repeat" as const,
          maxIterations: 2,
          until: { type: "literal" as const, value: true },
          body: {
            type: "call" as const,
            callId: "c1",
            target: targetRef,
            inputs: {},
          },
        },
      };
      const patchedDesc = {
        ...baseDer.description,
        nodes: [
          {
            ...(baseDer.description.nodes[0] as Extract<
              FixedExecutionDescription["nodes"][number],
              { kind: "derived" }
            >),
            derived: {
              ir: {
                format: "ludens.skill-ir" as const,
                schemaVersion: 1 as const,
                root: customIfRoot,
                outputs: {},
              },
            },
          },
        ],
      } as unknown as FixedExecutionDescription;
      recorder.recordMaterial({ ...baseDer, description: patchedDesc });
      // Also admission rejection on the if/repeat IR tree
      recorder.recordMaterial(
        { ...baseDer, status: "queued" } as unknown as ExecutionMaterial,
        {
          executionId: "exec_if_rej",
          rejected: { code: "busy", reason: "port busy" },
        }
      );

      // Tool wrapper with object skill arg, qualified string arg, fallback empty arg, and sequence fallback
      const execFail = fakeTool("skill__execute", async () => ({
        status: "failed",
        content: "bad call",
      }));
      const seqFail = fakeTool("skill__sequence", async () => ({
        status: "failed",
        content: "malformed sequence payload",
      }));
      const [wrappedExec, wrappedSeq] = recorder.wrapTools([execFail, seqFail]);
      await wrappedExec!.handler(
        { skill: { namespace: "gw", skillId: "harvest.crop", version: "2.0.0" } },
        { ...CALL_CONTEXT, toolCallId: "tc_obj" as ToolCallContext["toolCallId"] }
      );
      await wrappedExec!.handler(
        { skill: "gw/move.fast@1.2.0#abc" },
        { ...CALL_CONTEXT, toolCallId: "tc_qual" as ToolCallContext["toolCallId"] }
      );
      await wrappedExec!.handler(
        {},
        { ...CALL_CONTEXT, toolCallId: "tc_empty" as ToolCallContext["toolCallId"] }
      );
      await wrappedSeq!.handler(
        { steps: [{ id: "stepA", skill: "gw/chop.wood@1.0.0" }] },
        { ...CALL_CONTEXT, toolCallId: "tc_seq_fb1" as ToolCallContext["toolCallId"] }
      );
      await wrappedSeq!.handler(
        { steps: [] },
        { ...CALL_CONTEXT, toolCallId: "tc_seq_fb2" as ToolCallContext["toolCallId"] }
      );

      // Direct record() call (single + array) to verify kind upgrade ("unknown" -> "base") and maxReadRecords cap
      recorder.record({
        id: "direct_single",
        atMs: NOW + 10,
        runId: "run_direct",
        namespace: "gw",
        skillId: "chop.wood",
        version: "1.0.0",
        kind: "base",
        source: "execute",
        status: "completed",
      });
      recorder.record([
        {
          id: "direct_arr_1",
          atMs: NOW + 20,
          runId: "run_direct",
          namespace: "gw",
          skillId: "move.fast",
          version: "1.2.0",
          kind: "base",
          source: "execute",
          status: "completed",
        },
      ]);

      await recorder.flush();
      const snap = await recorder.query();
      assert.equal(snap.totalRecorded, 6, "maxReadRecords caps persisted tail");
      const chop = snap.skills.find((s) => s.skillId === "chop.wood");
      assert.equal(chop?.kind, "base", "unknown kind upgrades to base when observed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("covers remaining IR branches, zero-call materials, sort tie-breakers, string clipping, and persisted optional fields", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-skill-metrics-branches-"));
    try {
      const recorder = createSkillMetricsRecorder({
        dataDir: dir,
        sessionKey: "s-branches",
        clock: () => NOW,
      });

      // 1. Sequence IR with if(empty-seq, empty-seq, foreach(call)) + targetNode present in nodes
      const leafRef = skillRef("gw", "forage.berry", "1.0.0");
      const seqRoot = skillRef("ludens.sequence", "seq-foreach");
      const matForeachBase = fakeMaterial({
        materialRef: "mat_only_ref",
        executionId: "",
        runId: "",
        turnId: "",
        toolCallId: "agent_standing_order:ord2",
        root: seqRoot,
        rootKind: "derived",
        sequenceTarget: leafRef,
        status: "completed",
      });
      const foreachIrRoot = {
        type: "if" as const,
        condition: { type: "literal" as const, value: false },
        then: { type: "sequence" as const, steps: [] },
        else: { type: "sequence" as const, steps: [] },
        unknown: {
          type: "foreach" as const,
          items: { type: "literal" as const, value: [1] },
          itemBinding: "item",
          maxItems: 2,
          body: {
            type: "call" as const,
            callId: "fe_1",
            target: leafRef,
            inputs: {},
          },
        },
      };
      const leafNode = {
        kind: "base" as const,
        ref: leafRef,
        inputContract: { id: "c", version: "1.0.0" },
        outputContract: { id: "c", version: "1.0.0" },
        base: {
          registrationId: "reg-leaf",
          providerRegistrationRevision: "rev-1",
          implementation: {
            bindingKey: "bk",
            implementationId: "impl",
            implementationVersion: "1.0.0",
          },
        },
      };
      const patchedForeachDesc = {
        ...matForeachBase.description,
        nodes: [
          {
            ...(matForeachBase.description.nodes[0] as Extract<
              FixedExecutionDescription["nodes"][number],
              { kind: "derived" }
            >),
            derived: {
              ir: {
                format: "ludens.skill-ir" as const,
                schemaVersion: 1 as const,
                root: foreachIrRoot,
                outputs: {},
              },
            },
          },
          leafNode,
        ],
      } as unknown as FixedExecutionDescription;
      // Zero-call completed material (endedAt omitted, executionId "" -> mat_only_ref)
      recorder.recordMaterial({
        ...matForeachBase,
        description: patchedForeachDesc,
      });

      // Sequence IR with completely empty steps (firstIrCallTarget -> undefined) and blank rejection reason
      const emptySeqDesc = {
        ...matForeachBase.description,
        nodes: [
          {
            ...(matForeachBase.description.nodes[0] as Extract<
              FixedExecutionDescription["nodes"][number],
              { kind: "derived" }
            >),
            derived: {
              ir: {
                format: "ludens.skill-ir" as const,
                schemaVersion: 1 as const,
                root: { type: "sequence" as const, steps: [] },
                outputs: {},
              },
            },
          },
        ],
      } as unknown as FixedExecutionDescription;
      recorder.recordMaterial(
        { ...matForeachBase, description: emptySeqDesc },
        { executionId: "exec_blank_rej", rejected: { code: "empty_seq", reason: "   " } }
      );

      // Zero-call failed material with stopReason (no report.error, rootNode missing from nodes, queued: toolCallId)
      const zeroFailBase = fakeMaterial({
        materialRef: "mat_zero_fail",
        executionId: "exec_zero_fail",
        toolCallId: "queued:q9",
        root: skillRef("gw", "swim.cross"),
        status: "failed",
        phase: "failed",
        startedAt: 100,
        endedAt: 180,
      });
      recorder.recordMaterial({
        ...zeroFailBase,
        description: { ...zeroFailBase.description, nodes: [] } as unknown as FixedExecutionDescription,
        report: { ...zeroFailBase.report, stopReason: "x".repeat(360) },
      });

      // Derived root completed (noendedAt) + call with status "derived", plus multi-call unknown & summary fallback
      const derOk = skillRef("gw", "routine.patrol", "1.0.0");
      recorder.recordMaterial(
        fakeMaterial({
          materialRef: "mat_der_ok",
          executionId: "exec_der_ok",
          root: derOk,
          rootKind: "derived",
          status: "completed",
          calls: [
            {
              path: "root/s0",
              callId: "sub_der",
              ref: skillRef("gw", "sub.patrol"),
              kind: "derived",
              status: "derived",
              summary: "",
              evidence: [],
              consumedEffects: [],
            },
            {
              path: "root/s1",
              callId: "sub_unk",
              ref: leafRef,
              kind: "base",
              status: "unknown",
              summary: "sensor lost",
              evidence: [],
              consumedEffects: [],
            },
            {
              path: "root/s2",
              callId: "root",
              ref: leafRef,
              kind: "base",
              status: "failed",
              summary: "fell in pit",
              evidence: [],
              consumedEffects: [],
            },
          ],
        })
      );

      // Tool wrapper through real createQueueNextTool seam + table-driven target parsing
      let immediateMode: "recorded_reject" | "unrecorded_unavailable" | "accepted" =
        "recorded_reject";
      const realQueueTool = createQueueNextTool({
        queue: createContinuationQueue(),
        sessionKey: "s-branches",
        resolveHandle: (id) => (id === "sk_leaf" ? leafRef : undefined),
        validateSkill: async (_skill, inputs) =>
          inputs.bad === true
            ? { ok: false, message: "bad input" }
            : { ok: true },
        currentScopeEpoch: () => "ep1",
        hasActiveExecution: async () => false,
        dispatchImmediately: async (item) => {
          if (immediateMode === "recorded_reject") {
            // Simulates handle.dispatchQueuedSkill having already recorded the rejection
            recorder.record({
              id: `queued_pre:ses_1:${item.id}`,
              atMs: NOW,
              runId: item.sourceRunId,
              namespace: item.skill.namespace,
              skillId: item.skill.skillId,
              version: item.skill.version,
              kind: "base",
              source: "queued",
              status: "rejected",
              errorCode: "port_busy",
            });
            return {
              ok: false,
              message: "port busy",
              executionId: `queued_ses_1_${item.id}`,
              recorded: true,
            };
          }
          if (immediateMode === "unrecorded_unavailable") {
            return { ok: false, message: "continuation dispatcher is unavailable" };
          }
          return { ok: true, executionId: "cont_ok_1", summary: "started" };
        },
        clock: () => NOW,
      });
      const execInline = fakeTool("skill__execute", async (args) => ({
        status: "failed",
        content:
          args.inline === true
            ? "validation failed (skill: gw/inline.hit@1.2.3)"
            : "",
      }));
      const seqEdge = fakeTool("skill__sequence", async (args) => ({
        status: "failed",
        content:
          typeof args.errText === "string" ? args.errText : "bad sequence",
      }));
      const [wQueue, wExec, wSeq] = recorder.wrapTools(
        [realQueueTool, execInline, seqEdge],
        (id) => (id === "sk_leaf" ? leafRef : undefined)
      );

      // 1) Immediate dispatch rejection already recorded by dispatchQueuedSkill -> NOT double-counted by wrapTools
      await wQueue!.handler(
        { operation: "set", skill: "sk_leaf", inputs: {} },
        { ...CALL_CONTEXT, turnId: "turn_q1" as ToolCallContext["turnId"], toolCallId: "tc_q_imm_rej" as ToolCallContext["toolCallId"] }
      );
      // 2) Immediate dispatch when runtime handle is unavailable (recorded !== true) -> recorded once by wrapTools
      immediateMode = "unrecorded_unavailable";
      await wQueue!.handler(
        { operation: "set", skill: "sk_leaf", inputs: {} },
        { ...CALL_CONTEXT, turnId: "turn_q2" as ToolCallContext["turnId"], toolCallId: "tc_q_unavail" as ToolCallContext["toolCallId"] }
      );
      // 3) Pre-dispatch input validation rejection -> recorded once by wrapTools
      await wQueue!.handler(
        { operation: "set", skill: "sk_leaf", inputs: { bad: true } },
        { ...CALL_CONTEXT, turnId: "turn_q3" as ToolCallContext["turnId"], toolCallId: "tc_q_bad_in" as ToolCallContext["toolCallId"] }
      );

      const wrapperCases: readonly {
        readonly label: string;
        readonly tool: RegisteredTool;
        readonly args: Record<string, unknown>;
        readonly toolCallId: string;
        readonly expected: {
          readonly namespace: string;
          readonly skillId: string;
          readonly version: string;
          readonly stepCallId?: string;
        };
      }[] = [
        {
          label: "inline (skill: ns/id@ver) match",
          tool: wExec!,
          args: { inline: true },
          toolCallId: "tc_inl",
          expected: { namespace: "gw", skillId: "inline.hit", version: "1.2.3" },
        },
        {
          label: "partial object skillId only",
          tool: wExec!,
          args: { skill: { skillId: "only_id" } },
          toolCallId: "tc_only_id",
          expected: { namespace: "unresolved", skillId: "only_id", version: "unknown" },
        },
        {
          label: "object missing skillId",
          tool: wExec!,
          args: { skill: { namespace: "gw" } },
          toolCallId: "tc_no_id",
          expected: { namespace: "unresolved", skillId: "unknown", version: "unknown" },
        },
        {
          label: "whitespace string skill",
          tool: wExec!,
          args: { skill: "   " },
          toolCallId: "tc_ws",
          expected: { namespace: "unresolved", skillId: "unknown", version: "unknown" },
        },
        {
          label: "qualified string without version",
          tool: wExec!,
          args: { skill: "gw/no_ver" },
          toolCallId: "tc_no_ver",
          expected: { namespace: "gw", skillId: "no_ver", version: "unknown" },
        },
        {
          label: "bare string with @version",
          tool: wExec!,
          args: { skill: "bare_skill@2.0.0" },
          toolCallId: "tc_bare_ver",
          expected: { namespace: "unresolved", skillId: "bare_skill", version: "2.0.0" },
        },
        {
          label: "sequence step[1] error attributes step.id and step[1].skill",
          tool: wSeq!,
          args: {
            errText: "steps[1].inputs.count must be a string, number, boolean or null literal",
            steps: [
              { id: "step_zero", skill: "gw/move.step@1.0.0", inputs: {} },
              { id: "step_one", skill: "gw/craft.table@2.1.0", inputs: {} },
            ],
          },
          toolCallId: "tc_seq_step1",
          expected: {
            namespace: "gw",
            skillId: "craft.table",
            version: "2.1.0",
            stepCallId: "step_one",
          },
        },
        {
          label: "sequence legacy callId fallback",
          tool: wSeq!,
          args: {
            steps: [{ callId: "legacy_cid", skill: "gw/legacy.op@1.0.0" }],
          },
          toolCallId: "tc_seq_legacy_cid",
          expected: {
            namespace: "gw",
            skillId: "legacy.op",
            version: "1.0.0",
            stepCallId: "legacy_cid",
          },
        },
        {
          label: "sequence non-record step",
          tool: wSeq!,
          args: { steps: ["bad_step"] },
          toolCallId: "tc_seq_nonrec",
          expected: { namespace: "unresolved", skillId: "sequence", version: "unknown" },
        },
        {
          label: "sequence step without id",
          tool: wSeq!,
          args: { steps: [{ skill: "gw/no_call_id@1.0.0" }] },
          toolCallId: "tc_seq_nocid",
          expected: { namespace: "gw", skillId: "no_call_id", version: "1.0.0" },
        },
      ];

      for (const wc of wrapperCases) {
        await wc.tool.handler(wc.args, {
          ...CALL_CONTEXT,
          toolCallId: wc.toolCallId as ToolCallContext["toolCallId"],
        });
      }

      await recorder.flush();

      // Append a persisted record with all optional fields populated to exercise parsePersistedRecord
      const fullLine = JSON.stringify({
        id: "persisted_full",
        atMs: NOW + 50,
        coreSessionId: "ses_full",
        runId: "run_full",
        turnId: "turn_full",
        toolCallId: "tc_full",
        executionId: "exec_full",
        stepCallId: "step_full",
        namespace: "gw",
        skillId: "full.skill",
        version: "1.0.0",
        kind: "base",
        source: "execute",
        status: "failed",
        durationMs: 42,
        errorCode: "err_a",
        errorMessage: "msg",
        summary: "sum",
      });
      await writeFile(
        join(dir, "sessions", "s-branches", "skill-metrics", "invocations.jsonl"),
        fullLine + "\n",
        { flag: "a", encoding: "utf8" }
      );

      const queried = await recorder.query();
      assert.ok(queried.failures.some((f) => f.id === "persisted_full" && f.durationMs === 42));
      const clippedFailure = queried.failures.find((f) => f.id === "exec_zero_fail:root");
      assert.equal(clippedFailure?.errorMessage?.endsWith("..."), true);

      // Verify immediate-dispatch rejection is NOT double-counted, while unrecorded unavailable + invalid input ARE recorded
      assert.equal(
        queried.failures.some((f) => f.id === "pre:tc_q_imm_rej"),
        false,
        "immediate-dispatch rejection already recorded by runtime must not be double-counted"
      );
      assert.equal(
        queried.failures.filter((f) => f.errorCode === "port_busy").length,
        1
      );
      assert.equal(
        queried.failures.some((f) => f.id === "pre:tc_q_unavail"),
        true,
        "unrecorded dispatcher-unavailable failure must be recorded by wrapper"
      );
      assert.equal(
        queried.failures.some((f) => f.id === "pre:tc_q_bad_in"),
        true,
        "pre-dispatch validation failure must be recorded by wrapper"
      );

      // Verify every table-driven wrapper case parsed the exact expected target
      for (const wc of wrapperCases) {
        const match = queried.failures.find((f) => f.id === `pre:${wc.toolCallId}`);
        assert.ok(match, wc.label);
        assert.deepEqual(
          {
            namespace: match.namespace,
            skillId: match.skillId,
            version: match.version,
            ...(match.stepCallId === undefined ? {} : { stepCallId: match.stepCallId }),
          },
          wc.expected,
          wc.label
        );
      }

      // Pure tie-breaker coverage on aggregateSkillMetrics (runs lastAtMs tie, out-of-order firstAtMs, skills failureRate/total/name ties, topErrors count sort, failures atMs tie)
      const tieSnap = aggregateSkillMetrics([
        {
          id: "t2",
          atMs: 5_000,
          runId: "run_b",
          namespace: "gw",
          skillId: "alpha",
          version: "1.0.0",
          kind: "base",
          source: "execute",
          status: "failed",
        },
        {
          id: "t1",
          atMs: 5_000,
          runId: "run_a",
          namespace: "gw",
          skillId: "alpha",
          version: "1.0.0",
          kind: "base",
          source: "execute",
          status: "completed",
        },
        {
          id: "t0",
          atMs: 1_000,
          runId: "run_b",
          namespace: "gw",
          skillId: "beta",
          version: "1.0.0",
          kind: "base",
          source: "execute",
          status: "failed",
          errorCode: "e1",
        },
        {
          id: "t3",
          atMs: 2_000,
          runId: "run_c",
          namespace: "gw",
          skillId: "gamma",
          version: "1.0.0",
          kind: "base",
          source: "execute",
          status: "completed",
        },
        {
          id: "t4",
          atMs: 2_000,
          runId: "run_c",
          namespace: "gw",
          skillId: "gamma",
          version: "1.0.0",
          kind: "base",
          source: "execute",
          status: "completed",
        },
        {
          id: "t5",
          atMs: 2_000,
          runId: "run_c",
          namespace: "gw",
          skillId: "delta",
          version: "1.0.0",
          kind: "base",
          source: "execute",
          status: "completed",
        },
        {
          id: "t6",
          atMs: 2_000,
          runId: "run_c",
          namespace: "gw",
          skillId: "epsilon",
          version: "1.0.0",
          kind: "base",
          source: "execute",
          status: "cancelled",
        },
        {
          id: "t7",
          atMs: 5_000,
          runId: "run_a",
          namespace: "gw",
          skillId: "beta",
          version: "1.0.0",
          kind: "base",
          source: "execute",
          status: "unknown",
          errorCode: "e1",
        },
      ]);
      assert.equal(tieSnap.runs[0]?.runId, "run_a");
      assert.equal(tieSnap.runs[1]?.runId, "run_b");
      assert.equal(tieSnap.runs[1]?.firstAtMs, 1_000);
      // beta (1 fail, rate 1.0) before alpha (1 fail, rate 0.5), then gamma (0 fail, rate 0, total 2) before delta (0 fail, rate 0, total 1) before epsilon (0 fail, rate null)
      assert.deepEqual(
        tieSnap.skills.map((s) => s.skillId),
        ["beta", "alpha", "gamma", "delta", "epsilon"]
      );
      // Equal atMs=5000 sorted by id ("t2" before "t7")
      assert.equal(tieSnap.failures[0]?.id, "t2");
      assert.equal(tieSnap.failures[1]?.id, "t7");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("SessionService debug.skillMetrics end-to-end gating and isolation", () => {
  it("records zero files when debug.skillMetrics is disabled and records per-Run completed, failed, and pre-admission rejected skill calls when enabled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-skill-metrics-svc-"));
    const dataDir = join(dir, "data");
    const stores = await createDeploymentStores({ dataDir });
    const catalog = await createAdapterCatalog([REFERENCE]);
    const stateStore = createPackageStateStore({
      path: join(dataDir, "deployment", "packages.json"),
    });
    await stateStore.open();
    const lifecycle = createPackageLifecycle({
      catalog,
      stateStore,
      stores: { registry: stores.registry, knowledge: stores.knowledge },
      providerIdFor: () => "ludens.gridworld",
    });
    const operator = { actorId: "operator", source: "test" } as const;
    assert.equal((await lifecycle.install("ludens.gridworld", operator)).ok, true);
    assert.equal((await lifecycle.enable("ludens.gridworld", operator)).ok, true);

    const profiles = createProfileStore({ dataDir });
    await profiles.create({
      profileId: "alpha",
      displayName: "Alpha",
      persona: "Careful explorer.",
      models: {
        provider: { providerId: "fake" },
        fast: "fast-model",
        deliberate: "deliberate-model",
      },
      memoryScope: "per_world",
    });

    let scriptedQueue: ModelResponse[] = [];
    const model: ModelProvider = {
      id: "fake",
      async generate() {
        return (
          scriptedQueue.shift() ?? {
            finishReason: "stop",
            content: "done",
            metadata: { providerId: "fake", model: "fast-model" },
          }
        );
      },
    };

    const now = { value: 10_000 };
    const hosts = new Map<string, GridworldHost>();
    const service = createSessionService({
      dataDir,
      stores,
      profiles,
      specs: createSessionSpecStore({ dataDir }),
      states: createSessionStateStore({ dataDir }),
      catalog,
      lifecycle,
      modelFor: () => model,
      hostFactory: async ({ module, host: hostInput }) => {
        const created = await module.createHost(hostInput);
        hosts.set(hostInput.worldIdentity.worldKey, created as GridworldHost);
        return created;
      },
      worldIdentityFor: ({ worldKey }) => ({
        worldKey,
        worldId: worldKey,
        generation: "gen-1",
      }),
      clock: () => {
        now.value += 10;
        return now.value;
      },
      pauseTimeoutMs: 500,
    });

    try {
      // 1. Session with debug.skillMetrics omitted writes zero skill-metrics files
      await service.createSession({
        sessionKey: "s-off",
        profileId: "alpha",
        profileRevision: 1,
        packageId: "ludens.gridworld",
        connection: { seed: 0, tokenCount: 1 },
        worldKey: "w-off",
        limits: {},
        grants: { allowedNamespaces: ["gridworld"] },
        driver: {},
      });
      await service.start("s-off");
      const portOff = await service.driverPort("s-off");
      assert.ok(portOff);
      scriptedQueue = [
        {
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "tc_off_ok",
              name: "skill__execute",
              arguments: { skill: "grid.move_step", inputs: { target: "east" } },
            },
            {
              id: "tc_off_bad",
              name: "skill__execute",
              arguments: { skill: "grid.move_step", inputs: { target: 999 } },
            },
          ],
          metadata: { providerId: "fake", model: "fast-model" },
        },
        {
          finishReason: "stop",
          content: "finished off run",
          metadata: { providerId: "fake", model: "fast-model" },
        },
      ];
      await portOff.runtime.run({
        sessionId: portOff.sessionId,
        trigger: { type: "scheduled", reason: "test_off" },
      });
      await service.flushSkillMetrics?.("s-off");
      assert.equal(
        existsSync(join(dataDir, "sessions", "s-off", "skill-metrics")),
        false,
        "disabled Session must not create skill-metrics directory"
      );
      await service.stop("s-off");

      // 2. Session with debug.skillMetrics: true records across two distinct Runs
      await service.createSession({
        sessionKey: "s-on",
        profileId: "alpha",
        profileRevision: 1,
        packageId: "ludens.gridworld",
        connection: { seed: 0, tokenCount: 1 },
        worldKey: "w-on",
        limits: {},
        grants: { allowedNamespaces: ["gridworld"] },
        driver: {},
        debug: { skillMetrics: true },
      });
      const stateOn = await service.start("s-on");
      const portOn = await service.driverPort("s-on");
      assert.ok(portOn);

      // Run 1: 1 valid move (completed) + 1 invalid input (pre-admission rejected)
      scriptedQueue = [
        {
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "tc_on_move_east",
              name: "skill__execute",
              arguments: { skill: "grid.move_step", inputs: { target: "east" } },
            },
          ],
          metadata: { providerId: "fake", model: "fast-model" },
        },
        {
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "tc_on_bad_input",
              name: "skill__execute",
              arguments: { skill: "grid.move_step", inputs: { target: 42 } },
            },
          ],
          metadata: { providerId: "fake", model: "fast-model" },
        },
        {
          finishReason: "stop",
          content: "run 1 done",
          metadata: { providerId: "fake", model: "fast-model" },
        },
      ];
      const run1 = await portOn.runtime.run({
        sessionId: portOn.sessionId,
        trigger: { type: "scheduled", reason: "run_1" },
      });

      // Run 2: 1 adapter-level blocked move (rejected) + 1 adapter fault (failed)
      scriptedQueue = [
        {
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "tc_on_hit_wall",
              name: "skill__execute",
              arguments: { skill: "grid.move_step", inputs: { target: "north" } },
            },
          ],
          metadata: { providerId: "fake", model: "fast-model" },
        },
        {
          finishReason: "stop",
          content: "run 2 blocked",
          metadata: { providerId: "fake", model: "fast-model" },
        },
      ];
      const run2 = await portOn.runtime.run({
        sessionId: portOn.sessionId,
        trigger: { type: "scheduled", reason: "run_2" },
      });

      // Run 3: injected adapter failure -> L4 execution status === "failed"
      hosts.get("w-on")?.injectFault("failed");
      scriptedQueue = [
        {
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "tc_on_fault",
              name: "skill__execute",
              arguments: { skill: "grid.move_step", inputs: { target: "south" } },
            },
          ],
          metadata: { providerId: "fake", model: "fast-model" },
        },
        {
          finishReason: "stop",
          content: "run 3 done",
          metadata: { providerId: "fake", model: "fast-model" },
        },
      ];
      const run3 = await portOn.runtime.run({
        sessionId: portOn.sessionId,
        trigger: { type: "scheduled", reason: "run_3" },
      });

      await service.flushSkillMetrics?.("s-on");
      const reader = createSkillMetricsRecorder({
        dataDir,
        sessionKey: "s-on",
      });
      const snapshot = await reader.query({
        scope: "current",
        coreSessionId: stateOn.coreSessionId,
      });

      assert.equal(snapshot.totalRecorded, 4);
      assert.equal(snapshot.summary.completed, 1);
      assert.equal(snapshot.summary.rejected, 2);
      assert.equal(snapshot.summary.failed, 1);
      assert.equal(snapshot.summary.failureCount, 3);
      assert.equal(snapshot.summary.decided, 4);
      assert.equal(snapshot.summary.failureRate, 3 / 4);
      assert.equal(snapshot.runs.length, 3);
      assert.deepEqual(
        snapshot.runs.map((r) => r.runId).sort(),
        [run1.runId, run2.runId, run3.runId].sort()
      );
      assert.equal(snapshot.failures.length, 3);
      assert.equal(
        snapshot.failures.every((f) => f.skillId === "grid.move_step"),
        true
      );

      scriptedQueue = [{
        finishReason: "tool_calls",
        toolCalls: [
          { id: "unknown-name", name: "skill__execute", arguments: { skill: "unlisted", inputs: {} } },
          { id: "bad-step", name: "skill__sequence", arguments: { steps: [
            { id: "move", skill: "grid.move_step", inputs: { target: "east" } },
            { id: "pick", skill: "grid.pick" },
          ] } },
          { id: "bad-json", name: "skill__sequence", arguments: {}, argumentsError: "unterminated object" },
          { id: "bad-exec-json", name: "skill__execute", arguments: {}, argumentsError: "unterminated object" },
          { id: "empty-name", name: "skill__execute", arguments: { skill: "@1", inputs: {} } },
          { id: "bad-step-shape", name: "skill__sequence", arguments: { steps: [
            { id: "move", skill: "grid.move_step", inputs: {} }, null,
          ] } },
          { id: "unrelated", name: "resource__read", arguments: {}, argumentsError: "unterminated object" },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      }];
      const invalidRun = await portOn.runtime.run({
        sessionId: portOn.sessionId,
        trigger: { type: "scheduled", reason: "invalid arguments" },
      });
      await service.flushSkillMetrics?.("s-on");
      const invalid = await reader.query({ runId: invalidRun.runId });
      const invocations = await readFile(join(dataDir, "sessions", "s-on", "skill-metrics", "invocations.jsonl"), "utf8");
      assert.equal(invocations.trimEnd().split("\n").length, 10);
      assert.deepEqual(invalid.failures.map((f) =>
        [f.toolCallId, f.source, f.skillId, f.errorCode, f.status]
      ).sort(), [
        ["bad-exec-json", "execute", "unknown", "invalid_arguments", "rejected"],
        ["bad-json", "sequence", "sequence", "invalid_arguments", "rejected"],
        ["bad-step", "sequence", "grid.pick", "invalid_arguments", "rejected"],
        ["bad-step-shape", "sequence", "sequence", "invalid_arguments", "rejected"],
        ["empty-name", "execute", "unknown", "invalid_arguments", "rejected"],
        ["unknown-name", "execute", "unlisted", "invalid_arguments", "rejected"],
      ]);

      // Stopping and deleting the Session cleans up skill-metrics on disk
      await service.stop("s-on");
      await service.deleteSession("s-on");
      assert.equal(
        existsSync(join(dataDir, "sessions", "s-on", "skill-metrics")),
        false,
        "deleteSession must remove persisted skill-metrics"
      );
    } finally {
      await service.close();
      await stores.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("records completed sequence steps incrementally without duplicating lines on terminal flush", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-skill-metrics-inc-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const recorder = createSkillMetricsRecorder({
      dataDir: dir,
      sessionKey: "s-inc",
      clock: () => NOW,
    });
    const step0Ref = skillRef("gw", "governance.pick");
    const step1Ref = skillRef("gw", "clock.advance");
    const step0Call = {
      path: "root/steps[0]",
      callId: "pick",
      ref: step0Ref,
      kind: "base" as const,
      status: "completed" as const,
      summary: "picked choice_a",
      observedAt: 120,
      evidence: [],
      consumedEffects: [],
    };
    const step1UnknownCall = {
      path: "root/steps[1]",
      callId: "adv",
      ref: step1Ref,
      kind: "base" as const,
      status: "unknown" as const,
      summary: "advance pending",
      observedAt: 220,
      evidence: [],
      consumedEffects: [],
    };
    const step1DoneCall = {
      ...step1UnknownCall,
      status: "completed" as const,
      summary: "advanced 180d",
      observedAt: 320,
    };

    // 0. Running single-base root must NOT emit incrementally so terminal durationMs is preserved.
    assert.deepEqual(
      extractMaterialSkillRecords(
        fakeMaterial({
          materialRef: "mat_base",
          executionId: "exec_base",
          runId: "run_base",
          root: step0Ref,
          rootKind: "base",
          status: "running",
          startedAt: 100,
          calls: [{ ...step0Call, path: "root", callId: "root" }],
        }),
        { executionId: "exec_base", incremental: true }
      ),
      []
    );

    // 1. Mid-sequence progress after step 0 completes writes step 0 immediately.
    recorder.recordMaterial(
      fakeMaterial({
        materialRef: "mat_inc",
        executionId: "exec_inc",
        runId: "run_inc",
        root: skillRef("ludens.sequence", "seq-inc"),
        rootKind: "derived",
        status: "running",
        startedAt: 100,
        calls: [step0Call],
      }),
      { executionId: "exec_inc", incremental: true }
    );
    await recorder.flush();
    const metricsPath = join(dir, "sessions", "s-inc", "skill-metrics", "invocations.jsonl");
    const afterStep0 = (await readFile(metricsPath, "utf8")).trimEnd().split("\n").map((l) => JSON.parse(l));
    assert.equal(afterStep0.length, 1);
    assert.equal(afterStep0[0].id, "exec_inc:call:root/steps[0]");
    assert.equal(afterStep0[0].skillId, "governance.pick");
    assert.equal(afterStep0[0].status, "completed");

    // 2. Repeated incremental flush of same step 0 writes zero duplicate lines.
    recorder.recordMaterial(
      fakeMaterial({
        materialRef: "mat_inc",
        executionId: "exec_inc",
        runId: "run_inc",
        root: skillRef("ludens.sequence", "seq-inc"),
        rootKind: "derived",
        status: "running",
        startedAt: 100,
        calls: [step0Call],
      }),
      { executionId: "exec_inc", incremental: true }
    );
    // 3. Step 1 lands as unknown, then reconciles to completed at terminal.
    recorder.recordMaterial(
      fakeMaterial({
        materialRef: "mat_inc",
        executionId: "exec_inc",
        runId: "run_inc",
        root: skillRef("ludens.sequence", "seq-inc"),
        rootKind: "derived",
        status: "unknown",
        startedAt: 100,
        calls: [step0Call, step1UnknownCall],
      }),
      { executionId: "exec_inc" }
    );
    recorder.recordMaterial(
      fakeMaterial({
        materialRef: "mat_inc",
        executionId: "exec_inc",
        runId: "run_inc",
        root: skillRef("ludens.sequence", "seq-inc"),
        rootKind: "derived",
        status: "completed",
        startedAt: 100,
        endedAt: 320,
        calls: [step0Call, step1DoneCall],
      }),
      { executionId: "exec_inc" }
    );
    await recorder.flush();

    const lines = (await readFile(metricsPath, "utf8")).trimEnd().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(
      lines.map((l) => `${l.id}:${l.status}`),
      [
        "exec_inc:call:root/steps[0]:completed",
        "exec_inc:call:root/steps[1]:unknown",
        "exec_inc:call:root/steps[1]:completed",
      ]
    );
    const snapshot = await recorder.query();
    assert.equal(snapshot.totalRecorded, 2);
    assert.equal(snapshot.summary.completed, 2);
    assert.equal(snapshot.summary.unknown, 0);
  });

  it("persists completed sequence steps incrementally via SessionRuntime before trailing step finishes", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-skill-metrics-seq-e2e-"));
    const dataDir = join(dir, "data");
    const stores = await createDeploymentStores({ dataDir });
    const catalog = await createAdapterCatalog([REFERENCE]);
    const stateStore = createPackageStateStore({
      path: join(dataDir, "deployment", "packages.json"),
    });
    await stateStore.open();
    const lifecycle = createPackageLifecycle({
      catalog,
      stateStore,
      stores: { registry: stores.registry, knowledge: stores.knowledge },
      providerIdFor: () => "ludens.gridworld",
    });
    const operator = { actorId: "operator", source: "test" } as const;
    assert.equal((await lifecycle.install("ludens.gridworld", operator)).ok, true);
    assert.equal((await lifecycle.enable("ludens.gridworld", operator)).ok, true);

    const profiles = createProfileStore({ dataDir });
    await profiles.create({
      profileId: "alpha",
      displayName: "Alpha",
      persona: "Careful explorer.",
      models: {
        provider: { providerId: "fake" },
        fast: "fast-model",
        deliberate: "deliberate-model",
      },
      memoryScope: "per_world",
    });

    let execCount = 0;
    let markStep2Entered!: () => void;
    const step2Entered = new Promise<void>((resolve) => {
      markStep2Entered = resolve;
    });
    let releaseStep2!: () => void;
    const step2Gate = new Promise<void>((resolve) => {
      releaseStep2 = resolve;
    });

    const scriptedQueue: ModelResponse[] = [
      {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "tc_seq_inc",
            name: "skill__sequence",
            arguments: {
              steps: [
                { id: "first", skill: "grid.move_step", inputs: { target: "east" } },
                { id: "second", skill: "grid.move_step", inputs: { target: "west" } },
              ],
            },
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      },
      {
        finishReason: "stop",
        content: "done",
        metadata: { providerId: "fake", model: "fast-model" },
      },
    ];
    const model: ModelProvider = {
      id: "fake",
      async generate() {
        return (
          scriptedQueue.shift() ?? {
            finishReason: "stop",
            content: "done",
            metadata: { providerId: "fake", model: "fast-model" },
          }
        );
      },
    };

    const now = { value: 20_000 };
    const service = createSessionService({
      dataDir,
      stores,
      profiles,
      specs: createSessionSpecStore({ dataDir }),
      states: createSessionStateStore({ dataDir }),
      catalog,
      lifecycle,
      modelFor: () => model,
      hostFactory: async ({ module, host: hostInput }) => {
        const created = await module.createHost(hostInput);
        const rawOpenLease = created.openLease.bind(created);
        return new Proxy(created, {
          get(target, prop, receiver) {
            if (prop !== "openLease") {
              const value: unknown = Reflect.get(target, prop, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            }
            return (binding: Parameters<typeof rawOpenLease>[0]) => {
              const lease = rawOpenLease(binding);
              const rawGetBase = lease.skillAdapterPort.getBaseImplementation.bind(
                lease.skillAdapterPort
              );
              return {
                ...lease,
                skillAdapterPort: {
                  ...lease.skillAdapterPort,
                  async getBaseImplementation(identity: Parameters<typeof rawGetBase>[0]) {
                    const impl = await rawGetBase(identity);
                    if (impl === null) return null;
                    return {
                      ...impl,
                      async invoke(req: Parameters<typeof impl.invoke>[0]) {
                        execCount += 1;
                        if (execCount === 2) {
                          markStep2Entered();
                          await step2Gate;
                        }
                        return impl.invoke(req);
                      },
                    };
                  },
                },
              };
            };
          },
        });
      },
      worldIdentityFor: ({ worldKey }) => ({
        worldKey,
        worldId: worldKey,
        generation: "gen-1",
      }),
      clock: () => {
        now.value += 10;
        return now.value;
      },
      pauseTimeoutMs: 500,
    });
    t.after(async () => {
      releaseStep2();
      await service.close();
      await stores.close();
      await rm(dir, { recursive: true, force: true });
    });

    await service.createSession({
      sessionKey: "s-seq",
      profileId: "alpha",
      profileRevision: 1,
      packageId: "ludens.gridworld",
      connection: { seed: 0, tokenCount: 1 },
      worldKey: "w-seq",
      limits: {},
      grants: { allowedNamespaces: ["gridworld"] },
      driver: {},
      debug: { skillMetrics: true },
    });
    await service.start("s-seq");
    const port = await service.driverPort("s-seq");
    assert.ok(port);

    const runPromise = port.runtime.run({
      sessionId: port.sessionId,
      trigger: { type: "scheduled", reason: "incremental_sequence" },
    });
    await step2Entered;
    await service.flushSkillMetrics?.("s-seq");

    const metricsPath = join(dataDir, "sessions", "s-seq", "skill-metrics", "invocations.jsonl");
    const midLines = (await readFile(metricsPath, "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as SkillMetricRecord);
    assert.equal(midLines.length, 1, "step 0 must already be persisted while step 1 is still running");
    assert.equal(midLines[0]?.skillId, "grid.move_step");
    assert.equal(midLines[0]?.stepCallId, "first");
    assert.equal(midLines[0]?.status, "completed");

    releaseStep2();
    await runPromise;
    await service.flushSkillMetrics?.("s-seq");

    const finalLines = (await readFile(metricsPath, "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as SkillMetricRecord);
    assert.equal(finalLines.length, 2, "terminal flush must not duplicate step 0");
    assert.deepEqual(
      finalLines.map((row) => [row.stepCallId, row.skillId, row.status]),
      [
        ["first", "grid.move_step", "completed"],
        ["second", "grid.move_step", "completed"],
      ]
    );
  });
});
