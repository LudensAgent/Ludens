import assert from "node:assert/strict";
import test from "node:test";

import {
  createFakeProvider,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import {
  allowAllTools,
  createLiveComposition,
  createLiveSkillCatalog,
  LIVE_ADAPTER_ID,
  LIVE_BASE_SKILL_ID,
  LIVE_DERIVED_SKILL_ID,
} from "../fixtures/live-skill-composition.ts";
import {
  executeArgs,
  toolCall,
  toolResult,
  waitForTerminal,
} from "../fixtures/live-skill-test-helpers.ts";

/**
 * Tools visible in the committed adapter view. The four P6 execution tools
 * are registered into the per-Session registry after that view is committed,
 * so their registration is proven by calling them through the Runtime public
 * entry in the execution test rather than by this view projection.
 */
const VIEW_TOOLS = [
  "capability__list",
  "resource__query",
  "resource__read",
  "skill__manage",
] as const;

test("the committed adapter view projects the P7 and management tools", async () => {
  const composition = await createLiveComposition();
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-tools",
    });
    const status = await composition.runtime.getSessionStatus(session.id);
    for (const name of VIEW_TOOLS) {
      assert.equal(
        status.adapterView?.toolNames.includes(name),
        true,
        `missing tool ${name}`,
      );
    }
    assert.equal(status.adapterView?.adapterId, LIVE_ADAPTER_ID);
    assert.equal(
      status.adapterView?.providerIds.includes("live-skills"),
      true,
    );
  } finally {
    await composition.shutdown();
  }
});

test("P7 discovery exposes the registered base and published derived Skill", async () => {
  const composition = await createLiveComposition({
    provider: createFakeProvider([
      toolResponse([
        toolCall("call_capabilities", "capability__list", { limit: 20 }),
      ]),
      textResponse("done"),
    ]),
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-discovery",
    });
    const result = await composition.runtime.run({
      trigger: { type: "user_input", content: "list capabilities" },
    });
    assert.equal(result.status, "completed");
    const list = await toolResult(composition, session.id, "call_capabilities");
    assert.equal(list.metadata?.toolResultStatus, "completed");
    assert.match(list.content ?? "", new RegExp(LIVE_BASE_SKILL_ID));
    assert.match(list.content ?? "", new RegExp(LIVE_DERIVED_SKILL_ID));
  } finally {
    await composition.shutdown();
  }
});

test("P2 fails closed for an unregistered tool", async () => {
  const composition = await createLiveComposition({
    accessPolicy: allowAllTools,
    provider: createFakeProvider([
      toolResponse([toolCall("call_unknown", "skill__nope")]),
      textResponse("done"),
    ]),
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-p2",
    });
    await composition.runtime.run({
      trigger: { type: "user_input", content: "call a missing tool" },
    });
    const failed = await toolResult(composition, session.id, "call_unknown");
    assert.equal(failed.metadata?.toolResultStatus, "failed");
    assert.match(failed.content ?? "", /not found|unavailable|unknown/i);
  } finally {
    await composition.shutdown();
  }
});

test("a controlled Base Skill executes through the Runtime public entry", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createFakeProvider([
    toolResponse([
      toolCall(
        "call_execute",
        "skill__execute",
        executeArgs(catalog.baseRef),
      ),
    ]),
    textResponse("done"),
  ]);
  const composition = await createLiveComposition({
    catalog,
    provider,
    accessPolicy: allowAllTools,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-base",
    });
    const run = await composition.runtime.run({
      trigger: { type: "user_input", content: "observe oak" },
    });
    assert.equal(run.status, "completed");
    const execute = await toolResult(composition, session.id, "call_execute");
    // Start acceptance is not goal completion: P6 reports running until L4
    // reaches a terminal state.
    assert.equal(execute.metadata?.toolResultStatus, "running");
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId!);
    assert.equal(composition.adapter.invocations.length, 1);
    const operation = composition.adapter.invocations[0]!;
    assert.deepEqual(operation.inputs, { target: "oak" });
    assert.match(operation.operationId, /op_/);
    assert.equal(
      operation.implementation.registrationId,
      catalog.baseRegistrationId,
    );
    assert.equal(
      composition.adapter.implementationRequests[0]?.registrationId,
      catalog.baseRegistrationId,
    );
    assert.equal(
      composition.journalExecutionIds.length,
      1,
      "one tool call creates exactly one P6 execution",
    );
    const material = await composition.materialStore.findByExecutionId(
      executionId!,
    );
    assert.equal(material?.executionId, executionId);
    assert.equal(material?.description.root.contentHash, catalog.baseRef.contentHash);
    assert.equal(material?.report.status, "completed");
    assert.equal(
      material?.report.calls[0]?.operationId,
      operation.operationId,
    );
    assert.deepEqual(
      material?.report.calls[0]?.evidence.map((item) => item.ref),
      [`evidence:${operation.operationId}:observed`],
    );
    assert.deepEqual(material?.report.observedEffects, []);
    assert.equal(material?.report.effectEnforcement, "none");
  } finally {
    await composition.shutdown();
  }
});

test("Runtime shutdown leaves caller-owned stores and the adapter usable", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createFakeProvider([
    toolResponse([
      toolCall(
        "call_execute",
        "skill__execute",
        executeArgs(catalog.baseRef),
      ),
    ]),
    textResponse("done"),
  ]);
  const composition = await createLiveComposition({
    catalog,
    provider,
    accessPolicy: allowAllTools,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-ownership",
    });
    await composition.runtime.run({
      trigger: { type: "user_input", content: "observe" },
    });
    const execute = await toolResult(composition, session.id, "call_execute");
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId!);
    const material = await composition.materialStore.findByExecutionId(
      executionId!,
    );
    assert.ok(material, "the L4 material must be readable by its owner");

    const environmentsBefore = composition.adapter.environmentCalls.length;
    await composition.runtime.shutdown();

    // Borrowed components are still readable/usable after shutdown.
    const reread = await composition.materialStore.findByExecutionId(
      executionId!,
    );
    assert.equal(reread?.materialRef, material!.materialRef);
    const environment = await composition.adapter.port.getEnvironment();
    assert.equal(environment.adapterId, LIVE_ADAPTER_ID);
    assert.equal(
      composition.adapter.environmentCalls.length,
      environmentsBefore + 1,
    );
    const l4Status = await composition.l4.getStatus(executionId!);
    assert.equal(l4Status?.status, "completed");
    const restoredSession = await composition.storage.read(async (stores) =>
      stores.sessions.get(session.id),
    );
    assert.equal(
      restoredSession?.id,
      session.id,
      "Runtime shutdown must not close caller-owned Session storage",
    );
  } finally {
    await composition.runtime.shutdown();
    await composition.storage.close();
    await composition.l4.shutdown();
    await composition.catalog.registry.close();
  }
});

test("MindRuntime shares Session short handles across capability__list, resource__read, and skill__execute", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createFakeProvider([
    toolResponse([toolCall("call_list", "capability__list", { limit: 20 })]),
    (request) => {
      const lastTool = [...request.messages]
        .reverse()
        .find((message) => message.role === "tool");
      assert.ok(lastTool, "capability__list tool result missing");
      const page = JSON.parse(lastTool.content ?? "{}") as {
        items: Array<{
          name?: string;
          kind?: string;
          ref?: string;
          doc?: string;
          skill?: string;
        }>;
      };
      const baseItem = page.items.find(
        (item) =>
          item.kind === "skill" &&
          (item.name ?? "").includes(LIVE_BASE_SKILL_ID),
      );
      assert.ok(baseItem?.ref && baseItem?.skill, "base skill handles missing");
      assert.equal("doc" in baseItem, false);
      assert.match(baseItem.ref, /^doc_[0-9a-f]{4}_\d+$/);
      assert.equal(baseItem.skill, LIVE_BASE_SKILL_ID);
      const runtimeContext = request.messages
        .filter((message) => (message.content ?? "").includes("<runtime_context>"))
        .map((message) => message.content ?? "")
        .join("\n");
      assert.match(
        runtimeContext,
        new RegExp(`Discovered skills in this Session[\\s\\S]*- ${LIVE_BASE_SKILL_ID} \\(ref: ${baseItem.ref}\\)`),
        "runtime context must preserve active skill->doc mapping",
      );
      assert.doesNotMatch(
        lastTool.content ?? "",
        /skill\.|sha256:|res_/,
        "capability__list must not leak opaque Base64 or hash plumbing",
      );
      return toolResponse([
        toolCall("call_read", "resource__read", {
          ref: baseItem.ref,
          mode: "exact",
        }),
        toolCall("call_exec", "skill__execute", {
          skill: baseItem.skill,
          inputs: { target: "oak" },
        }),
        toolCall("call_seq", "skill__sequence", {
          steps: [
            {
              id: "first",
              skill: baseItem.skill,
              inputs: { target: "birch" },
            },
          ],
        }),
      ]);
    },
    textResponse("done"),
  ]);
  const composition = await createLiveComposition({
    catalog,
    provider,
    accessPolicy: allowAllTools,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-handles",
    });
    const run = await composition.runtime.run({
      trigger: { type: "user_input", content: "discover and observe oak" },
    });
    assert.equal(run.status, "completed");
    const read = await toolResult(composition, session.id, "call_read");
    assert.equal(read.metadata?.toolResultStatus, "completed");
    assert.match(read.content ?? "", new RegExp(LIVE_BASE_SKILL_ID));
    const execute = await toolResult(composition, session.id, "call_exec");
    assert.equal(execute.metadata?.toolResultStatus, "running");
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId!);
    const sequence = await toolResult(composition, session.id, "call_seq");
    assert.equal(sequence.metadata?.toolResultStatus, "running");
    const seqExecutionId = sequence.metadata?.externalExecutionId;
    assert.equal(typeof seqExecutionId, "string");
    await waitForTerminal(composition, seqExecutionId!);
    assert.deepEqual(
      composition.adapter.invocations.map((item) => item.inputs),
      [{ target: "oak" }, { target: "birch" }],
    );
    const material = await composition.materialStore.findByExecutionId(
      executionId!,
    );
    assert.equal(
      material?.description.root.contentHash,
      catalog.baseRef.contentHash,
    );
  } finally {
    await composition.shutdown();
  }
});
