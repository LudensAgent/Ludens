import assert from "node:assert/strict";
import test from "node:test";

import { createAgentLoop } from "@ludens/core/agent/agent-loop.ts";
import type { ModelRequest } from "@ludens/core/protocol/model.ts";
import type {
  ToolExposureSnapshot,
  ToolRegistry,
} from "@ludens/core/tools/registry.ts";
import { createToolRegistry } from "@ludens/core/tools/registry.ts";
import {
  TOOL_PACKAGE_TOOL_NAMES,
  ToolPackageError,
  createToolExposureSnapshot,
  createToolPackageCatalog,
  isToolPackageError,
} from "@ludens/core/tool-packages/index.ts";
import {
  createAgentHarness,
  metadataOf,
  runInputOf,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import { testTool } from "../tools/helpers.ts";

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
      documents: [],
    },
    documents: [],
  };
}

function registryWith(names: string[]): ToolRegistry {
  const registry = createToolRegistry();
  for (const name of names) {
    registry.register(testTool({ name }));
  }
  return registry;
}

test("exposure appends package tools in load order after residents", () => {
  const registry = registryWith([
    "resident__tool",
    "alpha__tool",
    "beta__tool",
    "shared__tool",
  ]);
  const catalog = createToolPackageCatalog([
    packageInput("beta", ["beta__tool", "shared__tool"]),
    packageInput("alpha", ["alpha__tool", "shared__tool"]),
  ]);

  const result = createToolExposureSnapshot({
    registry,
    catalog,
    residentToolNames: ["resident__tool"],
    activePackageIds: ["beta", "alpha"],
    revision: 2,
  });

  assert.deepEqual(
    result.snapshot.definitions().map((tool) => tool.name),
    ["resident__tool", "beta__tool", "shared__tool", "alpha__tool"]
  );
  assert.deepEqual(
    result.snapshot.exposure.packages.map((pkg) => pkg.id),
    ["beta", "alpha"]
  );
  assert.equal(result.snapshot.exposure.revision, 2);
  assert.match(result.guidance ?? "", /\[alpha@1\.0\.0\] Guide for alpha\./);
  assert.match(result.guidance ?? "", /\[beta@1\.0\.0\] Guide for beta\./);
  assert.ok(
    (result.guidance ?? "").indexOf("[beta@") <
      (result.guidance ?? "").indexOf("[alpha@")
  );
  assert.deepEqual(
    result.snapshot.definitions({ order: "name" }).map((tool) => tool.name),
    ["alpha__tool", "beta__tool", "resident__tool", "shared__tool"]
  );
  assert.deepEqual(
    result.snapshot.definitions({}).map((tool) => tool.name),
    ["resident__tool", "beta__tool", "shared__tool", "alpha__tool"]
  );
});

test("exposure enforces visible tool and guidance budgets", () => {
  const registry = registryWith([
    "resident__tool",
    "alpha__tool",
    "beta__tool",
  ]);
  const catalog = createToolPackageCatalog([
    packageInput("alpha", ["alpha__tool"]),
    packageInput("beta", ["beta__tool"]),
  ]);

  const cases: Array<{
    name: string;
    limits: {
      maxVisibleTools?: number;
      maxActivePackages?: number;
      maxSchemaTokens?: number;
      maxGuidanceTokens?: number;
      maxQuickGuideChars?: number;
    };
  }> = [
    { name: "visible tools", limits: { maxVisibleTools: 1 } },
    { name: "active packages", limits: { maxActivePackages: 1 } },
    { name: "schema tokens", limits: { maxSchemaTokens: 1 } },
    { name: "guidance tokens", limits: { maxGuidanceTokens: 1 } },
    { name: "guidance characters", limits: { maxQuickGuideChars: 10 } },
  ];
  for (const { name, limits } of cases) {
    assert.throws(
      () =>
        createToolExposureSnapshot({
          registry,
          catalog,
          residentToolNames: ["resident__tool"],
          activePackageIds: ["alpha", "beta"],
          revision: 0,
          limits,
        }),
      (error: unknown) => {
        assert.ok(isToolPackageError(error), name);
        assert.equal(error.code, "budget_exceeded", name);
        return true;
      },
      name
    );
  }
});

test("exposure reports unavailable tools and packages as diagnostics", () => {
  const registry = registryWith(["resident__tool"]);
  registry.register(
    testTool({ name: "disabled__tool", availability: "unavailable" })
  );
  const catalog = createToolPackageCatalog([
    packageInput("alpha", ["gone__tool"]),
  ]);

  const result = createToolExposureSnapshot({
    registry,
    catalog,
    residentToolNames: [
      "resident__tool",
      "ghost__tool",
      "disabled__tool",
    ],
    activePackageIds: ["alpha", "missing-package"],
    revision: 0,
  });

  assert.deepEqual(
    result.snapshot.definitions().map((tool) => tool.name),
    ["resident__tool"]
  );
  assert.deepEqual(result.snapshot.exposure.packages, []);
  assert.doesNotMatch(result.guidance ?? "", /Guide for alpha/);
  assert.ok(
    result.diagnostics.some((line) => line.includes("ghost__tool")),
    "missing resident tool"
  );
  assert.ok(
    result.diagnostics.some((line) => line.includes("missing-package")),
    "missing package"
  );
  assert.ok(
    result.diagnostics.some((line) => line.includes("gone__tool")),
    "missing package tool"
  );
  assert.ok(
    result.diagnostics.some((line) => line.includes("disabled__tool")),
    "unavailable resident tool"
  );
});

test("exposure navigation mentions only management tools that are visible", () => {
  const names = [
    TOOL_PACKAGE_TOOL_NAMES.discover,
    TOOL_PACKAGE_TOOL_NAMES.read,
  ];
  const registry = registryWith(names);
  const partial = createToolExposureSnapshot({
    registry,
    catalog: createToolPackageCatalog([]),
    residentToolNames: names,
    activePackageIds: [],
    revision: 0,
  });
  assert.match(partial.guidance ?? "", /^System tool packages:/);
  assert.match(partial.guidance ?? "", /discover searches/);
  assert.match(partial.guidance ?? "", /read reads/);
  assert.doesNotMatch(partial.guidance ?? "", /load enables/);

  const allNames = Object.values(TOOL_PACKAGE_TOOL_NAMES);
  const full = createToolExposureSnapshot({
    registry: registryWith(allNames),
    catalog: createToolPackageCatalog([]),
    residentToolNames: allNames,
    activePackageIds: [],
    revision: 0,
  });
  assert.match(full.guidance ?? "", /load enables/);
  assert.match(full.guidance ?? "", /unload removes/);

  const withUnloaded = createToolExposureSnapshot({
    registry: registryWith([...allNames, "active__tool", "extra__tool"]),
    catalog: createToolPackageCatalog([
      packageInput("active-pkg", ["active__tool"]),
      packageInput("spatial-blueprint", ["extra__tool"]),
    ]),
    residentToolNames: allNames,
    activePackageIds: ["active-pkg"],
    revision: 0,
  });
  assert.match(
    withUnloaded.guidance ?? "",
    /Unloaded packages: spatial-blueprint \(spatial-blueprint tools\)\./
  );
  assert.doesNotMatch(
    withUnloaded.guidance ?? "",
    /Unloaded packages:.*active-pkg/
  );

  const hiddenDiscover = createToolExposureSnapshot({
    registry: registryWith([TOOL_PACKAGE_TOOL_NAMES.read, "extra__tool"]),
    catalog: createToolPackageCatalog([
      packageInput("spatial-blueprint", ["extra__tool"]),
    ]),
    residentToolNames: [TOOL_PACKAGE_TOOL_NAMES.read],
    activePackageIds: [],
    revision: 0,
  });
  assert.doesNotMatch(hiddenDiscover.guidance ?? "", /Unloaded packages:/);

  const none = createToolExposureSnapshot({
    registry: registryWith(["resident__tool"]),
    catalog: createToolPackageCatalog([]),
    residentToolNames: ["resident__tool"],
    activePackageIds: [],
    revision: 0,
  });
  assert.equal(none.guidance, undefined);
});

test("exposure is stable for identical input", () => {
  const registry = registryWith(["resident__tool", "alpha__tool"]);
  const catalog = createToolPackageCatalog([
    packageInput("alpha", ["alpha__tool"]),
  ]);
  const input = {
    registry,
    catalog,
    residentToolNames: ["resident__tool"],
    activePackageIds: ["alpha"],
    revision: 1,
  } as const;

  const first = createToolExposureSnapshot(input);
  const second = createToolExposureSnapshot(input);

  assert.deepEqual(
    first.snapshot.definitions(),
    second.snapshot.definitions()
  );
  assert.equal(first.guidance, second.guidance);
  assert.deepEqual(
    first.snapshot.exposure.packages,
    second.snapshot.exposure.packages
  );
});

test("agent loop uses one exposure view for request and dispatch", async () => {
  let hiddenCalls = 0;
  const harness = await createAgentHarness({
    responses: [
      toolResponse([{ id: "call_1", name: "hidden__tool" }]),
      textResponse("done"),
    ],
    tools: [
      testTool({
        name: "visible__tool",
        handler: async () => ({ status: "completed", content: "visible" }),
      }),
      testTool({
        name: "hidden__tool",
        handler: async () => {
          hiddenCalls += 1;
          return { status: "completed", content: "hidden" };
        },
      }),
    ],
  });
  try {
    const exposure = createToolExposureSnapshot({
      registry: harness.registry,
      catalog: createToolPackageCatalog([]),
      residentToolNames: ["visible__tool"],
      activePackageIds: [],
      revision: 0,
    });
    const tools: ToolRegistry = {
      ...harness.registry,
      snapshot: () => exposure.snapshot,
    };
    const loop = createAgentLoop({
      sessions: harness.manager,
      tools,
      dispatcher: harness.dispatcher,
      provider: harness.provider,
      requestBuilder: {
        async build(input): Promise<ModelRequest> {
          return {
            requestId: "mcall_t",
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
            maxOutputTokens: 32,
            metadata: {
              sessionId: input.sessionId,
              turnId: input.turnId,
              runId: input.runId,
              modelCallId: "mcall_t",
            },
          };
        },
      },
    });

    const result = await loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.endReason, "final_response");
    assert.deepEqual(
      harness.provider.requests[0]?.tools.map((tool) => tool.name),
      ["visible__tool"]
    );
    assert.equal(hiddenCalls, 0);
    const transcript = await harness.manager.getTranscript(
      harness.session.id
    );
    const toolMessage = transcript.find(
      (message) => message.role === "tool"
    );
    assert.equal(metadataOf(toolMessage!).errorCode, "unknown_tool");
  } finally {
    await harness.cleanup();
  }
});

test("visible tools still pass the access policy gate", async () => {
  let calls = 0;
  const harness = await createAgentHarness({
    responses: [
      toolResponse([{ id: "call_1", name: "secure__tool" }]),
      textResponse("done"),
    ],
    tools: [
      testTool({
        name: "secure__tool",
        sideEffect: "session",
        handler: async () => {
          calls += 1;
          return { status: "completed", content: "ran" };
        },
      }),
    ],
  });
  try {
    const exposure = createToolExposureSnapshot({
      registry: harness.registry,
      catalog: createToolPackageCatalog([]),
      residentToolNames: ["secure__tool"],
      activePackageIds: [],
      revision: 0,
    });
    const tools: ToolRegistry = {
      ...harness.registry,
      snapshot: () => exposure.snapshot,
    };
    const loop = createAgentLoop({
      sessions: harness.manager,
      tools,
      dispatcher: harness.dispatcher,
      provider: harness.provider,
      requestBuilder: {
        async build(input): Promise<ModelRequest> {
          return {
            requestId: "mcall_t",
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
            maxOutputTokens: 32,
            metadata: {
              sessionId: input.sessionId,
              turnId: input.turnId,
              runId: input.runId,
              modelCallId: "mcall_t",
            },
          };
        },
      },
    });

    await loop.run(runInputOf(harness), new AbortController().signal);

    assert.equal(calls, 0);
    const transcript = await harness.manager.getTranscript(
      harness.session.id
    );
    const toolMessage = transcript.find(
      (message) => message.role === "tool"
    );
    assert.equal(metadataOf(toolMessage!).errorCode, "permission_denied");
  } finally {
    await harness.cleanup();
  }
});

test("exposure rejects malformed input at the boundary", () => {
  const registry = registryWith(["alpha__tool"]);
  const catalog = createToolPackageCatalog([]);
  const valid = {
    registry,
    catalog,
    residentToolNames: [],
    activePackageIds: [],
    revision: 0,
  };
  const cases: Array<{ name: string; input: unknown }> = [
    { name: "non-object input", input: null },
    { name: "invalid registry", input: { ...valid, registry: {} } },
    { name: "invalid catalog", input: { ...valid, catalog: {} } },
    {
      name: "invalid residents",
      input: { ...valid, residentToolNames: "alpha__tool" },
    },
    {
      name: "invalid active packages",
      input: { ...valid, activePackageIds: "alpha" },
    },
    { name: "negative revision", input: { ...valid, revision: -1 } },
    { name: "non-object limits", input: { ...valid, limits: [] } },
    { name: "zero limit", input: { ...valid, limits: { maxVisibleTools: 0 } } },
    { name: "invalid diagnostics", input: { ...valid, diagnostics: "trace" } },
    { name: "invalid run limits", input: { ...valid, runLimits: "limits" } },
    {
      name: "invalid run visible limit",
      input: { ...valid, runLimits: { maxVisibleTools: 0 } },
    },
    {
      name: "invalid run fixed budget",
      input: {
        ...valid,
        runLimits: { fixedTokens: "tokens" },
      },
    },
    {
      name: "invalid run fixed limit",
      input: {
        ...valid,
        runLimits: {
          fixedTokens: {
            maxInputTokens: -1,
            systemPrompt: "S",
            baseRuntimeInstructions: "",
          },
        },
      },
    },
  ];

  for (const { name, input } of cases) {
    assert.throws(
      () => createToolExposureSnapshot(input as never),
      (error: unknown) => {
        assert.ok(error instanceof ToolPackageError, name);
        assert.equal(error.code, "invalid_configuration", name);
        return true;
      },
      name
    );
  }
});

test("large registries stay bounded until a package is active", () => {
  const names = Array.from(
    { length: 100 },
    (_, index) => `tool${String(index).padStart(3, "0")}__tool`
  );
  const registry = registryWith(names);
  const catalog = createToolPackageCatalog(
    names.map((name, index) =>
      packageInput(`pkg${String(index).padStart(3, "0")}`, [name])
    )
  );

  const result = createToolExposureSnapshot({
    registry,
    catalog,
    residentToolNames: ["tool000__tool"],
    activePackageIds: [],
    revision: 0,
  });

  assert.deepEqual(
    result.snapshot.definitions().map((tool) => tool.name),
    ["tool000__tool"]
  );
  assert.deepEqual(result.snapshot.exposure.packages, []);
  assert.equal(result.guidance, undefined);
});

test("exposure snapshots preserve metadata when re-snapshotted", () => {
  const registry = registryWith(["resident__tool", "alpha__tool"]);
  const catalog = createToolPackageCatalog([
    packageInput("alpha", ["alpha__tool"]),
  ]);
  const result = createToolExposureSnapshot({
    registry,
    catalog,
    residentToolNames: ["resident__tool"],
    activePackageIds: ["alpha"],
    revision: 3,
  });

  const copy = result.snapshot.snapshot() as ToolExposureSnapshot;
  assert.deepEqual(
    copy.definitions().map((tool) => tool.name),
    ["resident__tool", "alpha__tool"]
  );
  assert.equal(copy.exposure.revision, 3);
  assert.deepEqual(copy.exposure.packages, result.snapshot.exposure.packages);
});

test("exposure diagnostics are bounded", () => {
  const registry = registryWith(["resident__tool"]);
  const ghosts = Array.from(
    { length: 40 },
    (_, index) => `ghost${index}__tool`
  );
  const result = createToolExposureSnapshot({
    registry,
    catalog: createToolPackageCatalog([]),
    residentToolNames: ghosts,
    activePackageIds: [],
    revision: 0,
  });

  assert.equal(result.diagnostics.length, 32);
  assert.equal(
    result.diagnostics[result.diagnostics.length - 1],
    "additional diagnostics omitted"
  );
});

test("exposure reports registered tools with no disclosure owner", () => {
  const registry = registryWith([
    "resident__tool",
    "packaged__tool",
    "unassigned__tool",
  ]);
  const catalog = createToolPackageCatalog([
    packageInput("alpha", ["packaged__tool"]),
  ]);

  const result = createToolExposureSnapshot({
    registry,
    catalog,
    residentToolNames: ["resident__tool"],
    activePackageIds: [],
    revision: 0,
  });

  assert.ok(
    result.diagnostics.some((line) => line.includes("unassigned__tool"))
  );
  assert.equal(
    result.diagnostics.some((line) => line.includes("resident__tool")),
    false
  );
  assert.equal(
    result.diagnostics.some((line) => line.includes("packaged__tool")),
    false
  );
});
