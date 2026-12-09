import assert from "node:assert/strict";
import test from "node:test";

import type { ContextArtifactAdmissionInput } from "@ludensagent/core/context-state/types.ts";
import type { ContextArtifactAccess } from "@ludensagent/core/context-state/types.ts";
import { buildReasoningProfiles } from "@ludensagent/core/reasoning/profiles.ts";
import {
  createMindRuntimeInst,
  isMindRuntimeError,
} from "@ludensagent/core/runtime/index.ts";
import {
  createFakeProvider,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import { testTool } from "../tools/helpers.ts";
import { createRuntimeHarness } from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

function echoTool() {
  return testTool({
    name: "test__echo",
    async handler(args) {
      return {
        status: "completed",
        content: `echo:${String(args.value)}`,
      };
    },
  });
}

function progressiveOptions() {
  return {
    mode: "progressive" as const,
    packages: [],
    residentToolNames: ["test__echo"],
  };
}

test("F5 disabled keeps the original tool projection and no reader", async (t) => {
  const provider = createFakeProvider([
    toolResponse([
      { id: "call_echo", name: "test__echo", arguments: { value: "a" } },
    ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: { initial: [echoTool()] },
    toolPackages: progressiveOptions(),
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  await runtime.createSession({ worldSessionId: "world_f5_disabled" });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });

  assert.equal(result.endReason, "final_response");
  assert.equal(provider.requests.length, 2);
  for (const request of provider.requests) {
    assert.equal(
      request.tools.some((tool) => tool.name === "context__read"),
      false
    );
  }
});

test("F5 enabled admits persisted results and exposes a resident reader", async (t) => {
  const admitted: ContextArtifactAdmissionInput[] = [];
  const access: ContextArtifactAccess = {
    async admit(input) {
      admitted.push(input);
      return { accepted: input.results.length, skipped: 0, issues: [] };
    },
    async describe() {
      throw new Error("describe is not used in this test");
    },
    async read() {
      throw new Error("read is not used in this test");
    },
  };
  const provider = createFakeProvider([
    toolResponse([
      { id: "call_echo", name: "test__echo", arguments: { value: "a" } },
    ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: { initial: [echoTool()] },
    toolPackages: progressiveOptions(),
    contextState: { enabled: true, access },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_f5_enabled",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });

  assert.equal(result.endReason, "final_response");
  assert.equal(admitted.length, 1);
  assert.equal(admitted[0].sessionId, session.id);
  assert.equal(admitted[0].messages.length, 1);
  assert.equal(admitted[0].messages[0].content, "echo:a");
  assert.equal(
    provider.requests[1].tools.some(
      (tool) => tool.name === "context__read"
    ),
    true
  );
  await runtime.closeSession(session.id);
});

test("F5 enabled with the default access runs a tool batch", async (t) => {
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_echo",
        name: "test__echo",
        arguments: { value: "large".repeat(300) },
      },
    ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: { initial: [echoTool()] },
    toolPackages: progressiveOptions(),
    contextState: { enabled: true, minArtifactChars: 10 },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_f5_default_access",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });

  assert.equal(result.endReason, "final_response");
  assert.equal(
    provider.requests[1].tools.some(
      (tool) => tool.name === "context__read"
    ),
    true
  );
  await runtime.closeSession(session.id);
});

test("an admission failure is reported and does not fail the Run", async (t) => {
  const observed: Array<{ error: unknown; raw: unknown }> = [];
  const access: ContextArtifactAccess = {
    async admit() {
      throw new Error("artifact index unavailable");
    },
    async describe() {
      throw new Error("describe is not used in this test");
    },
    async read() {
      throw new Error("read is not used in this test");
    },
  };
  const provider = createFakeProvider([
    toolResponse([
      { id: "call_echo", name: "test__echo", arguments: { value: "a" } },
    ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: { initial: [echoTool()] },
    toolPackages: progressiveOptions(),
    contextState: { enabled: true, access },
    events: {
      onError: (error, raw) => {
        observed.push({ error, raw });
      },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_f5_admission_failure",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });

  assert.equal(result.endReason, "final_response");
  assert.equal(observed.length, 1);
  assert.equal(
    (observed[0].error as Error).message,
    "artifact index unavailable"
  );
  assert.deepEqual(observed[0].raw, {
    kind: "tool_result_acceptance",
    sessionId: session.id,
    runId: result.runId,
  });
  await runtime.closeSession(session.id);
});

test("reports admission issues without failing the Run", async (t) => {
  const observed: Array<{ error: unknown; raw: unknown }> = [];
  const access: ContextArtifactAccess = {
    async admit() {
      return {
        accepted: 0,
        skipped: 1,
        issues: [
          {
            code: "artifact_conflict",
            message: "message id was admitted with a different hash",
            messageId: "msg_x",
            toolCallId: "call_echo",
          },
        ],
      };
    },
    async describe() {
      throw new Error("describe is not used in this test");
    },
    async read() {
      throw new Error("read is not used in this test");
    },
  };
  const provider = createFakeProvider([
    toolResponse([
      { id: "call_echo", name: "test__echo", arguments: { value: "a" } },
    ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: { initial: [echoTool()] },
    toolPackages: progressiveOptions(),
    contextState: { enabled: true, access },
    events: {
      onError: (error, raw) => {
        observed.push({ error, raw });
      },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_f5_admission_issue",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });

  assert.equal(result.endReason, "final_response");
  assert.equal(observed.length, 1);
  assert.equal(
    (observed[0].error as Error).message,
    "message id was admitted with a different hash"
  );
  assert.deepEqual(observed[0].raw, {
    kind: "tool_result_acceptance",
    sessionId: session.id,
    runId: result.runId,
    code: "artifact_conflict",
    messageId: "msg_x",
    toolCallId: "call_echo",
  });
  await runtime.closeSession(session.id);
});

test("skips admission after the Run is cancelled", async (t) => {
  const controller = new AbortController();
  const admitted: ContextArtifactAdmissionInput[] = [];
  const access: ContextArtifactAccess = {
    async admit(input) {
      admitted.push(input);
      return { accepted: input.results.length, skipped: 0, issues: [] };
    },
    async describe() {
      throw new Error("describe is not used in this test");
    },
    async read() {
      throw new Error("read is not used in this test");
    },
  };
  const provider = createFakeProvider([
    toolResponse([{ id: "call_abort", name: "test__abort" }]),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: {
      initial: [
        testTool({
          name: "test__abort",
          async handler() {
            controller.abort(new Error("stop"));
            return { status: "completed", content: "aborted during tool" };
          },
        }),
      ],
    },
    contextState: { enabled: true, access },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_f5_cancelled",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
    signal: controller.signal,
  });

  assert.equal(result.status, "interrupted");
  assert.equal(admitted.length, 0);
  await runtime.closeSession(session.id);
});

test("rejects inert or malformed context state configuration", async (t) => {
  const provider = createFakeProvider([]);
  const harness = await createRuntimeHarness(provider, profiles, {});
  t.after(harness.cleanup);
  const cases: Array<{ label: string; overrides: Record<string, unknown> }> = [
    {
      label: "disabled with options",
      overrides: {
        contextState: { enabled: false, minArtifactChars: 1 },
      },
    },
    {
      label: "reader budget too small",
      overrides: {
        contextState: {
          enabled: true,
          reader: { maxPageChars: 100, maxResponseChars: 200 },
        },
      },
    },
    {
      label: "access missing methods",
      overrides: {
        contextState: { enabled: true, access: { admit: async () => ({}) } },
      },
    },
    {
      label: "invalid min artifact chars",
      overrides: {
        contextState: { enabled: true, minArtifactChars: -1 },
      },
    },
    {
      label: "borrowed access with reader options",
      overrides: {
        contextState: {
          enabled: true,
          access: {
            admit: async () => ({ accepted: 0, skipped: 0, issues: [] }),
            describe: async () => {
              throw new Error("unused");
            },
            read: async () => {
              throw new Error("unused");
            },
          },
          reader: { maxPageChars: 100 },
        },
      },
    },
    {
      label: "invalid response tokens",
      overrides: {
        contextState: {
          enabled: true,
          reader: { maxResponseTokens: 0 },
        },
      },
    },
  ];
  for (const item of cases) {
    assert.throws(
      () =>
        createMindRuntimeInst({
          ...harness.options,
          ...(item.overrides as object),
        }),
      (error: unknown) => {
        assert.equal(isMindRuntimeError(error), true, item.label);
        assert.equal(
          (error as { code: string }).code,
          "invalid_configuration",
          item.label
        );
        return true;
      },
      item.label
    );
  }
});
