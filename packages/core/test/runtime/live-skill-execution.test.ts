import assert from "node:assert/strict";
import test from "node:test";

import { textResponse, toolResponse } from "../agent/helpers.ts";
import {
  controlledEnvironment,
  createControlledAdapter,
  createControlledGrant,
  createLiveComposition,
  createLiveSkillCatalog,
  createOperationLimitedGrant,
  denyTool,
  LIVE_ADAPTER_ID,
  LIVE_BASE_SKILL_ID,
  type ControlledAdapter,
  type ControlledGrant,
} from "../fixtures/live-skill-composition.ts";
import {
  closeSessionWhenIdle,
  createQueuedProvider,
  createSessionWhenIdle,
  executeArgs,
  metadataValue,
  runWhenIdle,
  toolCall,
  toolResult,
  waitForInvocation,
  waitForTerminal,
} from "../fixtures/live-skill-test-helpers.ts";
import type {
  AdapterInputValidationRequest,
  SkillAdapterPort,
} from "@ludens/execution";

test("resource query/read and skill__manage inspect use the real P7 path", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_query", "resource__query", {
        source: "capability",
        query: "observe",
        limit: 10,
      }),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({ catalog, provider });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-p7",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "query capabilities" },
    });
    const query = await toolResult(composition, session.id, "call_query");
    assert.equal(query.metadata?.toolResultStatus, "completed");
    const page = JSON.parse(query.content ?? "{}") as {
      entries: Array<{
        metadata: { resourceProviderId: string; documentId: string };
      }>;
    };
    const entry = page.entries.find((item) =>
      JSON.stringify(item).includes(LIVE_BASE_SKILL_ID),
    );
    assert.ok(entry, "base skill entry is missing from the capability page");

    provider.push(
      toolResponse([
        toolCall("call_read", "resource__read", {
          providerId: entry.metadata.resourceProviderId,
          documentId: entry.metadata.documentId,
          version: catalog.baseRef.version,
          contentHash: catalog.baseRef.contentHash,
          mode: "exact",
        }),
        toolCall("call_manage", "skill__manage", {
          op: "inspect",
          payload: { ref: catalog.baseRef },
        }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "read capabilities" },
    });
    const read = await toolResult(composition, session.id, "call_read");
    assert.equal(read.metadata?.toolResultStatus, "completed");
    assert.match(read.content ?? "", new RegExp(LIVE_BASE_SKILL_ID));
    const manage = await toolResult(composition, session.id, "call_manage");
    assert.equal(manage.metadata?.toolResultStatus, "completed");
    assert.match(manage.content ?? "", /"skillId":"observe"/);

    // An exact read must bind the discovered revision; a guessed hash and a
    // foreign provider both fail closed.
    provider.push(
      toolResponse([
        toolCall("call_bad_read", "resource__read", {
          providerId: entry.metadata.resourceProviderId,
          documentId: entry.metadata.documentId,
          version: catalog.baseRef.version,
          contentHash: `sha256:${"0".repeat(64)}`,
          mode: "exact",
        }),
        toolCall("call_latest_read", "resource__read", {
          providerId: entry.metadata.resourceProviderId,
          documentId: entry.metadata.documentId,
          mode: "latest",
        }),
        toolCall("call_cross_provider", "resource__query", {
          source: "capability",
          query: "observe",
          providerIds: ["other-provider"],
        }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "read with a wrong anchor" },
    });
    const badRead = await toolResult(composition, session.id, "call_bad_read");
    assert.equal(badRead.metadata?.toolResultStatus, "failed");
    const latestRead = await toolResult(
      composition,
      session.id,
      "call_latest_read",
    );
    // The capability document id already encodes the exact version and hash,
    // so a latest-mode read of it resolves to the same exact document.
    assert.equal(
      latestRead.metadata?.toolResultStatus,
      "completed",
      "an encoded document id is its own exact anchor",
    );
    assert.match(
      latestRead.content ?? "",
      new RegExp(LIVE_BASE_SKILL_ID),
    );
    const cross = await toolResult(
      composition,
      session.id,
      "call_cross_provider",
    );
    assert.equal(
      cross.metadata?.toolResultStatus,
      "failed",
      "a foreign provider must not be queried",
    );
    assert.match(
      String(metadataValue(cross, "errorCode")),
      /provider|permission|unavailable|not_found/,
    );
    assert.doesNotMatch(
      cross.content ?? "",
      new RegExp(LIVE_BASE_SKILL_ID),
      "a foreign provider must not leak Skill entries",
    );
  } finally {
    await composition.shutdown();
  }
});

test("an undisclosed tool cannot be called in progressive mode", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall(
        "call_undisclosed",
        "skill__execute",
        executeArgs(catalog.baseRef),
      ),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    toolPackages: { mode: "progressive" },
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-undisclosed",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "observe" },
    });
    const failed = await toolResult(
      composition,
      session.id,
      "call_undisclosed",
    );
    assert.equal(failed.metadata?.toolResultStatus, "failed");
    assert.match(failed.content ?? "", /not found|unavailable|unknown/i);
    assert.equal(composition.adapter.invocations.length, 0);
  } finally {
    await composition.shutdown();
  }
});

test("P2 denies an unauthorized side-effect tool before execution", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_denied", "skill__execute", executeArgs(catalog.baseRef)),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    accessPolicy: denyTool("skill__execute"),
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-denied",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "observe" },
    });
    const denied = await toolResult(composition, session.id, "call_denied");
    assert.equal(denied.metadata?.toolResultStatus, "failed");
    assert.equal(metadataValue(denied, "errorCode"), "permission_denied");
    assert.equal(composition.adapter.invocations.length, 0);
    assert.equal(composition.adapter.environmentCalls.length, 0);
  } finally {
    await composition.shutdown();
  }
});

test("the tool payload cannot inject grant or execution identity", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_inject_grant", "skill__execute", {
        ...executeArgs(catalog.baseRef),
        grant: { allowedNamespaces: ["live.game"] },
      }),
      toolCall("call_inject_execution", "skill__execute", {
        ...executeArgs(catalog.baseRef),
        executionId: "exec_attacker",
      }),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({ catalog, provider });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-inject",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "observe" },
    });
    for (const id of ["call_inject_grant", "call_inject_execution"]) {
      const injected = await toolResult(composition, session.id, id);
      assert.equal(injected.metadata?.toolResultStatus, "failed", id);
      assert.match(
        String(metadataValue(injected, "errorCode")),
        /invalid_input|invalid_arguments/,
        id,
      );
    }
    assert.equal(composition.adapter.invocations.length, 0);
  } finally {
    await composition.shutdown();
  }
});

interface NegativeCase {
  readonly name: string;
  readonly make: () => {
    adapter?: ControlledAdapter;
    grant?: ControlledGrant;
  };
  readonly expectedCode: RegExp;
  /**
   * `null` means admission rejected the execution before dispatch. The P6
   * record is rejected and the L4 material stays queued; no terminal L4
   * report exists and the Adapter was never invoked.
   */
  readonly expectedMaterialStatus: "failed" | "unknown" | null;
  /** Exact number of Adapter dispatches expected for this case. */
  readonly expectedInvocations: number;
  /** Exact number of Adapter operation-status lookups. */
  readonly expectedStatusQueries?: number;
}

function mismatchedIdentity(
  field:
    | "registrationId"
    | "providerRegistrationRevision"
    | "bindingKey"
    | "implementationId"
    | "implementationVersion",
): ControlledAdapter {
  const identity = {
    registrationId: "other-registration",
    providerRegistrationRevision: "1",
    bindingKey: "binding:live.observe",
    implementationId: "live.observe.impl",
    implementationVersion: "1",
  };
  if (field !== "registrationId") {
    identity[field] =
      field === "implementationVersion" ? "2" : `other-${field}`;
  }
  return createControlledAdapter({
    implementation: {
      identity,
      async invoke() {
        throw new Error("the mismatched implementation must not run");
      },
    },
  });
}

const negativeCases: NegativeCase[] = [
  {
    name: "base implementation identity is unavailable",
    make: () => ({
      adapter: createControlledAdapter({ implementation: null }),
    }),
    expectedCode: /binding_unavailable|port_rejected|unavailable/,
    expectedMaterialStatus: null,
    expectedInvocations: 0,
  },
  {
    name: "grant is revoked before execution",
    make: () => {
      const grant = createControlledGrant();
      grant.deny();
      return { grant };
    },
    expectedCode: /permission_denied|grant/,
    expectedMaterialStatus: null,
    expectedInvocations: 0,
  },
  {
    name: "the Adapter environment changed between prepare and admission",
    make: () => ({
      adapter: createControlledAdapter({
        getEnvironment: (call) =>
          call === 0
            ? controlledEnvironment()
            : controlledEnvironment({
                environmentRevision: "env-live-r2",
              }),
      }),
    }),
    expectedCode: /stale_environment|environment/,
    expectedMaterialStatus: null,
    expectedInvocations: 0,
  },
  {
    name: "the Adapter returns an unknown operation outcome",
    make: () => ({
      adapter: createControlledAdapter({
        invoke: async (request) => ({
          operationId: request.operationId,
          status: "unknown",
          summary: "adapter cannot confirm the effect boundary",
          observedAt: 1_100,
          evidence: [],
          consumedEffects: [],
          effectsKnown: false,
        }),
      }),
    }),
    expectedCode: /operation_unknown|unknown/,
    expectedMaterialStatus: "unknown",
    expectedInvocations: 1,
  },
  {
    name: "the Adapter rejects the effect reservation",
    make: () => ({
      adapter: createControlledAdapter({
        effects: [{ effectKey: "block_break", amount: 1 }],
        reserveEffect: async () => ({
          kind: "rejected",
          reason: "the effect budget is exhausted",
        }),
      }),
    }),
    expectedCode: /effect|reserv|budget/,
    expectedMaterialStatus: "failed",
    expectedInvocations: 0,
  },
  {
    name: "the per-action grant is revoked after admission",
    make: () => ({
      grant: createControlledGrant({ denyOperation: true }),
    }),
    expectedCode: /permission_denied|revoked/,
    expectedMaterialStatus: "failed",
    expectedInvocations: 0,
  },
  ...(
    [
      "registrationId",
      "providerRegistrationRevision",
      "bindingKey",
      "implementationId",
      "implementationVersion",
    ] as const
  ).map<NegativeCase>((field) => ({
    name: `the Adapter returns a different ${field}`,
    make: () => ({ adapter: mismatchedIdentity(field) }),
    expectedCode: /binding_mismatch|port_rejected/,
    expectedMaterialStatus: null,
    expectedInvocations: 0,
  })),
  {
    name: "the Adapter operation-status lookup names a different operation",
    make: () => ({
      adapter: createControlledAdapter({
        invoke: async () => {
          throw new Error("adapter transport failed");
        },
        getOperationStatus: async () => ({
          status: "known",
          result: {
            operationId: "op_other",
            status: "completed",
            summary: "a different operation",
            observedAt: 1_100,
            evidence: [],
            consumedEffects: [],
            effectsKnown: true,
          },
        }),
      }),
    }),
    expectedCode: /unknown|adapter|operation/,
    expectedMaterialStatus: "unknown",
    expectedInvocations: 1,
    expectedStatusQueries: 1,
  },
  {
    name: "the Adapter invoke throws without a status lookup",
    make: () => ({
      adapter: createControlledAdapter({
        invoke: async () => {
          throw new Error("adapter transport failed");
        },
      }),
    }),
    expectedCode: /unknown|adapter/,
    expectedMaterialStatus: "unknown",
    expectedInvocations: 1,
    expectedStatusQueries: 0,
  },
];

for (const negative of negativeCases) {
  test(`controlled Base Skill negative: ${negative.name}`, async () => {
    const catalog = await createLiveSkillCatalog();
    const variant = negative.make();
    const provider = createQueuedProvider();
    provider.push(
      toolResponse([
        toolCall(
          "call_negative",
          "skill__execute",
          executeArgs(catalog.baseRef),
        ),
      ]),
      textResponse("done"),
    );
    const composition = await createLiveComposition({
      catalog,
      provider,
      ...(variant.adapter === undefined ? {} : { adapter: variant.adapter }),
      ...(variant.grant === undefined ? {} : { grant: variant.grant }),
    });
    try {
      const session = await composition.runtime.createSession({
        worldSessionId: "world-live-negative",
      });
      await runWhenIdle(composition, {
        trigger: { type: "user_input", content: "observe" },
      });
      const execute = await toolResult(
        composition,
        session.id,
        "call_negative",
      );
      const executionId = execute.metadata?.externalExecutionId;
      assert.equal(typeof executionId, "string", negative.name);
      const code = `${execute.content ?? ""} ${String(
        metadataValue(execute, "errorCode") ?? "",
      )}`;
      if (negative.expectedMaterialStatus === null) {
        // Rejected in admission: the P6 handoff failed and no Adapter
        // operation was dispatched.
        assert.equal(execute.metadata?.toolResultStatus, "failed");
        assert.match(code, negative.expectedCode, negative.name);
        const pending = await composition.materialStore.listPending(10);
        assert.equal(pending.length, 1, negative.name);
        assert.equal(pending[0]?.report.status, "queued", negative.name);
        assert.equal(pending[0]?.executionId, null, negative.name);
        assert.equal(
          composition.adapter.invocations.length,
          negative.expectedInvocations,
          negative.name,
        );
      } else {
        await waitForTerminal(composition, executionId!);
        const material = await composition.materialStore.findByExecutionId(
          executionId!,
        );
        assert.ok(material, negative.name);
        assert.equal(
          material.report.status,
          negative.expectedMaterialStatus,
          negative.name,
        );
        const reportCode = `${material.report.error?.code ?? ""} ${
          material.report.stopReason ?? ""
        } ${code}`;
        assert.match(reportCode, negative.expectedCode, negative.name);
        assert.equal(
          composition.adapter.invocations.length,
          negative.expectedInvocations,
          `${negative.name}: no repeated dispatch`,
        );
        assert.equal(
          composition.adapter.operationStatusQueries.length,
          negative.expectedStatusQueries ?? 0,
          `${negative.name}: status lookup count`,
        );
      }
    } finally {
      await composition.shutdown();
    }
  });
}

test("stale, unknown, and invalid-version SkillRefs are rejected by L6", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  const refs = [
    {
      id: "call_stale_hash",
      skill: {
        ...catalog.baseRef,
        contentHash: `sha256:${"0".repeat(64)}`,
      },
    },
    {
      id: "call_unknown_skill",
      skill: { ...catalog.baseRef, skillId: "missing_skill" },
    },
    {
      id: "call_invalid_version",
      skill: { ...catalog.baseRef, version: "9.9.9" },
    },
  ];
  provider.push(
    toolResponse(
      refs.map((entry) =>
        toolCall(entry.id, "skill__execute", {
          skill: entry.skill,
          inputs: { target: "oak" },
        }),
      ),
    ),
    textResponse("done"),
  );
  const composition = await createLiveComposition({ catalog, provider });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-stale-ref",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "observe" },
    });
    for (const entry of refs) {
      const failed = await toolResult(composition, session.id, entry.id);
      assert.equal(failed.metadata?.toolResultStatus, "failed", entry.id);
      assert.equal(
        metadataValue(failed, "errorCode"),
        "invalid_input",
        entry.id,
      );
    }
    assert.equal(composition.adapter.invocations.length, 0);
    assert.equal(
      (await composition.materialStore.listPending(10)).length,
      0,
      "resolution fails before material is persisted",
    );
  } finally {
    await composition.shutdown();
  }
});

test("cancel without a confirmed Adapter stop stays unknown", async () => {
  const catalog = await createLiveSkillCatalog();
  let releaseAdapter!: () => void;
  const adapterGate = new Promise<void>((resolve) => {
    releaseAdapter = resolve;
  });
  const adapter = createControlledAdapter({
    invoke: async (request) => {
      // Ignore the abort until the test releases the operation; the stop is
      // then reported with an unconfirmable effect boundary.
      await adapterGate;
      return {
        operationId: request.operationId,
        status: "unknown",
        summary: "the adapter could not confirm the stop",
        observedAt: 1_400,
        evidence: [],
        consumedEffects: [],
        effectsKnown: false,
      };
    },
  });
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall(
        "call_unconfirmed_execute",
        "skill__execute",
        executeArgs(catalog.baseRef, { target: "slow" }),
      ),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    adapter,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-unconfirmed",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "start" },
    });
    const execute = await toolResult(
      composition,
      session.id,
      "call_unconfirmed_execute",
    );
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    await waitForInvocation(composition, 1);
    provider.push(
      toolResponse([
        toolCall("call_unconfirmed_cancel", "skill__cancel", {
          executionId,
        }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "cancel" },
    });
    const cancel = await toolResult(
      composition,
      session.id,
      "call_unconfirmed_cancel",
    );
    assert.equal(cancel.metadata?.toolResultStatus, "completed");
    assert.equal(metadataValue(cancel, "cancelState"), "requested");
    releaseAdapter();
    await waitForTerminal(composition, executionId!);
    const material = await composition.materialStore.findByExecutionId(
      executionId!,
    );
    assert.equal(material?.report.status, "unknown");
    assert.match(material?.report.stopReason ?? "", /unknown/);
    assert.equal(material?.report.calls[0]?.status, "unknown");
    assert.notEqual(material?.program.pendingOperation, undefined);
    assert.equal(composition.adapter.invocations.length, 1);
  } finally {
    await composition.shutdown();
  }
});

test("a controlled Derived Skill runs both Base Calls under one P6 execution", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall(
        "call_derived",
        "skill__execute",
        executeArgs(catalog.derivedRef, { target: "oak" }),
      ),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({ catalog, provider });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-derived",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "survey" },
    });
    const execute = await toolResult(composition, session.id, "call_derived");
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId!);

    assert.equal(composition.adapter.invocations.length, 2);
    const [first, second] = composition.adapter.invocations;
    assert.deepEqual(first?.inputs, { target: "oak" });
    assert.deepEqual(second?.inputs, { target: "birch" });
    assert.notEqual(first?.operationId, second?.operationId);

    const material = await composition.materialStore.findByExecutionId(
      executionId!,
    );
    assert.ok(material);
    assert.equal(material.report.status, "completed");
    assert.deepEqual(material.report.output, {
      first: "oak",
      second: "birch",
    });
    assert.deepEqual(
      material.report.calls.map((call) => call.callId),
      ["first", "second"],
    );
    assert.equal(material.report.calls.length, 2);

    const p6Record = await composition.journal.get(executionId!);
    assert.equal(
      p6Record?.executionId,
      executionId,
      "one P6 external execution covers the whole Derived Skill",
    );
    assert.equal(p6Record?.lastKnown?.status, "completed");
    assert.deepEqual(
      composition.journalExecutionIds,
      [executionId],
      "the Derived Skill never creates a second P6 execution",
    );

    // The whole Derived execution is read through the same P6 identity.
    provider.push(
      toolResponse([
        toolCall("call_derived_status", "skill__status", { executionId }),
        toolCall("call_derived_result", "skill__result", {
          executionId,
          maxBytes: 8_000,
        }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "read derived status" },
    });
    const derivedStatus = await toolResult(
      composition,
      session.id,
      "call_derived_status",
    );
    assert.equal(derivedStatus.metadata?.externalExecutionId, executionId);
    assert.equal(metadataValue(derivedStatus, "executionStatus"), "completed");
    const derivedResult = await toolResult(
      composition,
      session.id,
      "call_derived_result",
    );
    assert.equal(derivedResult.metadata?.toolResultStatus, "completed");
    assert.match(derivedResult.content ?? "", /"first":\s*"oak"/);
    assert.match(derivedResult.content ?? "", /"second":\s*"birch"/);
  } finally {
    await composition.shutdown();
  }
});

test("a Derived Skill cannot widen its grant between child calls", async () => {
  const catalog = await createLiveSkillCatalog();
  const grant = createOperationLimitedGrant(1);
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall(
        "call_derived_grant",
        "skill__execute",
        executeArgs(catalog.derivedRef, { target: "oak" }),
      ),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    grant,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-derived-grant",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "survey" },
    });
    const execute = await toolResult(
      composition,
      session.id,
      "call_derived_grant",
    );
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId!);
    assert.equal(composition.adapter.invocations.length, 1);
    assert.deepEqual(composition.adapter.invocations[0]?.inputs, {
      target: "oak",
    });
    const material = await composition.materialStore.findByExecutionId(
      executionId!,
    );
    assert.equal(material?.report.status, "failed");
    assert.equal(material?.report.calls.length, 1);
    assert.equal(material?.report.calls[0]?.callId, "first");
    assert.match(
      `${material?.report.error?.code ?? ""} ${
        material?.report.stopReason ?? ""
      }`,
      /permission_denied|grant/,
    );
    assert.equal(material?.report.output, undefined);
  } finally {
    await composition.shutdown();
  }
});

test("a Derived Skill cannot exceed its granted call budget", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall(
        "call_derived_budget",
        "skill__execute",
        executeArgs(catalog.derivedRef, { target: "oak" }),
      ),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    budget: {
      budgetRef: "budget-one-call",
      maxClosureNodes: 16,
      maxDepth: 4,
      maxCalls: 1,
      maxLoopIterations: 0,
    },
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-derived-budget",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "survey" },
    });
    const failed = await toolResult(
      composition,
      session.id,
      "call_derived_budget",
    );
    assert.equal(failed.metadata?.toolResultStatus, "failed");
    assert.match(
      String(metadataValue(failed, "errorCode")),
      /invalid_input|denied|permission|budget/,
    );
    assert.equal(composition.adapter.invocations.length, 0);
    assert.equal(
      (await composition.materialStore.listPending(10)).length,
      0,
      "an over-budget description never becomes executable material",
    );
  } finally {
    await composition.shutdown();
  }
});

test("an unsupported Derived IR schema is rejected before dispatch", async () => {
  const catalog = await createLiveSkillCatalog({ derivedIrSchema: 2 });
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall(
        "call_unsupported_ir",
        "skill__execute",
        executeArgs(catalog.derivedRef, { target: "oak" }),
      ),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({ catalog, provider });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-unsupported-ir",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "survey" },
    });
    const failed = await toolResult(
      composition,
      session.id,
      "call_unsupported_ir",
    );
    assert.equal(failed.metadata?.toolResultStatus, "failed");
    assert.match(
      String(metadataValue(failed, "errorCode")),
      /invalid_input|unsupported|invalid/,
    );
    assert.equal(composition.adapter.invocations.length, 0);
    assert.equal(
      (await composition.materialStore.listPending(10)).length,
      0,
      "no material is persisted for an invalid description",
    );
  } finally {
    await composition.shutdown();
  }
});

test("a nested unknown Base Call stops the remaining IR without replay", async () => {
  const catalog = await createLiveSkillCatalog();
  const adapter = createControlledAdapter({
    invoke: async (request) => {
      if (request.inputs.target === "oak") {
        return {
          operationId: request.operationId,
          status: "unknown",
          summary: "first call could not confirm effects",
          observedAt: 1_100,
          evidence: [],
          consumedEffects: [],
          effectsKnown: false,
        };
      }
      return {
        operationId: request.operationId,
        status: "completed",
        summary: "completed",
        observedAt: 1_100,
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
        output: { result: "birch" },
      };
    },
  });
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall(
        "call_derived_unknown",
        "skill__execute",
        executeArgs(catalog.derivedRef, { target: "oak" }),
      ),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    adapter,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-derived-unknown",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "survey" },
    });
    const execute = await toolResult(
      composition,
      session.id,
      "call_derived_unknown",
    );
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId!);
    const material = await composition.materialStore.findByExecutionId(
      executionId!,
    );
    assert.equal(material?.report.status, "unknown");
    assert.equal(composition.adapter.invocations.length, 1);
    assert.equal(material?.report.calls.length, 1);
    assert.equal(material?.report.calls[0]?.callId, "first");
  } finally {
    await composition.shutdown();
  }
});

test("status and result read the same execution, including a second page", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_execute_page", "skill__execute", executeArgs(catalog.baseRef)),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({ catalog, provider });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-pages",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "observe" },
    });
    const execute = await toolResult(
      composition,
      session.id,
      "call_execute_page",
    );
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId!);

    provider.push(
      toolResponse([
        toolCall("call_status_page", "skill__status", { executionId }),
        toolCall("call_result_page1", "skill__result", {
          executionId,
          maxBytes: 400,
        }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "read status" },
    });
    const status = await toolResult(
      composition,
      session.id,
      "call_status_page",
    );
    assert.equal(status.metadata?.toolResultStatus, "completed");
    assert.equal(metadataValue(status, "executionStatus"), "completed");
    assert.equal(status.metadata?.externalExecutionId, executionId);
    const first = await toolResult(
      composition,
      session.id,
      "call_result_page1",
    );
    assert.equal(first.metadata?.toolResultStatus, "completed");
    assert.equal(metadataValue(first, "complete"), false);
    const cursor = metadataValue(first, "cursor");
    assert.equal(typeof cursor, "string");

    provider.push(
      toolResponse([
        toolCall("call_result_page2", "skill__result", {
          executionId,
          cursor,
          maxBytes: 400,
        }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "read second page" },
    });
    const second = await toolResult(
      composition,
      session.id,
      "call_result_page2",
    );
    assert.equal(second.metadata?.toolResultStatus, "completed");
    assert.notEqual(second.content, first.content);
  } finally {
    await composition.shutdown();
  }
});

test("cancel is requested, then confirmed only after the Adapter stops", async () => {
  const catalog = await createLiveSkillCatalog();
  const adapter = createControlledAdapter({
    invoke: async (request) => {
      const signal = request.signal;
      await new Promise<void>((resolve) => {
        if (signal?.aborted === true) {
          resolve();
          return;
        }
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return {
        operationId: request.operationId,
        status: "cancelled",
        summary: "the adapter confirmed the stop",
        observedAt: 1_200,
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
      };
    },
  });
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall(
        "call_cancel_execute",
        "skill__execute",
        executeArgs(catalog.baseRef, { target: "slow" }),
      ),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    adapter,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-cancel",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "start slow" },
    });
    const execute = await toolResult(
      composition,
      session.id,
      "call_cancel_execute",
    );
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    await waitForInvocation(composition, 1);

    // C5.1: status is readable while the execution is still running.
    provider.push(
      toolResponse([
        toolCall("call_running_status", "skill__status", { executionId }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "status" },
    });
    const running = await toolResult(
      composition,
      session.id,
      "call_running_status",
    );
    assert.equal(running.metadata?.toolResultStatus, "completed");
    assert.equal(metadataValue(running, "executionStatus"), "running");

    provider.push(
      toolResponse([
        toolCall("call_cancel_request", "skill__cancel", { executionId }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "cancel" },
    });
    const cancel = await toolResult(
      composition,
      session.id,
      "call_cancel_request",
    );
    assert.equal(cancel.metadata?.toolResultStatus, "completed");
    assert.equal(metadataValue(cancel, "cancelState"), "requested");
    assert.equal(cancel.metadata?.externalExecutionId, executionId);

    await waitForTerminal(composition, executionId!);
    const material = await composition.materialStore.findByExecutionId(
      executionId!,
    );
    assert.equal(material?.report.status, "cancelled");
    // Cancellation is confirmed but the interrupted call is partial evidence,
    // never full goal completion.
    assert.equal(material?.report.completeness, "partial");
    assert.equal(material?.report.stopReason, "cancelled");
    assert.equal(material?.report.calls[0]?.status, "cancelled");
    assert.equal(material?.program.pendingOperation, undefined);
  } finally {
    await composition.shutdown();
  }
});

test("a stale result cursor is rejected after the report revision changes", async () => {
  const catalog = await createLiveSkillCatalog();
  const adapter = createControlledAdapter({
    invoke: async (request) => {
      const signal = request.signal;
      await new Promise<void>((resolve) => {
        if (signal?.aborted === true) {
          resolve();
          return;
        }
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return {
        operationId: request.operationId,
        status: "cancelled",
        summary: "stopped",
        observedAt: 1_300,
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
      };
    },
  });
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall(
        "call_stale_execute",
        "skill__execute",
        executeArgs(catalog.baseRef, { target: "slow" }),
      ),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    adapter,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-stale-cursor",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "start slow" },
    });
    const execute = await toolResult(
      composition,
      session.id,
      "call_stale_execute",
    );
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    await waitForInvocation(composition, 1);

    provider.push(
      toolResponse([
        toolCall("call_running_page", "skill__result", {
          executionId,
          maxBytes: 300,
        }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "read running report" },
    });
    const runningPage = await toolResult(
      composition,
      session.id,
      "call_running_page",
    );
    assert.equal(runningPage.metadata?.toolResultStatus, "completed");
    const cursor = metadataValue(runningPage, "cursor");
    assert.equal(typeof cursor, "string");

    provider.push(
      toolResponse([
        toolCall("call_stale_cancel", "skill__cancel", { executionId }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "cancel" },
    });
    await waitForTerminal(composition, executionId!);

    provider.push(
      toolResponse([
        toolCall("call_stale_page", "skill__result", {
          executionId,
          cursor,
          maxBytes: 300,
        }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "read stale page" },
    });
    const stale = await toolResult(
      composition,
      session.id,
      "call_stale_page",
    );
    assert.equal(stale.metadata?.toolResultStatus, "failed");
    assert.equal(metadataValue(stale, "errorCode"), "stale_cursor");
  } finally {
    await composition.shutdown();
  }
});

test("Session B cannot read, cancel, or observe Session A's execution", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_session_a", "skill__execute", executeArgs(catalog.baseRef)),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({ catalog, provider });
  try {
    const sessionA = await composition.runtime.createSession({
      worldSessionId: "world-live-isolation-a",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "observe" },
    });
    const execute = await toolResult(
      composition,
      sessionA.id,
      "call_session_a",
    );
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId!);

    // Core activates one Session composition at a time. Closing A ends its
    // runtime-owned composition but leaves the P6 Journal and L4 material
    // intact, so B must still be refused access to A's execution.
    await closeSessionWhenIdle(composition, sessionA.id);
    assert.ok(
      await composition.materialStore.findByExecutionId(executionId!),
      "closing A must not delete L4 material",
    );
    assert.ok(
      await composition.journal.get(executionId!),
      "closing A must not delete the P6 record",
    );
    assert.equal(
      (await composition.adapter.port.getEnvironment()).adapterId,
      LIVE_ADAPTER_ID,
      "closing A must not close the shared Adapter",
    );
    const sessionBId = await createSessionWhenIdle(
      composition,
      "world-live-isolation-b",
    );
    provider.push(
      toolResponse([
        toolCall("call_b_status", "skill__status", { executionId }),
        toolCall("call_b_cancel", "skill__cancel", { executionId }),
        toolCall("call_b_result", "skill__result", { executionId }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(composition, {
      sessionId: sessionBId,
      trigger: { type: "user_input", content: "read another session" },
    });
    const expected = new Map([
      ["call_b_status", "permission_denied"],
      ["call_b_cancel", "permission_denied"],
      ["call_b_result", "result_unavailable"],
    ]);
    for (const [id, code] of expected) {
      const result = await toolResult(composition, sessionBId, id);
      assert.equal(
        result.metadata?.toolResultStatus,
        "failed",
        `${id} must fail across Sessions`,
      );
      assert.equal(metadataValue(result, "errorCode"), code, id);
    }
  } finally {
    await composition.shutdown();
  }
});

test("a three-call Derived Skill reports the remaining path after a grant stop", async () => {
  const catalog = await createLiveSkillCatalog({ includeThreeCall: true });
  assert.ok(catalog.threeRef);
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall(
        "call_three",
        "skill__execute",
        executeArgs(catalog.threeRef, { target: "oak" }),
      ),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    grant: createOperationLimitedGrant(1),
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-three",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "survey three" },
    });
    const execute = await toolResult(composition, session.id, "call_three");
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId!);
    const material = await composition.materialStore.findByExecutionId(
      executionId!,
    );
    assert.equal(material?.report.status, "failed");
    assert.deepEqual(
      material?.report.calls.map((call) => call.callId),
      ["first"],
    );
    assert.equal(
      material?.report.untriedPaths.includes("root/steps[2]"),
      true,
      "the not-yet-attempted third call must be reported",
    );
    assert.equal(composition.adapter.invocations.length, 1);
  } finally {
    await composition.shutdown();
  }
});

test("adapter input validation rejects before reserving an execution", async () => {
  const catalog = await createLiveSkillCatalog();
  const adapter = createControlledAdapter();
  const validations: AdapterInputValidationRequest[] = [];
  const adapterPort: SkillAdapterPort = {
    ...adapter.port,
    async validateInputs(request) {
      validations.push(request);
      return request.inputs.target === "invalid"
        ? {
            valid: false,
            issues: [
              { path: "inputs.target", message: "target is not reachable" },
            ],
          }
        : { valid: true, issues: [] };
    },
  };
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall(
        "call_rejected",
        "skill__execute",
        executeArgs(catalog.baseRef, { target: "invalid" }),
      ),
    ]),
    textResponse("done"),
    toolResponse([
      toolCall(
        "call_valid",
        "skill__execute",
        executeArgs(catalog.baseRef, { target: "oak" }),
      ),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    adapter,
    adapterPort,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-k2",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "try invalid inputs" },
    });
    const rejected = await toolResult(
      composition,
      session.id,
      "call_rejected",
    );
    assert.equal(rejected.metadata?.toolResultStatus, "failed");
    assert.equal(metadataValue(rejected, "errorCode"), "invalid_input");
    assert.match(rejected.content ?? "", /inputs\.target/);
    assert.match(rejected.content ?? "", /target is not reachable/);
    assert.equal(
      metadataValue(rejected, "externalExecutionId"),
      undefined,
    );
    assert.equal(composition.journalExecutionIds.length, 0);
    assert.equal(adapter.invocations.length, 0);
    // The rejected call does not add a Turn, a Run, or a wakeup: one user
    // input Run makes exactly two model calls (tool call and stop).
    assert.equal(provider.requests.length, 2);
    assert.equal(validations.length, 1);
    assert.deepEqual({ ...validations[0]?.inputs }, { target: "invalid" });
    assert.equal(
      typeof validations[0]?.implementation.implementationId,
      "string",
    );

    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "try valid inputs" },
    });
    const valid = await toolResult(composition, session.id, "call_valid");
    assert.equal(valid.metadata?.toolResultStatus, "running");
    const executionId = metadataValue(valid, "externalExecutionId");
    assert.equal(typeof executionId, "string");
    assert.equal(validations.length, 2);
    await waitForTerminal(composition, executionId as string);
    assert.equal(composition.journalExecutionIds.length, 1);
    assert.equal(adapter.invocations.length, 1);
  } finally {
    await composition.shutdown();
  }
});

test("adapter input validation is skipped for a derived root", async () => {
  const catalog = await createLiveSkillCatalog();
  const adapter = createControlledAdapter();
  let validationCalls = 0;
  const adapterPort: SkillAdapterPort = {
    ...adapter.port,
    async validateInputs() {
      validationCalls += 1;
      return {
        valid: false,
        issues: [{ path: "inputs.target", message: "must not be consulted" }],
      };
    },
  };
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall(
        "call_derived",
        "skill__execute",
        executeArgs(catalog.derivedRef, { target: "oak" }),
      ),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    adapter,
    adapterPort,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-k2-derived",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "run the derived Skill" },
    });
    const result = await toolResult(composition, session.id, "call_derived");
    assert.equal(result.metadata?.toolResultStatus, "running");
    const executionId = metadataValue(result, "externalExecutionId");
    assert.equal(typeof executionId, "string");
    // The root is derived; its child inputs are computed during interpretation.
    assert.equal(validationCalls, 0);
    await waitForTerminal(composition, executionId as string);
    assert.equal(composition.journalExecutionIds.length, 1);
    assert.ok(adapter.invocations.length > 0);
  } finally {
    await composition.shutdown();
  }
});

test("short executions complete inside the synchronous window", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall(
        "call_fast",
        "skill__execute",
        executeArgs(catalog.baseRef),
      ),
    ]),
    textResponse("done"),
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    shortActionWaitMs: 1_500,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-p1",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "observe once" },
    });
    const result = await toolResult(composition, session.id, "call_fast");
    // The terminal fact is in this tool result; no handoff Run is needed.
    assert.equal(result.metadata?.toolResultStatus, "completed");
    assert.equal(metadataValue(result, "executionStatus"), "completed");
    assert.equal(
      typeof metadataValue(result, "externalExecutionId"),
      "string"
    );
    assert.equal(composition.journalExecutionIds.length, 1);
    const executionId = metadataValue(
      result,
      "externalExecutionId"
    ) as string;
    // P6 recorded the terminal state and settled the notice without a wakeup.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const record = await composition.journal.get(executionId);
      if (record?.notifications[0]?.stage === "settled") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const record = await composition.journal.get(executionId);
    assert.equal(record?.lastKnown?.status, "completed");
    assert.equal(record?.notifications[0]?.stage, "settled");
    // One user input Run: tool call and stop. A terminal-notice wakeup would
    // have added another model call.
    assert.equal(provider.requests.length, 2);
  } finally {
    await composition.shutdown();
  }
});
