import assert from "node:assert/strict";
import test from "node:test";

import { createAgentLoop } from "@ludens/core/agent/agent-loop.ts";
import type { AgentRequestBuilder } from "@ludens/core/agent/types.ts";
import { createTokenEstimator } from "@ludens/core/context/token-estimator.ts";
import type { ModelRequest } from "@ludens/core/protocol/model.ts";
import { validateMessageBatch } from "@ludens/core/session/message-validation.ts";
import type { ToolCall, ToolResult } from "@ludens/core/protocol/message.ts";
import type { ToolRegistry } from "@ludens/core/tools/registry.ts";
import { createToolRegistry } from "@ludens/core/tools/registry.ts";
import type { ToolCallContext } from "@ludens/core/tools/types.ts";
import {
  TOOL_PACKAGE_TOOL_NAMES,
  ToolPackageError,
  createToolDisclosureController,
  createToolPackageAccessPolicy,
  createToolPackageCatalog,
  createToolPackageTools,
  isToolPackageError,
  type ToolDisclosureController,
  type ToolDisclosureLimits,
  type ToolDisclosureRunLimits,
  type ToolPackageCatalog,
} from "@ludens/core/tool-packages/index.ts";
import {
  createAgentHarness,
  metadataOf,
  runInputOf,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import { testTool } from "../tools/helpers.ts";

const SESSION = "ses_disclosure";
const RUN = "run_disclosure";

function requestBuilderForTest(): AgentRequestBuilder {
  let sequence = 0;
  return {
    async build(input): Promise<ModelRequest> {
      sequence += 1;
      return {
        requestId: `mcall_${sequence}`,
        model: "fake-model",
        messages: [
          {
            id: "msg_request",
            role: "user",
            content: "go",
            createdAt: 1,
            metadata: { sessionId: input.sessionId },
          },
        ],
        tools: input.tools,
        maxOutputTokens: 64,
        metadata: {
          sessionId: input.sessionId,
          turnId: input.turnId,
          runId: input.runId,
          modelCallId: `mcall_${sequence}`,
        },
      };
    },
  };
}

function packageInput(
  id: string,
  toolNames: string[],
  quickGuide = `Guide for ${id}.`
) {
  return {
    manifest: {
      id,
      version: "1.0.0",
      title: `${id} tools`,
      description: `Use ${id} tools.`,
      tags: [id],
      toolNames,
      quickGuide,
      ...(toolNames.length === 0 ? { guideOnly: true } : {}),
      documents: [],
    },
    documents: [],
  };
}

function context(
  overrides: Partial<ToolCallContext> = {}
): ToolCallContext {
  return {
    sessionId: SESSION,
    turnId: "turn_disclosure",
    runId: RUN,
    toolCallId: "call_1",
    signal: new AbortController().signal,
    ...overrides,
  };
}

function setup(options: {
  preloadedPackageIds?: string[];
  maxVisibleTools?: number;
  limits?: Partial<ToolDisclosureLimits>;
  runLimits?: ToolDisclosureRunLimits;
  catalogWrapper?: (catalog: ToolPackageCatalog) => ToolPackageCatalog;
} = {}) {
  const registry = createToolRegistry();
  for (const name of [
    "resident__tool",
    "alpha__tool",
    "beta__tool",
    "shared__tool",
  ]) {
    registry.register(testTool({ name }));
  }
  const baseCatalog = createToolPackageCatalog([
    packageInput("alpha", ["alpha__tool", "shared__tool"]),
    packageInput("beta", ["beta__tool", "shared__tool"]),
    packageInput("missing", ["ghost__tool"]),
    packageInput("guide", []),
    {
      manifest: {
        id: "docs",
        version: "1.0.0",
        title: "Docs tools",
        description: "Documented package.",
        tags: ["docs"],
        toolNames: ["resident__tool"],
        quickGuide: "Guide for docs.",
        documents: [{ id: "overview", title: "Overview" }],
      },
      documents: [
        {
          id: "overview",
          title: "Overview",
          sections: [
            { id: "usage", title: "Usage", content: "Documented body." },
          ],
        },
      ],
    },
  ]);
  const catalog =
    options.catalogWrapper === undefined
      ? baseCatalog
      : options.catalogWrapper(baseCatalog);
  const controller = createToolDisclosureController({
    registry,
    catalog,
    residentToolNames: ["resident__tool"],
    ...(options.preloadedPackageIds === undefined
      ? {}
      : { preloadedPackageIds: options.preloadedPackageIds }),
    ...(options.maxVisibleTools === undefined && options.limits === undefined
      ? {}
      : {
          limits: {
            ...(options.maxVisibleTools === undefined
              ? {}
              : { maxVisibleTools: options.maxVisibleTools }),
            ...options.limits,
          },
        }),
  });
  controller.beginRun({
    sessionId: SESSION,
    runId: RUN,
    ...(options.runLimits === undefined
      ? {}
      : { limits: options.runLimits }),
  });
  return { registry, catalog, controller };
}

function names(controller: ToolDisclosureController): string[] {
  return (
    controller
      .currentSnapshot()
      ?.definitions()
      .map((tool) => tool.name) ?? []
  );
}

function toolResult(
  call: ToolCall,
  status: ToolResult["status"] = "completed"
): ToolResult {
  return {
    callId: call.id,
    status,
    content: status === "completed" ? "ok" : "failed",
  };
}

test("load becomes visible only after the batch is committed", () => {
  const { controller } = setup();
  assert.deepEqual(names(controller), ["resident__tool"]);

  const decision = controller.prepareLoad(context(), "alpha");
  assert.equal(decision.status, "accepted_pending_commit");
  assert.deepEqual(decision.addedToolNames, [
    "alpha__tool",
    "shared__tool",
  ]);
  assert.deepEqual(names(controller), ["resident__tool"]);

  const call: ToolCall = {
    id: "call_1",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [call],
    results: [toolResult(call)],
  });

  assert.deepEqual(names(controller), [
    "resident__tool",
    "alpha__tool",
    "shared__tool",
  ]);
  assert.deepEqual(controller.activePackageIds(RUN), ["alpha"]);
  assert.equal(controller.currentSnapshot()?.exposure.revision, 1);
  assert.match(
    controller.currentSnapshot()?.exposure.guidance ?? "",
    /\[alpha@1\.0\.0\] Guide for alpha\./
  );
});

test("failed or missing results do not commit a load", () => {
  const { controller } = setup();
  const call: ToolCall = {
    id: "call_1",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  controller.prepareLoad(context(), "alpha");

  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [call],
    results: [toolResult(call, "failed")],
  });
  assert.deepEqual(controller.activePackageIds(RUN), []);

  controller.prepareLoad(context({ toolCallId: "call_2" }), "alpha");
  controller.commitBatch({ sessionId: SESSION, runId: RUN, calls: [], results: [] });
  assert.deepEqual(controller.activePackageIds(RUN), []);
});

test("repeated loads are idempotent and pending unloads cancel loads", () => {
  const { controller } = setup();
  const first = controller.prepareLoad(context(), "alpha");
  assert.equal(first.status, "accepted_pending_commit");
  const second = controller.prepareLoad(
    context({ toolCallId: "call_2" }),
    "alpha"
  );
  assert.equal(second.status, "accepted_pending_commit");
  assert.deepEqual(second.addedToolNames, []);

  const unload = controller.prepareUnload(
    context({ toolCallId: "call_3" }),
    "alpha"
  );
  assert.equal(unload.status, "accepted_pending_commit");
  assert.deepEqual(unload.removedToolNames, []);

  const call: ToolCall = {
    id: "call_1",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  const unloadCall: ToolCall = {
    id: "call_3",
    name: TOOL_PACKAGE_TOOL_NAMES.unload,
    arguments: { packageId: "alpha" },
  };
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [call, unloadCall],
    results: [toolResult(call), toolResult(unloadCall)],
  });
  assert.deepEqual(controller.activePackageIds(RUN), []);
});

test("unload removes only tools no other source still exposes", () => {
  const { controller } = setup();
  for (const [index, packageId] of ["alpha", "beta"].entries()) {
    const call: ToolCall = {
      id: `load_${index}`,
      name: TOOL_PACKAGE_TOOL_NAMES.load,
      arguments: { packageId },
    };
    controller.prepareLoad(context({ toolCallId: call.id }), packageId);
    controller.commitBatch({
      sessionId: SESSION,
      runId: RUN,
      calls: [call],
      results: [toolResult(call)],
    });
  }
  assert.deepEqual(names(controller), [
    "resident__tool",
    "alpha__tool",
    "shared__tool",
    "beta__tool",
  ]);

  const unload = controller.prepareUnload(context(), "alpha");
  assert.deepEqual(unload.removedToolNames, ["alpha__tool"]);

  const call: ToolCall = {
    id: "call_1",
    name: TOOL_PACKAGE_TOOL_NAMES.unload,
    arguments: { packageId: "alpha" },
  };
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [call],
    results: [toolResult(call)],
  });
  assert.deepEqual(names(controller), [
    "resident__tool",
    "beta__tool",
    "shared__tool",
  ]);
  assert.deepEqual(controller.activePackageIds(RUN), ["beta"]);
});

test("packages loaded in an earlier Run remain active and append", () => {
  const { controller } = setup();
  const alphaCall: ToolCall = {
    id: "load_alpha",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  controller.prepareLoad(context({ toolCallId: alphaCall.id }), "alpha");
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [alphaCall],
    results: [toolResult(alphaCall)],
  });

  controller.endRun(RUN);
  controller.beginRun({ sessionId: SESSION, runId: "run_next" });
  assert.deepEqual(controller.activePackageIds("run_next"), ["alpha"]);
  assert.deepEqual(names(controller), [
    "resident__tool",
    "alpha__tool",
    "shared__tool",
  ]);

  const betaCall: ToolCall = {
    id: "load_beta",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "beta" },
  };
  const betaContext = context({
    runId: "run_next",
    toolCallId: betaCall.id,
  });
  controller.prepareLoad(betaContext, "beta");
  controller.commitBatch({
    sessionId: SESSION,
    runId: "run_next",
    calls: [betaCall],
    results: [toolResult(betaCall)],
  });
  assert.deepEqual(names(controller), [
    "resident__tool",
    "alpha__tool",
    "shared__tool",
    "beta__tool",
  ]);
});

test("an explicit unload stays retired across Runs and preloads", () => {
  const { controller } = setup({ preloadedPackageIds: ["alpha"] });
  const unloadCall: ToolCall = {
    id: "unload_alpha",
    name: TOOL_PACKAGE_TOOL_NAMES.unload,
    arguments: { packageId: "alpha" },
  };
  controller.prepareUnload(context({ toolCallId: unloadCall.id }), "alpha");
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [unloadCall],
    results: [toolResult(unloadCall)],
  });

  controller.endRun(RUN);
  controller.beginRun({ sessionId: SESSION, runId: "run_next" });
  assert.deepEqual(controller.activePackageIds("run_next"), []);
  assert.deepEqual(names(controller), ["resident__tool"]);
});

test("session packages with unavailable tools are dropped at Run start", () => {
  const { controller, registry } = setup();
  const loadCall: ToolCall = {
    id: "load_alpha",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  controller.prepareLoad(context({ toolCallId: loadCall.id }), "alpha");
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [loadCall],
    results: [toolResult(loadCall)],
  });

  controller.endRun(RUN);
  registry.unregister("alpha__tool");
  controller.beginRun({ sessionId: SESSION, runId: "run_next" });
  assert.deepEqual(controller.activePackageIds("run_next"), []);
  assert.deepEqual(names(controller), ["resident__tool"]);
  assert.ok(
    (controller.currentSnapshot()?.exposure.diagnostics ?? []).some((line) =>
      line.includes("tools unavailable")
    )
  );
});

test("session packages with a changed version are dropped at Run start", () => {
  let mode: "ok" | "version" | "missing" = "ok";
  const { controller } = setup({
    catalogWrapper: (catalog) => ({
      ...catalog,
      get(packageId) {
        const pkg = catalog.get(packageId);
        if (packageId !== "alpha" || mode === "ok" || pkg === undefined) {
          return pkg;
        }
        return mode === "missing"
          ? undefined
          : { ...pkg, manifest: { ...pkg.manifest, version: "2.0.0" } };
      },
    }),
  });
  const loadCall: ToolCall = {
    id: "load_alpha",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  controller.prepareLoad(context({ toolCallId: loadCall.id }), "alpha");
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [loadCall],
    results: [toolResult(loadCall)],
  });

  controller.endRun(RUN);
  mode = "version";
  controller.beginRun({ sessionId: SESSION, runId: "run_next" });
  assert.deepEqual(controller.activePackageIds("run_next"), []);
  assert.ok(
    (controller.currentSnapshot()?.exposure.diagnostics ?? []).some((line) =>
      line.includes("version changed")
    )
  );
});

test("session packages with an unregistered id are dropped at Run start", () => {
  let mode: "ok" | "missing" = "ok";
  const { controller } = setup({
    catalogWrapper: (catalog) => ({
      ...catalog,
      get(packageId) {
        if (packageId === "alpha" && mode === "missing") {
          return undefined;
        }
        return catalog.get(packageId);
      },
    }),
  });
  const loadCall: ToolCall = {
    id: "load_alpha",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  controller.prepareLoad(context({ toolCallId: loadCall.id }), "alpha");
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [loadCall],
    results: [toolResult(loadCall)],
  });

  controller.endRun(RUN);
  mode = "missing";
  controller.beginRun({ sessionId: SESSION, runId: "run_next" });
  assert.deepEqual(controller.activePackageIds("run_next"), []);
  assert.ok(
    (controller.currentSnapshot()?.exposure.diagnostics ?? []).some((line) =>
      line.includes("no longer registered")
    )
  );
});

test("session packages that exceed a smaller Run budget wait for a later Run", () => {
  const { controller } = setup();
  const loadCall: ToolCall = {
    id: "load_alpha",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  controller.prepareLoad(context({ toolCallId: loadCall.id }), "alpha");
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [loadCall],
    results: [toolResult(loadCall)],
  });

  controller.endRun(RUN);
  controller.beginRun({
    sessionId: SESSION,
    runId: "run_small",
    limits: { maxVisibleTools: 1 },
  });
  assert.deepEqual(controller.activePackageIds("run_small"), []);
  assert.deepEqual(names(controller), ["resident__tool"]);
  assert.ok(
    (controller.currentSnapshot()?.exposure.diagnostics ?? []).some((line) =>
      line.includes("budget_exceeded")
    )
  );

  controller.endRun("run_small");
  controller.beginRun({ sessionId: SESSION, runId: "run_large" });
  assert.deepEqual(controller.activePackageIds("run_large"), ["alpha"]);
  assert.deepEqual(names(controller), [
    "resident__tool",
    "alpha__tool",
    "shared__tool",
  ]);
});

test("load rejects missing tools, inactive unloads, and over-budget views", () => {
  const { controller } = setup({ maxVisibleTools: 2 });
  assert.throws(
    () => controller.prepareLoad(context(), "alpha", "2.0.0"),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "version_mismatch"
  );
  assert.throws(
    () => controller.prepareLoad(context(), "missing"),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "unavailable"
  );
  assert.throws(
    () => controller.prepareUnload(context(), "unknown-package"),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "not_found"
  );
  assert.throws(
    () => controller.prepareUnload(context(), "alpha"),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "not_active"
  );
  assert.throws(
    () => controller.prepareLoad(context(), "alpha"),
    (error: unknown) => {
      assert.ok(
        error instanceof ToolPackageError &&
          error.code === "budget_exceeded"
      );
      assert.equal(error.details?.currentVisibleTools, 1);
      assert.equal(error.details?.requiredIncrement, 1);
      assert.deepEqual(error.details?.unloadablePackageIds, []);
      return true;
    }
  );
  assert.deepEqual(controller.activePackageIds(RUN), []);
});

test("mixed batches commit successful loads and ignore failed calls", () => {
  const { controller } = setup();
  const loadCall: ToolCall = {
    id: "call_load",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  const failedCall: ToolCall = {
    id: "call_fail",
    name: "resident__tool",
    arguments: {},
  };
  controller.prepareLoad(
    context({ toolCallId: "call_load" }),
    "alpha"
  );
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [loadCall, failedCall],
    results: [toolResult(loadCall), toolResult(failedCall, "failed")],
  });
  assert.deepEqual(controller.activePackageIds(RUN), ["alpha"]);

  const cancelledCall: ToolCall = {
    id: "call_cancel",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "beta" },
  };
  controller.prepareLoad(
    context({ toolCallId: "call_cancel" }),
    "beta"
  );
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [cancelledCall],
    results: [toolResult(cancelledCall, "cancelled")],
  });
  assert.deepEqual(controller.activePackageIds(RUN), ["alpha"]);
});

test("commit ignores a different Session", () => {
  const { controller } = setup();
  const call: ToolCall = {
    id: "call_load",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  controller.prepareLoad(
    context({ toolCallId: "call_load" }),
    "alpha"
  );
  controller.commitBatch({
    sessionId: "ses_other",
    runId: RUN,
    calls: [call],
    results: [toolResult(call)],
  });
  assert.deepEqual(controller.activePackageIds(RUN), []);
});

test("disclosure state is bound to the Run and Session", () => {
  const { controller } = setup();
  assert.throws(
    () => controller.prepareLoad(context({ runId: "run_other" }), "alpha"),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_scope"
  );
  assert.throws(
    () => controller.prepareLoad(context({ sessionId: "ses_other" }), "alpha"),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_scope"
  );

  controller.endRun(RUN);
  assert.equal(controller.currentSnapshot(), undefined);
  assert.throws(
    () => controller.prepareLoad(context(), "alpha"),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_scope"
  );

  controller.beginRun({ sessionId: SESSION, runId: "run_next" });
  assert.deepEqual(controller.activePackageIds("run_next"), []);
  assert.deepEqual(names(controller), ["resident__tool"]);
});

test("preloaded packages are validated at Run start", () => {
  const { controller } = setup({
    preloadedPackageIds: ["alpha", "missing", "unknown"],
  });
  assert.deepEqual(controller.activePackageIds(RUN), ["alpha"]);
  const diagnostics =
    controller.currentSnapshot()?.exposure.diagnostics ?? [];
  assert.ok(diagnostics.some((line) => line.includes("missing")));
  assert.ok(diagnostics.some((line) => line.includes("unknown")));
});

test("discover and read report committed active packages", () => {
  const { controller } = setup();
  const call: ToolCall = {
    id: "call_1",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  controller.prepareLoad(context(), "alpha");
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [call],
    results: [toolResult(call)],
  });

  const discovery = controller.discover(context(), { query: "alpha" });
  assert.equal(discovery.items[0]?.active, true);
  const index = controller.read(context(), { packageId: "alpha" });
  assert.equal(index.kind, "index");
  assert.equal(index.active, true);
});

test("management tools surface accepted and rejected decisions", async () => {
  const { registry, controller } = setup();
  const tools = createToolPackageTools({ controller });
  for (const tool of tools) {
    registry.register(tool);
  }
  const load = tools.find(
    (tool) => tool.name === TOOL_PACKAGE_TOOL_NAMES.load
  )!;
  const accepted = await load.handler(
    { packageId: "alpha" },
    context()
  );
  assert.equal(accepted.status, "completed");
  assert.equal(JSON.parse(accepted.content).status, "accepted_pending_commit");

  const rejected = await load.handler(
    { packageId: "missing" },
    context({ toolCallId: "call_2" })
  );
  assert.equal(rejected.status, "failed");
  assert.equal(rejected.metadata?.errorCode, "unavailable");
  assert.equal(JSON.parse(rejected.content).status, "rejected");

  const discover = tools.find(
    (tool) => tool.name === TOOL_PACKAGE_TOOL_NAMES.discover
  )!;
  const discovery = await discover.handler(
    { query: "alpha" },
    context({ toolCallId: "call_3" })
  );
  assert.equal(discovery.status, "completed");
  assert.equal(JSON.parse(discovery.content).items[0].id, "alpha");

  const read = tools.find(
    (tool) => tool.name === TOOL_PACKAGE_TOOL_NAMES.read
  )!;
  const index = await read.handler(
    { packageId: "docs" },
    context({ toolCallId: "call_4" })
  );
  assert.equal(index.status, "completed");
  assert.equal(JSON.parse(index.content).kind, "index");
  const page = await read.handler(
    { packageId: "docs", documentId: "overview" },
    context({ toolCallId: "call_5" })
  );
  assert.equal(page.status, "completed");
  assert.equal(page.metadata?.truncated, false);

  const unload = tools.find(
    (tool) => tool.name === TOOL_PACKAGE_TOOL_NAMES.unload
  )!;
  const notActive = await unload.handler(
    { packageId: "beta" },
    context({ toolCallId: "call_6" })
  );
  assert.equal(notActive.status, "failed");
  assert.equal(notActive.metadata?.errorCode, "not_active");

  const missingId = await load.handler(
    {},
    context({ toolCallId: "call_7" })
  );
  assert.equal(missingId.status, "failed");
  assert.equal(missingId.metadata?.errorCode, "invalid_scope");
});

test("management tools map aborted and unexpected failures", async () => {
  const aborted = new Error("aborted");
  aborted.name = "AbortError";
  const tools = createToolPackageTools({
    controller: {
      discover() {
        throw aborted;
      },
      read() {
        throw new Error("boom");
      },
    } as never,
  });
  const discover = tools.find(
    (tool) => tool.name === TOOL_PACKAGE_TOOL_NAMES.discover
  )!;
  const read = tools.find(
    (tool) => tool.name === TOOL_PACKAGE_TOOL_NAMES.read
  )!;

  const cancelled = await discover.handler({}, context());
  assert.equal(cancelled.status, "cancelled");
  const failed = await read.handler(
    { packageId: "alpha" },
    context()
  );
  assert.equal(failed.status, "failed");
  assert.equal(failed.metadata?.errorCode, "handler_error");

  const longErrorTools = createToolPackageTools({
    controller: {
      discover() {
        throw new ToolPackageError("not_found", "x".repeat(500));
      },
    } as never,
  });
  const longDiscover = longErrorTools.find(
    (tool) => tool.name === TOOL_PACKAGE_TOOL_NAMES.discover
  )!;
  const bounded = await longDiscover.handler({}, context());
  assert.equal(bounded.status, "failed");
  assert.ok(JSON.parse(bounded.content).message.length <= 400);
});

test("management tools forward optional arguments", async () => {
  const { registry, controller } = setup();
  const tools = createToolPackageTools({ controller });
  for (const tool of tools) {
    registry.register(tool);
  }
  const discover = tools.find(
    (tool) => tool.name === TOOL_PACKAGE_TOOL_NAMES.discover
  )!;
  const read = tools.find(
    (tool) => tool.name === TOOL_PACKAGE_TOOL_NAMES.read
  )!;
  const load = tools.find(
    (tool) => tool.name === TOOL_PACKAGE_TOOL_NAMES.load
  )!;
  const unload = tools.find(
    (tool) => tool.name === TOOL_PACKAGE_TOOL_NAMES.unload
  )!;

  assert.equal((await discover.handler({}, context())).status, "completed");
  const limited = await discover.handler(
    { limit: 1, cursor: "0" },
    context({ toolCallId: "call_disc" })
  );
  assert.equal(limited.status, "completed");

  const page = await read.handler(
    {
      packageId: "docs",
      version: "1.0.0",
      documentId: "overview",
      section: "usage",
      cursor: "0",
      maxChars: 4,
    },
    context({ toolCallId: "call_read" })
  );
  assert.equal(page.status, "completed");
  assert.equal(page.metadata?.truncated, true);

  const loadCall: ToolCall = {
    id: "call_load",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha", version: "1.0.0" },
  };
  const loaded = await load.handler(
    { packageId: "alpha", version: "1.0.0" },
    context({ toolCallId: "call_load" })
  );
  assert.equal(loaded.status, "completed");
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [loadCall],
    results: [toolResult(loadCall)],
  });

  const unloadCall: ToolCall = {
    id: "call_unload",
    name: TOOL_PACKAGE_TOOL_NAMES.unload,
    arguments: { packageId: "alpha" },
  };
  const unloaded = await unload.handler(
    { packageId: "alpha" },
    context({ toolCallId: "call_unload" })
  );
  assert.equal(unloaded.status, "completed");
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [unloadCall],
    results: [toolResult(unloadCall)],
  });
  assert.deepEqual(controller.activePackageIds(RUN), []);
});

test("built-in access policy is limited to the bound Session", async () => {
  const policy = createToolPackageAccessPolicy({ sessionId: SESSION });
  const request = (
    name: string,
    sessionId: string
  ): Parameters<typeof policy.check>[0] => ({
    tool: testTool({ name, sideEffect: "session" }),
    context: context({ sessionId }),
  });

  assert.deepEqual(
    await policy.check(
      request(TOOL_PACKAGE_TOOL_NAMES.load, SESSION)
    ),
    { allowed: true }
  );
  assert.equal(
    (
      await policy.check(
        request(TOOL_PACKAGE_TOOL_NAMES.load, "ses_other")
      )
    ).allowed,
    false
  );
  assert.equal(
    (await policy.check(request("game__act", SESSION))).allowed,
    false
  );
  assert.deepEqual(
    await policy.check({
      tool: testTool({ name: "read__only", sideEffect: "none" }),
      context: context(),
    }),
    { allowed: true }
  );

  const delegate = createToolPackageAccessPolicy({
    sessionId: SESSION,
    fallback: {
      async check() {
        return {
          allowed: false as const,
          code: "permission_denied" as const,
          reason: "caller denied",
        };
      },
    },
  });
  assert.equal(
    (
      await delegate.check(
        request(TOOL_PACKAGE_TOOL_NAMES.load, SESSION)
      )
    ).allowed,
    false
  );
});

test("agent loop applies a load on the next Model Call only", async () => {
  let alphaCalls = 0;
  const allowAll = {
    async check() {
      return { allowed: true as const };
    },
  };
  const harness = await createAgentHarness({
    responses: [
      toolResponse([
        {
          id: "call_1",
          name: TOOL_PACKAGE_TOOL_NAMES.load,
          arguments: { packageId: "alpha" },
        },
        { id: "call_2", name: "alpha__tool" },
      ]),
      textResponse("done"),
    ],
    tools: [
      testTool({ name: "resident__tool" }),
      testTool({
        name: "alpha__tool",
        handler: async () => {
          alphaCalls += 1;
          return { status: "completed", content: "alpha ran" };
        },
      }),
    ],
    accessPolicy: allowAll,
  });
  try {
    const managementNames: string[] = Object.values(
      TOOL_PACKAGE_TOOL_NAMES
    );
    const catalog = createToolPackageCatalog([
      packageInput("alpha", ["alpha__tool"]),
    ]);
    const controller = createToolDisclosureController({
      registry: harness.registry,
      catalog,
      residentToolNames: [...managementNames, "resident__tool"],
      limits: { maxGuidanceTokens: 10_000, maxSchemaTokens: 100_000 },
    });
    for (const tool of createToolPackageTools({ controller })) {
      harness.registry.register(tool);
    }
    controller.beginRun({
      sessionId: harness.session.id,
      runId: harness.run.id,
    });
    const registry: ToolRegistry = {
      ...harness.registry,
      snapshot: () =>
        controller.currentSnapshot() ?? harness.registry.snapshot(),
    };
    const loop = createAgentLoop({
      sessions: harness.manager,
      tools: registry,
      dispatcher: harness.dispatcher,
      provider: harness.provider,
      requestBuilder: {
        async build(input): Promise<ModelRequest> {
          return {
            requestId: `mcall_${harness.provider.requests.length + 1}`,
            model: "fake-model",
            messages: [
              {
                id: "msg_request",
                role: "user",
                content: "go",
                createdAt: 1,
                metadata: { sessionId: input.sessionId },
              },
            ],
            tools: input.tools,
            maxOutputTokens: 64,
            metadata: {
              sessionId: input.sessionId,
              turnId: input.turnId,
              runId: input.runId,
              modelCallId: "mcall_t",
            },
          };
        },
      },
      onToolBatchCommitted: (input) => {
        controller.commitBatch({
          sessionId: input.sessionId,
          runId: input.runId,
          calls: input.calls,
          results: input.results,
        });
      },
    });

    const result = await loop.run(
      runInputOf(harness),
      new AbortController().signal
    );
    assert.equal(result.endReason, "final_response");

    const firstNames =
      harness.provider.requests[0]?.tools.map((tool) => tool.name) ?? [];
    assert.ok(firstNames.includes(TOOL_PACKAGE_TOOL_NAMES.load));
    assert.equal(firstNames.includes("alpha__tool"), false);

    const secondNames =
      harness.provider.requests[1]?.tools.map((tool) => tool.name) ?? [];
    assert.ok(secondNames.includes("alpha__tool"));
    assert.equal(alphaCalls, 0, "same-batch call did not execute");

    const transcript = await harness.manager.getTranscript(
      harness.session.id
    );
    const alphaResult = transcript.find(
      (message) =>
        message.role === "tool" &&
        metadataOf(message).toolName === "alpha__tool"
    );
    assert.ok(alphaResult !== undefined);
    assert.equal(metadataOf(alphaResult).errorCode, "unknown_tool");
    controller.endRun(harness.run.id);
  } finally {
    await harness.cleanup();
  }
});

test("controller validates construction and Run boundaries", () => {
  assert.throws(
    () => createToolDisclosureController({} as never),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_configuration"
  );
  const registry = createToolRegistry();
  const catalog = createToolPackageCatalog([]);
  assert.throws(
    () =>
      createToolDisclosureController({
        registry,
        catalog,
        residentToolNames: "resident" as never,
      }),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_configuration"
  );
  assert.throws(
    () =>
      createToolDisclosureController({
        registry,
        catalog,
        preloadedPackageIds: "preloaded" as never,
      }),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_configuration"
  );
  assert.throws(
    () =>
      createToolDisclosureController({
        registry,
        catalog,
        limits: { maxVisibleTools: 0 },
      }),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_configuration"
  );
  assert.throws(
    () =>
      createToolDisclosureController({
        registry,
        catalog,
        preloadedPackageIds: ["x".repeat(65)],
      }),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_configuration"
  );

  const controller = createToolDisclosureController({ registry, catalog });
  assert.throws(
    () => controller.beginRun({} as never),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_configuration"
  );
  controller.beginRun({ sessionId: SESSION, runId: RUN });
  assert.equal(controller.currentRunId(), RUN);
  assert.throws(
    () => controller.beginRun({ sessionId: SESSION, runId: RUN }),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_configuration"
  );
  assert.throws(
    () => controller.beginRun({ sessionId: SESSION, runId: "run_other" }),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_configuration"
  );

  assert.throws(
    () => controller.discover(null as never, {}),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_scope"
  );
  assert.throws(
    () => controller.prepareLoad(context(), ""),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_scope"
  );
  assert.throws(
    () => controller.prepareLoad(context(), "alpha", "x".repeat(65)),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_scope"
  );
  assert.throws(
    () => controller.prepareLoad(context(), "unknown-package"),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "not_found"
  );
  assert.throws(
    () => controller.prepareLoad(context(), "alpha"),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "not_found"
  );

  controller.commitBatch(null as never);
  controller.commitBatch({ sessionId: SESSION, runId: RUN, calls: [], results: [] });
});

test("preload over budget is skipped with diagnostics", () => {
  const { controller } = setup({
    preloadedPackageIds: ["alpha"],
    maxVisibleTools: 2,
  });
  assert.deepEqual(controller.activePackageIds(RUN), []);
  assert.ok(
    (controller.currentSnapshot()?.exposure.diagnostics ?? []).some((line) =>
      line.includes("budget_exceeded")
    )
  );
});

test("a pending unload makes a later load pending again", () => {
  const { controller } = setup();
  const load: ToolCall = {
    id: "call_1",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  controller.prepareLoad(context(), "alpha");
  controller.commitBatch({ sessionId: SESSION, runId: RUN, calls: [load], results: [toolResult(load)] });

  const unload = controller.prepareUnload(context({ toolCallId: "call_2" }), "alpha");
  assert.equal(unload.status, "accepted_pending_commit");
  const reload = controller.prepareLoad(context({ toolCallId: "call_3" }), "alpha");
  assert.equal(reload.status, "accepted_pending_commit");
  assert.deepEqual(reload.addedToolNames, ["alpha__tool", "shared__tool"]);

  const unloadCall: ToolCall = {
    id: "call_2",
    name: TOOL_PACKAGE_TOOL_NAMES.unload,
    arguments: { packageId: "alpha" },
  };
  const reloadCall: ToolCall = {
    id: "call_3",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [unloadCall, reloadCall],
    results: [toolResult(unloadCall), toolResult(reloadCall)],
  });
  assert.deepEqual(controller.activePackageIds(RUN), ["alpha"]);
});

test("duplicate pending unloads are idempotent", () => {
  const { controller } = setup();
  const call: ToolCall = {
    id: "call_1",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  controller.prepareLoad(context(), "alpha");
  controller.commitBatch({ sessionId: SESSION, runId: RUN, calls: [call], results: [toolResult(call)] });

  const first = controller.prepareUnload(context({ toolCallId: "call_2" }), "alpha");
  const second = controller.prepareUnload(context({ toolCallId: "call_3" }), "alpha");
  assert.deepEqual(first.removedToolNames, ["alpha__tool", "shared__tool"]);
  assert.deepEqual(second.removedToolNames, []);
});

test("built-in access policy validates its configuration", () => {
  assert.throws(
    () => createToolPackageAccessPolicy({} as never),
    TypeError
  );
  assert.throws(
    () =>
      createToolPackageAccessPolicy({
        sessionId: SESSION,
        fallback: {} as never,
      }),
    TypeError
  );
});

test("deferred loads are not committed when the batch is incomplete", async () => {
  const harness = await createAgentHarness({
    responses: [
      toolResponse([
        {
          id: "call_1",
          name: TOOL_PACKAGE_TOOL_NAMES.load,
          arguments: { packageId: "alpha" },
        },
        { id: "call_2", name: "alpha__tool" },
      ]),
    ],
    tools: [
      testTool({ name: "resident__tool" }),
      testTool({ name: "alpha__tool" }),
    ],
    accessPolicy: {
      async check() {
        return { allowed: true as const };
      },
    },
    budget: { maxToolCalls: 1, maxModelCalls: 2 },
  });
  try {
    const managementNames: string[] = Object.values(TOOL_PACKAGE_TOOL_NAMES);
    const catalog = createToolPackageCatalog([
      packageInput("alpha", ["alpha__tool"]),
    ]);
    const controller = createToolDisclosureController({
      registry: harness.registry,
      catalog,
      residentToolNames: [...managementNames, "resident__tool"],
    });
    for (const tool of createToolPackageTools({ controller })) {
      harness.registry.register(tool);
    }
    controller.beginRun({
      sessionId: harness.session.id,
      runId: harness.run.id,
    });
    const registry: ToolRegistry = {
      ...harness.registry,
      snapshot: () =>
        controller.currentSnapshot() ?? harness.registry.snapshot(),
    };
    const loop = createAgentLoop({
      sessions: harness.manager,
      tools: registry,
      dispatcher: harness.dispatcher,
      provider: harness.provider,
      requestBuilder: requestBuilderForTest(),
      onToolBatchCommitted: (input) => {
        controller.commitBatch({
          sessionId: input.sessionId,
          runId: input.runId,
          calls: input.calls,
          results: input.results,
        });
      },
    });

    const result = await loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.endReason, "budget_exhausted");
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(controller.activePackageIds(harness.run.id), []);
    controller.endRun(harness.run.id);
  } finally {
    await harness.cleanup();
  }
});

test("running handoff does not commit a pending load", async () => {
  const harness = await createAgentHarness({
    responses: [
      toolResponse([
        {
          id: "call_1",
          name: TOOL_PACKAGE_TOOL_NAMES.load,
          arguments: { packageId: "alpha" },
        },
        { id: "call_2", name: "wait__tool" },
      ]),
    ],
    tools: [
      testTool({ name: "resident__tool" }),
      testTool({ name: "alpha__tool" }),
      testTool({
        name: "wait__tool",
        executionMode: "long_running",
        externalExecutionOwner: "p6",
        handler: async () => ({
          status: "running",
          content: "accepted",
          externalExecutionId: "exec_1",
        }),
      }),
    ],
    accessPolicy: {
      async check() {
        return { allowed: true as const };
      },
    },
  });
  try {
    const managementNames: string[] = Object.values(TOOL_PACKAGE_TOOL_NAMES);
    const catalog = createToolPackageCatalog([
      packageInput("alpha", ["alpha__tool"]),
    ]);
    const controller = createToolDisclosureController({
      registry: harness.registry,
      catalog,
      residentToolNames: [
        ...managementNames,
        "resident__tool",
        "wait__tool",
      ],
    });
    for (const tool of createToolPackageTools({ controller })) {
      harness.registry.register(tool);
    }
    controller.beginRun({
      sessionId: harness.session.id,
      runId: harness.run.id,
    });
    const registry: ToolRegistry = {
      ...harness.registry,
      snapshot: () =>
        controller.currentSnapshot() ?? harness.registry.snapshot(),
    };
    const loop = createAgentLoop({
      sessions: harness.manager,
      tools: registry,
      dispatcher: harness.dispatcher,
      provider: harness.provider,
      requestBuilder: requestBuilderForTest(),
      onToolBatchCommitted: (input) => {
        controller.commitBatch({
          sessionId: input.sessionId,
          runId: input.runId,
          calls: input.calls,
          results: input.results,
        });
      },
    });

    const result = await loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.endReason, "external_handoff");
    assert.deepEqual(controller.activePackageIds(harness.run.id), []);
    controller.endRun(harness.run.id);
  } finally {
    await harness.cleanup();
  }
});

test("a committed load reports already_active", () => {
  const { controller } = setup();
  const call: ToolCall = {
    id: "call_1",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  controller.prepareLoad(context(), "alpha");
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [call],
    results: [toolResult(call)],
  });

  const repeated = controller.prepareLoad(
    context({ toolCallId: "call_2" }),
    "alpha"
  );
  assert.equal(repeated.status, "already_active");
  assert.deepEqual(repeated.addedToolNames, []);
});

test("preload rethrows non-budget configuration failures", () => {
  const catalog = createToolPackageCatalog([
    packageInput("alpha", ["alpha__tool"]),
  ]);
  const registry = {
    get: () => testTool({ name: "alpha__tool" }),
    snapshot: () => {
      throw new ToolPackageError("invalid_configuration", "registry failed");
    },
  };
  const controller = createToolDisclosureController({
    registry: registry as never,
    catalog,
    preloadedPackageIds: ["alpha"],
  });
  assert.throws(
    () => controller.beginRun({ sessionId: SESSION, runId: RUN }),
    (error: unknown) =>
      isToolPackageError(error) && error.code === "invalid_configuration"
  );
});

test("load rethrows unexpected exposure failures", () => {
  const base = createToolRegistry();
  base.register(testTool({ name: "resident__tool" }));
  base.register(testTool({ name: "alpha__tool" }));
  let snapshots = 0;
  const registry = {
    ...base,
    get: (name: string) => base.get(name),
    snapshot: () => {
      snapshots += 1;
      if (snapshots >= 2) {
        throw new Error("snapshot boom");
      }
      return base.snapshot();
    },
  };
  const catalog = createToolPackageCatalog([
    packageInput("alpha", ["alpha__tool"]),
  ]);
  const controller = createToolDisclosureController({
    registry: registry as never,
    catalog,
    residentToolNames: ["resident__tool"],
  });
  controller.beginRun({ sessionId: SESSION, runId: RUN });

  assert.throws(
    () => controller.prepareLoad(context(), "alpha"),
    /snapshot boom/
  );
  assert.deepEqual(controller.activePackageIds(RUN), []);
});

test("load budget failures expose actionable occupancy", async () => {
  const { registry, controller } = setup({ maxVisibleTools: 1 });
  const tools = createToolPackageTools({ controller });
  for (const tool of tools) {
    registry.register(tool);
  }
  const load = tools.find(
    (tool) => tool.name === TOOL_PACKAGE_TOOL_NAMES.load
  )!;
  const rejected = await load.handler(
    { packageId: "alpha" },
    context()
  );
  assert.equal(rejected.status, "failed");
  const body = JSON.parse(rejected.content);
  assert.equal(body.reasonCode, "budget_exceeded");
  assert.equal(body.details.currentVisibleTools, 1);
  assert.equal(body.details.requiredIncrement, 2);
  assert.deepEqual(body.details.unloadablePackageIds, []);
  const metadataDetails = rejected.metadata?.details as
    | Record<string, unknown>
    | undefined;
  assert.deepEqual(metadataDetails?.unloadablePackageIds, []);
});

test("active package budget reports the required increment", () => {
  const { controller } = setup({ limits: { maxActivePackages: 1 } });
  const call: ToolCall = {
    id: "call_alpha",
    name: TOOL_PACKAGE_TOOL_NAMES.load,
    arguments: { packageId: "alpha" },
  };
  controller.prepareLoad(context({ toolCallId: "call_alpha" }), "alpha");
  controller.commitBatch({
    sessionId: SESSION,
    runId: RUN,
    calls: [call],
    results: [toolResult(call)],
  });

  assert.throws(
    () => controller.prepareLoad(context({ toolCallId: "call_beta" }), "beta"),
    (error: unknown) => {
      assert.ok(
        error instanceof ToolPackageError &&
          error.code === "budget_exceeded"
      );
      assert.equal(error.details?.requiredIncrement, 1);
      assert.deepEqual(error.details?.unloadablePackageIds, ["alpha"]);
      return true;
    }
  );
});

test("budget failures report increments for every disclosure dimension", () => {
  const cases: Array<{
    name: string;
    limits: Partial<ToolDisclosureLimits>;
  }> = [
    { name: "schema tokens", limits: { maxSchemaTokens: 200 } },
    { name: "guidance tokens", limits: { maxGuidanceTokens: 1 } },
    { name: "guidance characters", limits: { maxQuickGuideChars: 1 } },
  ];
  for (const { name, limits } of cases) {
    const { controller } = setup({ limits });
    assert.throws(
      () => controller.prepareLoad(context(), "alpha"),
      (error: unknown) => {
        assert.ok(
          error instanceof ToolPackageError, name
        );
        assert.equal(error.code, "budget_exceeded", name);
        assert.ok(
          typeof error.details?.requiredIncrement === "number" &&
            error.details.requiredIncrement > 0,
          name
        );
        assert.deepEqual(error.details?.unloadablePackageIds, [], name);
        return true;
      },
      name
    );
  }
});

test("load admission uses the current Run profile limits", () => {
  const cases: Array<{
    name: string;
    runLimits: ToolDisclosureRunLimits;
    expected: "budget_exceeded" | "accepted";
  }> = [
    {
      name: "tight visible limit",
      runLimits: { maxVisibleTools: 2 },
      expected: "budget_exceeded",
    },
    {
      name: "sufficient visible limit",
      runLimits: { maxVisibleTools: 3 },
      expected: "accepted",
    },
    {
      name: "tight fixed-token limit",
      runLimits: {
        fixedTokens: {
          maxInputTokens: 200,
          systemPrompt: "SYSTEM",
          baseRuntimeInstructions: "",
        },
      },
      expected: "budget_exceeded",
    },
  ];

  for (const { name, runLimits, expected } of cases) {
    const { controller } = setup({ runLimits });
    if (expected === "accepted") {
      const decision = controller.prepareLoad(context(), "alpha");
      assert.equal(
        decision.status,
        "accepted_pending_commit",
        name
      );
    } else {
      assert.throws(
        () => controller.prepareLoad(context(), "alpha"),
        (error: unknown) => {
          assert.ok(error instanceof ToolPackageError, name);
          assert.equal(error.code, "budget_exceeded", name);
          assert.equal(typeof error.details?.requiredIncrement, "number", name);
          return true;
        },
        name
      );
      assert.deepEqual(
        names(controller),
        ["resident__tool"],
        `${name}: old view remains usable`
      );
    }
  }
});

test("Run limits are validated at beginRun", () => {
  const registry = createToolRegistry();
  const catalog = createToolPackageCatalog([]);
  const controller = createToolDisclosureController({ registry, catalog });
  const cases: unknown[] = [
    "limits",
    { maxVisibleTools: 0 },
    { fixedTokens: "tokens" },
    {
      fixedTokens: {
        maxInputTokens: 0,
        systemPrompt: "SYSTEM",
        baseRuntimeInstructions: "",
      },
    },
    { maxVisibleTools: 1.5 },
  ];
  for (const limits of cases) {
    assert.throws(
      () =>
        controller.beginRun({
          sessionId: SESSION,
          runId: RUN,
          limits: limits as never,
        }),
      (error: unknown) =>
        isToolPackageError(error) &&
        error.code === "invalid_configuration"
    );
  }
});

test("fixed-token admission reserves runtime and tail guidance separately", () => {
  const registry = createToolRegistry();
  for (const name of ["resident__tool", "alpha__tool", "shared__tool"]) {
    registry.register(testTool({ name }));
  }
  const catalog = createToolPackageCatalog([
    packageInput("alpha", ["alpha__tool", "shared__tool"], "GG"),
  ]);
  const estimator = createTokenEstimator();
  const systemPrompt = "SYSTEM";
  const baseRuntimeInstructions = "R";
  const guidance = "[alpha@1.0.0] GG";
  const systemTokens = estimator.estimateMessage({
    id: "probe_system",
    role: "system",
    content: systemPrompt,
    createdAt: 0,
  });
  const runtimeTokens = estimator.estimateMessage({
    id: "probe_base",
    role: "system",
    content: baseRuntimeInstructions,
    createdAt: 0,
  });
  const guidanceTokens = estimator.estimateMessage({
    id: "probe_guidance",
    role: "user",
    content: guidance,
    createdAt: 0,
  });
  const schemaTokens = 3 * 112;
  const fixedTokens =
    systemTokens + runtimeTokens + guidanceTokens + schemaTokens;
  const mergedTokens = estimator.estimateMessage({
    id: "probe_merged",
    role: "system",
    content: `${baseRuntimeInstructions}\n\n${guidance}`,
    createdAt: 0,
  });
  assert.notEqual(
    mergedTokens,
    runtimeTokens + guidanceTokens,
    "fixture distinguishes merged from split estimation"
  );

  const build = (maxInputTokens: number) => {
    const controller = createToolDisclosureController({
      registry,
      catalog,
      residentToolNames: ["resident__tool"],
    });
    controller.beginRun({
      sessionId: SESSION,
      runId: RUN,
      limits: {
        fixedTokens: {
          maxInputTokens,
          systemPrompt,
          baseRuntimeInstructions,
        },
      },
    });
    return controller;
  };

  const accepted = build(fixedTokens);
  const decision = accepted.prepareLoad(context(), "alpha");
  assert.equal(decision.status, "accepted_pending_commit");

  const rejected = build(fixedTokens - 1);
  assert.throws(
    () => rejected.prepareLoad(context(), "alpha"),
    (error: unknown) => {
      assert.ok(error instanceof ToolPackageError);
      assert.equal(error.code, "budget_exceeded");
      assert.equal(error.details?.fixedTokens, fixedTokens);
      assert.equal(error.details?.maxInputTokens, fixedTokens - 1);
      return true;
    }
  );
});

test("empty base runtime instructions contribute only tail guidance", () => {
  const registry = createToolRegistry();
  for (const name of ["resident__tool", "alpha__tool", "shared__tool"]) {
    registry.register(testTool({ name }));
  }
  const catalog = createToolPackageCatalog([
    packageInput("alpha", ["alpha__tool", "shared__tool"], "GGG"),
  ]);
  const estimator = createTokenEstimator();
  const systemPrompt = "SYSTEM";
  const baseRuntimeInstructions = "";
  const guidance = "[alpha@1.0.0] GGG";
  const systemTokens = estimator.estimateMessage({
    id: "probe_system",
    role: "system",
    content: systemPrompt,
    createdAt: 0,
  });
  const guidanceTokens = estimator.estimateMessage({
    id: "probe_guidance",
    role: "user",
    content: guidance,
    createdAt: 0,
  });
  // An empty base runtime instruction adds no segment, so only the tail
  // guidance message is reserved.
  const fixedTokens = systemTokens + guidanceTokens + 3 * 112;

  const build = (maxInputTokens: number) => {
    const controller = createToolDisclosureController({
      registry,
      catalog,
      residentToolNames: ["resident__tool"],
    });
    controller.beginRun({
      sessionId: SESSION,
      runId: RUN,
      limits: {
        fixedTokens: {
          maxInputTokens,
          systemPrompt,
          baseRuntimeInstructions,
        },
      },
    });
    return controller;
  };

  assert.equal(
    build(fixedTokens).prepareLoad(context(), "alpha").status,
    "accepted_pending_commit"
  );
  assert.throws(
    () => build(fixedTokens - 1).prepareLoad(context(), "alpha"),
    (error: unknown) =>
      error instanceof ToolPackageError &&
      error.code === "budget_exceeded"
  );
});

test("read tool metadata cannot masquerade as reserved message metadata", async () => {
  const { controller } = setup();
  const read = createToolPackageTools({ controller }).find(
    (tool) => tool.name === TOOL_PACKAGE_TOOL_NAMES.read
  );
  assert.ok(read);
  const result = await read.handler(
    { packageId: "docs" },
    context({ toolCallId: "call_read" })
  );
  assert.equal(result.status, "completed");
  assert.equal(result.metadata?.kind, undefined);
  assert.equal(result.metadata?.readKind, "index");

  // The Core AgentLoop merges handler metadata into the persisted tool
  // message. A `kind` entry would collide with reserved message kinds, so
  // the read shape must round-trip through message validation.
  const message = {
    id: "msg_read_result",
    role: "tool" as const,
    content: result.content,
    toolCallId: "call_read",
    createdAt: 1,
    metadata: {
      ...(result.metadata ?? {}),
      sessionId: SESSION,
      turnId: "turn_disclosure",
      runId: RUN,
    },
  };
  assert.doesNotThrow(() =>
    validateMessageBatch([message], {
      sessionId: SESSION as never,
      seenMessageIds: new Set(),
      pendingToolCalls: new Set(["call_read"] as never),
      knownToolCallIds: new Set(["call_read"] as never),
    })
  );
});
