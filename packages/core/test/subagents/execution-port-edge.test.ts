import assert from "node:assert/strict";
import test from "node:test";

import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import {
  createInMemoryResearchArtifactStore,
  type ResearchArtifactStore,
  type ResearchExecutionRecord,
} from "@ludensagent/core/subagents/artifact-store.ts";
import {
  createSubagentExecutionPort,
  SUBAGENT_COMPUTE_BINDING,
  SUBAGENT_RESEARCH_CAPABILITY,
} from "@ludensagent/core/subagents/execution-port.ts";
import type {
  DelegatedResearchResources,
  IsolatedResearchRunner,
  ResearchRunOutcome,
} from "@ludensagent/core/subagents/types.ts";

type RunInput = Parameters<IsolatedResearchRunner["run"]>[0];

function budget() {
  return {
    maxModelCalls: 4,
    maxToolCalls: 4,
    maxDurationMs: 5_000,
    maxInputTokensPerCall: 4_000,
    maxOutputTokensPerCall: 100,
    maxTotalInputTokens: 10_000,
    maxTotalOutputTokens: 1_000,
    maxResultBytes: 20_000,
    maxEvidenceItems: 8,
  };
}

function profile() {
  return {
    mode: "fast" as const,
    provider: "fake",
    model: "model-a",
    maxModelCalls: 4,
    maxToolCalls: 4,
    maxDurationMs: 5_000,
    maxOutputTokens: 100,
    context: {
      mode: "fast" as const,
      budget: { maxInputTokens: 4_000, maxOutputTokens: 100 },
      maxHistoryMessages: 20,
      maxDynamicEntries: 8,
      retrieval: "minimal" as const,
    },
  };
}

function grant() {
  return {
    delegationId: "delegation_1",
    ownerSessionId: "ses_parent",
    principalKey: "principal_1",
    providerIds: ["knowledge_1"],
    toolNames: ["resource__query"],
    expiresAt: 1_000_000,
    authorizationVersion: "auth_v1",
  };
}

function resources(
  onRelease: () => void = () => undefined
): DelegatedResearchResources {
  return {
    childSessionId: "task_1",
    delegationId: "delegation_1",
    generation: 3,
    tools: createToolRegistry(),
    isActive: () => true,
    async release() {
      onRelease();
    },
  };
}

function outcome(): ResearchRunOutcome {
  return {
    taskId: "task_1",
    status: "completed",
    report: { summary: "s", conclusions: [], limitations: [] },
    evidence: [],
    references: [],
    completeness: "complete",
    truncated: false,
    modelCalls: 1,
    toolCalls: 1,
    durationMs: 1,
    usage: {
      usageReportedCalls: 1,
      usageMissingCalls: 0,
      unsettledCalls: 0,
    },
  };
}

interface ControlledRunner extends IsolatedResearchRunner {
  calls: RunInput[];
  resolveNext(result: ResearchRunOutcome): void;
  rejectNext(error: unknown): void;
}

function controlledRunner(
  options: { honorAbort?: boolean } = {}
): ControlledRunner {
  const calls: RunInput[] = [];
  const pending: Array<{
    resolve: (result: ResearchRunOutcome) => void;
    reject: (error: unknown) => void;
  }> = [];
  return {
    calls,
    resolveNext(result) {
      pending.shift()?.resolve(result);
    },
    rejectNext(error) {
      pending.shift()?.reject(error);
    },
    run(input) {
      calls.push(input);
      return new Promise<ResearchRunOutcome>((resolve, reject) => {
        pending.push({ resolve, reject });
        if (options.honorAbort === true) {
          const cancelled: ResearchRunOutcome = {
            ...outcome(),
            status: "cancelled",
            report: undefined,
          };
          if (input.signal.aborted) {
            resolve(cancelled);
            return;
          }
          input.signal.addEventListener(
            "abort",
            () => resolve(cancelled),
            { once: true }
          );
        }
      });
    },
  };
}

function startRequest(overrides: Record<string, unknown> = {}) {
  return {
    executionId: "task_1",
    sessionId: "ses_parent",
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: "call_1",
    capability: SUBAGENT_RESEARCH_CAPABILITY,
    arguments: { task: "How many cobblestone?" },
    binding: SUBAGENT_COMPUTE_BINDING,
    idempotencyKey: "key_1",
    requestFingerprint: "fp_1",
    ...overrides,
  } as never;
}

function makePort(
  runner: IsolatedResearchRunner,
  options: {
    artifacts?: ResearchArtifactStore;
    onRelease?: () => void;
    onError?: (error: unknown) => void;
  } = {}
) {
  let sequence = 0;
  return createSubagentExecutionPort({
    runner,
    artifacts:
      options.artifacts ?? createInMemoryResearchArtifactStore(),
    resolveWork: () => ({
      profile: profile(),
      budget: budget(),
      grant: grant(),
      resources: resources(options.onRelease),
    }),
    clock: () => 1_000,
    generateId: () => `id_${++sequence}`,
    generateEpoch: () => "epoch_current",
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
}

const spec = {
  profile: profile(),
  budget: budget(),
  grant: grant(),
  resources: resources(),
};

test("port options and start requests are validated at the boundary", async () => {
  const runner = controlledRunner();
  const artifacts = createInMemoryResearchArtifactStore();
  const valid = {
    runner,
    artifacts,
    resolveWork: () => spec,
  };
  const invalidOptions: Array<{ name: string; options: unknown }> = [
    { name: "null", options: null },
    { name: "bad runner", options: { ...valid, runner: {} } },
    { name: "bad artifacts", options: { ...valid, artifacts: {} } },
    { name: "bad resolver", options: { ...valid, resolveWork: 1 } },
    {
      name: "bad binding",
      options: { ...valid, binding: { portId: "", scopeId: "x" } },
    },
    { name: "bad capability", options: { ...valid, capability: "" } },
    { name: "bad clock", options: { ...valid, clock: 1 } },
    { name: "bad ids", options: { ...valid, generateId: 1 } },
    { name: "bad epoch", options: { ...valid, generateEpoch: 1 } },
    { name: "bad error sink", options: { ...valid, onError: 1 } },
    {
      name: "empty epoch",
      options: { ...valid, generateEpoch: () => "" },
    },
  ];
  for (const item of invalidOptions) {
    assert.throws(
      () => createSubagentExecutionPort(item.options as never),
      TypeError,
      item.name
    );
  }

  const port = makePort(runner);
  const aborted = new AbortController();
  aborted.abort();
  const invalidRequests: Array<{
    name: string;
    request: unknown;
    signal?: AbortSignal;
    code: string;
  }> = [
    { name: "null request", request: null, code: "invalid_request" },
    {
      name: "aborted",
      request: startRequest(),
      signal: aborted.signal,
      code: "cancelled",
    },
    {
      name: "missing execution",
      request: startRequest({ executionId: "" }),
      code: "invalid_request",
    },
    {
      name: "missing fingerprint",
      request: startRequest({ requestFingerprint: "" }),
      code: "invalid_request",
    },
    {
      name: "missing origin",
      request: startRequest({ sessionId: "" }),
      code: "invalid_request",
    },
    {
      name: "bad arguments",
      request: startRequest({ arguments: [] }),
      code: "invalid_request",
    },
    {
      name: "bad binding shape",
      request: startRequest({ binding: null }),
      code: "invalid_request",
    },
  ];
  for (const item of invalidRequests) {
    const result = await port.start(item.request as never, item.signal);
    assert.equal(result.kind, "rejected", item.name);
    if (result.kind === "rejected") {
      assert.equal(result.code, item.code, item.name);
    }
  }
  assert.equal(runner.calls.length, 0);

  const throwingRead: ResearchArtifactStore = {
    async get() {
      throw new Error("read failed");
    },
    async put() {},
  };
  const readFailure = await makePort(runner, {
    artifacts: throwingRead,
  }).start(startRequest());
  assert.equal(readFailure.kind, "rejected");
  if (readFailure.kind === "rejected") {
    assert.equal(readFailure.code, "result_store_failed");
  }

  const resolveFailure = await createSubagentExecutionPort({
    ...valid,
    resolveWork: () => {
      throw new Error("resolver failed");
    },
  }).start(startRequest());
  assert.equal(resolveFailure.kind, "rejected");
  if (resolveFailure.kind === "rejected") {
    assert.equal(resolveFailure.code, "invalid_task");
  }

  const resourceFailure = await createSubagentExecutionPort({
    ...valid,
    resolveWork: () => ({ ...spec, resources: {} as never }),
  }).start(startRequest());
  assert.equal(resourceFailure.kind, "rejected");
  if (resourceFailure.kind === "rejected") {
    assert.equal(resourceFailure.code, "invalid_task");
  }

  const grantFailure = await createSubagentExecutionPort({
    ...valid,
    resolveWork: () => ({
      ...spec,
      resources: { ...resources(), delegationId: "other" },
    }),
  }).start(startRequest());
  assert.equal(grantFailure.kind, "rejected");
  if (grantFailure.kind === "rejected") {
    assert.equal(grantFailure.code, "invalid_grant");
  }

  let releases = 0;
  const releaseFailure = await createSubagentExecutionPort({
    ...valid,
    resolveWork: () => ({
      ...spec,
      budget: { ...budget(), maxModelCalls: 0 },
      resources: resources(() => {
        releases += 1;
        throw new Error("release failed");
      }),
    }),
    onError: () => {
      throw new Error("sink failed");
    },
  }).start(startRequest());
  assert.equal(releaseFailure.kind, "rejected");
  assert.equal(releases, 1);
});

test("status, cancel, and loss checks handle missing or foreign records", async () => {
  const runner = controlledRunner();
  const artifacts = createInMemoryResearchArtifactStore();
  const port = makePort(runner, { artifacts });
  assert.equal((await port.getStatus("missing")).kind, "unknown");
  assert.equal(
    (await port.cancel("missing", { requestId: "c1", reason: "no" })).kind,
    "unsupported"
  );
  assert.equal(await port.declareWorkerLost("missing", "epoch"), null);
  assert.throws(() => port.subscribe(1 as never), TypeError);

  const foreign: ResearchExecutionRecord = {
    taskId: "foreign",
    fingerprint: "fp",
    origin: {
      sessionId: "ses_parent",
      turnId: "turn",
      runId: "run",
      toolCallId: "call",
    },
    binding: { portId: "other", scopeId: "compute" },
    capability: SUBAGENT_RESEARCH_CAPABILITY,
    acceptedAt: 1,
    updatedAt: 1,
    revision: 1,
    status: "running",
    workerEpoch: "epoch",
    specDigest: "digest",
    generation: 1,
    grantDelegationId: "delegation_1",
    grantAuthorizationVersion: "v1",
    profileProvider: "fake",
    profileModel: "model-a",
    profileMode: "fast",
    summary: "foreign",
  };
  await artifacts.put(foreign);
  assert.equal((await port.getStatus("foreign")).kind, "unknown");
  assert.equal(
    (await port.cancel("foreign", { requestId: "c1", reason: "no" })).kind,
    "unsupported"
  );
  assert.equal(await port.declareWorkerLost("foreign", "epoch"), null);

  await port.start(startRequest());
  assert.equal(await port.declareWorkerLost("task_1", "epoch_current"), null);
  runner.resolveNext(outcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  const terminalLost = await port.declareWorkerLost(
    "task_1",
    "epoch_current"
  );
  assert.equal(terminalLost?.status, "completed");

  const cancelArtifacts = createInMemoryResearchArtifactStore();
  const cancelPort = makePort(controlledRunner({ honorAbort: true }), {
    artifacts: {
      async get(taskId) {
        return cancelArtifacts.get(taskId);
      },
      async put(record) {
        if (record.cancelRequestedAt !== undefined) {
          throw new Error("cancel intent failed");
        }
        await cancelArtifacts.put(record);
      },
    },
  });
  await cancelPort.start(startRequest());
  assert.equal(
    (await cancelPort.cancel("task_1", {
      requestId: "c1",
      reason: "no",
    })).kind,
    "unsupported"
  );
});

test("worker rejections and failed terminal writes are visible", async () => {
  const runner = controlledRunner();
  const port = makePort(runner);
  await port.start(startRequest());
  runner.rejectNext(new Error("worker crashed"));
  await new Promise((resolve) => setTimeout(resolve, 5));
  const status = await port.getStatus("task_1");
  assert.equal(status.kind, "known");
  if (status.kind === "known") {
    assert.equal(status.snapshot.status, "failed");
    assert.equal(status.snapshot.error?.code, "worker_error");
  }

  const base = createInMemoryResearchArtifactStore();
  const lostRunner = controlledRunner();
  const lostPort = makePort(lostRunner, {
    artifacts: {
      async get(taskId) {
        return base.get(taskId);
      },
      async put(record) {
        if (record.status === "failed") {
          throw new Error("terminal write failed");
        }
        await base.put(record);
      },
    },
  });
  await lostPort.start(startRequest());
  assert.equal(
    await lostPort.declareWorkerLost("task_1", "epoch_current"),
    null
  );
});

test("default generators, fallback failures, and lost writes are handled", async () => {
  const runner = controlledRunner();
  const artifacts = createInMemoryResearchArtifactStore();
  const port = createSubagentExecutionPort({
    runner,
    artifacts,
    resolveWork: () => spec,
  });
  await port.start(startRequest());
  runner.resolveNext(outcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await port.getStatus("task_1")).kind, "known");

  const fallbackRunner = controlledRunner();
  const fallbackPort = makePort(fallbackRunner);
  await fallbackPort.start(startRequest());
  fallbackRunner.resolveNext({
    ...outcome(),
    status: "failed",
    report: undefined,
    failure: undefined,
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const fallback = await fallbackPort.getStatus("task_1");
  assert.equal(fallback.kind, "known");
  if (fallback.kind === "known") {
    assert.equal(fallback.snapshot.error?.code, "failed");
  }

  const events: string[] = [];
  const terminalRunner = controlledRunner();
  const terminalBase = createInMemoryResearchArtifactStore();
  const terminalPort = makePort(terminalRunner, {
    artifacts: {
      async get(taskId) {
        return terminalBase.get(taskId);
      },
      async put(record) {
        if (record.status === "completed") {
          throw new Error("terminal write failed");
        }
        await terminalBase.put(record);
      },
    },
  });
  terminalPort.subscribe((event) => events.push(event.type));
  await terminalPort.start(startRequest());
  terminalRunner.resolveNext(outcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(events, ["failed"]);
  const terminalStatus = await terminalPort.getStatus("task_1");
  assert.equal(terminalStatus.kind, "known");
  if (terminalStatus.kind === "known") {
    assert.equal(terminalStatus.snapshot.status, "failed");
    assert.equal(
      terminalStatus.snapshot.error?.code,
      "result_store_failed"
    );
  }

  const doubleFailRunner = controlledRunner();
  const doubleBase = createInMemoryResearchArtifactStore();
  const errors: unknown[] = [];
  const doublePort = makePort(doubleFailRunner, {
    artifacts: {
      async get(taskId) {
        return doubleBase.get(taskId);
      },
      async put(record) {
        if (record.artifact !== undefined || record.status === "failed") {
          throw new Error("everything failed");
        }
        await doubleBase.put(record);
      },
    },
    onError: (error) => errors.push(error),
  });
  await doublePort.start(startRequest());
  doubleFailRunner.resolveNext(outcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(errors.length >= 2, true);

  const staleRunner = controlledRunner();
  const staleBase = createInMemoryResearchArtifactStore();
  const stalePort = makePort(staleRunner, { artifacts: staleBase });
  await stalePort.start(startRequest());
  const stored = await staleBase.get("task_1");
  assert.notEqual(stored, null);
  await staleBase.put({ ...stored!, workerEpoch: "other_epoch" });
  staleRunner.resolveNext(outcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await stalePort.getStatus("task_1")).kind, "unknown");

  const readAfterStart: ResearchArtifactStore = (() => {
    let reads = 0;
    const base = createInMemoryResearchArtifactStore();
    return {
      async get(taskId) {
        reads += 1;
        if (reads > 1) {
          throw new Error("late read failed");
        }
        return base.get(taskId);
      },
      async put(record) {
        await base.put(record);
      },
    };
  })();
  const readErrors: unknown[] = [];
  const readRunner = controlledRunner();
  const readPort = makePort(readRunner, {
    artifacts: readAfterStart,
    onError: (error) => readErrors.push(error),
  });
  await readPort.start(startRequest());
  readRunner.resolveNext(outcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(readErrors.length, 1);

  const lostBase = createInMemoryResearchArtifactStore();
  const lostRunner2 = controlledRunner();
  const writingPort = makePort(lostRunner2, { artifacts: lostBase });
  await writingPort.start(startRequest());
  const restartPort = createSubagentExecutionPort({
    runner: lostRunner2,
    artifacts: {
      async get(taskId) {
        return lostBase.get(taskId);
      },
      async put() {
        throw new Error("lost write failed");
      },
    },
    resolveWork: () => spec,
    clock: () => 1_000,
    generateId: () => "id",
    generateEpoch: () => "epoch_current",
  });
  assert.equal(
    await restartPort.declareWorkerLost("task_1", "epoch_current"),
    null
  );
});

test("per-task serialization prevents duplicate workers and terminal regression", async () => {
  const runner = controlledRunner();
  const port = makePort(runner);
  assert.equal(Object.isFrozen(port.binding), true);
  const [first, second] = await Promise.all([
    port.start(startRequest()),
    port.start(startRequest()),
  ]);
  assert.equal(first.kind, "accepted");
  assert.equal(second.kind, "accepted");
  assert.equal(runner.calls.length, 1);
  runner.resolveNext(outcome());
  await new Promise((resolve) => setTimeout(resolve, 5));

  const raceRunner = controlledRunner();
  const base = createInMemoryResearchArtifactStore();
  let delayed: {
    resolve: (record: ResearchExecutionRecord | null) => void;
  } | undefined;
  let delayNext = false;
  const raceStore: ResearchArtifactStore = {
    async get(taskId) {
      if (delayNext) {
        delayNext = false;
        return new Promise((resolve) => {
          delayed = { resolve };
        });
      }
      return base.get(taskId);
    },
    async put(record) {
      await base.put(record);
    },
  };
  const racePort = makePort(raceRunner, { artifacts: raceStore });
  await racePort.start(startRequest());
  delayNext = true;
  raceRunner.resolveNext(outcome());
  await new Promise((resolve) => setTimeout(resolve, 2));
  const cancelWhileFinishing = racePort.cancel("task_1", {
    requestId: "c1",
    reason: "race",
  });
  await new Promise((resolve) => setTimeout(resolve, 2));
  const current = await base.get("task_1");
  delayed?.resolve(current);
  const cancelReply = await cancelWhileFinishing;
  assert.equal(cancelReply.kind, "terminal");
  if (cancelReply.kind === "terminal") {
    assert.equal(cancelReply.snapshot.status, "completed");
  }
  const finalRecord = await base.get("task_1");
  assert.equal(finalRecord?.status, "completed");

  const unavailableStore: ResearchArtifactStore = {
    async get() {
      throw new Error("store unavailable");
    },
    async put() {
      throw new Error("store unavailable");
    },
  };
  const unavailablePort = makePort(controlledRunner(), {
    artifacts: unavailableStore,
  });
  assert.equal(
    (await unavailablePort.getStatus("task_1")).kind,
    "unknown"
  );
  assert.equal(
    (await unavailablePort.cancel("task_1", {
      requestId: "c1",
      reason: "no",
    })).kind,
    "unsupported"
  );
});

test("existing manifests must match binding, capability, and fingerprint", async () => {
  const runner = controlledRunner();
  const artifacts = createInMemoryResearchArtifactStore();
  const port = makePort(runner, { artifacts });
  const baseRecord: ResearchExecutionRecord = {
    taskId: "foreign",
    fingerprint: "fp_1",
    origin: {
      sessionId: "ses_parent",
      turnId: "turn",
      runId: "run",
      toolCallId: "call",
    },
    binding: SUBAGENT_COMPUTE_BINDING,
    capability: SUBAGENT_RESEARCH_CAPABILITY,
    acceptedAt: 1,
    updatedAt: 1,
    revision: 1,
    status: "running",
    workerEpoch: "epoch",
    specDigest: "digest",
    generation: 1,
    grantDelegationId: "delegation_1",
    grantAuthorizationVersion: "v1",
    profileProvider: "fake",
    profileModel: "model-a",
    profileMode: "fast",
    summary: "existing",
  };
  await artifacts.put({
    ...baseRecord,
    binding: { portId: "other", scopeId: "compute" },
  });
  const bindingReply = await port.start(
    startRequest({ executionId: "foreign" })
  );
  assert.equal(bindingReply.kind, "rejected");
  if (bindingReply.kind === "rejected") {
    assert.equal(bindingReply.code, "binding_mismatch");
  }

  await artifacts.put({
    ...baseRecord,
    capability: "other",
  });
  const capabilityReply = await port.start(
    startRequest({ executionId: "foreign" })
  );
  assert.equal(capabilityReply.kind, "rejected");
  if (capabilityReply.kind === "rejected") {
    assert.equal(capabilityReply.code, "invalid_capability");
  }

  await artifacts.put(baseRecord);
  const fingerprintReply = await port.start(
    startRequest({ executionId: "foreign", requestFingerprint: "other" })
  );
  assert.equal(fingerprintReply.kind, "rejected");
  if (fingerprintReply.kind === "rejected") {
    assert.equal(fingerprintReply.code, "fingerprint_mismatch");
  }
});

test("concurrent different starts serialize to one worker", async () => {
  const runner = controlledRunner();
  const port = makePort(runner);
  const results = await Promise.all([
    port.start(startRequest({ requestFingerprint: "fp_a" })),
    port.start(startRequest({ requestFingerprint: "fp_b" })),
  ]);
  assert.equal(
    results.filter((result) => result.kind === "accepted").length,
    1
  );
  assert.equal(
    results.filter(
      (result) =>
        result.kind === "rejected" &&
        result.code === "fingerprint_mismatch"
    ).length,
    1
  );
  assert.equal(runner.calls.length, 1);
  runner.resolveNext(outcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
});

test("aborts during work resolution and store read failures are handled", async () => {
  const runner = controlledRunner();
  const artifacts = createInMemoryResearchArtifactStore();
  const controller = new AbortController();
  let releases = 0;
  const abortingPort = createSubagentExecutionPort({
    runner,
    artifacts,
    resolveWork: () => {
      controller.abort();
      return {
        ...spec,
        resources: resources(() => {
          releases += 1;
        }),
      };
    },
    clock: () => 1_000,
    generateId: () => "id",
    generateEpoch: () => "epoch",
  });
  const abortedReply = await abortingPort.start(
    startRequest(),
    controller.signal
  );
  assert.equal(abortedReply.kind, "rejected");
  if (abortedReply.kind === "rejected") {
    assert.equal(abortedReply.code, "cancelled");
  }
  assert.equal(releases, 1);
  assert.equal(runner.calls.length, 0);

  let reads = 0;
  const flaky: ResearchArtifactStore = {
    async get(taskId) {
      reads += 1;
      if (reads >= 3) {
        throw new Error("late store read failed");
      }
      return artifacts.get(taskId);
    },
    async put(record) {
      await artifacts.put(record);
    },
  };
  const errors: unknown[] = [];
  const flakyPort = makePort(runner, {
    artifacts: flaky,
    onError: (error) => errors.push(error),
  });
  await flakyPort.start(startRequest());
  runner.resolveNext(outcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(errors.length >= 1, true);

  const failingDeclare = makePort(controlledRunner(), {
    artifacts: {
      async get() {
        throw new Error("declare read failed");
      },
      async put() {},
    },
  });
  assert.equal(
    await failingDeclare.declareWorkerLost("task_1", "epoch_current"),
    null
  );
});

function racedRecord(
  overrides: Partial<ResearchExecutionRecord> = {}
): ResearchExecutionRecord {
  return {
    taskId: "task_1",
    fingerprint: "fp_1",
    origin: {
      sessionId: "ses_parent",
      turnId: "turn",
      runId: "run",
      toolCallId: "call",
    },
    binding: SUBAGENT_COMPUTE_BINDING,
    capability: SUBAGENT_RESEARCH_CAPABILITY,
    acceptedAt: 1,
    updatedAt: 1,
    revision: 1,
    status: "running",
    workerEpoch: "epoch",
    specDigest: "digest",
    generation: 1,
    grantDelegationId: "delegation_1",
    grantAuthorizationVersion: "v1",
    profileProvider: "fake",
    profileModel: "model-a",
    profileMode: "fast",
    summary: "raced",
    ...overrides,
  };
}

function racingStore(record: ResearchExecutionRecord): ResearchArtifactStore {
  const base = createInMemoryResearchArtifactStore();
  let gets = 0;
  return {
    async get(taskId) {
      gets += 1;
      if (gets === 2) {
        return record;
      }
      return base.get(taskId);
    },
    async put(recordToStore) {
      await base.put(recordToStore);
    },
  };
}

test("admission double-checks raced manifests for binding and capability", async () => {
  const cases: Array<{
    name: string;
    record: ResearchExecutionRecord;
    code: string;
  }> = [
    {
      name: "foreign binding",
      record: racedRecord({
        binding: { portId: "other", scopeId: "compute" },
      }),
      code: "binding_mismatch",
    },
    {
      name: "foreign capability",
      record: racedRecord({ capability: "other" }),
      code: "invalid_capability",
    },
    {
      name: "changed fingerprint",
      record: racedRecord({ fingerprint: "other" }),
      code: "fingerprint_mismatch",
    },
  ];
  for (const item of cases) {
    const runner = controlledRunner();
    const port = makePort(runner, {
      artifacts: racingStore(item.record),
    });
    const result = await port.start(startRequest());
    assert.equal(result.kind, "rejected", item.name);
    if (result.kind === "rejected") {
      assert.equal(result.code, item.code, item.name);
    }
    assert.equal(runner.calls.length, 0, item.name);
  }
});

test("a throwing clock during terminal handling is isolated", async () => {
  const runner = controlledRunner();
  let calls = 0;
  const errors: unknown[] = [];
  const port = createSubagentExecutionPort({
    runner,
    artifacts: createInMemoryResearchArtifactStore(),
    resolveWork: () => spec,
    clock: () => {
      calls += 1;
      if (calls >= 2) {
        throw new Error("clock failed");
      }
      return 1_000;
    },
    generateId: () => "id",
    generateEpoch: () => "epoch",
    onError: (error) => errors.push(error),
  });
  await port.start(startRequest());
  runner.resolveNext(outcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(errors.length >= 1, true);
});

test("double store failure keeps a volatile terminal and read failures free the worker slot", async () => {
  const doubleRunner = controlledRunner();
  const doubleBase = createInMemoryResearchArtifactStore();
  const events: string[] = [];
  let doubleStoreDown = false;
  const doublePort = makePort(doubleRunner, {
    artifacts: {
      async get(taskId) {
        if (doubleStoreDown) {
          throw new Error("store is down");
        }
        return doubleBase.get(taskId);
      },
      async put(record) {
        if (record.artifact !== undefined || record.status === "failed") {
          throw new Error("store is down");
        }
        await doubleBase.put(record);
      },
    },
  });
  doublePort.subscribe((event) => events.push(event.type));
  await doublePort.start(startRequest());
  doubleRunner.resolveNext(outcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(events, ["failed"]);
  const volatileWhileUp = await doublePort.getStatus("task_1");
  assert.equal(
    volatileWhileUp.kind === "known"
      ? volatileWhileUp.snapshot.status
      : undefined,
    "failed"
  );
  const volatileLostWhileUp = await doublePort.declareWorkerLost(
    "task_1",
    "epoch_current"
  );
  assert.equal(volatileLostWhileUp?.status, "failed");
  doubleStoreDown = true;
  const volatileStatus = await doublePort.getStatus("task_1");
  assert.equal(volatileStatus.kind, "known");
  if (volatileStatus.kind === "known") {
    assert.equal(volatileStatus.snapshot.status, "failed");
    assert.equal(
      volatileStatus.snapshot.error?.code,
      "result_store_failed"
    );
  }
  const volatileLost = await doublePort.declareWorkerLost(
    "task_1",
    "epoch_current"
  );
  assert.equal(volatileLost?.status, "failed");

  const readRunner = controlledRunner();
  const readBase = createInMemoryResearchArtifactStore();
  let failReads = false;
  const readPort = makePort(readRunner, {
    artifacts: {
      async get(taskId) {
        if (failReads) {
          throw new Error("transient read failure");
        }
        return readBase.get(taskId);
      },
      async put(record) {
        await readBase.put(record);
      },
    },
  });
  await readPort.start(startRequest());
  failReads = true;
  readRunner.resolveNext(outcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  failReads = false;
  const orphan = await readPort.getStatus("task_1");
  assert.equal(orphan.kind, "unknown");
  const lost = await readPort.declareWorkerLost(
    "task_1",
    "epoch_current"
  );
  assert.equal(lost?.status, "failed");
  assert.equal(lost?.error?.code, "worker_lost");
});
