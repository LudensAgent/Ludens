import assert from "node:assert/strict";
import test from "node:test";

import { textResponse, toolResponse } from "../agent/helpers.ts";
import {
  createControlledAdapter,
  createLiveComposition,
  createLiveSkillCatalog,
} from "../fixtures/live-skill-composition.ts";
import {
  createQueuedProvider,
  metadataValue,
  runWhenIdle,
  toolCall,
  toolResult,
  waitForTerminal,
} from "../fixtures/live-skill-test-helpers.ts";

test("a one-shot sequence dispatches steps without another model call", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_seq", "skill__sequence", {
        steps: [
          {
            id: "first",
            skill: catalog.baseRef,
            inputs: { target: "oak" },
          },
          {
            id: "second",
            skill: catalog.baseRef,
            inputs: {
              target: { $from: { step: "first", path: "result" } },
            },
            when: {
              step: "first",
              path: "result",
              cmp: "eq",
              value: "oak",
            },
          },
        ],
      }),
    ]),
    textResponse("done")
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    shortActionWaitMs: 1_500,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-sequence",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "observe twice" },
    });
    const result = await toolResult(composition, session.id, "call_seq");
    assert.equal(
      result.metadata?.toolResultStatus,
      "completed",
      result.content ?? ""
    );
    const executionId = metadataValue(result, "externalExecutionId");
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId as string);
    const material = await composition.materialStore.findByExecutionId(
      executionId as string
    );
    assert.equal(material?.report.status, "completed");
    assert.deepEqual(
      material?.report.calls.map((call) => call.path),
      ["root/steps[0]", "root/steps[1]/then"]
    );
    assert.deepEqual(
      composition.adapter.invocations.map((call) => call.inputs.target),
      ["oak", "oak"]
    );
    // The receipt records each step's resolved inputs, not only its ref.
    assert.deepEqual(material?.report.calls[1]?.inputs, { target: "oak" });
    // One model call produced the sequence; the next saw its result. No model
    // call happened between the steps.
    assert.equal(provider.requests.length, 2);
    assert.match(result.content ?? "", /first:.*output=\{"result":"oak"\}.*second:.*output=\{"result":"oak"\}/s);
    assert.match(JSON.stringify(provider.requests[1]?.messages), /first:.*output=.*second:.*output=/s);
    provider.push(
      toolResponse([toolCall("receipt", "skill__result", { executionId })]),
      textResponse("done"),
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "read the step outputs" },
    });
    const receipt = await toolResult(composition, session.id, "receipt");
    const report = JSON.parse(receipt.content ?? "");
    assert.deepEqual(report.calls.map((call: { output?: unknown }) => call.output), [
      { result: "oak" }, { result: "oak" },
    ]);
    assert.equal(composition.adapter.invocations.length, 2);
  } finally {
    await composition.shutdown();
  }
});

test("a running sequence reports finished step status and cause before the last step returns", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  provider.push(toolResponse([toolCall("running_steps", "skill__sequence", {
    onError: "continue",
    steps: ["observed", "attempt", "alpha", "beta", "gamma", "delta", "epsilon", "pending"].map((id) => ({
      id, skill: catalog.baseRef, inputs: { target: id },
    })),
  })]), textResponse("done"));
  const composition = await createLiveComposition({
    catalog, provider, shortActionWaitMs: 500,
    adapter: createControlledAdapter({
      invoke: async ({ inputs, operationId }) => {
        if (inputs.target === "pending") await wait;
        const result = { operationId, observedAt: 1_000, evidence: [], consumedEffects: [], effectsKnown: true };
        return inputs.target === "attempt"
          ? { ...result, status: "rejected", summary: "not admitted", error: { code: "denied", message: "required 3, available 2" } }
          : { ...result, status: "completed", summary: "checked ".repeat(40), output: { result: "detail-only" } };
      },
    }),
  });
  try {
    const session = await composition.runtime.createSession({ worldSessionId: "running-steps" });
    await runWhenIdle(composition, { trigger: { type: "user_input", content: "check the sequence" } });
    const result = await toolResult(composition, session.id, "running_steps");
    assert.equal(result.metadata?.toolResultStatus, "running", result.content ?? "");
    const content = result.content ?? "";
    assert.match(content, /attempt.*rejected.*denied.*required 3, available 2/);
    assert.match(content, /observed completed.*checked/);
    assert.match(content, /epsilon completed.*checked/);
    assert.ok(content.length < 1_200, "live receipts should stay compact");
    assert.doesNotMatch(content, /detail-only|pending.*completed/);
    const id = metadataValue(result, "externalExecutionId");
    assert.equal(typeof id, "string");
    provider.push(toolResponse([toolCall("partial", "skill__result", { executionId: id })]), textResponse("done"));
    await runWhenIdle(composition, { trigger: { type: "user_input", content: "read the receipts" } });
    const page = await toolResult(composition, session.id, "partial");
    assert.match(page.content ?? "", /attempt.*rejected.*denied.*required 3, available 2/);
    assert.doesNotMatch(page.content ?? "", /detail-only|pending.*completed|budgetGranted/);
    release();
    await waitForTerminal(composition, id as string);
    assert.equal(composition.adapter.invocations.length, 8);
  } finally {
    release();
    await composition.shutdown();
  }
});

test("large step outputs keep both identifiers and small numeric facts in the model receipt", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(toolResponse([
    toolCall("compare", "skill__sequence", {
      steps: ["oak", "birch", "cedar"].map((target) => ({
        id: target, skill: catalog.baseRef, inputs: { target },
      })),
    }),
  ]), textResponse("done"));
  const composition = await createLiveComposition({
    catalog, provider, shortActionWaitMs: 1_500,
    adapter: createControlledAdapter({
      invoke: async (request) => ({
        operationId: request.operationId, status: "completed", observedAt: 1_000,
        summary: "observation", evidence: [], consumedEffects: [], effectsKnown: true,
        output: { details: "x".repeat(1_300), total: request.inputs.target === "cedar" ? 43 : 21 },
      }),
    }),
  });
  try {
    const session = await composition.runtime.createSession({ worldSessionId: "world-compare" });
    await runWhenIdle(composition, { trigger: { type: "user_input", content: "compare" } });
    const result = await toolResult(composition, session.id, "compare");
    assert.match(result.content ?? "", /oak:.*"total":21.*birch:.*"total":21.*cedar:.*"total":43.*skill__result/s);
  } finally {
    await composition.shutdown();
  }
});

test("unknown and cancelled steps keep their status and cause without dispatching a successor", async () => {
  for (const [status, effectsKnown] of [["unknown", false], ["cancelled", true], ["cancelled", false]] as const) {
    const catalog = await createLiveSkillCatalog();
    const provider = createQueuedProvider();
    provider.push(toolResponse([toolCall("check", "skill__sequence", {
      onError: "stop",
      steps: ["probe", "next"].map((id) => ({ id, skill: catalog.baseRef, inputs: { target: "oak" } })),
    })]), textResponse("done"));
    const composition = await createLiveComposition({
      catalog, provider, shortActionWaitMs: 1_500,
      adapter: createControlledAdapter({
        invoke: async (request) => ({
          operationId: request.operationId, status, observedAt: 1_000,
          summary: "no receipt", evidence: [], consumedEffects: [], effectsKnown,
        }),
      }),
    });
    try {
      const session = await composition.runtime.createSession({ worldSessionId: "world-" + status });
      await runWhenIdle(composition, { trigger: { type: "user_input", content: "check" } });
      const result = await toolResult(composition, session.id, "check");
      assert.equal(composition.adapter.invocations.length, 1, status + ": " + result.content);
      assert.doesNotMatch(result.content ?? "", /failed \(1\/1\)/, status);
      assert.equal(result.content?.includes("effects unconfirmed"), !effectsKnown, status);
      assert.match(result.content ?? "", new RegExp("probe: " + status + ".*no receipt"), status);
    } finally {
      await composition.shutdown();
    }
  }
});

test("a derived step exposes its declared output without projecting internal outputs", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(toolResponse([toolCall("derived", "skill__sequence", {
    steps: [{ id: "survey", skill: catalog.derivedRef, inputs: { target: "oak" } }],
  })]), textResponse("done"));
  const composition = await createLiveComposition({ catalog, provider, shortActionWaitMs: 1_500 });
  try {
    const session = await composition.runtime.createSession({ worldSessionId: "world-derived" });
    await runWhenIdle(composition, { trigger: { type: "user_input", content: "survey" } });
    const result = await toolResult(composition, session.id, "derived");
    assert.match(result.content ?? "", /survey:.*"first":"oak".*"second":"birch"/s);
    const executionId = metadataValue(result, "externalExecutionId");
    provider.push(toolResponse([toolCall("read", "skill__result", { executionId })]), textResponse("done"));
    await runWhenIdle(composition, { trigger: { type: "user_input", content: "read" } });
    const receipt = await toolResult(composition, session.id, "read");
    const { calls } = JSON.parse(receipt.content ?? "");
    assert.deepEqual(calls.map((call: { output?: unknown }) => call.output), [
      undefined, undefined, { first: "oak", second: "birch" },
    ]);
    assert.equal(composition.adapter.invocations.length, 2);
  } finally {
    await composition.shutdown();
  }
});

test("a tightened call budget fails before any step dispatches", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_seq_budget", "skill__sequence", {
        steps: [
          { id: "first", skill: catalog.baseRef, inputs: { target: "oak" } },
          { id: "second", skill: catalog.baseRef, inputs: { target: "oak" } },
        ],
        limits: { maxCalls: 1 },
      }),
    ]),
    textResponse("done")
  );
  const composition = await createLiveComposition({ catalog, provider });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-sequence-budget",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "run a bounded sequence" },
    });
    const result = await toolResult(composition, session.id, "call_seq_budget");
    assert.equal(result.metadata?.toolResultStatus, "failed");
    assert.match(result.content ?? "", /budget_exceeded/);
    assert.equal(composition.adapter.invocations.length, 0);
    assert.equal(provider.requests.length, 2);
  } finally {
    await composition.shutdown();
  }
});

test("a false step precondition stops the remaining steps", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_seq_stop", "skill__sequence", {
        steps: [
          {
            id: "first",
            skill: catalog.baseRef,
            inputs: { target: "oak" },
          },
          {
            id: "second",
            skill: catalog.baseRef,
            inputs: {
              target: { $from: { step: "first", path: "result" } },
            },
            when: {
              step: "first",
              path: "result",
              cmp: "eq",
              value: "wrong",
            },
          },
        ],
      }),
    ]),
    textResponse("done")
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    shortActionWaitMs: 1_500,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-sequence-stop",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "observe once" },
    });
    const result = await toolResult(composition, session.id, "call_seq_stop");
    assert.equal(
      result.metadata?.toolResultStatus,
      "completed",
      result.content ?? ""
    );
    const executionId = metadataValue(result, "externalExecutionId");
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId as string);
    const material = await composition.materialStore.findByExecutionId(
      executionId as string
    );
    assert.equal(material?.report.status, "completed");
    assert.equal(material?.report.stopReason, "precondition_false");
    assert.match(result.content ?? "", /precondition_false.*second.*first.result eq "wrong".*root\/steps\[1\]/s);
    assert.match(result.content ?? "", /first:.*output=\{"result":"oak"\}/s);
    assert.deepEqual(
      material?.report.calls.map((call) => call.path),
      ["root/steps[0]"]
    );
    assert.deepEqual(material?.report.untriedPaths, [
      "root/steps[1]/then",
    ]);
    assert.equal(composition.adapter.invocations.length, 1);
    assert.equal(provider.requests.length, 2);
  } finally {
    await composition.shutdown();
  }
});

test("skill__sequence honors session defaultSequenceOnError, per-call onError override, dynamic description, and invalid onError rejection", async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly defaultSequenceOnError?: "stop" | "continue";
    readonly callOnError?: "stop" | "continue";
    readonly expectedDispatches: number;
    readonly expectedDefaultDescFragment: string;
  }> = [
    {
      label: "default stop halts after first failure",
      defaultSequenceOnError: undefined,
      callOnError: undefined,
      expectedDispatches: 1,
      expectedDefaultDescFragment: "Defaults to onError: 'stop'",
    },
    {
      label: "session default continue runs second step after first failure",
      defaultSequenceOnError: "continue",
      callOnError: undefined,
      expectedDispatches: 2,
      expectedDefaultDescFragment: "Defaults to onError: 'continue'",
    },
    {
      label: "per-call stop overrides session default continue",
      defaultSequenceOnError: "continue",
      callOnError: "stop",
      expectedDispatches: 1,
      expectedDefaultDescFragment: "Defaults to onError: 'continue'",
    },
    {
      label: "per-call continue overrides session default stop",
      defaultSequenceOnError: "stop",
      callOnError: "continue",
      expectedDispatches: 2,
      expectedDefaultDescFragment: "Defaults to onError: 'stop'",
    },
  ];

  for (const tc of cases) {
    const catalog = await createLiveSkillCatalog();
    const provider = createQueuedProvider();
    provider.push(
      toolResponse([
        toolCall("call_seq_policy", "skill__sequence", {
          ...(tc.callOnError === undefined ? {} : { onError: tc.callOnError }),
          steps: [
            { id: "first", skill: catalog.baseRef, inputs: { target: "oak" } },
            { id: "second", skill: catalog.baseRef, inputs: { target: "birch" } },
            {
              id: "third", skill: catalog.baseRef, inputs: { target: "cedar" },
              when: { step: "second", path: "result", cmp: "eq", value: "pine" },
            },
          ],
        }),
      ]),
      textResponse("done")
    );
    let dispatchCount = 0;
    const composition = await createLiveComposition({
      catalog,
      provider,
      shortActionWaitMs: 1_500,
      ...(tc.defaultSequenceOnError === undefined
        ? {}
        : { defaultSequenceOnError: tc.defaultSequenceOnError }),
      adapter: createControlledAdapter({
        invoke: async (request) => {
          dispatchCount += 1;
          if (dispatchCount === 1) {
            return {
              operationId: request.operationId,
              status: "failed",
              summary: "first failed",
              output: { available: 2 },
              observedAt: 1_000,
              evidence: [],
              consumedEffects: [],
              effectsKnown: true,
              error: { code: "step_failed", message: "required 3, available 2" },
            };
          }
          return {
            operationId: request.operationId,
            status: "completed",
            summary: "second ok",
            observedAt: 1_001,
            evidence: [],
            consumedEffects: [],
            effectsKnown: true,
            output: { result: "birch" },
          };
        },
      }),
    });
    try {
      const session = await composition.runtime.createSession({
        worldSessionId: `world-seq-${tc.label}`,
      });
      await runWhenIdle(composition, {
        trigger: { type: "user_input", content: "run two steps" },
      });
      const firstRequestTools = provider.requests[0]?.tools ?? [];
      const seqTool = firstRequestTools.find((t) => t.name === "skill__sequence");
      assert.ok(seqTool, `${tc.label}: skill__sequence tool present`);
      assert.ok(
        seqTool.description.includes(tc.expectedDefaultDescFragment),
        `${tc.label}: description reflects active default (${seqTool.description})`
      );
      const result = await toolResult(composition, session.id, "call_seq_policy");
      const executionId = metadataValue(result, "externalExecutionId");
      assert.equal(typeof executionId, "string", tc.label);
      await waitForTerminal(composition, executionId as string);
      assert.equal(dispatchCount, tc.expectedDispatches, tc.label);
      const material = await composition.materialStore.findByExecutionId(executionId as string);
      assert.equal(material?.report.status, "failed", tc.label);
      assert.match(result.content ?? "", /step_failed.*required 3, available 2/s, tc.label);
      assert.match(result.content ?? "", /first:.*"available":2/s, tc.label);
      provider.push(toolResponse([toolCall("failed_receipt", "skill__result", { executionId })]), textResponse("done"));
      await runWhenIdle(composition, { trigger: { type: "user_input", content: "check failure" } });
      const receipt = await toolResult(composition, session.id, "failed_receipt");
      assert.deepEqual(JSON.parse(receipt.content ?? "").calls[0].error,
        { code: "step_failed", message: "required 3, available 2" }, tc.label);
      if (tc.expectedDispatches === 2) {
        assert.deepEqual(material?.report.untriedPaths, ["root/steps[2]/then"], tc.label);
        assert.match(result.content ?? "", /precondition_false/, tc.label);
        assert.match(result.content ?? "", /first failed.*second: second ok.*output=\{"result":"birch"\}/s, tc.label);
      }
    } finally {
      await composition.shutdown();
    }
  }

  // Invalid onError value is rejected before dispatch.
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_seq_bad_onerror", "skill__sequence", {
        onError: "retry",
        steps: [{ id: "first", skill: catalog.baseRef, inputs: { target: "oak" } }],
      }),
    ]),
    textResponse("done")
  );
  const composition = await createLiveComposition({ catalog, provider });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-seq-bad-onerror",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "bad onError" },
    });
    const result = await toolResult(composition, session.id, "call_seq_bad_onerror");
    assert.equal(result.metadata?.toolResultStatus, "failed");
    assert.match(result.content ?? "", /onError/);
    assert.equal(composition.adapter.invocations.length, 0);
  } finally {
    await composition.shutdown();
  }
});
