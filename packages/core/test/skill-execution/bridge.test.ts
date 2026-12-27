import assert from "node:assert/strict";
import test from "node:test";

import {
  computeFixedDescriptionFingerprint,
  type FixedExecutionDescription,
} from "@ludensagent/capabilities/resolution/fixed-description";
import {
  createSkillResolver,
  type ResolveResult,
  type SequencePlan,
  type TrustedResolveEnvironment,
} from "@ludensagent/capabilities/resolution";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  createSkillRegistry,
  type RegistryContext,
  type SkillDefinitionInput,
} from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import type {
  ContractDefinition,
  SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
import type {
  AdapterOperationProgress,
  AdapterOperationRequest,
  AdapterOperationResult,
  BaseImplementationIdentity,
  SkillAdapterPort,
  SkillExecutionRuntime,
  SkillGrantAuthority,
} from "@ludensagent/execution";
import {
  createToolHandleStore,
  type ToolHandleStore,
} from "@ludensagent/core/extensions/tool-projection.ts";
import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
  deriveMaterialRef,
} from "@ludensagent/execution";
import {
  createExecutionNoticeBridge,
  createExecutionRuntime,
  createInMemoryExecutionJournal,
} from "@ludensagent/core/execution";
import type { MindEvent } from "@ludensagent/core/events/types.ts";
import type {
  ExecutionControlRecord,
  ExecutionRuntime,
  ExecutionStatus,
} from "@ludensagent/core/execution";
import { deriveIdempotencyKey } from "@ludensagent/core/execution/journal.ts";
import {
  SKILL_CANCEL_TOOL_NAME,
  SKILL_EXECUTE_TOOL_NAME,
  SKILL_RESULT_TOOL_NAME,
  SKILL_SEQUENCE_TOOL_NAME,
  SKILL_STATUS_TOOL_NAME,
  canonicalJson,
  createSkillExecutionPort,
  createSkillExecutionTools,
  readSkillStartArguments,
} from "@ludensagent/core/skill-execution";
import type { SkillExecutionRuntimePort } from "@ludensagent/core/skill-execution";
import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import type { ToolCallContext } from "@ludensagent/core/tools/types.ts";

const SESSION = "session-1";
const REF: SkillRef = {
  namespace: "example.game",
  skillId: "gather",
  version: "1.0.0",
  contentHash: "hash-gather-1",
};
const IMPLEMENTATION: BaseImplementationIdentity = {
  registrationId: "reg-1",
  providerRegistrationRevision: "rev-1",
  bindingKey: "binding.gather",
  implementationId: "impl.gather",
  implementationVersion: "1.0.0",
};

function fixedDescription(): FixedExecutionDescription {
  const node = {
    ref: REF,
    kind: "base" as const,
    gameVersionRequirement: {
      type: "exact" as const,
      scheme: "example.semver",
      value: "1.0.0",
    },
    versionMatch: { status: "compatible" as const },
    base: {
      registrationId: "reg-1",
      providerId: "provider.example",
      providerRegistrationRevision: "rev-1",
      contract: { id: "example.contract", version: "1" },
      implementation: {
        bindingKey: "binding.gather",
        implementationId: "impl.gather",
        implementationVersion: "1.0.0",
      },
      bindingAvailability: "available" as const,
    },
  };
  const body = {
    format: "ludens.fixed-execution" as const,
    schemaVersion: 1 as const,
    root: REF,
    closureFingerprint: `sha256:${"b".repeat(64)}`,
    order: [REF],
    nodes: [node],
    edges: [],
    inputs: { target: "tree" },
    environment: {
      actualGameVersion: { scheme: "example.semver", value: "1.0.0" },
      environmentRevision: "env-r1",
      allowedNamespaces: ["example.game"],
    },
    authorization: {
      grantRef: "grant-1",
      requiredNamespaces: ["example.game"],
      allowedNamespaces: ["example.game"],
    },
    budget: {
      request: {
        closureNodes: 1,
        maxDepth: 0,
        maxCalls: 0,
        maxLoopIterations: 0,
        runtimeEnforcementRequired: false,
      },
      granted: {
        budgetRef: "budget-1",
        maxClosureNodes: 10,
        maxDepth: 4,
        maxCalls: 8,
        maxLoopIterations: 8,
      },
    },
    validator: { validatorId: "validator.test", validatorVersion: "1" },
  };
  return {
    ...body,
    fingerprint: computeFixedDescriptionFingerprint(body),
  };
}

function completedResult(
  request: AdapterOperationRequest,
): AdapterOperationResult {
  return {
    operationId: request.operationId,
    status: "completed",
    summary: "gathered",
    observedAt: 1_000,
    evidence: [
      { ref: "evidence:1", kind: "observation", observedAt: 1_000 },
    ],
    consumedEffects: [],
    effectsKnown: true,
    output: { gathered: 1 },
  };
}

interface Fixture {
  readonly tools: ReturnType<typeof createSkillExecutionTools>;
  readonly execution: ExecutionRuntime;
  readonly port: ReturnType<typeof createSkillExecutionPort>;
  readonly adapter: SkillAdapterPort;
  readonly invocations: string[];
  readonly journal: ReturnType<typeof createInMemoryExecutionJournal>;
  readonly store: ReturnType<typeof createInMemoryExecutionMaterialStore>;
  readonly refs: unknown[];
  readonly access: { sessionId: string; actor: "agent" };
}

function fixture(
  options: {
    readonly invoke?: (
      request: AdapterOperationRequest,
    ) => Promise<AdapterOperationResult>;
    readonly validateInputs?: SkillAdapterPort["validateInputs"];
    readonly resolve?: (
      ref: SkillRef,
      inputs: unknown,
      env: TrustedResolveEnvironment,
    ) => Promise<ResolveResult>;
    readonly resolveSequence?: (
      plan: SequencePlan,
      env: TrustedResolveEnvironment,
    ) => Promise<ResolveResult>;
    readonly environmentError?: Error;
    readonly grantAuthority?: SkillGrantAuthority;
    readonly storeCreateError?: Error;
    readonly materialConflict?: boolean;
    readonly cancelOutcome?: "unconfirmed" | "unsupported";
    readonly cancelError?: Error;
    readonly executionOverrides?: Partial<Pick<ExecutionRuntime, "cancel" | "getStatus" | "start">>;
    readonly cancelSettleWaitMs?: number;
    readonly continuationStatus?: SkillExecutionRuntime["getStatus"];
    readonly readResult?: SkillExecutionRuntime["readResult"];
    readonly noClock?: boolean;
    readonly clock?: () => number;
    readonly terminalWaitMs?: number;
    readonly shouldYieldWait?: (
      sessionId: string,
      sinceMs: number,
    ) => Promise<boolean> | boolean;
    readonly includeFocusRefArgument?: boolean;
    readonly handles?: Pick<ToolHandleStore, "resolveSkillRef">;
    readonly getActiveContinuation?: () => {
      readonly executionId: string;
      readonly skillLabel: string;
      readonly kind?: "continuation" | "standing_order";
    } | null;
    readonly getActiveExecution?: () =>
      | Promise<{ readonly executionId: string; readonly label?: string } | null>
      | { readonly executionId: string; readonly label?: string }
      | null;
    readonly queueNextToolName?: string;
    readonly cancelActiveContinuation?: (
      executionId: string,
      reason: string,
    ) => Promise<boolean>;
    readonly expectedEffects?: readonly {
      readonly effectKey: string;
      readonly amount: number;
    }[];
    readonly portEffectLimits?: readonly {
      readonly effectKey: string;
      readonly amount: number;
    }[];
    readonly adapterEffects?: readonly {
      readonly effectKey: string;
      readonly amount: number;
    }[];
    readonly progress?: (
      operationId: string,
    ) => readonly AdapterOperationProgress[];
    readonly bindingReadOnly?: boolean;
    readonly extraBindings?: TrustedResolveEnvironment["bindings"];
  } = {},
): Fixture {
  const baseStore = createInMemoryExecutionMaterialStore();
  const store = options.storeCreateError !== undefined
    ? {
        ...baseStore,
        async create(): Promise<never> {
          throw options.storeCreateError;
        },
      }
    : options.materialConflict === true
      ? {
          ...baseStore,
          async create() {
            return {
              kind: "conflict" as const,
              reason: "conflict",
              executionIds: [],
            };
          },
        }
      : baseStore;
  const l4 = createSkillExecutionRuntime({
    store,
    clock: options.noClock === true ? () => Date.now() : () => 4_000,
  });
  const invocations: string[] = [];
  const adapterEffects = options.adapterEffects;
  const progressListeners = new Map<
    string,
    (event: AdapterOperationProgress) => void
  >();
  const adapter: SkillAdapterPort = {
    binding: { portId: "port.test", scopeId: "scope.test" },
    validateInputs: options.validateInputs,
    subscribeOperationProgress(operationId, listener) {
      progressListeners.set(operationId, listener);
      return () => progressListeners.delete(operationId);
    },
    async getEnvironment() {
      if (options.environmentError !== undefined) {
        throw options.environmentError;
      }
      return {
        adapterId: "adapter.test",
        gameId: "example",
        gameVersion: { scheme: "example.semver", value: "1.0.0" },
        environmentRevision: "env-r1",
      };
    },
    async getBaseImplementation() {
      return {
        identity: IMPLEMENTATION,
        ...(adapterEffects === undefined
          ? {}
          : { declareEffects: () => [...adapterEffects] }),
        invoke: async (request) => {
          invocations.push(request.operationId);
          const listener = progressListeners.get(request.operationId);
          for (const event of options.progress?.(request.operationId) ?? []) {
            listener?.(event);
          }
          return (options.invoke ?? completedResult)(request);
        },
      };
    },
  };
  const grantAuthority: SkillGrantAuthority =
    options.grantAuthority ?? {
      async check(request) {
        return {
          allowed: true,
          grantRef: request.grantRef,
          allowedNamespaces: [...request.requiredNamespaces],
        };
      },
    };
  const description = fixedDescription();
  const journal = createInMemoryExecutionJournal();
  const refs: unknown[] = [];
  let counter = 0;
  const port = createSkillExecutionPort({
    runtime: l4,
    materialStore: store,
    adapter,
    grantAuthority,
    ...(options.portEffectLimits === undefined
      ? {}
      : { effectLimits: options.portEffectLimits }),
    clock: () => 3_000,
  });
  const execution = createExecutionRuntime({
    port,
    journal,
    originValidator: {
      async validate() {
        return { valid: true };
      },
    },
    sessions: {
      async recordExecutionRef(ref) {
        refs.push(ref);
      },
    },
    clock: options.noClock === true ? () => Date.now() : () => 3_000,
    generateExecutionId: () => `exec-${(counter += 1)}`,
  });
  const toolExecution: ExecutionRuntime =
    options.cancelError !== undefined
      ? {
          ...execution,
          async cancel() {
            throw options.cancelError;
          },
        }
      : options.cancelOutcome === undefined
        ? execution
        : {
            ...execution,
            async cancel() {
              return options.cancelOutcome === "unconfirmed"
                ? {
                    kind: "unconfirmed",
                    executionId: "exec-x",
                    reason: "stub",
                  }
                : { kind: "unsupported", reason: "stub" };
            },
          };
  const tools = createSkillExecutionTools({
    execution: { ...toolExecution, ...options.executionOverrides },
    ...(options.cancelSettleWaitMs === undefined
      ? {}
      : { cancelSettleWaitMs: options.cancelSettleWaitMs }),
    includeFocusRefArgument: options.includeFocusRefArgument,
    runtime: {
      readResult: options.readResult ?? l4.readResult,
      ...(options.continuationStatus === undefined ? {} : { getStatus: options.continuationStatus }),
    },
    materialStore: store,
    adapter,
    ...(options.getActiveContinuation === undefined
      ? {}
      : { getActiveContinuation: options.getActiveContinuation }),
    ...(options.getActiveExecution === undefined
      ? {}
      : { getActiveExecution: options.getActiveExecution }),
    ...(options.queueNextToolName === undefined
      ? {}
      : { queueNextToolName: options.queueNextToolName }),
    ...(options.cancelActiveContinuation === undefined
      ? {}
      : { cancelActiveContinuation: options.cancelActiveContinuation }),
    resolve: {
      resolve:
        options.resolve ??
        (async () => ({ status: "resolved", description })),
      resolveSequence:
        options.resolveSequence ??
        (async () => ({ status: "resolved", description })),
    },
    environmentFor: async () => ({
      actualGameVersion: { scheme: "example.semver", value: "1.0.0" },
      environmentRevision: "env-r1",
      allowedNamespaces: ["example.game"],
      bindings: [
        {
          bindingKey: "binding.gather",
          implementationId: "impl.gather",
          implementationVersion: "1.0.0",
          available: true,
          ...(options.bindingReadOnly === undefined
            ? {}
            : { readOnly: options.bindingReadOnly }),
        },
        ...(options.extraBindings ?? []),
      ],
      authorization: {
        grantRef: "grant-1",
        allowedNamespaces: ["example.game"],
      },
      budget: {
        budgetRef: "budget-1",
        maxClosureNodes: 10,
        maxDepth: 4,
        maxCalls: 8,
        maxLoopIterations: 8,
      },
    }),
    ...(options.expectedEffects === undefined
      ? {}
      : { expectedEffects: options.expectedEffects }),
    ...(options.handles === undefined ? {} : { handles: options.handles }),
    ...(options.terminalWaitMs === undefined
      ? {}
      : { terminalWaitMs: options.terminalWaitMs }),
    ...(options.shouldYieldWait === undefined
      ? {}
      : { shouldYieldWait: options.shouldYieldWait }),
    ...(options.noClock === true
      ? {}
      : { clock: options.clock ?? (() => 3_000) }),
  });
  return {
    tools,
    execution,
    port,
    adapter,
    invocations,
    journal,
    store,
    refs,
    access: { sessionId: SESSION, actor: "agent" },
  };
}

function context(sessionId = SESSION): ToolCallContext {
  return {
    sessionId,
    turnId: "turn-1",
    runId: "run-1",
    toolCallId: "call-1",
    signal: new AbortController().signal,
  };
}

function tool(
  tools: Fixture["tools"],
  name: string,
) {
  const found = tools.find((entry) => entry.name === name);
  assert.ok(found !== undefined, `tool ${name} is missing`);
  return found;
}

async function waitForStatus(
  fixtureValue: Fixture,
  executionId: string,
  expected: ExecutionStatus,
): Promise<void> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const snapshot = await fixtureValue.execution.getStatus(
      executionId,
      fixtureValue.access,
    );
    if (snapshot.status === expected) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for ${expected}; last ${snapshot.status}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("an important adapter milestone reaches the control journal as a notice", async () => {
  const value = fixture({
    progress: (operationId) => [
      {
        operationId,
        sequence: 1,
        eventId: `${operationId}:1`,
        occurredAt: 3_500,
        environmentRevision: "env-r1",
        stage: "near_end",
        summary: "the delegation is still running near its time budget",
        important: true,
      },
      {
        operationId,
        sequence: 2,
        eventId: `${operationId}:2`,
        occurredAt: 3_600,
        environmentRevision: "env-r1",
        summary: "ordinary progress after the milestone",
      },
    ],
  });
  const result = await tool(value.tools, SKILL_EXECUTE_TOOL_NAME).handler(
    { skill: REF, inputs: { target: "tree" } },
    context(),
  );
  const executionId = result.externalExecutionId!;
  await waitForStatus(value, executionId, "completed");
  let notices: ExecutionControlRecord["notifications"] = [];
  const deadline = Date.now() + 2_000;
  while (Date.now() <= deadline) {
    const record = await value.journal.get(executionId);
    notices = record?.notifications ?? [];
    if (notices.some((entry) => entry.notice.type === "important_event")) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(
    notices.some((entry) => entry.notice.type === "important_event"),
    "timed out waiting for the important notice",
  );
  const important = notices.filter(
    (entry) => entry.notice.type === "important_event",
  );
  assert.equal(important.length, 1);
  assert.equal(
    important[0]?.notice.summary,
    "the delegation is still running near its time budget",
  );
  assert.equal(important[0]?.notice.executionId, executionId);
  assert.equal(
    notices.filter((entry) => entry.notice.type === "completed").length,
    1,
  );
  // One important milestone plus the terminal notice: the ordinary progress
  // event created no control notice.
  assert.equal(notices.length, 2);
  await value.execution.shutdown();
});

test("stable tools resolve, persist material before P6, and report", async () => {
  const value = fixture();
  const names = value.tools.map((entry) => entry.name);
  assert.deepEqual(names, [
    SKILL_EXECUTE_TOOL_NAME,
    SKILL_SEQUENCE_TOOL_NAME,
    SKILL_STATUS_TOOL_NAME,
    SKILL_CANCEL_TOOL_NAME,
    SKILL_RESULT_TOOL_NAME,
  ]);
  const sequence = tool(value.tools, SKILL_SEQUENCE_TOOL_NAME);
  assert.match(sequence.description, /onError: 'continue'.*remaining independent steps after a failure/);
  assert.match(sequence.description, /onError: 'stop'.*dependent chains at the first failure/);
  const execute = tool(value.tools, SKILL_EXECUTE_TOOL_NAME);
  assert.equal(execute.executionMode, "long_running");
  assert.equal(execute.externalExecutionOwner, "p6");

  const result = await execute.handler(
    { skill: REF, inputs: { target: "tree" } },
    context(),
  );
  assert.equal(
    result.status,
    "running",
    `${JSON.stringify(result.metadata)} ${result.content}`,
  );
  assert.ok(result.externalExecutionId !== undefined);
  const executionId = result.externalExecutionId!;
  await waitForStatus(value, executionId, "completed");

  const status = await tool(
    value.tools,
    SKILL_STATUS_TOOL_NAME,
  ).handler({ executionId }, context());
  assert.equal(status.status, "completed");
  const refs = status.metadata?.resultRefs as string[] | undefined;
  assert.equal(refs?.length, 1);
  assert.ok(refs?.[0]?.startsWith("execution:mat_"));
  const material = await value.store.findByExecutionId(executionId);
  assert.equal(material?.report.status, "completed");

  const resultPage = await tool(
    value.tools,
    SKILL_RESULT_TOOL_NAME,
  ).handler({ executionId, maxBytes: 120 }, context());
  assert.equal(resultPage.status, "completed");
  assert.equal(resultPage.metadata?.complete, false);
  assert.equal(resultPage.metadata?.truncated, true);
  assert.equal(resultPage.metadata?.completeness, "complete");
  assert.match(String(resultPage.metadata?.sha256), /^sha256:[0-9a-f]{64}$/);
  assert.ok(
    Number(resultPage.metadata?.totalBytes) >
      Number(resultPage.metadata?.byteLength),
  );
  assert.ok(resultPage.metadata?.cursor !== undefined);

  let cursor = resultPage.metadata?.cursor as string | undefined;
  let assembled = resultPage.content;
  while (cursor !== undefined) {
    const page = await tool(value.tools, SKILL_RESULT_TOOL_NAME).handler(
      { executionId, cursor, maxBytes: 120 },
      context(),
    );
    assembled += page.content;
    cursor = page.metadata?.cursor as string | undefined;
  }
  assert.ok(assembled.includes("\"status\":\"completed\""));

  const record = await value.journal.get(executionId);
  const notices = record?.notifications ?? [];
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.notice.type, "completed");
  assert.ok(
    notices[0]?.notice.resultRefs[0]?.startsWith("execution:mat_"),
  );
  await value.execution.getStatus(executionId, value.access);
  const repeated = await value.journal.get(executionId);
  assert.equal(repeated?.notifications.length, 1);
  await value.execution.shutdown();
});

test("result cursors go stale when the report revision changes", async () => {
  const value = fixture();
  const result = await tool(
    value.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  const executionId = result.externalExecutionId!;
  await waitForStatus(value, executionId, "completed");
  const first = await tool(value.tools, SKILL_RESULT_TOOL_NAME).handler(
    { executionId, maxBytes: 120 },
    context(),
  );
  const cursor = first.metadata?.cursor;
  assert.equal(typeof cursor, "string");

  const material = await value.store.findByExecutionId(executionId);
  assert.ok(material !== null);
  await value.store.update(
    {
      ...material,
      version: material.version + 1,
      updatedAt: material.updatedAt + 1,
      report: {
        ...material.report,
        evidenceRefs: [...material.report.evidenceRefs, "evidence:updated"],
      },
    },
    material.version,
  );

  const stale = await tool(value.tools, SKILL_RESULT_TOOL_NAME).handler(
    { executionId, cursor, maxBytes: 120 },
    context(),
  );
  assert.equal(stale.status, "failed");
  assert.equal(stale.metadata?.errorCode, "stale_cursor");
  await value.execution.shutdown();
});

test("the P6 record keeps the stable capability and the material matches", async () => {
  const value = fixture();
  const execute = tool(value.tools, SKILL_EXECUTE_TOOL_NAME);
  const result = await execute.handler(
    { skill: REF, inputs: { target: "tree" } },
    context(),
  );
  const executionId = result.externalExecutionId!;
  await waitForStatus(value, executionId, "completed");
  assert.ok(value.refs.length >= 1);
  for (const ref of value.refs as Array<{ capability: string }>) {
    assert.equal(ref.capability, SKILL_EXECUTE_TOOL_NAME);
  }
  const material = await value.store.findByExecutionId(executionId);
  assert.equal(material?.executionId, executionId);
  await value.execution.shutdown();
});

test("invalid bridge payloads fail before P6 starts", async () => {
  const value = fixture();
  const execute = tool(value.tools, SKILL_EXECUTE_TOOL_NAME);
  const extra = await execute.handler(
    {
      skill: REF,
      inputs: { target: "tree" },
      environmentRevision: "forged",
    },
    context(),
  );
  assert.equal(extra.status, "failed");
  assert.equal(extra.externalExecutionId, undefined);
  assert.equal(extra.metadata?.errorCode, "invalid_input");

  const list = await value.execution.list({
    access: value.access,
  });
  assert.deepEqual(list.items, []);
  await value.execution.shutdown();
});

test("a focus annotation preserves material and adapter admission failures", async (t) => {
  const { fingerprint: _fingerprint, ...body } = fixedDescription();
  const inputs = { target: "tree" };
  for (const [label, description, reason, checkedInputs] of [
    ["missing root skill", { ...body, nodes: [] }, /does not contain its root Skill/, []],
    ["mismatched material inputs", { ...body, inputs: null }, /does not match the persisted material/, []],
    ["adapter rejection", body, /the Adapter rejected the Skill inputs/, [inputs]],
  ] as const) {
    const checked: Readonly<Record<string, unknown>>[] = [];
    const value = fixture({
      resolve: async () => ({
        status: "resolved",
        description: {
          ...description,
          fingerprint: computeFixedDescriptionFingerprint(description),
        },
      }),
      async validateInputs(request) {
        checked.push(request.inputs);
        return { valid: false, issues: [] };
      },
    });
    t.after(() => value.execution.shutdown());
    const result = await tool(value.tools, SKILL_EXECUTE_TOOL_NAME).handler(
      { skill: REF, inputs, focusRef: "unrelated-item" },
      context(),
    );
    assert.equal(result.status, "failed", label);
    assert.match(result.content, reason, label);
    assert.deepEqual(checked, checkedInputs, label);
    assert.deepEqual(value.invocations, [], label);
  }
});

test("result reads are scoped to the owning session", async () => {
  const value = fixture();
  const execute = tool(value.tools, SKILL_EXECUTE_TOOL_NAME);
  const result = await execute.handler(
    { skill: REF, inputs: { target: "tree" } },
    context(),
  );
  const executionId = result.externalExecutionId!;
  await waitForStatus(value, executionId, "completed");
  const denied = await tool(value.tools, SKILL_RESULT_TOOL_NAME).handler(
    { executionId },
    context("other-session"),
  );
  assert.equal(denied.status, "failed");
  assert.equal(denied.metadata?.errorCode, "result_unavailable");
  await value.execution.shutdown();
});

test("cancel is reported as requested until the Adapter confirms", async () => {
  const value = fixture({
    invoke: async (request) =>
      new Promise((resolve) => {
        const finish = (): void =>
          resolve({
            ...completedResult(request),
            status: "cancelled",
            summary: "cancelled by adapter",
          });
        if (request.signal?.aborted === true) {
          finish();
          return;
        }
        request.signal?.addEventListener("abort", finish, { once: true });
      }),
  });
  const execute = tool(value.tools, SKILL_EXECUTE_TOOL_NAME);
  const result = await execute.handler(
    { skill: REF, inputs: { target: "tree" } },
    context(),
  );
  const executionId = result.externalExecutionId!;
  const cancelled = await tool(
    value.tools,
    SKILL_CANCEL_TOOL_NAME,
  ).handler({ executionId }, context());
  // The cancel request itself completed; the execution is not claimed as
  // cancelled and must not create a second P1 execution ref.
  assert.equal(cancelled.status, "completed");
  assert.equal(cancelled.metadata?.cancelState, "requested");
  await waitForStatus(value, executionId, "cancelled");
  await value.execution.shutdown();
});

test("missing L4 material fails closed while missing P6 record leaves the report readable", async () => {
  const value = fixture({
    invoke: async () => {
      throw new Error("transport closed");
    },
  });
  const started = await tool(
    value.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  const executionId = started.externalExecutionId!;
  await waitForStatus(value, executionId, "unknown");

  const emptyStore = createInMemoryExecutionMaterialStore();
  const l4Missing = createSkillExecutionRuntime({
    store: emptyStore,
    clock: () => 5_000,
  });
  const portMissing = createSkillExecutionPort({
    runtime: l4Missing,
    materialStore: emptyStore,
    adapter: value.adapter,
    grantAuthority: {
      async check(request) {
        return {
          allowed: true,
          grantRef: request.grantRef,
          allowedNamespaces: [...request.requiredNamespaces],
        };
      },
    },
    clock: () => 5_000,
  });
  const runningJournal = createInMemoryExecutionJournal();
  const origin = {
    sessionId: SESSION,
    turnId: "turn-1",
    runId: "run-1",
    toolCallId: "call-1",
  };
  const baseRecord: ExecutionControlRecord = {
    executionId,
    origin,
    binding: value.adapter.binding,
    capability: SKILL_EXECUTE_TOOL_NAME,
    idempotencyKey: "recovery-key",
    requestFingerprint: "recovery-fingerprint",
    resourceKeys: [],
    version: 0,
    phase: "prepared",
    createdAt: 1_000,
    updatedAt: 1_000,
    knowledge: "known",
    refSync: "none",
    notifications: [],
  };
  await runningJournal.reserve(baseRecord);
  await runningJournal.compareAndSet(
    {
      ...baseRecord,
      version: 1,
      phase: "accepted",
      updatedAt: 1_100,
      lastKnown: {
        executionId,
        status: "running",
        observedAt: 1_100,
        summary: "running",
      },
    },
    0,
  );
  const p6WithRecord = createExecutionRuntime({
    port: portMissing,
    journal: runningJournal,
    originValidator: {
      async validate() {
        return { valid: true };
      },
    },
    sessions: {
      async recordExecutionRef() {
        return undefined;
      },
    },
    clock: () => 5_000,
    generateExecutionId: () => "exec-missing-material",
  });
  const status = await p6WithRecord.getStatus(executionId, value.access);
  assert.equal(status.status, "unknown");
  assert.equal(
    (await runningJournal.get(executionId))?.knowledge,
    "unknown",
  );
  await p6WithRecord.shutdown();
  await l4Missing.shutdown();

  const recovered = recoveredHarness(value);
  const emptyJournal = createInMemoryExecutionJournal();
  const p6Empty = createExecutionRuntime({
    port: recovered.port,
    journal: emptyJournal,
    originValidator: {
      async validate() {
        return { valid: true };
      },
    },
    sessions: {
      async recordExecutionRef() {
        return undefined;
      },
    },
    clock: () => 5_000,
    generateExecutionId: () => "exec-empty-journal",
  });
  await assert.rejects(
    p6Empty.getStatus(executionId, value.access),
    (error: unknown) =>
      typeof error === "object" &&
      error !== null &&
      (error as { code?: string }).code === "execution_not_found",
  );
  const page = await recovered.l4.readResult({
    executionId,
    sessionId: SESSION,
    binding: value.adapter.binding,
  });
  assert.equal(page.status, "unknown");
  await p6Empty.shutdown();
  await recovered.execution.shutdown();
  await recovered.l4.shutdown();
  await value.execution.shutdown();
});

test("skill tools advertise the optional focus ref only in enabled schemas", async (t) => {
  for (const [mode, options] of [
    ["default", {}],
    ["disabled", { includeFocusRefArgument: false }],
    ["enabled", { includeFocusRefArgument: true }],
  ] as const) {
    const value = fixture(options);
    t.after(() => value.execution.shutdown());
    for (const name of [SKILL_EXECUTE_TOOL_NAME, SKILL_SEQUENCE_TOOL_NAME]) {
      const { parameters } = tool(value.tools, name);
      const label = `${name}, ${mode}`;
      const properties = parameters.properties as Record<string, unknown>;
      if (mode === "enabled") {
        assert.deepEqual(properties.focusRef, {
          oneOf: [{ type: "string" }, { type: "null" }],
          description: "Optional checklist item id (e.g. chk_1), 'detour', or 'survival' that this action serves.",
        }, label);
        assert.equal(parameters.additionalProperties, false, label);
        assert.ok(
          Array.isArray(parameters.required) && !parameters.required.includes("focusRef"),
          label,
        );
      } else {
        assert.doesNotMatch(JSON.stringify(parameters), /focusRef/, label);
      }
    }
  }
});

test("a terminal P6 Notice keeps resultRefs and is deliverable by the bridge", async () => {
  const value = fixture();
  const started = await tool(
    value.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  const executionId = started.externalExecutionId!;
  await waitForStatus(value, executionId, "completed");
  const record = await value.journal.get(executionId);
  const delivery = record?.notifications[0];
  assert.ok(delivery !== undefined);
  assert.ok(
    delivery.notice.resultRefs[0]?.startsWith("execution:mat_"),
  );

  let published: MindEvent | undefined;
  const bridge = createExecutionNoticeBridge({
    journal: value.journal,
    barrier: {
      async inspect() {
        return { state: "settled", receiptMessageId: "receipt-1" };
      },
    },
    events: {
      async publish(event) {
        published = event;
        return {
          eventId: event.id,
          accepted: true,
          duplicate: false,
          queueSize: 1,
        };
      },
      async process() {
        const event = published!;
        return {
          sessionId: SESSION,
          events: [event],
          decision: {
            wakeup: false,
            handling: "passive",
            urgency: "normal",
            interruptCurrentRun: false,
            deferred: false,
            eventIds: [event.id],
            reason: "passive notice",
          },
          observations: [],
          consumed: true,
          deferred: false,
        };
      },
      async evaluate() {
        throw new Error("evaluate is not used for a passive decision");
      },
      async wakeup() {
        throw new Error("wakeup is not used for a passive decision");
      },
    },
    context: (sessionId, now) => ({
      sessionId,
      now,
      sessionStatus: "active",
    }),
  });
  const result = await bridge.deliver(delivery.notice);
  assert.equal(result.stage, "observed");
  const payload = published?.payload as
    | { resultRefs?: string[] }
    | undefined;
  assert.ok(payload?.resultRefs?.[0]?.startsWith("execution:mat_"));
  if (result.stage === "observed") {
    assert.deepEqual(result.wakeup, {
      state: "not_required",
      reason: "passive notice",
    });
  }
  const settled = await bridge.deliver(delivery.notice);
  assert.equal(settled.stage, "observed");
  await value.execution.shutdown();
});

test("declared expected effects are recorded separately from observations", async () => {
  const value = fixture({
    expectedEffects: [{ effectKey: "item.wood", amount: 1 }],
  });
  const result = await tool(
    value.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  await waitForStatus(value, result.externalExecutionId!, "completed");
  const material = await value.store.findByExecutionId(
    result.externalExecutionId!,
  );
  assert.deepEqual(material?.report.expectedEffects, [
    { effectKey: "item.wood", amount: 1 },
  ]);
  assert.deepEqual(material?.report.observedEffects, []);
  await value.execution.shutdown();
});

test("the stable start payload rejects model-supplied environment fields", () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly value: Record<string, unknown>;
  }> = [
    { label: "skill missing", value: { inputs: {} } },
    { label: "skill not object", value: { skill: 1, inputs: {} } },
    {
      label: "skill extra field",
      value: { skill: { ...REF, latest: "yes" }, inputs: {} },
    },
    {
      label: "skill empty field",
      value: { skill: { ...REF, skillId: "" }, inputs: {} },
    },
    {
      label: "skill latest version",
      value: { skill: { ...REF, version: "latest" }, inputs: {} },
    },
    {
      label: "top-level environment",
      value: {
        skill: REF,
        inputs: {},
        environmentRevision: "forged",
      },
    },
    { label: "inputs array", value: { skill: REF, inputs: [] } },
    { label: "inputs null", value: { skill: REF, inputs: null } },
  ];
  for (const entry of cases) {
    assert.throws(
      () => readSkillStartArguments(entry.value),
      (error: unknown) =>
        error instanceof ExecutionError && error.code === "invalid_input",
      entry.label,
    );
  }
  assert.deepEqual(readSkillStartArguments({ skill: REF }).inputs, {});
});

test("the L4 port verifies capability, material, and request identity", async () => {
  const value = fixture();
  assert.deepEqual(value.port.binding, value.adapter.binding);

  const wrongCapability = await value.port.start({
    ...portRequest(),
    capability: "other__tool",
  });
  assert.equal(wrongCapability.kind, "rejected");
  if (wrongCapability.kind === "rejected") {
    assert.equal(wrongCapability.code, "binding_mismatch");
  }

  const missingMaterial = await value.port.start(portRequest());
  assert.equal(missingMaterial.kind, "rejected");
  if (missingMaterial.kind === "rejected") {
    assert.equal(missingMaterial.code, "material_missing");
  }

  const invalidArguments = await value.port.start({
    ...portRequest(),
    arguments: {
      skill: REF,
      inputs: { target: "tree" },
      executionId: "forged",
    },
  });
  assert.equal(invalidArguments.kind, "rejected");
  if (invalidArguments.kind === "rejected") {
    assert.equal(invalidArguments.code, "binding_mismatch");
  }

  const policy = await value.port.getStatus("missing");
  assert.equal(policy.kind, "known");
  if (policy.kind === "known") {
    assert.equal(policy.snapshot.status, "unknown");
  }
  const cancelMissing = await value.port.cancel("missing", {
    requestId: "r1",
    reason: "x",
  });
  assert.equal(cancelMissing.kind, "unsupported");

  const execute = tool(value.tools, SKILL_EXECUTE_TOOL_NAME);
  const started = await execute.handler(
    { skill: REF, inputs: { target: "tree" } },
    context(),
  );
  await waitForStatus(value, started.externalExecutionId!, "completed");
  const mismatch = await value.port.start({
    ...portRequest(),
    arguments: { skill: REF, inputs: { target: "other" } },
  });
  assert.equal(mismatch.kind, "rejected");
  if (mismatch.kind === "rejected") {
    assert.equal(mismatch.code, "binding_mismatch");
  }
  await value.execution.shutdown();
});

test("a terminal cancel without a readable status is reported unsupported", async () => {
  const value = fixture();
  const runtime: SkillExecutionRuntimePort = {
    async start() {
      throw new Error("start is not part of this scenario");
    },
    async getStatus() {
      return null;
    },
    async cancel() {
      return { kind: "terminal", executionId: "e", status: "cancelled" };
    },
    subscribe() {
      return () => undefined;
    },
  };
  const port = createSkillExecutionPort({
    runtime,
    materialStore: value.store,
    adapter: value.adapter,
    grantAuthority: {
      async check(request) {
        return {
          allowed: true,
          grantRef: request.grantRef,
          allowedNamespaces: [...request.requiredNamespaces],
        };
      },
    },
  });
  const reply = await port.cancel("e", { requestId: "r", reason: "x" });
  assert.equal(reply.kind, "unsupported");

  const unsupportedRuntime: SkillExecutionRuntimePort = {
    async start() {
      throw new Error("start is not part of this scenario");
    },
    async getStatus() {
      return null;
    },
    async cancel() {
      return { kind: "unsupported", reason: "not implemented" };
    },
    subscribe() {
      return () => undefined;
    },
  };
  const unsupportedPort = createSkillExecutionPort({
    runtime: unsupportedRuntime,
    materialStore: value.store,
    adapter: value.adapter,
    grantAuthority: {
      async check(request) {
        return {
          allowed: true,
          grantRef: request.grantRef,
          allowedNamespaces: [...request.requiredNamespaces],
        };
      },
    },
  });
  const unsupported = await unsupportedPort.cancel("e", {
    requestId: "r",
    reason: "x",
  });
  assert.equal(unsupported.kind, "unsupported");
  await value.execution.shutdown();
});

test("the port forwards declared effect limits into L4 admission", async () => {
  const declared = [{ effectKey: "item.wood", amount: 2 }];
  const restricted = fixture({
    portEffectLimits: [{ effectKey: "item.wood", amount: 1 }],
    adapterEffects: declared,
  });
  const rejected = await tool(
    restricted.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  await waitForStatus(restricted, rejected.externalExecutionId!, "failed");
  const blocked = await restricted.store.findByExecutionId(
    rejected.externalExecutionId!,
  );
  assert.equal(blocked?.report.error?.code, "effect_budget_exhausted");
  assert.equal(blocked?.report.calls.length, 0);
  assert.deepEqual(blocked?.budget.effects, {});
  await restricted.execution.shutdown();

  const allowed = fixture({
    portEffectLimits: declared,
    adapterEffects: declared,
  });
  const completed = await tool(
    allowed.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  await waitForStatus(allowed, completed.externalExecutionId!, "completed");
  await allowed.execution.shutdown();
});

test("resolution failures map to distinct bridge error codes", async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly result: ResolveResult;
    readonly expected: string;
  }> = [
    {
      label: "denied",
      result: {
        status: "denied",
        code: "permission_denied",
        root: REF,
        diagnostics: [],
      },
      expected: "permission_denied",
    },
    {
      label: "stale",
      result: {
        status: "stale",
        code: "environment_stale",
        root: REF,
        diagnostics: [],
      },
      expected: "stale_decision",
    },
    {
      label: "invalid",
      result: {
        status: "invalid",
        code: "invalid_ir",
        root: REF,
        diagnostics: [],
      },
      expected: "invalid_input",
    },
  ];
  for (const entry of cases) {
    const value = fixture({
      resolve: async () => entry.result,
    });
    const result = await tool(
      value.tools,
      SKILL_EXECUTE_TOOL_NAME,
    ).handler({ skill: REF, inputs: { target: "tree" } }, context());
    assert.equal(result.status, "failed", entry.label);
    assert.equal(result.metadata?.errorCode, entry.expected, entry.label);
    await value.execution.shutdown();
  }
});

const COORDINATE_SCHEMA: SkillDataSchema = {
  type: "object",
  fields: {
    x: { type: "number" },
    y: { type: "number" },
    z: { type: "number" },
  },
};

const DIAGNOSTIC_INPUT_SCHEMA: SkillDataSchema = {
  type: "object",
  fields: {
    direction: { type: "string" },
    distance: { type: "number" },
    position: COORDINATE_SCHEMA,
    waypoints: {
      type: "array",
      items: COORDINATE_SCHEMA,
      maxItems: 2,
    },
  },
  optional: ["position", "waypoints"],
};

/**
 * A real L6.3 resolver over a registered base Skill. The environment supplied
 * by the bridge fixture matches the registration and trusted scope, so input
 * validation is the first failing stage for every table case.
 */
async function createInputDiagnosticSetup(): Promise<{
  readonly ref: SkillRef;
  readonly resolve: ReturnType<typeof createSkillResolver>["resolve"];
  readonly resolveSequence: ReturnType<typeof createSkillResolver>["resolveSequence"];
  readonly close: () => Promise<void>;
}> {
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
    clock: () => "2026-11-21T00:00:00.000Z",
    lockedClosureValidator: { validate: () => ({ status: "valid" }) },
  });
  await registry.open();
  const definition: SkillDefinitionInput = {
    kind: "base",
    namespace: "example.game",
    skillId: "gather",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "exact",
      scheme: "example.semver",
      value: "1.0.0",
    },
    description: "Gather one target.",
    inputContract: { id: "example.gather.input", version: "1" },
    outputContract: { id: "example.gather.output", version: "1" },
    execution: {
      type: "base",
      contract: { id: "example.gather.exec", version: "1" },
    },
    dependencyRefs: [],
    lineage: null,
  };
  const providerContext: RegistryContext = {
    actorId: "provider-1",
    source: "fixture",
    permissions: ["registry.read", "registry.base.register"],
    providerId: "provider-1",
  };
  await registry.registerBase(
    {
      definition,
      providerRegistrationRevision: "1",
      contract: { id: "example.gather.exec", version: "1" },
      implementation: {
        implementationId: "impl.gather",
        implementationVersion: "1.0.0",
        bindingKey: "binding.gather",
      },
      mutationId: "diagnostics-register",
      expectedRevision: 0,
    },
    providerContext,
  );
  const hashed = withContentHash(definition);
  const ref: SkillRef = {
    namespace: hashed.namespace,
    skillId: hashed.skillId,
    version: hashed.version,
    contentHash: hashed.contentHash,
  };
  const contracts = new Map<string, ContractDefinition>([
    [
      "example.gather.input@1",
      {
        ref: { id: "example.gather.input", version: "1" },
        input: DIAGNOSTIC_INPUT_SCHEMA,
        output: { type: "null" },
      },
    ],
    [
      "example.gather.output@1",
      {
        ref: { id: "example.gather.output", version: "1" },
        input: { type: "null" },
        output: { type: "object", fields: { distance: { type: "number" } } },
      },
    ],
  ]);
  const resolver = createSkillResolver({
    registry,
    context: {
      actorId: "reader-1",
      source: "fixture",
      permissions: ["registry.read"],
    },
    contractResolver: {
      async resolve(contractRef) {
        return (
          contracts.get(`${contractRef.id}@${contractRef.version}`) ?? null
        );
      },
    },
  });
  return {
    ref,
    resolve: resolver.resolve,
    resolveSequence: resolver.resolveSequence,
    close: () => registry.close(),
  };
}

test("skill__execute reports the failing input path and reason", async () => {
  const setup = await createInputDiagnosticSetup();
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly inputs: Record<string, unknown>;
    readonly path: string;
    readonly reason: string;
  }> = [
    {
      label: "unknown field",
      inputs: { bearing: 0, distance: 8 },
      path: "inputs.bearing",
      reason: "is not a contract field",
    },
    {
      label: "missing required field",
      inputs: {},
      path: "inputs.direction",
      reason: "is required",
    },
    {
      label: "type error",
      inputs: { direction: 8, distance: 4 },
      path: "inputs.direction",
      reason: "must be a string",
    },
    {
      label: "nested field error",
      inputs: {
        direction: "north",
        distance: 4,
        position: { x: 1, y: "high", z: 0 },
      },
      path: "inputs.position.y",
      reason: "must be a finite number",
    },
    {
      label: "nested array item error",
      inputs: {
        direction: "north",
        distance: 4,
        waypoints: [
          { x: 1, y: 2, z: 3 },
          { x: 1 },
        ],
      },
      path: "inputs.waypoints[1].y",
      reason: "is required",
    },
    {
      label: "root input limit",
      inputs: {
        direction: "north",
        distance: 4,
        padding: "x".repeat(65_000),
      },
      path: "inputs",
      reason: "input exceeds the byte limit",
    },
  ];
  try {
    const value = fixture({ resolve: setup.resolve });
    try {
      const execute = tool(value.tools, SKILL_EXECUTE_TOOL_NAME);
      for (const entry of cases) {
        const result = await execute.handler(
          { skill: setup.ref, inputs: entry.inputs },
          context(),
        );
        assert.equal(result.status, "failed", entry.label);
        assert.equal(result.metadata?.errorCode, "invalid_input", entry.label);
        assert.equal(result.externalExecutionId, undefined, entry.label);
        assert.ok(
          String(result.content).includes(`${entry.path}: ${entry.reason}`),
          `${entry.label}: ${String(result.content)}`,
        );
        assert.equal(value.invocations.length, 0, entry.label);
        assert.equal(value.refs.length, 0, entry.label);
      }
    } finally {
      await value.execution.shutdown();
    }
  } finally {
    await setup.close();
  }
});

test("skill__execute bounds an oversized input diagnostic", async () => {
  const longPath = `inputs.${"segment".repeat(80)}`;
  const value = fixture({
    resolve: async () => ({
      status: "invalid",
      code: "contract_mismatch",
      root: REF,
      diagnostics: [
        {
          code: "contract_mismatch",
          severity: "error",
          path: longPath,
          message: "is not a contract field ".repeat(40),
        },
      ],
    }),
  });
  try {
    const result = await tool(
      value.tools,
      SKILL_EXECUTE_TOOL_NAME,
    ).handler({ skill: REF, inputs: { target: "tree" } }, context());
    assert.equal(result.status, "failed");
    assert.equal(result.metadata?.errorCode, "invalid_input");
    assert.ok(
      String(result.content).startsWith(
        "skill resolution invalid: contract_mismatch at inputs.segment",
      ),
    );
    // An oversized path must leave room for the reason and the affected skill.
    assert.match(String(result.content), /is not a contract field.*skill:/s);
    assert.ok(String(result.content).length <= 503);
  } finally {
    await value.execution.shutdown();
  }
});

test("Adapter environment failure and material identity conflicts fail closed", async () => {
  const unavailable = fixture({
    environmentError: new Error("adapter down"),
  });
  const failed = await tool(
    unavailable.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  assert.equal(failed.status, "failed");
  assert.equal(failed.metadata?.errorCode, "binding_mismatch");
  await unavailable.execution.shutdown();

  const original = fixedDescription();
  let current: FixedExecutionDescription = original;
  const value = fixture({
    resolve: async () => ({
      status: "resolved",
      description: current,
    }),
  });
  const execute = tool(value.tools, SKILL_EXECUTE_TOOL_NAME);
  await execute.handler(
    { skill: REF, inputs: { target: "tree" } },
    context(),
  );
  const changedBody = {
    ...original,
    inputs: { target: "other" },
  };
  const { fingerprint: _fingerprint, ...changed } = changedBody;
  current = {
    ...changed,
    fingerprint: computeFixedDescriptionFingerprint(changed),
  };
  const duplicate = await execute.handler(
    { skill: REF, inputs: { target: "tree" } },
    context(),
  );
  assert.equal(duplicate.status, "failed");
  assert.equal(duplicate.metadata?.errorCode, "duplicate_execution");
  await value.execution.shutdown();
});

test("status, cancel, and subscribe reflect terminal and unknown states", async () => {
  const value = fixture();
  const events: string[] = [];
  const unsubscribe = value.port.subscribe((event) => {
    events.push(event.type);
  });
  const result = await tool(
    value.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  const executionId = result.externalExecutionId!;
  await waitForStatus(value, executionId, "completed");
  unsubscribe();
  assert.ok(events.length > 0);
  assert.ok(events.includes("completed"));

  const status = await tool(
    value.tools,
    SKILL_STATUS_TOOL_NAME,
  ).handler({ executionId: "missing" }, context());
  assert.equal(status.status, "failed");
  assert.equal(status.metadata?.errorCode, "execution_not_found");

  const cancel = await tool(
    value.tools,
    SKILL_CANCEL_TOOL_NAME,
  ).handler({ executionId }, context());
  assert.equal(cancel.status, "completed");
  assert.equal(cancel.metadata?.executionStatus, "completed");

  const directCancel = await value.port.cancel(executionId, {
    requestId: "port-cancel",
    reason: "terminal",
  });
  assert.equal(directCancel.kind, "terminal");
  if (directCancel.kind === "terminal") {
    assert.equal(directCancel.snapshot.status, "completed");
  }

  const missingResult = await tool(
    value.tools,
    SKILL_RESULT_TOOL_NAME,
  ).handler({ executionId: "missing" }, context());
  assert.equal(missingResult.status, "failed");
  await value.execution.shutdown();
});

test("an unconfirmed L4 outcome stays unknown through P6 and the tools", async () => {
  const value = fixture({
    invoke: async () => {
      throw new Error("transport closed");
    },
  });
  const eventTypes: string[] = [];
  value.port.subscribe((event) => eventTypes.push(event.type));
  const result = await tool(
    value.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  const executionId = result.externalExecutionId!;
  await waitForStatus(value, executionId, "unknown");
  const status = await tool(
    value.tools,
    SKILL_STATUS_TOOL_NAME,
  ).handler({ executionId }, context());
  assert.equal(status.status, "completed");
  assert.equal(status.metadata?.executionStatus, "unknown");
  const page = await tool(
    value.tools,
    SKILL_RESULT_TOOL_NAME,
  ).handler({ executionId }, context());
  assert.equal(page.status, "completed");
  assert.equal(page.metadata?.executionStatus, "unknown");
  assert.ok(eventTypes.includes("important_event"));
  await value.execution.shutdown();
});

test("the port uses its default clock for unknown status snapshots", async () => {
  const value = fixture();
  const store = createInMemoryExecutionMaterialStore();
  const l4 = createSkillExecutionRuntime({ store });
  const port = createSkillExecutionPort({
    runtime: l4,
    materialStore: store,
    adapter: value.adapter,
    grantAuthority: {
      async check(request) {
        return {
          allowed: true,
          grantRef: request.grantRef,
          allowedNamespaces: [...request.requiredNamespaces],
        };
      },
    },
  });
  const status = await port.getStatus("missing");
  assert.equal(status.kind, "known");
  if (status.kind === "known") {
    assert.equal(status.snapshot.status, "unknown");
    assert.ok(status.snapshot.observedAt > 0);
  }
  await l4.shutdown();
  await value.execution.shutdown();
});

test("the bridge uses its default clock when none is injected", async () => {
  const value = fixture({ noClock: true });
  const startedBefore = Date.now();
  const result = await tool(
    value.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  await waitForStatus(value, result.externalExecutionId!, "completed");
  const snapshot = await value.execution.getStatus(
    result.externalExecutionId!,
    value.access,
  );
  const finishedAfter = Date.now();
  assert.ok(snapshot.observedAt >= startedBefore);
  assert.ok(snapshot.observedAt <= finishedAfter);
  await value.execution.shutdown();
});

test("canonical argument comparison is order-independent and array-safe", () => {
  assert.equal(
    canonicalJson({ b: 2, a: [1, 2] }),
    canonicalJson({ a: [1, 2], b: 2 }),
  );
  assert.notEqual(
    canonicalJson({ a: [1, 2] }),
    canonicalJson({ a: [2, 1] }),
  );
  assert.equal(canonicalJson({ a: undefined, b: 1 }), canonicalJson({ b: 1 }));
});

test("the same logical retry reuses the persisted material and P6 record", async () => {
  let active: string | undefined;
  const value = fixture({
    getActiveExecution: () => active === undefined ? null : { executionId: active },
    executionOverrides: {
      async cancel() {
        assert.fail("A replay must never cancel the active execution");
      },
    },
  });
  const execute = tool(value.tools, SKILL_EXECUTE_TOOL_NAME);
  const first = await execute.handler(
    { skill: REF, inputs: { target: "tree" } },
    context(),
  );
  const second = await execute.handler(
    { skill: REF, inputs: { target: "tree" } },
    context(),
  );
  assert.equal(second.externalExecutionId, first.externalExecutionId);
  await waitForStatus(value, first.externalExecutionId!, "completed");
  active = "unrelated-execution";
  const replay = await execute.handler(
    { skill: REF, inputs: { target: "tree" }, replaceActive: true },
    context(),
  );
  assert.equal(replay.externalExecutionId, first.externalExecutionId);
  assert.equal(replay.metadata?.replacedExecutionId, undefined);
  assert.equal(value.invocations.length, 1);
  await value.execution.shutdown();
});

test("failed and cancelled executions map to tool statuses", async () => {
  const failedEvents: string[] = [];
  const failedFixture = fixture({
    invoke: async (request) => ({
      ...completedResult(request),
      status: "failed",
      summary: "adapter failed",
      error: { code: "boom", message: "adapter failed" },
    }),
  });
  failedFixture.port.subscribe((event) => failedEvents.push(event.type));
  const failedExecute = tool(
    failedFixture.tools,
    SKILL_EXECUTE_TOOL_NAME,
  );
  const failedStart = await failedExecute.handler(
    { skill: REF, inputs: { target: "tree" } },
    context(),
  );
  await waitForStatus(
    failedFixture,
    failedStart.externalExecutionId!,
    "failed",
  );
  const failedStatus = await tool(
    failedFixture.tools,
    SKILL_STATUS_TOOL_NAME,
  ).handler(
    { executionId: failedStart.externalExecutionId! },
    context(),
  );
  assert.equal(failedStatus.status, "completed");
  assert.equal(failedStatus.metadata?.executionStatus, "failed");
  const failedResult = await tool(
    failedFixture.tools,
    SKILL_RESULT_TOOL_NAME,
  ).handler(
    { executionId: failedStart.externalExecutionId! },
    context(),
  );
  assert.equal(failedResult.status, "completed");
  assert.equal(failedResult.metadata?.executionStatus, "failed");
  assert.ok(failedEvents.includes("failed"));
  const failedSnapshot = await failedFixture.port.getStatus(
    failedStart.externalExecutionId!,
  );
  assert.equal(failedSnapshot.kind, "known");
  if (failedSnapshot.kind === "known") {
    assert.equal(failedSnapshot.snapshot.status, "failed");
    assert.ok(failedSnapshot.snapshot.error !== undefined);
  }
  const failedCancel = await failedFixture.port.cancel(
    failedStart.externalExecutionId!,
    { requestId: "failed-cancel", reason: "test" },
  );
  assert.equal(failedCancel.kind, "terminal");
  if (failedCancel.kind === "terminal") {
    assert.equal(failedCancel.snapshot.error?.code, "boom");
  }
  await failedFixture.execution.shutdown();

  const cancelledEvents: string[] = [];
  const cancelledFixture = fixture({
    invoke: async (request) =>
      new Promise((resolve) => {
        const finish = (): void =>
          resolve({
            ...completedResult(request),
            status: "cancelled",
            summary: "cancelled",
          });
        if (request.signal?.aborted === true) {
          finish();
          return;
        }
        request.signal?.addEventListener("abort", finish, { once: true });
      }),
  });
  cancelledFixture.port.subscribe((event) =>
    cancelledEvents.push(event.type),
  );
  const cancelledExecute = tool(
    cancelledFixture.tools,
    SKILL_EXECUTE_TOOL_NAME,
  );
  const cancelledStart = await cancelledExecute.handler(
    { skill: REF, inputs: { target: "tree" } },
    context(),
  );
  await tool(cancelledFixture.tools, SKILL_CANCEL_TOOL_NAME).handler(
    { executionId: cancelledStart.externalExecutionId! },
    context(),
  );
  await waitForStatus(
    cancelledFixture,
    cancelledStart.externalExecutionId!,
    "cancelled",
  );
  const cancelledResult = await tool(
    cancelledFixture.tools,
    SKILL_RESULT_TOOL_NAME,
  ).handler(
    { executionId: cancelledStart.externalExecutionId! },
    context(),
  );
  assert.equal(cancelledResult.status, "completed");
  assert.equal(cancelledResult.metadata?.executionStatus, "cancelled");
  const cancelledStatus = await tool(
    cancelledFixture.tools,
    SKILL_STATUS_TOOL_NAME,
  ).handler(
    { executionId: cancelledStart.externalExecutionId! },
    context(),
  );
  assert.equal(cancelledStatus.status, "completed");
  assert.equal(cancelledStatus.metadata?.executionStatus, "cancelled");
  assert.ok(cancelledEvents.includes("cancelled"));
  const cancelledSnapshot = await cancelledFixture.port.getStatus(
    cancelledStart.externalExecutionId!,
  );
  assert.equal(cancelledSnapshot.kind, "known");
  if (cancelledSnapshot.kind === "known") {
    assert.equal(cancelledSnapshot.snapshot.status, "cancelled");
  }
  await cancelledFixture.execution.shutdown();
});

test("the port maps idle and unknown material states", async () => {
  const value = fixture();
  const description = fixedDescription();
  const makeMaterial = (
    key: string,
    status: "queued" | "unknown",
  ) => {
    const materialRef = deriveMaterialRef({
      sessionId: SESSION,
      idempotencyKey: key,
    });
    const base = createExecutionMaterial({
      materialRef,
      sessionId: SESSION,
      origin: {
        sessionId: SESSION,
        turnId: "turn-1",
        runId: "run-1",
        toolCallId: "call-1",
      },
      description,
      binding: value.adapter.binding,
      environment: {
        adapterId: "adapter.test",
        gameId: "example",
        gameVersion: { scheme: "example.semver", value: "1.0.0" },
        environmentRevision: "env-r1",
      },
      clock: () => 1_000,
    });
    return {
      ...base,
      executionId: key,
      report: { ...base.report, status },
    };
  };
  await value.store.create(makeMaterial("idle", "queued"));
  const idle = await value.port.getStatus("idle");
  assert.equal(idle.kind, "known");
  if (idle.kind === "known") {
    assert.equal(idle.snapshot.status, "queued");
  }
  const cancelIdle = await value.port.cancel("idle", {
    requestId: "r1",
    reason: "idle",
  });
  assert.equal(cancelIdle.kind, "unsupported");

  await value.store.create(makeMaterial("unknown-state", "unknown"));
  const unknown = await value.port.getStatus("unknown-state");
  assert.equal(unknown.kind, "known");
  if (unknown.kind === "known") {
    assert.equal(unknown.snapshot.status, "unknown");
  }
  await value.execution.shutdown();
});

test("running executions report running status and results", async () => {
  const value = fixture({
    invoke: async (request) =>
      new Promise((resolve) =>
        setTimeout(() => resolve(completedResult(request)), 20),
      ),
  });
  const result = await tool(
    value.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  const executionId = result.externalExecutionId!;
  const status = await tool(
    value.tools,
    SKILL_STATUS_TOOL_NAME,
  ).handler({ executionId }, context());
  assert.equal(status.status, "completed");
  assert.equal(status.metadata?.executionStatus, "running");
  const page = await tool(
    value.tools,
    SKILL_RESULT_TOOL_NAME,
  ).handler({ executionId }, context());
  assert.equal(page.status, "completed");
  assert.equal(page.metadata?.executionStatus, "running");
  const runningSnapshot = await value.port.getStatus(executionId);
  assert.equal(runningSnapshot.kind, "known");
  if (runningSnapshot.kind === "known") {
    assert.equal(runningSnapshot.snapshot.status, "running");
  }
  const requested = await value.port.cancel(executionId, {
    requestId: "running-cancel",
    reason: "test",
  });
  assert.equal(requested.kind, "requested");
  await waitForStatus(value, executionId, "completed");
  await value.execution.shutdown();
});

test("cancel reports unconfirmed and unsupported outcomes without claiming a stop", async () => {
  const cases: ReadonlyArray<"unconfirmed" | "unsupported"> = [
    "unconfirmed",
    "unsupported",
  ];
  for (const outcome of cases) {
    const value = fixture({ cancelOutcome: outcome });
    const result = await tool(
      value.tools,
      SKILL_CANCEL_TOOL_NAME,
    ).handler({ executionId: "exec-x" }, context());
    assert.equal(result.status, "failed", outcome);
    assert.equal(result.metadata?.cancelState, outcome);
    await value.execution.shutdown();
  }
});

test("material persistence failures fail closed before P6 dispatch", async () => {
  const writeFailure = fixture({
    storeCreateError: new Error("disk full"),
  });
  const failed = await tool(
    writeFailure.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  assert.equal(failed.status, "failed");
  assert.equal(failed.metadata?.errorCode, "journal_write_failed");
  await writeFailure.execution.shutdown();

  const conflict = fixture({ materialConflict: true });
  const conflicted = await tool(
    conflict.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  assert.equal(conflicted.status, "failed");
  assert.equal(conflicted.metadata?.errorCode, "duplicate_execution");
  await conflict.execution.shutdown();
});

test("invalid tool calls and denied admission fail closed", async () => {
  const value = fixture();
  const execute = tool(value.tools, SKILL_EXECUTE_TOOL_NAME);
  const issues = execute.validateArguments?.(
    { skill: REF, inputs: {}, environment: "forged" },
    execute,
  );
  assert.equal(issues?.length, 1);

  const invalidStatus = await tool(
    value.tools,
    SKILL_STATUS_TOOL_NAME,
  ).handler({}, context());
  assert.equal(invalidStatus.status, "failed");
  assert.equal(invalidStatus.metadata?.errorCode, "invalid_input");

  const missingCancel = await tool(
    value.tools,
    SKILL_CANCEL_TOOL_NAME,
  ).handler({ executionId: "missing" }, context());
  assert.equal(missingCancel.status, "failed");
  await value.execution.shutdown();

  const cancelError = fixture({ cancelError: new Error("boom") });
  const failedCancel = await tool(
    cancelError.tools,
    SKILL_CANCEL_TOOL_NAME,
  ).handler({ executionId: "exec-x" }, context());
  assert.equal(failedCancel.status, "failed");
  assert.equal(failedCancel.metadata?.errorCode, "internal_error");
  await cancelError.execution.shutdown();

  const denied = fixture({
    grantAuthority: {
      async check() {
        return {
          allowed: false,
          code: "revoked",
          reason: "grant revoked",
        };
      },
    },
  });
  const deniedResult = await tool(
    denied.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  assert.equal(deniedResult.status, "failed");
  assert.equal(deniedResult.metadata?.errorCode, "port_rejected");
  await denied.execution.shutdown();
});

function recoveredHarness(value: Fixture) {
  const l4 = createSkillExecutionRuntime({
    store: value.store,
    clock: () => 5_000,
  });
  const port = createSkillExecutionPort({
    runtime: l4,
    materialStore: value.store,
    adapter: value.adapter,
    grantAuthority: {
      async check(request) {
        return {
          allowed: true,
          grantRef: request.grantRef,
          allowedNamespaces: [...request.requiredNamespaces],
        };
      },
    },
    clock: () => 5_000,
  });
  const execution = createExecutionRuntime({
    port,
    journal: value.journal,
    originValidator: {
      async validate() {
        return { valid: true };
      },
    },
    sessions: {
      async recordExecutionRef() {
        return undefined;
      },
    },
    clock: () => 5_000,
    generateExecutionId: () => "exec-recovered",
  });
  return { l4, port, execution };
}

test("P6 and L4 recover terminal and unknown executions from shared stores", async () => {
  const completed = fixture();
  const started = await tool(
    completed.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  const completedId = started.externalExecutionId!;
  await waitForStatus(completed, completedId, "completed");

  const completedInvocations = completed.invocations.length;
  const recoveredCompleted = recoveredHarness(completed);
  const snapshot = await recoveredCompleted.execution.getStatus(
    completedId,
    completed.access,
  );
  assert.equal(snapshot.status, "completed");
  const page = await recoveredCompleted.l4.readResult({
    executionId: completedId,
    sessionId: SESSION,
    binding: completed.adapter.binding,
  });
  assert.equal(page.status, "completed");
  assert.equal(completed.invocations.length, completedInvocations);
  await recoveredCompleted.execution.shutdown();
  await recoveredCompleted.l4.shutdown();
  await completed.execution.shutdown();

  const unknown = fixture({
    invoke: async () => {
      throw new Error("transport closed");
    },
  });
  const unknownStart = await tool(
    unknown.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  const unknownId = unknownStart.externalExecutionId!;
  await waitForStatus(unknown, unknownId, "unknown");

  const unknownInvocations = unknown.invocations.length;
  const recoveredUnknown = recoveredHarness(unknown);
  const unknownSnapshot = await recoveredUnknown.execution.getStatus(
    unknownId,
    unknown.access,
  );
  assert.equal(unknownSnapshot.status, "unknown");
  const unknownPage = await recoveredUnknown.l4.readResult({
    executionId: unknownId,
    sessionId: SESSION,
    binding: unknown.adapter.binding,
  });
  assert.equal(unknownPage.status, "unknown");
  assert.equal(unknownPage.completeness, "unknown");
  assert.equal(unknown.invocations.length, unknownInvocations);
  await recoveredUnknown.execution.shutdown();
  await recoveredUnknown.l4.shutdown();
  await unknown.execution.shutdown();

  let releaseHanging!: () => void;
  const hangingGate = new Promise<void>((resolve) => {
    releaseHanging = resolve;
  });
  const orphaned = fixture({
    invoke: async (request) => {
      await hangingGate;
      return {
        operationId: request.operationId,
        status: "completed" as const,
        observedAt: 20,
        summary: "late",
        output: {},
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
      };
    },
  });
  const orphanedStart = await tool(
    orphaned.tools,
    SKILL_EXECUTE_TOOL_NAME,
  ).handler({ skill: REF, inputs: { target: "tree" } }, context());
  const orphanedId = orphanedStart.externalExecutionId!;
  const recoveredOrphaned = recoveredHarness(orphaned);
  const recoveryReport = await recoveredOrphaned.execution.recover({
    sessionId: SESSION,
  });
  assert.equal(recoveryReport.unknown, 1);
  const recoveredRecord = await orphaned.journal.get(orphanedId);
  assert.equal(recoveredRecord?.knowledge, "unknown");
  const recoveredSnap = await recoveredOrphaned.execution.getStatus(
    orphanedId,
    orphaned.access,
  );
  assert.equal(recoveredSnap.status, "unknown");
  releaseHanging();
  await recoveredOrphaned.execution.shutdown();
  await recoveredOrphaned.l4.shutdown();
  await orphaned.execution.shutdown();
});

function portRequest() {
  const origin = {
    sessionId: SESSION,
    turnId: "turn-1",
    runId: "run-1",
    toolCallId: "call-1",
  };
  return {
    ...origin,
    capability: SKILL_EXECUTE_TOOL_NAME,
    arguments: {
      skill: REF,
      inputs: { target: "tree" },
    },
    executionId: "exec-port",
    binding: { portId: "port.test", scopeId: "scope.test" },
    idempotencyKey: deriveIdempotencyKey(origin),
    requestFingerprint: "sha256:port",
  };
}

test("the Core execution port forwards bounded progress replay", async () => {
  const value = fixture();
  const runtime: SkillExecutionRuntimePort = {
    async start() {
      throw new Error("start is not part of this scenario");
    },
    async getStatus() {
      return null;
    },
    async cancel() {
      return { kind: "unsupported", reason: "not used" };
    },
    subscribe() {
      return () => undefined;
    },
  };
  const requests: unknown[] = [];
  const adapter: SkillAdapterPort = {
    ...value.adapter,
    async readOperationProgress(request) {
      requests.push(request);
      return {
        kind: "page",
        page: {
          operationId: request.operationId,
          environmentRevision: "env-1",
          latestSequence: 1,
          firstRetainedSequence: 1,
          events: [],
          retentionGap: false,
          hasMore: false,
          nextCursor: null,
        },
      };
    },
  };
  const port = createSkillExecutionPort({
    runtime,
    materialStore: value.store,
    adapter,
    grantAuthority: {
      async check(request) {
        return {
          allowed: true,
          grantRef: request.grantRef,
          allowedNamespaces: [...request.requiredNamespaces],
        };
      },
    },
  });
  assert.ok(port.readOperationProgress);
  const replay = await port.readOperationProgress({
    operationId: "op-1",
    afterSequence: 0,
  });
  assert.equal(replay.kind, "page");
  assert.deepEqual(requests, [{ operationId: "op-1", afterSequence: 0 }]);

  const withoutReplay = createSkillExecutionPort({
    runtime,
    materialStore: value.store,
    adapter: value.adapter,
    grantAuthority: {
      async check(request) {
        return {
          allowed: true,
          grantRef: request.grantRef,
          allowedNamespaces: [...request.requiredNamespaces],
        };
      },
    },
  });
  assert.equal(withoutReplay.readOperationProgress, undefined);
  await value.execution.shutdown();
});

test("the Core port maps operation status and rejects a foreign result", async () => {
  const value = fixture();
  const runtime: SkillExecutionRuntimePort = {
    async start() {
      throw new Error("start is not part of this scenario");
    },
    async getStatus() {
      return null;
    },
    async cancel() {
      return { kind: "unsupported", reason: "not used" };
    },
    subscribe() {
      return () => undefined;
    },
  };
  let answer: "foreign" | "rejected" = "foreign";
  const adapter: SkillAdapterPort = {
    ...value.adapter,
    async getOperationStatus(operationId) {
      return {
        status: "known",
        result: {
          operationId: answer === "foreign" ? `${operationId}-other` : operationId,
          status: answer === "foreign" ? "completed" : "rejected",
          summary: "looked up",
          observedAt: 1_000,
          evidence: [],
          consumedEffects: [],
          effectsKnown: true,
        },
      };
    },
  };
  const port = createSkillExecutionPort({
    runtime,
    materialStore: value.store,
    adapter,
    grantAuthority: {
      async check(request) {
        return {
          allowed: true,
          grantRef: request.grantRef,
          allowedNamespaces: [...request.requiredNamespaces],
        };
      },
    },
  });
  assert.ok(port.getOperationStatus);
  const foreign = await port.getOperationStatus("op-1");
  assert.equal(foreign.kind, "unknown");
  assert.match(foreign.kind === "unknown" ? foreign.reason : "", /another operation/);
  answer = "rejected";
  const rejected = await port.getOperationStatus("op-1");
  assert.deepEqual(rejected, {
    kind: "terminal",
    status: "failed",
    summary: "looked up",
    observedAt: 1_000,
  });
  await value.execution.shutdown();
});

test("skill__execute and skill__sequence resolve short sk_N handles, canonicalize P6 records, and fail closed on unknown/evicted/cross-kind handles", async () => {
  const handles = createToolHandleStore({ maxEntriesPerKind: 1 });
  const docHandle = handles.projectDocumentRef({
    providerId: "l6-skills",
    documentId: "doc",
  });
  assert.equal(docHandle, "doc_1");
  const handle = handles.projectSkillRef(REF);
  assert.equal(handle, "sk_1");

  const resolvedRefs: SkillRef[] = [];
  const value = fixture({
    handles,
    resolve: async (ref) => {
      resolvedRefs.push(ref);
      return { status: "resolved", description: fixedDescription() };
    },
    resolveSequence: async (plan) => {
      for (const step of plan.steps) {
        resolvedRefs.push(step.ref);
      }
      return { status: "resolved", description: fixedDescription() };
    },
  });
  try {
    const execTool = tool(value.tools, SKILL_EXECUTE_TOOL_NAME);
    const seqTool = tool(value.tools, SKILL_SEQUENCE_TOOL_NAME);

    // Unknown and cross-kind handles fail validation synchronously without touching P6.
    for (const badHandle of ["sk_99", docHandle]) {
      const badExec = execTool.validateArguments?.(
        { skill: badHandle, inputs: { target: "tree" } },
        execTool,
      );
      assert.ok((badExec?.length ?? 0) > 0, `exec ${badHandle}`);
      const badSeq = seqTool.validateArguments?.(
        {
          steps: [
            { id: "step_1", skill: badHandle, inputs: { target: "tree" } },
          ],
        },
        seqTool,
      );
      assert.ok((badSeq?.length ?? 0) > 0, `seq ${badHandle}`);
    }

    assert.deepEqual(
      execTool.validateArguments?.(
        { skill: handle, inputs: { target: "tree" } },
        execTool,
      ),
      [],
    );
    assert.deepEqual(
      seqTool.validateArguments?.(
        { steps: [{ id: "step_1", skill: handle, inputs: { target: "tree" } }] },
        seqTool,
      ),
      [],
    );
    const started = await execTool.handler(
      { skill: handle, inputs: { target: "tree" } },
      context(),
    );
    assert.equal(started.status, "running", started.content);
    assert.equal(
      typeof started.externalExecutionId,
      "string",
      "started execution must carry an externalExecutionId",
    );

    // Retrying the same logical call with the canonical SkillRef object OR the
    // discovered readable Skill name must reuse the exact same P6 execution
    // (identical canonical idempotencyKey).
    for (const alias of [
      REF,
      REF.skillId,
      `${REF.namespace}/${REF.skillId}@${REF.version}`,
    ] as const) {
      const retryAlias = await execTool.handler(
        { skill: alias, inputs: { target: "tree" } },
        context(),
      );
      assert.ok(
        retryAlias.status === "running" || retryAlias.status === "completed",
        retryAlias.content,
      );
      assert.equal(
        retryAlias.externalExecutionId,
        started.externalExecutionId,
      );
    }

    // Confirm skill__sequence also resolves discovered readable names into the
    // exact SkillRef before passing the SequencePlan to resolveSequence.
    await seqTool.handler(
      {
        steps: [{ id: "step_1", skill: REF.skillId, inputs: { target: "tree" } }],
      },
      { ...context(), toolCallId: "call-2" },
    );

    // Undiscovered readable Skill names fail closed.
    const unknownName = execTool.validateArguments?.(
      { skill: "undiscovered.skill", inputs: { target: "tree" } },
      execTool,
    );
    assert.ok(
      (unknownName?.length ?? 0) > 0,
      "undiscovered readable name must fail closed",
    );

    // Evicting sk_1 causes subsequent handle validation to fail closed.
    handles.projectSkillRef({
      ...REF,
      version: "2.0.0",
    });
    const evictedExec = execTool.validateArguments?.(
      { skill: handle, inputs: { target: "tree" } },
      execTool,
    );
    assert.ok((evictedExec?.length ?? 0) > 0, "evicted handle must fail closed");

    assert.deepEqual(resolvedRefs, [REF, REF, REF, REF, REF]);
  } finally {
    await value.execution.shutdown();
  }
});

test("skill tools surface step/field/skill diagnostics, cross-kind handle hints, sequence schema, and already_terminal cancel state", async () => {
  const handles = createToolHandleStore({ scopeTag: "ab12" });
  const docHandle = handles.projectDocumentRef({
    providerId: "l6-skills",
    documentId: "doc",
  });
  const curHandle = handles.projectCursor("ccur_next");
  const pickupRef: SkillRef = {
    ...REF,
    skillId: "item.pickup",
  };
  const pickupHandle = handles.projectSkillRef(pickupRef);

  const value = fixture({
    handles,
    resolve: async (ref) => ({
      status: "invalid",
      code: "contract_mismatch",
      root: ref,
      inputSignature: "item.pickup(radius?: number [0.5,8], maxItems?: int [1,64])",
      diagnostics: [
        {
          code: "contract_mismatch",
          severity: "error",
          path: "inputs.direction",
          message: "is not a contract field",
        },
      ],
    }),
    resolveSequence: async (plan) => ({
      status: "invalid",
      code: "contract_mismatch",
      root: plan.steps[0]!.ref,
      inputSignature: "item.pickup(distance: int [1,8])",
      diagnostics: [
        {
          code: "contract_mismatch",
          severity: "error",
          path: "ir.root.steps[0].then.inputs.distance",
          message: "may exceed the maximum 8",
        },
      ],
    }),
  });
  try {
    const execTool = tool(value.tools, SKILL_EXECUTE_TOOL_NAME);
    const seqTool = tool(value.tools, SKILL_SEQUENCE_TOOL_NAME);

    // Explicit skill__sequence JSON Schema exposes steps and limits.
    const seqProps = seqTool.parameters.properties as Record<string, unknown>;
    assert.ok(seqProps.steps !== undefined && seqProps.limits !== undefined);
    assert.deepEqual(seqTool.parameters.required, ["steps"]);
    assert.match(
      seqTool.validateArguments?.({
        steps: [{ id: "a", skill: pickupHandle, inputs: {} }],
        unexpected: true,
      }, seqTool)[0]?.message ?? "",
      /argument unexpected is not accepted/,
    );

    // Cross-kind, direct-tool-name & JSON-string SkillRef errors are explicit.
    for (const [label, badSkill, pattern] of [
      ["doc handle", docHandle, /document handle for resource__read/],
      ["cursor handle", curHandle, /pagination cursor/],
      ["json string", JSON.stringify(pickupRef), /not a JSON-encoded string/],
      [
        "direct tool name resource__query",
        "resource__query",
        /direct tool name, not a skill identifier; invoke resource__query directly/,
      ],
      [
        "direct tool name skill__sequence",
        "skill__sequence",
        /direct tool name, not a skill identifier; invoke skill__sequence directly/,
      ],
      ["stale boot handle", "sk_9999_1", /handles reset across restarts/],
    ] as const) {
      const issues = execTool.validateArguments?.(
        { skill: badSkill, inputs: {} },
        execTool,
      );
      assert.ok((issues?.length ?? 0) > 0, label);
      assert.match(issues![0]!.message, pattern, label);
    }

    // skill__sequence steps also reject direct tool names with clear guidance.
    const seqToolIssues = seqTool.validateArguments?.(
      { steps: [{ id: "q1", skill: "resource__query", inputs: {} }] },
      seqTool,
    );
    assert.ok((seqToolIssues?.length ?? 0) > 0, "sequence direct tool name");
    assert.match(
      seqToolIssues![0]!.message,
      /direct tool name, not a skill identifier; invoke resource__query directly/,
    );

    // Single skill__execute rejection includes resolved skill name and field.
    const execFailed = await execTool.handler(
      { skill: pickupHandle, inputs: { direction: "N" } },
      context(),
    );
    assert.equal(execFailed.status, "failed");
    assert.match(execFailed.content, /inputs\.direction: is not a contract field/);
    assert.match(execFailed.content, /example\.game\/item\.pickup@1\.0\.0/);
    assert.match(
      execFailed.content,
      /expected inputContract: item\.pickup\(radius\?: number \[0\.5,8\], maxItems\?: int \[1,64\]\)/,
    );

    // Sequence rejection includes normalized step path, step id, skill name, reason, and step inputContract.
    const seqFailed = await seqTool.handler(
      {
        steps: [
          { id: "move_1", skill: pickupHandle, inputs: { distance: 12 } },
        ],
      },
      context(),
    );
    assert.equal(seqFailed.status, "failed");
    assert.match(seqFailed.content, /steps\[0\]\.inputs\.distance: may exceed the maximum 8/);
    assert.match(seqFailed.content, /step "move_1", skill: example\.game\/item\.pickup@1\.0\.0/);
    assert.match(
      seqFailed.content,
      /expected inputContract: item\.pickup\(distance: int \[1,8\]\)/,
    );
    assert.equal(handles.recentSkillMappings()[0]?.signature, "item.pickup(distance: int [1,8])");

    // Cancel on an already-terminal execution reports already_terminal clearly.
    const terminalFx = fixture({});
    try {
      const started = await tool(
        terminalFx.tools,
        SKILL_EXECUTE_TOOL_NAME,
      ).handler({ skill: REF, inputs: { target: "tree" } }, context());
      assert.equal(started.status, "running");
      await waitForStatus(terminalFx, started.externalExecutionId!, "completed");
      const cancelled = await tool(
        terminalFx.tools,
        SKILL_CANCEL_TOOL_NAME,
      ).handler({ executionId: started.externalExecutionId! }, context());
      assert.equal(cancelled.status, "completed");
      assert.match(cancelled.content, /already completed and cannot be cancelled/);
      assert.equal(
        (cancelled.metadata as { cancelState?: string }).cancelState,
        "already_terminal",
      );
    } finally {
      await terminalFx.execution.shutdown();
    }
  } finally {
    await value.execution.shutdown();
  }
});

test("skill__execute blocks while a staged continuation is in flight and skill__cancel cancels it", async () => {
  let activeContinuation: {
    readonly executionId: string;
    readonly skillLabel: string;
  } | null = {
    executionId: "queued_ses_1_next_1",
    skillLabel: "example.game/block.excavate@1.0.0",
  };
  const cancelledIds: string[] = [];
  const value = fixture({
    getActiveContinuation: () => activeContinuation,
    cancelActiveContinuation: async (executionId) => {
      if (activeContinuation?.executionId !== executionId) return false;
      cancelledIds.push(executionId);
      activeContinuation = null;
      return true;
    },
  });
  try {
    const blocked = await tool(value.tools, SKILL_EXECUTE_TOOL_NAME).handler(
      { skill: REF, inputs: { target: "tree" } },
      context(),
    );
    assert.equal(blocked.status, "failed");
    assert.match(blocked.content, /queued_ses_1_next_1/);
    assert.match(blocked.content, /already running in flight/);

    const contStatus = await tool(value.tools, SKILL_STATUS_TOOL_NAME).handler(
      { executionId: "queued_ses_1_next_1" },
      context(),
    );
    assert.equal(contStatus.status, "completed");
    assert.equal(contStatus.metadata?.executionStatus, "running");
    assert.match(contStatus.content, /queued_ses_1_next_1/);
    assert.match(contStatus.content, /running in flight/i);

    const contRepeat = await tool(value.tools, SKILL_STATUS_TOOL_NAME).handler(
      { executionId: "queued_ses_1_next_1" },
      context(),
    );
    assert.equal(contRepeat.status, "failed");
    assert.equal(contRepeat.metadata?.errorCode, "redundant_status_poll");

    const cancelled = await tool(value.tools, SKILL_CANCEL_TOOL_NAME).handler(
      { executionId: "queued_ses_1_next_1" },
      context(),
    );
    assert.equal(cancelled.status, "completed");
    assert.deepEqual(cancelledIds, ["queued_ses_1_next_1"]);
    assert.match(cancelled.content, /Cancellation of staged continuation queued_ses_1_next_1/);

    const afterCancelStatus = await tool(value.tools, SKILL_STATUS_TOOL_NAME).handler(
      { executionId: "queued_ses_1_next_1" },
      { ...context(), turnId: "turn-2" },
    );
    assert.equal(afterCancelStatus.status, "failed");
    assert.equal(
      afterCancelStatus.metadata?.errorCode,
      "continuation_not_in_flight",
    );
    assert.match(afterCancelStatus.content, /not currently running in flight/i);

    const resumed = await tool(value.tools, SKILL_EXECUTE_TOOL_NAME).handler(
      { skill: REF, inputs: { target: "tree" } },
      context(),
    );
    assert.equal(resumed.status, "running");
    await waitForStatus(value, resumed.externalExecutionId!, "completed");
  } finally {
    await value.execution.shutdown();
  }
});

test("skill__status reminds the Agent not to poll while an execution is still running", async () => {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const value = fixture({
    invoke: async (request) => {
      await gate;
      return {
        operationId: request.operationId,
        status: "completed" as const,
        observedAt: 20,
        summary: "done",
        output: { ok: true },
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
      };
    },
  });
  try {
    const started = await tool(value.tools, SKILL_EXECUTE_TOOL_NAME).handler(
      { skill: REF, inputs: { target: "tree" } },
      context(),
    );
    const executionId = started.externalExecutionId!;
    const runningStatus = await tool(value.tools, SKILL_STATUS_TOOL_NAME).handler(
      { executionId },
      context(),
    );
    assert.equal(runningStatus.status, "completed");
    assert.match(runningStatus.content, /do not poll skill__status again/i);

    const redundantPoll = await tool(value.tools, SKILL_STATUS_TOOL_NAME).handler(
      { executionId },
      context(),
    );
    assert.equal(redundantPoll.status, "failed");
    assert.equal(redundantPoll.metadata?.errorCode, "redundant_status_poll");

    const nextTurnPoll = await tool(value.tools, SKILL_STATUS_TOOL_NAME).handler(
      { executionId },
      { ...context(), turnId: "turn-2" },
    );
    assert.equal(nextTurnPoll.status, "completed");

    finish();
    await waitForStatus(value, executionId, "completed");
    // Even after the execution finishes mid-turn, repeating skill__status in
    // the SAME turn is still rejected so busy-waiting is never rewarded.
    const sameTurnAfterFinish = await tool(value.tools, SKILL_STATUS_TOOL_NAME).handler(
      { executionId },
      { ...context(), turnId: "turn-2" },
    );
    assert.equal(sameTurnAfterFinish.status, "failed");
    assert.equal(sameTurnAfterFinish.metadata?.errorCode, "redundant_status_poll");

    const doneStatus = await tool(value.tools, SKILL_STATUS_TOOL_NAME).handler(
      { executionId },
      { ...context(), turnId: "turn-3" },
    );
    assert.doesNotMatch(doneStatus.content, /do not poll skill__status again/i);
  } finally {
    await value.execution.shutdown();
  }
});

test("skill__result suppresses in-flight JSON dumps and rejects repeated same-turn polling while returning full terminal reports", async () => {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const value = fixture({
    invoke: async (request) => {
      await gate;
      return {
        operationId: request.operationId,
        status: "completed" as const,
        observedAt: 20,
        summary: "done",
        output: { ok: true },
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
      };
    },
  });
  try {
    const started = await tool(value.tools, SKILL_EXECUTE_TOOL_NAME).handler(
      { skill: REF, inputs: { target: "tree" } },
      context(),
    );
    const executionId = started.externalExecutionId!;

    const firstRunning = await tool(value.tools, SKILL_RESULT_TOOL_NAME).handler(
      { executionId },
      context(),
    );
    assert.equal(firstRunning.status, "completed");
    assert.equal(firstRunning.metadata?.executionStatus, "running");
    assert.match(firstRunning.content, /no final report is available yet/i);
    assert.equal(firstRunning.content.includes("\"budgetGranted\""), false);

    const redundantPoll = await tool(value.tools, SKILL_RESULT_TOOL_NAME).handler(
      { executionId },
      context(),
    );
    assert.equal(redundantPoll.status, "failed");
    assert.equal(redundantPoll.metadata?.errorCode, "redundant_result_poll");

    finish();
    await waitForStatus(value, executionId, "completed");

    const terminalReport = await tool(value.tools, SKILL_RESULT_TOOL_NAME).handler(
      { executionId },
      { ...context(), turnId: "turn-2" },
    );
    assert.equal(terminalReport.status, "completed");
    assert.equal(terminalReport.metadata?.executionStatus, "completed");
    assert.equal(terminalReport.content.includes("\"status\":\"completed\""), true);
  } finally {
    await value.execution.shutdown();
  }
});

test("skill__execute rejects concurrent launches when getActiveExecution reports an in-flight execution", async () => {
  let activeExec: { readonly executionId: string; readonly label?: string } | null = null;
  let invokeCount = 0;
  const value = fixture({
    queueNextToolName: "skill__queue_next",
    getActiveExecution: () => activeExec,
    invoke: async (request) => {
      invokeCount += 1;
      return {
        operationId: request.operationId,
        status: "completed" as const,
        observedAt: 20,
        summary: "done",
        output: { ok: true },
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
      };
    },
  });
  try {
    activeExec = { executionId: "exec_live_1", label: "mine" };
    const blocked = await tool(value.tools, SKILL_EXECUTE_TOOL_NAME).handler(
      { skill: REF, inputs: { target: "stone" } },
      context(),
    );
    assert.equal(blocked.status, "failed");
    assert.equal(blocked.metadata?.errorCode, "resource_busy");
    assert.match(blocked.content, /exec_live_1/);
    assert.match(blocked.content, /skill__queue_next/);
    assert.equal(invokeCount, 0, "adapter must not be invoked when an execution is already in flight");

    activeExec = null;
    const allowed = await tool(value.tools, SKILL_EXECUTE_TOOL_NAME).handler(
      { skill: REF, inputs: { target: "stone" } },
      { ...context(), toolCallId: "tc-2" },
    );
    assert.notEqual(allowed.metadata?.errorCode, "resource_busy");
  } finally {
    await value.execution.shutdown();
  }
});

test("read-only query keeps completion evidence when report retrieval fails", async () => {
  const value = fixture({
    bindingReadOnly: true,
    terminalWaitMs: 2_000,
    invoke: async (request) => ({ ...completedResult(request), summary: "observed two sites" }),
    readResult: async () => { throw new Error("report store unavailable"); },
  });
  try {
    const result = await tool(value.tools, SKILL_EXECUTE_TOOL_NAME).handler(
      { skill: REF, inputs: { target: "tree" } }, context(),
    );
    assert.equal(result.status, "completed");
    assert.equal(result.externalExecutionId, "exec-1");
    assert.match(result.content, /observed two sites.*Full query details unavailable/);
    assert.doesNotMatch(result.content, /Full query output=|Continue with/);
    assert.equal(value.invocations.length, 1);
  } finally {
    await value.execution.shutdown();
  }
});

test("read-only queries inline complete small reports and leave larger pages for skill__result", async () => {
  for (const [label, reportBytes] of [
    ["at the inline limit", 4_000],
    ["one byte over", 4_001],
    ["multiple pages", 71_739],
  ] as const) {
    // This fixture's serialized report is 1,739 UTF-8 bytes before the ASCII notes.
    const notes = "x".repeat(reportBytes - 1_739);
    const output = { section: "sites", items: [{ id: 1, notes }, { id: 2, name: "温州" }] };
    const value = fixture({
      bindingReadOnly: true,
      terminalWaitMs: 2_000,
      getActiveExecution: () => ({ executionId: "other-write" }),
      invoke: async (request) => ({
        ...completedResult(request),
        summary: "two visible sites",
        output,
      }),
    });
    try {
      const result = await tool(value.tools, SKILL_EXECUTE_TOOL_NAME).handler(
        { skill: REF, inputs: { target: "tree" } }, context(),
      );
      assert.equal(result.status, "completed", label);
      assert.match(result.content, /two visible sites/, label);
      const request = { executionId: result.externalExecutionId, includeContinuation: true };
      const resultTool = tool(value.tools, SKILL_RESULT_TOOL_NAME);
      let page = await resultTool.handler(request, context());
      assert.equal(page.metadata?.totalBytes, reportBytes, label);
      if (reportBytes === 4_000) {
        assert.ok(result.content.endsWith(`\nFull query output=${JSON.stringify(output)}`), label);
        assert.doesNotMatch(result.content, /fields? omitted|Full report is/, label);
      } else {
        assert.ok(result.content.endsWith(
          `\nFull report is ${reportBytes} bytes; read pages with skill__result({ executionId: "exec-1", includeContinuation: true }).`,
        ), label);
        assert.doesNotMatch(result.content, /Full query output=|Report page|"items"|"budgetGranted"|cursor:/, label);
        assert.ok(result.content.length < 1_000, label);
      }
      let report = "";
      for (let i = 0; i < 10; i++) {
        assert.equal(page.status, "completed", label);
        assert.ok(page.content.length < 16_384, `${label}: explicit pages must stay inline`);
        const [body, hint] = page.content.split("\n");
        report += body;
        const cursor: string | undefined = /cursor: "([^"]+)"/.exec(hint ?? "")?.[1];
        assert.equal(cursor, page.metadata?.cursor, label);
        if (cursor === undefined) {
          assert.equal(hint, undefined, label);
          break;
        }
        assert.equal(Buffer.byteLength(body), 12_000, label);
        assert.equal(hint, `Continue with skill__result({ executionId: "exec-1", cursor: "${cursor}", includeContinuation: true }).`, label);
        page = await resultTool.handler({ ...request, cursor, maxBytes: 64_000 }, context());
      }
      assert.equal(page.metadata?.cursor, undefined, `${label}: report must reach the final page`);
      assert.equal(Buffer.byteLength(report), reportBytes, label);
      assert.deepEqual(JSON.parse(report).output, output, label);
      assert.equal(value.invocations.length, 1, label);
    } finally {
      await value.execution.shutdown();
    }
  }
});

test("same-turn read-only Skill calls run concurrently even with an active execution", async () => {
  for (const [label, active] of [
    ["idle", null],
    ["mutating execution in flight", { executionId: "exec_active", label: "update" }],
  ] as const) {
    let finishReads!: () => void;
    const pendingReads = new Promise<void>((resolve) => {
      finishReads = resolve;
    });
    const value = fixture({
      bindingReadOnly: true,
      getActiveExecution: () => active,
      invoke: async (request) => {
        await pendingReads;
        return completedResult(request);
      },
    });
    try {
      const execute = tool(value.tools, SKILL_EXECUTE_TOOL_NAME);
      const calls = await Promise.all(
        ["read-1", "read-2"].map((toolCallId) =>
          execute.handler(
            { skill: REF, inputs: { target: "tree" } },
            { ...context(), toolCallId },
          ),
        ),
      );
      const ids = calls.map((call) => {
        assert.equal(call.status, "running", `${label}: ${call.content}`);
        assert.ok(call.externalExecutionId, label);
        return call.externalExecutionId;
      });
      assert.equal(new Set(ids).size, 2, label);
      finishReads();
      await Promise.all(ids.map((id) => waitForStatus(value, id, "completed")));
      assert.equal(value.invocations.length, 2, label);
    } finally {
      finishReads();
      await value.execution.shutdown();
    }
  }
});

test("read-only base Skills bypass in-flight busy gates while mutating or mixed descriptions remain blocked", async () => {
  const cases = [
    {
      label: "strictly read-only skill__execute runs while getActiveExecution is set",
      bindingReadOnly: true,
      duplicateTrailingReadOnly: false,
      useSequence: false,
      hasContinuation: false,
      hasActiveExec: true,
      mixedNonReadOnlyNode: false,
      noBaseNodes: false,
      expectBusy: false,
    },
    {
      label: "strictly read-only skill__execute runs while getActiveContinuation is set",
      bindingReadOnly: true,
      duplicateTrailingReadOnly: false,
      useSequence: false,
      hasContinuation: true,
      hasActiveExec: false,
      mixedNonReadOnlyNode: false,
      noBaseNodes: false,
      expectBusy: false,
    },
    {
      label: "strictly read-only skill__sequence runs while getActiveExecution is set",
      bindingReadOnly: true,
      duplicateTrailingReadOnly: false,
      useSequence: true,
      hasContinuation: false,
      hasActiveExec: true,
      mixedNonReadOnlyNode: false,
      noBaseNodes: false,
      expectBusy: false,
    },
    {
      label: "explicit readOnly=false skill__execute stays blocked before getEnvironment/validateInputs/materialStore.create",
      bindingReadOnly: false,
      duplicateTrailingReadOnly: false,
      useSequence: false,
      hasContinuation: false,
      hasActiveExec: true,
      mixedNonReadOnlyNode: false,
      noBaseNodes: false,
      expectBusy: true,
    },
    {
      label: "mutating skill__sequence stays blocked before getEnvironment/validateInputs/materialStore.create",
      bindingReadOnly: false,
      duplicateTrailingReadOnly: false,
      useSequence: true,
      hasContinuation: false,
      hasActiveExec: true,
      mixedNonReadOnlyNode: false,
      noBaseNodes: false,
      expectBusy: true,
    },
    {
      label: "duplicate bindingKey with first match readOnly=false fails closed despite trailing readOnly=true",
      bindingReadOnly: false,
      duplicateTrailingReadOnly: true,
      useSequence: false,
      hasContinuation: false,
      hasActiveExec: true,
      mixedNonReadOnlyNode: false,
      noBaseNodes: false,
      expectBusy: true,
    },
    {
      label: "mixed description with an unknown/non-readOnly base node stays blocked",
      bindingReadOnly: true,
      duplicateTrailingReadOnly: false,
      useSequence: false,
      hasContinuation: false,
      hasActiveExec: true,
      mixedNonReadOnlyNode: true,
      noBaseNodes: false,
      expectBusy: true,
    },
    {
      label: "derived-only description with zero base nodes stays blocked",
      bindingReadOnly: true,
      duplicateTrailingReadOnly: false,
      useSequence: false,
      hasContinuation: false,
      hasActiveExec: true,
      mixedNonReadOnlyNode: false,
      noBaseNodes: true,
      expectBusy: true,
    },
  ] as const;

  for (const tc of cases) {
    let invokeCount = 0;
    let validateInputsCount = 0;
    const baseDesc = fixedDescription();
    const firstBase = baseDesc.nodes[0]!;
    assert.equal(firstBase.kind, "base");
    const mixedDesc = tc.noBaseNodes
      ? { ...baseDesc, nodes: [] }
      : tc.mixedNonReadOnlyNode
        ? {
            ...baseDesc,
            nodes: [
              ...baseDesc.nodes,
              {
                ...firstBase,
                ref: { ...REF, skillId: "mutate.step" },
                base: {
                  ...firstBase.base,
                  implementation: {
                    bindingKey: "binding.mutate",
                    implementationId: "impl.mutate",
                    implementationVersion: "1.0.0",
                  },
                },
              },
            ],
          }
        : baseDesc;

    const value = fixture({
      bindingReadOnly: tc.bindingReadOnly,
      ...(tc.duplicateTrailingReadOnly
        ? {
            extraBindings: [
              {
                bindingKey: "binding.gather",
                implementationId: "impl.gather.ro",
                implementationVersion: "1.0.0",
                available: true,
                readOnly: true,
              },
            ],
          }
        : {}),
      ...(tc.expectBusy
        ? {
            environmentError: new Error("getEnvironment must not run before busy gate"),
            storeCreateError: new Error("materialStore.create must not run before busy gate"),
          }
        : {}),
      validateInputs: async () => {
        validateInputsCount += 1;
        return { valid: true, issues: [] };
      },
      resolve: async () => ({ status: "resolved", description: mixedDesc }),
      resolveSequence: async () => ({ status: "resolved", description: mixedDesc }),
      getActiveContinuation: () =>
        tc.hasContinuation
          ? { executionId: "queued_live_1", skillLabel: "move.travel_to" }
          : null,
      getActiveExecution: () =>
        tc.hasActiveExec ? { executionId: "exec_live_1", label: "excavate" } : null,
      invoke: async (request) => {
        invokeCount += 1;
        return {
          operationId: request.operationId,
          status: "completed" as const,
          observedAt: 20,
          summary: "observed",
          output: { anchors: [] },
          evidence: [],
          consumedEffects: [],
          effectsKnown: true,
        };
      },
    });
    try {
      const out = tc.useSequence
        ? await tool(value.tools, SKILL_SEQUENCE_TOOL_NAME).handler(
            { steps: [{ id: "step_1", skill: REF, inputs: { target: "tree" } }] },
            context(),
          )
        : await tool(value.tools, SKILL_EXECUTE_TOOL_NAME).handler(
            { skill: REF, inputs: { target: "tree" } },
            context(),
          );
      if (tc.expectBusy) {
        assert.equal(out.status, "failed", tc.label);
        assert.equal(out.metadata?.errorCode, "resource_busy", tc.label);
        assert.equal(validateInputsCount, 0, tc.label);
        assert.equal(invokeCount, 0, tc.label);
      } else {
        assert.notEqual(out.metadata?.errorCode, "resource_busy", tc.label);
        assert.equal(validateInputsCount, 1, tc.label);
        if (!tc.useSequence) {
          await waitForStatus(value, out.externalExecutionId!, "completed");
          assert.equal(invokeCount, 1, tc.label);
        }
      }
    } finally {
      await value.execution.shutdown();
    }
  }
});

test("validateAdapterInputs appends expected inputContract when resolver supplies inputSignature", async () => {
  const baseFx = fixture();
  const handles = createToolHandleStore();
  const adapterWithValidate: SkillAdapterPort = {
    ...baseFx.adapter,
    async validateInputs() {
      return {
        valid: false,
        issues: [{ path: "inputs.target", message: "unknown block id" }],
      };
    },
  };
  const tools = createSkillExecutionTools({
    execution: baseFx.execution,
    runtime: createSkillExecutionRuntime({ store: baseFx.store }),
    materialStore: baseFx.store,
    adapter: adapterWithValidate,
    handles,
    resolve: {
      resolve: async () => ({
        status: "resolved",
        description: fixedDescription(),
        inputSignature: "gather(target: string, count?: int [1,64])",
      }),
      resolveSequence: async () => ({
        status: "resolved",
        description: fixedDescription(),
      }),
    },
    environmentFor: async () => ({
      actualGameVersion: { scheme: "example.semver", value: "1.0.0" },
      environmentRevision: "env-r1",
      allowedNamespaces: ["example.game"],
      bindings: [
        {
          bindingKey: "binding.gather",
          implementationId: "impl.gather",
          implementationVersion: "1.0.0",
          available: true,
        },
      ],
      authorization: {
        grantRef: "grant-1",
        allowedNamespaces: ["example.game"],
      },
      budget: {
        budgetRef: "budget-1",
        maxClosureNodes: 10,
        maxDepth: 4,
        maxCalls: 8,
        maxLoopIterations: 8,
      },
    }),
    clock: () => 3_000,
  });
  try {
    const rejected = await tool(tools, SKILL_EXECUTE_TOOL_NAME).handler(
      { skill: REF, inputs: { target: "invalid_block" } },
      context(),
    );
    assert.equal(rejected.status, "failed");
    assert.equal(rejected.metadata?.errorCode, "invalid_input");
    assert.match(
      rejected.content,
      /at inputs\.target: unknown block id; expected inputContract: gather\(target: string, count\?: int \[1,64\]\)/,
    );
    assert.equal(handles.recentSkillMappings()[0]?.signature, "gather(target: string, count?: int [1,64])");
  } finally {
    await baseFx.execution.shutdown();
  }
});

test("createSkillExecutionTools forwards shouldYieldWait and clock to both skill__execute and skill__sequence", async () => {
  const seen: Array<{ readonly tool: string; readonly sessionId: string; readonly sinceMs: number }> = [];
  const cases: ReadonlyArray<{
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly callId: string;
  }> = [
    {
      toolName: SKILL_EXECUTE_TOOL_NAME,
      args: { skill: REF, inputs: { target: "tree" } },
      callId: "call-exec-yield",
    },
    {
      toolName: SKILL_SEQUENCE_TOOL_NAME,
      args: {
        steps: [{ id: "s1", skill: REF, inputs: { target: "tree" } }],
      },
      callId: "call-seq-yield",
    },
  ];
  for (const entry of cases) {
    const { fingerprint: _baseFp, ...baseBody } = fixedDescription();
    const seqRoot: SkillRef = {
      namespace: "ludens.sequence",
      skillId: "plan-1",
      version: "1",
      contentHash: `sha256:${"c".repeat(64)}`,
    };
    const seqBody = {
      ...baseBody,
      root: seqRoot,
      order: [REF, seqRoot],
      edges: [{ from: seqRoot, to: REF }],
      nodes: [
        ...baseBody.nodes,
        {
          ref: seqRoot,
          kind: "derived" as const,
          gameVersionRequirement: baseBody.nodes[0]!.gameVersionRequirement,
          versionMatch: { status: "compatible" as const },
          derived: {
            artifactId: "ludens.sequence/plan-1",
            artifactVersion: "1",
            irSchemaVersion: 1 as const,
            ir: {
              format: "ludens.skill-ir" as const,
              schemaVersion: 1 as const,
              root: {
                type: "sequence" as const,
                steps: [
                  {
                    type: "call" as const,
                    callId: "s1",
                    target: REF,
                    inputs: {
                      target: { type: "literal" as const, value: "tree" },
                    },
                  },
                ],
              },
              outputs: {},
            },
            maxDepth: 2,
            callSites: 1,
          },
        },
      ],
      inputs: {},
      budget: {
        ...baseBody.budget,
        request: {
          closureNodes: 2,
          maxDepth: 2,
          maxCalls: 1,
          maxLoopIterations: 0,
          runtimeEnforcementRequired: false,
        },
      },
    };
    const seqDesc: FixedExecutionDescription = {
      ...seqBody,
      fingerprint: computeFixedDescriptionFingerprint(seqBody),
    };
    const baseFx = fixture({
      invoke: () => new Promise(() => undefined),
      terminalWaitMs: 2_000,
      resolveSequence: async () => ({ status: "resolved", description: seqDesc }),
      shouldYieldWait: (sessionId, sinceMs) => {
        seen.push({ tool: entry.toolName, sessionId, sinceMs });
        return true;
      },
    });
    try {
      const startedAt = Date.now();
      const result = await tool(baseFx.tools, entry.toolName).handler({ ...entry.args, replaceActive: true }, {
        ...context(),
        toolCallId: entry.callId,
      });
      const elapsed = Date.now() - startedAt;
      assert.equal(
        result.status,
        "running",
        `${entry.toolName} yields as running (got: ${result.content})`,
      );
      assert.ok(elapsed < 500, `${entry.toolName} yielded early (${elapsed}ms)`);
    } finally {
      await baseFx.execution.shutdown();
    }
  }
  assert.deepEqual(
    seen.map((item) => ({ tool: item.tool, sinceMs: item.sinceMs })),
    [
      { tool: SKILL_EXECUTE_TOOL_NAME, sinceMs: 3_000 },
      { tool: SKILL_SEQUENCE_TOOL_NAME, sinceMs: 3_000 },
    ],
  );
});

const replacementTools = [
  {
    name: SKILL_EXECUTE_TOOL_NAME,
    args: { skill: REF, inputs: { target: "tree" } },
  },
  {
    name: SKILL_SEQUENCE_TOOL_NAME,
    args: { steps: [{ id: "first", skill: REF, inputs: { target: "tree" } }] },
  },
];

const completedReplacement = {
  kind: "accepted",
  executionId: "new",
  deduplicated: false,
  refSync: "synced",
  snapshot: {
    executionId: "new",
    status: "completed",
    summary: "replacement finished",
    observedAt: 3_000,
  },
} as const;

test("execution tools can explicitly replace a finished execution in one call", async (t) => {
  for (const entry of replacementTools) {
    await t.test(entry.name, async (t) => {
      const events: string[] = [];
      const value = fixture({
        getActiveExecution: () => ({ executionId: "prior" }),
        executionOverrides: {
          async cancel(id, request, access) {
            assert.equal(id, "prior");
            assert.deepEqual(request, { requestId: context().toolCallId, reason: "replaced by agent" });
            assert.deepEqual(access, { sessionId: SESSION, actor: "agent" });
            events.push("cancel");
            return {
              kind: "already_terminal",
              snapshot: { executionId: id, status: "completed", summary: "finished", observedAt: 3_000 },
            };
          },
          async start(request) {
            assert.deepEqual(request.arguments, entry.args);
            events.push("start");
            return completedReplacement;
          },
        },
      });
      t.after(() => value.execution.shutdown());
      const registered = tool(value.tools, entry.name);
      const schema = registered.parameters as {
        properties: Record<string, { type?: string }>;
        required: string[];
      };
      assert.equal(schema.properties.replaceActive?.type, "boolean");
      assert.ok(!schema.required.includes("replaceActive"));
      const result = await registered.handler({ ...entry.args, replaceActive: true }, context());
      assert.equal(result.status, "completed", result.content);
      assert.equal(result.metadata?.replacedExecutionId, "prior");
      assert.equal(result.metadata?.replacedExecutionStatus, "completed");
      assert.match(result.content, /Replaced prior execution prior \(completed\)/);
      assert.deepEqual(events, ["cancel", "start"]);
      const replay = await registered.handler({ ...entry.args, replaceActive: true }, context());
      assert.equal(replay.metadata?.errorCode, "resource_busy", replay.content);
      assert.deepEqual(events, ["cancel", "start"], "unbound replay cannot cancel or start");
    });
  }
});

test("explicit replacement starts only after validation and confirmed stop", async (t) => {
  for (const entry of replacementTools) {
    for (const scenario of [
      { name: "omitted flag", flag: {}, error: "resource_busy", events: [] },
      { name: "false flag", flag: { replaceActive: false }, error: "resource_busy", events: [] },
      { name: "non-boolean flag", flag: { replaceActive: "true" }, error: "invalid_input", events: [] },
      { name: "no active execution", idle: true, events: ["validate", "start"] },
      { name: "read-only execution", readOnly: true, events: ["validate", "start"] },
      { name: "Adapter rejects inputs", invalid: true, error: "invalid_input", events: ["validate"] },
      { name: "confirmed cancellation", stopped: true, events: ["validate", "cancel", "poll", "poll", "start"] },
      { name: "unconfirmed cancellation", cancelKind: "unconfirmed", error: "resource_busy", events: ["validate", "cancel"] },
      { name: "unsupported cancellation", cancelKind: "unsupported", error: "resource_busy", events: ["validate", "cancel"] },
      { name: "stop timeout", hung: true, error: "resource_busy", events: ["validate", "cancel", "poll"] },
      { name: "signal interrupts wait", abort: true, error: "resource_busy", events: ["validate", "cancel", "poll"] },
      { name: "caller already aborted", preAborted: true, error: "cancelled", events: ["validate"] },
    ] as const) {
      await t.test(`${entry.name} / ${scenario.name}`, async (t) => {
        const events: string[] = [];
        const controller = new AbortController();
        if ("preAborted" in scenario) controller.abort();
        let polls = 0;
        const value = fixture({
          bindingReadOnly: "readOnly" in scenario,
          getActiveExecution: () => "idle" in scenario ? null : { executionId: "prior" },
          cancelSettleWaitMs: "hung" in scenario ? 20 : 0,
          async validateInputs() {
            events.push("validate");
            return { valid: !("invalid" in scenario), issues: [] };
          },
          executionOverrides: {
            async cancel(id) {
              events.push("cancel");
              if (scenario.cancelKind === "unconfirmed") {
                return { kind: "unconfirmed", executionId: id, reason: "test cancellation" };
              }
              if (scenario.cancelKind === "unsupported") {
                return { kind: "unsupported", reason: "test cancellation" };
              }
              return { kind: "requested", executionId: id };
            },
            async getStatus(id, _access, signal) {
              events.push("poll");
              polls += 1;
              if ("abort" in scenario) controller.abort();
              if ("hung" in scenario) {
                assert.equal(signal?.aborted, false);
                return new Promise(() => undefined);
              }
              return {
                executionId: id,
                status: "stopped" in scenario && polls === 2 ? "cancelled" : "running",
                summary: "prior execution",
                observedAt: 3_000,
              };
            },
            async start(request) {
              assert.deepEqual(request.arguments, entry.args);
              events.push("start");
              return completedReplacement;
            },
          },
        });
        t.after(() => value.execution.shutdown());
        const registered = tool(value.tools, entry.name);
        const args = { ...entry.args, ...("flag" in scenario ? scenario.flag : { replaceActive: true }) };
        const result = await registered.handler(args, { ...context(), signal: controller.signal });
        if ("error" in scenario) {
          assert.equal(result.status, scenario.error === "cancelled" ? "cancelled" : "failed");
          assert.equal(result.metadata?.errorCode, scenario.error, result.content);
          assert.equal(result.metadata?.replacedExecutionId, undefined);
        } else {
          assert.equal(result.status, "completed", result.content);
          assert.equal(result.externalExecutionId, "new");
          if ("stopped" in scenario) {
            assert.equal(result.metadata?.replacedExecutionId, "prior");
            assert.equal(result.metadata?.replacedExecutionStatus, "cancelled");
            assert.match(result.content, /Replaced prior execution prior \(cancelled\)/);
          } else {
            assert.equal(result.metadata?.replacedExecutionId, undefined);
          }
        }
        if (scenario.name === "non-boolean flag") {
          assert.match(result.content, /replaceActive must be a boolean/);
          assert.match(registered.validateArguments?.(args, registered)?.[0]?.message ?? "", /replaceActive must be a boolean/);
        }
        assert.deepEqual(events, scenario.events);
      });
    }
  }
});

test("a replacement sequence with invalid static inputs leaves the active execution running", async (t) => {
  const setup = await createInputDiagnosticSetup();
  t.after(setup.close);
  for (const scenario of [
    { distance: "far", checked: 0, diagnostic: /steps\[0\]\.inputs\.distance/ },
    { distance: 8, checked: 1, diagnostic: /the Adapter rejected inputs/ },
  ]) {
    await t.test(`distance ${scenario.distance}`, async (t) => {
      const inputs = { direction: "north", distance: scenario.distance };
      let checked = 0;
      const value = fixture({
        resolveSequence: setup.resolveSequence,
        getActiveExecution: () => ({ executionId: "prior" }),
        async validateInputs(request) {
          checked += 1;
          assert.deepEqual(request.inputs, inputs);
          return { valid: false, issues: [{ path: "distance", message: "outside Adapter limits" }] };
        },
        executionOverrides: {
          async cancel() {
            assert.fail("An invalid sequence must never cancel the active execution");
          },
          async start() {
            assert.fail("An invalid sequence must never start");
          },
        },
      });
      t.after(() => value.execution.shutdown());
      const result = await tool(value.tools, SKILL_SEQUENCE_TOOL_NAME).handler({
        steps: [{ id: "first", skill: setup.ref, inputs }],
        replaceActive: true,
      }, context());
      assert.equal(result.metadata?.errorCode, "invalid_input", result.content);
      assert.match(result.content, scenario.diagnostic);
      assert.equal(checked, scenario.checked);
    });
  }
});

test("sequence replacement preflights static inputs and leaves dependent steps for execution", async (t) => {
  const setup = await createInputDiagnosticSetup();
  t.after(setup.close);
  const validated: unknown[] = [];
  const first = {
    direction: "north",
    distance: 8,
    waypoints: [{ x: 1, y: 2, z: 3 }],
  };
  const value = fixture({
    resolveSequence: setup.resolveSequence,
    async validateInputs(request) {
      validated.push(request.inputs);
      return { valid: true, issues: [] };
    },
    executionOverrides: { async start() { return completedReplacement; } },
  });
  t.after(() => value.execution.shutdown());
  const result = await tool(value.tools, SKILL_SEQUENCE_TOOL_NAME).handler({
    replaceActive: true,
    steps: [
      { id: "first", skill: setup.ref, inputs: first },
      {
        id: "computed",
        skill: setup.ref,
        inputs: {
          direction: "west",
          distance: 4,
          waypoints: [{ x: { $from: { step: "first", path: "distance" } }, y: 0, z: 0 }],
        },
      },
      {
        id: "conditional",
        skill: setup.ref,
        inputs: { direction: "east", distance: 16 },
        when: { step: "first", path: "distance", cmp: "exists" },
      },
    ],
  }, context());
  assert.equal(result.status, "completed", result.content);
  assert.deepEqual(validated, [first]);
});

test("explicit replacement waits for a staged continuation to stop", async (t) => {
  for (const entry of replacementTools) {
    for (const scenario of [
      { name: "marker clears", clears: true, expected: "stopped" },
      { name: "L4 confirms stop after the marker clears", clears: true, l4: "cancelled", expected: "cancelled" },
      { name: "L4 settled to unknown after the marker clears", clears: true, l4: "unknown", expected: "unknown" },
      { name: "L4 is still running after the marker clears", clears: true, l4: "running" },
      { name: "L4 has no status after the marker clears", clears: true, l4: "missing" },
      { name: "marker never clears", clears: false },
      { name: "cancellation unavailable", clears: false, unsupported: true },
      { name: "another continuation takes over", clears: true, next: true },
    ] as const) {
      await t.test(`${entry.name} / ${scenario.name}`, async (t) => {
        const prior = { executionId: "queued_prior", skillLabel: "example.game/gather" };
        let current: typeof prior | null = prior;
        let requested = false;
        let checks = 0;
        let statusReads = 0;
        let started = 0;
        let finishedAfterTimeout = false;
        const value = fixture({
          cancelSettleWaitMs: "expected" in scenario ? 400 : 65,
          getActiveContinuation: () => {
            if (requested && scenario.clears && ++checks >= 2) {
              current = "next" in scenario ? { ...prior, executionId: "queued_next" } : null;
            }
            return current;
          },
          ...("unsupported" in scenario ? {} : {
            cancelActiveContinuation: async (id, reason) => {
              assert.equal(id, prior.executionId);
              assert.equal(reason, "replaced by agent");
              return requested = true;
            },
          }),
          ...("l4" in scenario ? {
            continuationStatus: async (executionId) => {
              assert.equal(executionId, prior.executionId);
              if (scenario.l4 === "missing") return null;
              return {
                executionId,
                status:
                  scenario.l4 === "unknown"
                    ? "unknown"
                    : ++statusReads > 1 && (finishedAfterTimeout || scenario.l4 === "cancelled")
                      ? "cancelled"
                      : "running",
                summary: "staged continuation",
                updatedAt: 3_000,
                resultRefs: [],
                completeness: "complete",
              };
            },
          } : {}),
          executionOverrides: {
            async start() {
              started += 1;
              assert.equal(current, null);
              if (scenario.name === "L4 confirms stop after the marker clears") {
                assert.equal(statusReads, 2);
              }
              return completedReplacement;
            },
          },
        });
        t.after(() => value.execution.shutdown());
        const result = await tool(value.tools, entry.name).handler({ ...entry.args, replaceActive: true }, context());
        assert.equal(requested, !("unsupported" in scenario));
        if ("expected" in scenario) {
          assert.equal(started, 1);
          assert.equal(result.metadata?.replacedExecutionId, prior.executionId, result.content);
          assert.equal(result.metadata?.replacedExecutionStatus, scenario.expected);
        } else {
          assert.equal(started, 0);
          assert.equal(result.metadata?.errorCode, "resource_busy", result.content);
          if ("next" in scenario) {
            assert.match(result.content, /Stopped prior execution queued_prior/);
          }
          if (scenario.name === "L4 is still running after the marker clears") {
            const retry = await tool(value.tools, entry.name).handler(entry.args, {
              ...context(),
              toolCallId: "retry-after-unconfirmed-stop",
            });
            assert.equal(retry.metadata?.errorCode, "resource_busy", retry.content);
            assert.equal(started, 0);
            finishedAfterTimeout = true;
            const afterStop = await tool(value.tools, entry.name).handler(entry.args, {
              ...context(),
              toolCallId: "retry-after-confirmed-stop",
            });
            assert.equal(afterStop.externalExecutionId, "new", afterStop.content);
            assert.equal(started, 1);
          }
        }
      });
    }
  }
});

test("skill__cancel waits briefly to confirm stop and stays requested when unconfirmed", async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly settleWaitMs: number;
    readonly transitionAfterPoll?: number;
    readonly terminalStatus?: "cancelled" | "completed" | "failed";
    readonly throwOnStatus?: boolean;
    readonly abortAfterFirstPoll?: boolean;
    readonly expectedCancelState: "confirmed" | "requested";
    readonly expectedExecutionStatus?: string;
  }> = [
    {
      label: "confirms cancellation when execution reaches cancelled within settle window",
      settleWaitMs: 400,
      transitionAfterPoll: 2,
      terminalStatus: "cancelled",
      expectedCancelState: "confirmed",
      expectedExecutionStatus: "cancelled",
    },
    {
      label: "confirms stop when execution finishes as completed during settle window",
      settleWaitMs: 400,
      transitionAfterPoll: 1,
      terminalStatus: "completed",
      expectedCancelState: "confirmed",
      expectedExecutionStatus: "completed",
    },
    {
      label: "confirms stop when execution finishes as failed during settle window",
      settleWaitMs: 400,
      transitionAfterPoll: 1,
      terminalStatus: "failed",
      expectedCancelState: "confirmed",
      expectedExecutionStatus: "failed",
    },
    {
      label: "stays requested honestly when execution remains running past settle window",
      settleWaitMs: 60,
      expectedCancelState: "requested",
    },
    {
      label: "disabling settle wait (0ms) returns requested immediately without polling",
      settleWaitMs: 0,
      transitionAfterPoll: 1,
      terminalStatus: "cancelled",
      expectedCancelState: "requested",
    },
    {
      label: "falls back to requested honestly when getStatus throws",
      settleWaitMs: 400,
      throwOnStatus: true,
      expectedCancelState: "requested",
    },
    {
      label: "stops waiting early and stays requested when AbortSignal aborts",
      settleWaitMs: 800,
      abortAfterFirstPoll: true,
      expectedCancelState: "requested",
    },
  ];

  for (const c of cases) {
    let polls = 0;
    const abortController = new AbortController();
    const fakeExecution = {
      async cancel() {
        return { kind: "requested" as const, executionId: "exec-c1" };
      },
      async getStatus() {
        polls += 1;
        if (c.throwOnStatus === true) {
          throw new Error("transient status read failure");
        }
        if (c.abortAfterFirstPoll === true && polls === 1) {
          setTimeout(() => abortController.abort(), 5);
        }
        if (
          c.transitionAfterPoll !== undefined &&
          c.terminalStatus !== undefined &&
          polls >= c.transitionAfterPoll
        ) {
          return {
            executionId: "exec-c1",
            status: c.terminalStatus,
            summary: `ended (${c.terminalStatus})`,
            observedAt: 3_050,
          };
        }
        return {
          executionId: "exec-c1",
          status: "running" as const,
          summary: "still stopping",
          observedAt: 3_010,
        };
      },
    } as unknown as ExecutionRuntime;
    const baseFx = fixture();
    try {
      const tools = createSkillExecutionTools({
        execution: fakeExecution,
        runtime: createSkillExecutionRuntime({ store: baseFx.store }),
        materialStore: baseFx.store,
        adapter: baseFx.adapter,
        cancelSettleWaitMs: c.settleWaitMs,
        resolve: {
          resolve: async () => ({ status: "resolved", description: fixedDescription() }),
          resolveSequence: async () => ({ status: "resolved", description: fixedDescription() }),
        },
        environmentFor: async () => ({
          actualGameVersion: { scheme: "example.semver", value: "1.0.0" },
          environmentRevision: "env-r1",
          allowedNamespaces: ["example.game"],
          bindings: [],
          authorization: { grantRef: "g", allowedNamespaces: ["example.game"] },
          budget: { budgetRef: "b", maxClosureNodes: 4, maxDepth: 2, maxCalls: 4, maxLoopIterations: 4 },
        }),
      });
      const cancelTool = tool(tools, SKILL_CANCEL_TOOL_NAME);
      const res = await cancelTool.handler(
        { executionId: "exec-c1" },
        { ...context(), signal: abortController.signal },
      );
      assert.equal(res.status, "completed", c.label);
      assert.equal(res.metadata?.cancelState, c.expectedCancelState, c.label);
      if (c.expectedExecutionStatus !== undefined) {
        assert.equal(res.metadata?.executionStatus, c.expectedExecutionStatus, c.label);
      }
      if (c.settleWaitMs === 0) {
        assert.equal(polls, 0, c.label);
      }
      if (c.abortAfterFirstPoll === true) {
        assert.equal(polls, 1, c.label);
      }
    } finally {
      await baseFx.execution.shutdown();
    }
  }
});

test("standing_order in-flight executions coordinate cleanly across execute, replaceActive, status, and cancel", async (t) => {
  const standingId = "standing_session-1_ord_retreat_1";
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly l4Status: "cancelled" | "running" | "missing";
    readonly expectedCancelState: "confirmed" | "requested";
    readonly expectedReplaceOk: boolean;
  }> = [
    {
      label: "L4 confirms standing_order cancellation",
      l4Status: "cancelled",
      expectedCancelState: "confirmed",
      expectedReplaceOk: true,
    },
    {
      label: "pre-start standing_order absent from L4 confirms stopped once marker clears",
      l4Status: "missing",
      expectedCancelState: "confirmed",
      expectedReplaceOk: true,
    },
    {
      label: "standing_order still running in L4 stays requested / resource_busy",
      l4Status: "running",
      expectedCancelState: "requested",
      expectedReplaceOk: false,
    },
  ];

  for (const tc of cases) {
    await t.test(tc.label, async (t) => {
      let active: {
        readonly executionId: string;
        readonly skillLabel: string;
        readonly kind: "standing_order";
      } | null = {
        executionId: standingId,
        skillLabel: "minecraft.java/move.retreat",
        kind: "standing_order",
      };
      let cancelledBy = "";
      let started = 0;
      const value = fixture({
        cancelSettleWaitMs: 65,
        queueNextToolName: "skill__queue_next",
        getActiveContinuation: () => active,
        cancelActiveContinuation: async (executionId, reason) => {
          if (active?.executionId !== executionId) return false;
          cancelledBy = reason;
          active = null;
          return true;
        },
        continuationStatus: async (executionId) => {
          assert.equal(executionId, standingId);
          if (tc.l4Status === "missing") return null;
          return {
            executionId,
            status: tc.l4Status,
            summary: "standing reflex",
            updatedAt: 3_000,
            resultRefs: [],
            completeness: "complete",
          };
        },
        executionOverrides: {
          async start() {
            started += 1;
            return completedReplacement;
          },
        },
      });
      t.after(() => value.execution.shutdown());

      // 1. skill__execute without replaceActive surfaces standing reflex + queue hint.
      const busy = await tool(value.tools, SKILL_EXECUTE_TOOL_NAME).handler(
        { skill: REF, inputs: { target: "tree" } },
        context(),
      );
      assert.equal(busy.status, "failed");
      assert.equal(busy.metadata?.errorCode, "resource_busy");
      assert.match(busy.content, /standing reflex standing_session-1_ord_retreat_1/);
      assert.match(busy.content, /skill__queue_next/);
      assert.equal(started, 0);

      // 2. skill__status reports Standing reflex in flight and rejects duplicate poll.
      const status = await tool(value.tools, SKILL_STATUS_TOOL_NAME).handler(
        { executionId: standingId },
        context(),
      );
      assert.equal(status.status, "completed");
      assert.match(status.content, /Standing reflex standing_session-1_ord_retreat_1/);
      const dupStatus = await tool(value.tools, SKILL_STATUS_TOOL_NAME).handler(
        { executionId: standingId },
        context(),
      );
      assert.equal(dupStatus.status, "failed");
      assert.equal(dupStatus.metadata?.errorCode, "redundant_status_poll");

      // 3. skill__cancel settles according to L4 evidence.
      const cancelRes = await tool(value.tools, SKILL_CANCEL_TOOL_NAME).handler(
        { executionId: standingId },
        context(),
      );
      assert.equal(cancelRes.status, "completed");
      assert.equal(cancelledBy, "agent requested");
      assert.equal(cancelRes.metadata?.cancelState, tc.expectedCancelState);
      assert.match(cancelRes.content, /Cancellation of standing reflex standing_session-1_ord_retreat_1/);

      // 4. After marker clears, status reports standing_order_not_in_flight.
      const afterStatus = await tool(value.tools, SKILL_STATUS_TOOL_NAME).handler(
        { executionId: standingId },
        { ...context(), turnId: "turn-2" },
      );
      assert.equal(afterStatus.status, "failed");
      assert.equal(afterStatus.metadata?.errorCode, "standing_order_not_in_flight");

      // 5. Re-arm active standing reflex and verify replaceActive: true behavior.
      active = {
        executionId: standingId,
        skillLabel: "minecraft.java/move.retreat",
        kind: "standing_order",
      };
      const replaced = await tool(value.tools, SKILL_EXECUTE_TOOL_NAME).handler(
        { skill: REF, inputs: { target: "tree" }, replaceActive: true },
        { ...context(), toolCallId: "tc-replace" },
      );
      assert.equal(cancelledBy, "replaced by agent");
      if (tc.expectedReplaceOk) {
        assert.equal(started, 1);
        assert.equal(replaced.metadata?.replacedExecutionId, standingId);
      } else {
        assert.equal(started, 0);
        assert.equal(replaced.metadata?.errorCode, "resource_busy");
        assert.match(replaced.content, /standing reflex standing_session-1_ord_retreat_1/);
      }
    });
  }
});
