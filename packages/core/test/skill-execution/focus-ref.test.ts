import assert from "node:assert/strict";
import test from "node:test";

import { createSkillResolver } from "@ludensagent/capabilities/resolution";
import {
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
} from "@ludensagent/execution";
import {
  createExecutionRuntime,
  createInMemoryExecutionJournal,
  type ExecutionStartRequest,
} from "@ludensagent/core/execution";
import {
  createSkillExecutionPort,
  createSkillExecutionTools,
  readSkillSequenceArguments,
  readSkillStartArguments,
  type SkillFocusRefObservation,
} from "@ludensagent/core/skill-execution";
import { createToolDispatcher, createToolRegistry } from "@ludensagent/core/tools";
import {
  agentContext,
  allowAllTools,
  createControlledAdapter,
  createControlledGrant,
  createLiveSkillCatalog,
  trustedEnvironment,
} from "../fixtures/live-skill-composition.ts";

test("both skill argument readers normalize optional focus refs without altering skill inputs", () => {
  const skill = { namespace: "test", skillId: "observe", version: "1", contentHash: "hash" };
  const inputs = { focusRef: "input owned by the skill" };
  const steps = [{ id: "first", skill, inputs }];
  const cases = [
    ["omitted", {}, {}],
    ["null", { focusRef: null }, {}],
    ["number", { focusRef: 42 }, {}],
    ["object", { focusRef: { id: "chk_1" } }, {}],
    ["blank", { focusRef: " \n\t" }, {}],
    ["trimmed", { focusRef: " chk_1 " }, { focusRef: "chk_1" }],
    ["multiline", { focusRef: "a\r\n\t b\u2028c" }, { focusRef: "a b c" }],
    ["oversized", { focusRef: "x".repeat(300) }, { focusRef: "x".repeat(64) }],
    ["trimmed at the limit", { focusRef: "x".repeat(63) + " y" }, { focusRef: "x".repeat(63) }],
    ["whole Unicode characters", { focusRef: "🧭".repeat(65) }, { focusRef: "🧭".repeat(64) }],
  ] as const;

  for (const [label, annotation, expected] of cases) {
    assert.deepEqual(readSkillStartArguments({ skill, inputs, ...annotation }), {
      skill, inputs, ...expected,
    }, label);
    assert.deepEqual(readSkillSequenceArguments({ steps, ...annotation }), {
      steps: [{
        callId: "first",
        skill,
        inputs: { focusRef: { type: "literal", value: "input owned by the skill" } },
      }],
      ...expected,
    }, label);
  }
});

test("a focus annotation preserves the sequence's existing input and condition checks", () => {
  const skill = { namespace: "test", skillId: "inspect", version: "1", contentHash: "hash" };
  const nested = Array.from({ length: 9 }).reduce<unknown>((inner) => [inner], 1);
  const wide = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, i]));
  for (const [label, fields, reason] of [
    ["expression depth", { inputs: { nested } }, /nested too deeply/],
    ["expression width", { inputs: { wide } }, /too many fields/],
    ["condition shape", { inputs: {}, when: false }, /when must be an object/],
  ] as const) {
    assert.throws(
      () => readSkillSequenceArguments({ focusRef: [], steps: [{ id: "a", skill, ...fields }] }),
      reason,
      label,
    );
  }
});

test("focus refs and observer failures preserve dispatched actions, P6 requests and retry identity", async (t) => {
  const catalog = await createLiveSkillCatalog();
  const resolve = createSkillResolver({
    registry: catalog.registry,
    context: agentContext,
    contractResolver: catalog.contractResolver,
  });
  const adapter = createControlledAdapter();
  const materialStore = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store: materialStore });
  const journal = createInMemoryExecutionJournal();
  const execution = createExecutionRuntime({
    journal,
    port: createSkillExecutionPort({
      runtime,
      materialStore,
      adapter: adapter.port,
      grantAuthority: createControlledGrant().authority,
    }),
    originValidator: { validate: async () => ({ valid: true }) },
    sessions: { recordExecutionRef: async () => {} },
  });
  t.after(async () => {
    await execution.shutdown();
    await runtime.shutdown();
    await catalog.registry.close();
  });

  const skill = catalog.baseRef;
  const inputs = { target: "first target" };
  const second = { target: "second target" };
  const steps = [
    { id: "a", skill, inputs },
    { id: "b", skill, inputs: second, when: { step: "a", path: "result", cmp: "exists" } },
  ];
  const limits = { maxCalls: 2, maxDepth: 3, maxLoopIterations: 1 };
  const calls = [
    ["skill__execute", { skill, inputs }, [inputs]],
    ["skill__sequence", { steps, limits }, [inputs, second]],
  ] as const;
  const annotations = [
    ["omitted", {}, {}],
    ["null", { focusRef: null }, {}],
    ["malformed", { focusRef: { id: "chk_1" } }, {}],
    ["other-item", { focusRef: " chk_99 " }, { focusRef: "chk_99" }],
    ["oversized", { focusRef: "x".repeat(300) }, { focusRef: "x".repeat(64) }],
  ] as const;
  const requests: ExecutionStartRequest[] = [];
  const observations: SkillFocusRefObservation[] = [];
  for (const [includeFocusRefArgument, includeThoughtArgument] of [
    [false, false], [false, true], [true, false], [true, true],
  ] as const) {
    const registry = createToolRegistry();
    const tools = createSkillExecutionTools({
      execution: {
        ...execution,
        start(request, access, signal) {
          requests.push(request);
          return execution.start(request, access, signal);
        },
      },
      runtime,
      materialStore,
      adapter: adapter.port,
      resolve,
      includeFocusRefArgument,
      includeThoughtArgument,
      environmentFor: async () => trustedEnvironment(),
      terminalWaitMs: 1_500,
      clock: () => 4_200,
      onFocusRefObserved(observation) {
        observations.push(observation);
        if (observation.focusRef === "detour") {
          return Promise.reject(new Error("sink unavailable"));
        }
        if (includeFocusRefArgument) throw new Error("observer unavailable");
      },
    });
    tools.forEach((tool) => registry.register(tool));
    const dispatcher = createToolDispatcher({ registry, accessPolicy: allowAllTools });
    const ids = {
      sessionId: `session-${includeFocusRefArgument}-${includeThoughtArgument}`,
      runId: "run-1",
      turnId: "turn-1",
    };
    const context = { ...ids, signal: new AbortController().signal };
    const thought = includeThoughtArgument ? { thought: "Inspect the selected targets." } : {};
    const execute = registry.get("skill__execute")!;
    const missingOrigin = await execute.handler(
      { skill, inputs, focusRef: "survival" },
      { ...context, runId: "", turnId: "", toolCallId: "missing-origin" },
    );
    assert.equal(missingOrigin.status, "failed");
    assert.deepEqual(observations.at(-1), {
      sessionId: ids.sessionId,
      toolName: "skill__execute",
      skillLabel: "live.game/observe@1.0.0",
      focusRef: "survival",
      at: 4_200,
    });
    for (const [name, args, expectedInputs] of calls) {
      for (const field of includeThoughtArgument ? ["forged"] : ["forged", "thought"]) {
        const [invalid] = await dispatcher.dispatch([
          { id: "invalid", name, arguments: { ...args, focusRef: "chk_1", [field]: "unadvertised" } },
        ], context);
        assert.equal(invalid.metadata?.errorCode, "invalid_arguments", `${name}, unadvertised ${field}`);
        assert.ok(invalid.content.includes(field), invalid.content);
      }

      for (const [variant, annotation, expected] of annotations) {
        const id = `${name}-${variant}`;
        const label = `${id}, focusRef=${includeFocusRefArgument}, thought=${includeThoughtArgument}`;
        const before = adapter.invocations.length;
        const beforeObservations = observations.length;
        const [started] = await dispatcher.dispatch([
          { id, name, arguments: { ...args, ...thought, ...annotation } },
        ], context);
        assert.equal(started.status, "completed", `${label}: ${started.content}`);
        assert.ok(started.externalExecutionId, label);
        const observation = { ...ids, toolName: name, skillLabel: "live.game/observe@1.0.0", at: 4_200 };
        assert.deepEqual(observations.slice(beforeObservations), [{ ...observation, ...expected }], label);
        const request = requests.at(-1)!;
        assert.deepEqual(request.arguments, args, label);
        assert.ok(request.idempotencyKey, label);
        const record = await journal.get(started.externalExecutionId);
        assert.equal(record?.idempotencyKey, request.idempotencyKey, label);

        const [retry] = await dispatcher.dispatch([
          { id, name, arguments: { ...args, focusRef: "detour" } },
        ], context);
        assert.equal(retry.status, "completed", `${label}: ${retry.content}`);
        assert.equal(retry.externalExecutionId, started.externalExecutionId, label);
        assert.equal(requests.at(-1)?.idempotencyKey, request.idempotencyKey, label);
        assert.deepEqual(requests.at(-1)?.arguments, args, label);
        assert.deepEqual(observations.slice(beforeObservations + 1), [
          { ...observation, focusRef: "detour" },
        ], label);
        assert.deepEqual(
          adapter.invocations.slice(before).map((action) => action.inputs),
          expectedInputs,
          label,
        );
      }
    }
  }
});
