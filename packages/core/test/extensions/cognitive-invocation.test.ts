import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  DEFAULT_COGNITIVE_BUDGET,
  createCognitiveRegistry,
  type CognitiveModule,
  type CognitiveModuleDescriptor,
  type CognitiveRegistry,
} from "@ludensagent/cognitive-resources/cognition";
import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import {
  createCognitiveInvocationPort,
} from "@ludensagent/core/extensions/cognitive-invocation.ts";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts";

const SCOPE: ResourceScope = { type: "global" };
const BUDGET = { ...DEFAULT_COGNITIVE_BUDGET, maxAnalysisMs: 1_000 };

function descriptor(id = "module-1", version = "1.0.0"): CognitiveModuleDescriptor {
  return { id, version, purposes: ["project"] };
}

function module(options: {
  id?: string;
  version?: string;
  evaluate?: CognitiveModule["evaluate"];
  reflect?: CognitiveModule["reflect"];
  event?: CognitiveModule["handleEvent"];
  contribution?: CognitiveModule["contributeContext"];
} = {}): CognitiveModule {
  const value: CognitiveModule = {
    descriptor: descriptor(options.id, options.version),
    async initialize() {},
    async contributeContext(request) {
      if (options.contribution !== undefined) {
        return options.contribution(request);
      }
      return {
        summary: "summary",
        findings: [],
        references: [],
        followUp: [],
      };
    },
    async evaluate(request) {
      if (options.evaluate !== undefined) {
        return options.evaluate(request);
      }
      return {
        status: "complete",
        summary: "evaluated",
        findings: [],
        references: [],
        confidence: { kind: "unknown" },
      };
    },
    async reflect(request) {
      if (options.reflect !== undefined) {
        return options.reflect(request);
      }
      return {
        summary: "reflected",
        findings: [],
        references: [],
        followUp: [],
      };
    },
    async dispose() {},
  };
  if (options.event !== undefined) {
    value.handleEvent = options.event;
  }
  return value;
}

async function registryWith(
  modules: readonly CognitiveModule[],
): Promise<CognitiveRegistry> {
  const registry = createCognitiveRegistry({ scope: SCOPE, budget: BUDGET });
  for (const entry of modules) {
    registry.register(entry);
    await registry.initialize(entry.descriptor.id);
    registry.activate(entry.descriptor.id);
  }
  return registry;
}

function port(registry: CognitiveRegistry) {
  return createCognitiveInvocationPort({ registry, scope: SCOPE });
}

test("invocation returns structured evaluation results", async () => {
  const registry = await registryWith([module()]);
  const result = await port(registry).invoke({
    operation: "evaluate",
    subject: { kind: "project", projectId: "project-1" },
    modules: [{ id: "module-1", version: "1.0.0" }],
  });
  assert.equal(result.operation, "evaluate");
  assert.equal(result.status, "complete");
  assert.equal(result.result.modules.length, 1);
  assert.equal(result.result.modules[0]?.moduleId, "module-1");

  const allActive = await port(registry).invoke({
    operation: "evaluate",
    subject: { kind: "project", projectId: "project-1" },
  });
  assert.equal(allActive.operation, "evaluate");
});

test("invocation returns context summaries and unsupported evaluations", async () => {
  const contextModule = module();
  const unsupportedModule = module({
    id: "module-2",
    evaluate: async () => ({
      status: "unsupported",
      summary: "not applicable",
      findings: [],
      references: [],
      confidence: { kind: "unknown" },
    }),
  });
  const registry = await registryWith([contextModule, unsupportedModule]);
  const invocation = port(registry);
  const context = await invocation.invoke({
    operation: "context",
    topic: "current project",
    modules: [{ id: "module-1" }],
  });
  assert.equal(context.operation, "context");
  assert.equal(context.status, "complete");
  assert.equal(context.result.summary, "summary");

  const evaluation = await invocation.invoke({
    operation: "evaluate",
    subject: { kind: "project", projectId: "project-1" },
    modules: [{ id: "module-2" }],
  });
  assert.equal(evaluation.operation, "evaluate");
  assert.equal(evaluation.status, "unsupported");
});

test("evaluation statuses map without inventing success", async () => {
  const cases = [
    { status: "partial", expected: "partial" },
    { status: "unsupported", expected: "unsupported" },
    { status: "unavailable", expected: "unavailable" },
    { status: "unknown", expected: "partial" },
    { status: "stale", expected: "partial" },
    { status: "blocked", expected: "partial" },
    { status: "failed", expected: "partial" },
    { status: "budget-truncated", expected: "partial" },
  ] as const;
  for (const entry of cases) {
    const candidate = module({
      evaluate: async () => ({
        status: entry.status,
        summary: entry.status,
        findings: [],
        references: [],
        confidence: { kind: "unknown" },
      }),
    });
    const registry = await registryWith([candidate]);
    const result = await port(registry).invoke({
      operation: "evaluate",
      subject: { kind: "project", projectId: "project-1" },
      modules: [{ id: "module-1" }],
    });
    assert.equal(result.status, entry.expected, entry.status);
  }
});

test("context diagnostics and actor context are preserved", async () => {
  let receivedActor: string | undefined;
  const partial = module({
    contribution: async (request) => {
      receivedActor = request.context.actorId;
      return {
      summary: "partial",
      findings: [],
      references: [],
      followUp: [],
      diagnostics: {
        completeness: "partial",
        failedProviderIds: ["remote"],
        notQueriedProviderIds: [],
        truncated: false,
        issues: [],
      },
      };
    },
  });
  const registry = await registryWith([partial]);
  const invocation = createCognitiveInvocationPort({
    registry,
    scope: SCOPE,
    actorId: "agent-1",
  });
  const result = await invocation.invoke({
    operation: "context",
    topic: "status",
    projectId: "project-1",
    planId: "plan-1",
    modules: [{ id: "module-1" }],
    budget: BUDGET,
  });
  assert.equal(result.status, "partial");
  assert.deepEqual(result.result.diagnostics.failedProviderIds, ["remote"]);
  assert.equal(receivedActor, "agent-1");
  assert.deepEqual(invocation.scope, SCOPE);
});

test("invocation rejects unregistered modules and version mismatches", async () => {
  const registry = await registryWith([module()]);
  await assert.rejects(
    port(registry).invoke({
      operation: "evaluate",
      subject: { kind: "project", projectId: "project-1" },
      modules: [{ id: "missing" }],
    }),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "resource_not_found");
      return true;
    },
  );
  await assert.rejects(
    port(registry).invoke({
      operation: "evaluate",
      subject: { kind: "project", projectId: "project-1" },
      modules: [{ id: "module-1", version: "2.0.0" }],
    }),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "unsupported_operation");
      return true;
    },
  );
  await assert.rejects(
    port(registry).invoke({
      operation: "evaluate",
      subject: { kind: "project", projectId: "project-1" },
      modules: [{ id: "" }],
    }),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "invalid_input");
      return true;
    },
  );
  await assert.rejects(
    port(registry).invoke({
      operation: "evaluate",
      subject: { kind: "project", projectId: "project-1" },
      modules: [{ id: "module-1" }, { id: "module-1" }],
    }),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "invalid_input");
      return true;
    },
  );
  await assert.rejects(
    port(registry).invoke({
      operation: "unknown",
    } as never),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "invalid_input");
      return true;
    },
  );
});

test("invocation does not run registered-but-inactive modules", async () => {
  const registry = createCognitiveRegistry({ scope: SCOPE, budget: BUDGET });
  const inactive = module();
  registry.register(inactive);
  await registry.initialize("module-1");
  const result = await port(registry).invoke({
    operation: "evaluate",
    subject: { kind: "project", projectId: "project-1" },
    modules: [{ id: "module-1" }],
  });
  assert.notEqual(result.status, "complete");
  assert.equal(
    result.result.diagnostics.issues.some(
      (issue) => issue.code === "module_not_activated",
    ),
    true,
  );
});

test("invocation maps module failures and malformed results to partial", async () => {
  const malformed = module({
    evaluate: async () => ({} as never),
  });
  const failing = module({
    id: "module-2",
    evaluate: async () => {
      throw new Error("boom");
    },
  });
  const healthy = module({
    id: "module-3",
    evaluate: async () => ({
      status: "unsupported",
      summary: "not applicable",
      findings: [],
      references: [],
      confidence: { kind: "unknown" },
    }),
  });
  const registry = await registryWith([malformed, failing, healthy]);
  const result = await port(registry).invoke({
    operation: "evaluate",
    subject: { kind: "project", projectId: "project-1" },
    modules: [{ id: "module-1" }, { id: "module-2" }, { id: "module-3" }],
  });
  assert.notEqual(result.status, "complete");
  assert.equal(
    result.result.diagnostics.issues.some(
      (issue) => issue.code === "invalid_module_result",
    ),
    true,
  );
  assert.equal(
    result.result.diagnostics.issues.some(
      (issue) => issue.code === "module_error",
    ),
    true,
  );
  assert.equal(result.result.modules.length, 3);
});

test("invocation enforces a per-request deadline", async () => {
  const slow = module({
    evaluate: async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return {
        status: "complete",
        summary: "slow",
        findings: [],
        references: [],
        confidence: { kind: "unknown" },
      };
    },
  });
  const registry = await registryWith([slow]);
  const result = await port(registry).invoke({
    operation: "evaluate",
    subject: { kind: "project", projectId: "project-1" },
    modules: [{ id: "module-1" }],
    budget: { ...BUDGET, maxAnalysisMs: 1 },
  });
  assert.equal(result.status, "partial");
  assert.equal(result.result.diagnostics.truncated, true);
  assert.equal(
    result.result.diagnostics.issues.some(
      (issue) => issue.code === "budget_exhausted",
    ),
    true,
  );
});

test("invocation propagates cancellation at the module boundary", async () => {
  const cancellable = module({
    evaluate: async (request) =>
      new Promise<never>((_, reject) => {
        const signal = request.context.signal;
        if (signal === undefined) {
          reject(new Error("missing signal"));
          return;
        }
        signal.addEventListener("abort", () => {
          reject(new DomainProviderError("cancelled", "aborted"));
        });
      }),
  });
  const registry = await registryWith([cancellable]);
  const controller = new AbortController();
  const pending = port(registry).invoke({
    operation: "evaluate",
    subject: { kind: "project", projectId: "project-1" },
    modules: [{ id: "module-1" }],
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 1));
  controller.abort();
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof ExtensionError);
    assert.equal(error.code, "cancelled");
    return true;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
});

test("invocations are serialized per port", async () => {
  let active = 0;
  let maxActive = 0;
  const counted = module({
    id: "module-1",
    reflect: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return {
        summary: "counted",
        findings: [],
        references: [],
        followUp: [],
      };
    },
  });
  const registry = await registryWith([counted]);
  const invocation = port(registry);
  const request = {
    operation: "reflect" as const,
    topic: "count concurrency",
  };
  const [first, second] = await Promise.all([
    invocation.invoke(request),
    invocation.invoke(request),
  ]);
  assert.equal(first.status, "complete");
  assert.equal(second.status, "complete");
  assert.equal(maxActive, 1);
});

test("cognitive invocation exposes no action or tool surface", () => {
  const sources = [
    new URL(
      "../../../cognitive-resources/src/cognition/core/module.ts",
      import.meta.url,
    ),
    new URL("../../src/extensions/cognitive-invocation.ts", import.meta.url),
  ];
  for (const source of sources) {
    const text = readFileSync(source, "utf8");
    for (const forbidden of [
      "@ludensagent/execution",
      "execute(",
      "dispatch(",
      "toolRegistry",
    ]) {
      assert.equal(text.includes(forbidden), false, forbidden);
    }
  }
});

test("P3/P7 adapters never invoke the cognitive registry", () => {
  for (const path of [
    "../../src/extensions/cognitive-context-adapter.ts",
    "../../src/extensions/cognitive-resource-provider.ts",
  ]) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.equal(source.includes("CognitiveRegistry"), false, path);
    assert.equal(source.includes("createCognitiveInvocationPort"), false, path);
  }
});

test("registry domain failures map to Core errors", async () => {
  const failing = {
    status: () => ({ id: "module-1", version: "1.0.0", status: "activated" }),
    async reflect() {
      throw new DomainProviderError("permission_denied", "denied");
    },
  } as never as CognitiveRegistry;
  const invocation = createCognitiveInvocationPort({
    registry: failing,
    scope: SCOPE,
  });
  await assert.rejects(
    invocation.invoke({ operation: "reflect", topic: "denied" }),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "resource_access_denied");
      return true;
    },
  );
});

test("reflect status follows diagnostics and cancellation is checked before queueing", async () => {
  const partial = module({
    reflect: async () => ({
      summary: "partial reflection",
      findings: [],
      references: [],
      followUp: [],
      diagnostics: {
        completeness: "partial",
        failedProviderIds: [],
        notQueriedProviderIds: [],
        truncated: true,
        issues: [],
      },
    }),
  });
  const registry = await registryWith([partial]);
  const result = await port(registry).invoke({
    operation: "reflect",
    topic: "partial",
  });
  assert.equal(result.status, "partial");

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    port(registry).invoke({
      operation: "reflect",
      topic: "cancelled",
      signal: controller.signal,
    }),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "cancelled");
      return true;
    },
  );
});

test("reflection respects explicit module selection and unsupported modules", async () => {
  let firstCalls = 0;
  let secondCalls = 0;
  const first = module({
    id: "module-1",
    reflect: async () => {
      firstCalls += 1;
      return { summary: "first", findings: [], references: [], followUp: [] };
    },
  });
  const second = module({
    id: "module-2",
    reflect: async () => {
      secondCalls += 1;
      return { summary: "second", findings: [], references: [], followUp: [] };
    },
  });
  const registry = await registryWith([first, second]);
  await port(registry).invoke({
    operation: "reflect",
    topic: "selected",
    modules: [{ id: "module-2" }],
  });
  assert.equal(firstCalls, 0);
  assert.equal(secondCalls, 1);

  const noReflect = module({ id: "module-3" });
  delete (noReflect as { reflect?: unknown }).reflect;
  registry.register(noReflect);
  await registry.initialize("module-3");
  registry.activate("module-3");
  const unsupported = await port(registry).invoke({
    operation: "reflect",
    topic: "unsupported",
    modules: [{ id: "module-3" }],
  });
  assert.equal(unsupported.status, "partial");
  assert.equal(
    unsupported.result.diagnostics.issues.some(
      (issue) => issue.code === "unsupported_operation",
    ),
    true,
  );
});

test("queued cancellation and queue budget do not hide behind a predecessor", async () => {
  const slow = module({
    id: "module-1",
    reflect: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { summary: "slow", findings: [], references: [], followUp: [] };
    },
    evaluate: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {
        status: "complete",
        summary: "slow evaluate",
        findings: [],
        references: [],
        confidence: { kind: "unknown" },
      };
    },
  });
  const registry = await registryWith([slow]);
  const invocation = port(registry);
  const first = invocation.invoke({
    operation: "reflect",
    topic: "first",
  });
  const secondController = new AbortController();
  const queued = invocation.invoke({
    operation: "reflect",
    topic: "queued",
    signal: secondController.signal,
  });
  setTimeout(() => secondController.abort(), 2);
  await assert.rejects(queued, (error: unknown) => {
    assert.ok(error instanceof ExtensionError);
    assert.equal(error.code, "cancelled");
    return true;
  });
  const firstResult = await first;
  assert.equal(firstResult.status, "complete");

  const third = invocation.invoke({
    operation: "evaluate",
    subject: { kind: "project", projectId: "project-1" },
    modules: [{ id: "module-1" }],
    budget: { ...BUDGET, maxAnalysisMs: 5 },
  });
  const thirdResult = await third;
  assert.equal(thirdResult.status, "partial");

  const blocker = invocation.invoke({ operation: "reflect", topic: "blocker" });
  const timedOutEvent = invocation.invoke({
    operation: "event",
    event: { id: "event-timeout", type: "observation", occurredAt: 1 },
    budget: { ...BUDGET, maxAnalysisMs: 1 },
  });
  await assert.rejects(timedOutEvent, (error: unknown) => {
    assert.ok(error instanceof ExtensionError);
    assert.equal(error.code, "provider_timeout");
    return true;
  });
  await blocker;
});

test("trusted scope mismatch and dispose fail closed", async () => {
  const registry = await registryWith([module()]);
  const wrongScope = createCognitiveInvocationPort({
    registry,
    scope: { type: "world", worldId: "world-1" },
  });
  await assert.rejects(
    wrongScope.invoke({ operation: "reflect", topic: "scope" }),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "invalid_input");
      return true;
    },
  );

  await registry.dispose();
  const afterDispose = await port(registry).invoke({
    operation: "reflect",
    topic: "after dispose",
    modules: [{ id: "module-1" }],
  });
  assert.equal(afterDispose.status, "partial");
});

test("events without active handlers report partial rather than complete", async () => {
  const registry = await registryWith([module()]);
  const result = await port(registry).invoke({
    operation: "event",
    event: { id: "event-1", type: "observation", occurredAt: 1 },
  });
  assert.equal(result.status, "partial");
  if (result.operation !== "event") {
    assert.fail("expected event result");
  }
  assert.equal(result.result.accepted, false);
  assert.equal(
    result.result.diagnostics.issues.some(
      (issue) => issue.code === "no_active_modules",
    ),
    true,
  );
});

test("event dispatch is explicit and bounded by registry policy", async () => {
  let received: string | undefined;
  const handler = module({
    event: async (event) => {
      received = event.id;
      return { accepted: true, summary: "handled" };
    },
  });
  const registry = await registryWith([handler]);
  const result = await port(registry).invoke({
    operation: "event",
    event: {
      id: "event-1",
      type: "observation",
      occurredAt: 1,
      subject: {
        providerId: "world",
        resourceType: "observation",
        resourceId: "obs-1",
      },
    },
  });
  assert.equal(result.operation, "event");
  assert.equal(result.result.accepted, true);
  assert.equal(received, "event-1");
  const withoutSubject = await port(registry).invoke({
    operation: "event",
    event: { id: "event-2", type: "observation", occurredAt: 2 },
  });
  assert.equal(withoutSubject.operation, "event");
  await assert.rejects(
    port(registry).invoke({
      operation: "event",
      event: { id: "event-1", type: "observation", occurredAt: 1 },
      modules: [{ id: "module-1" }],
    }),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "invalid_input");
      return true;
    },
  );
  await assert.rejects(
    port(registry).invoke({
      operation: "event",
      event: { id: "event-1", type: "observation", occurredAt: 1 },
      budget: BUDGET,
    }),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "invalid_input");
      return true;
    },
  );
});

test("reflection is explicit and does not grant memory writes", async () => {
  let calls = 0;
  const reflective = module({
    reflect: async () => {
      calls += 1;
      return {
        summary: "lesson",
        findings: [],
        references: [],
        followUp: [],
      };
    },
  });
  const registry = await registryWith([reflective]);
  const result = await port(registry).invoke({
    operation: "reflect",
    topic: "why did the build stall",
  });
  assert.equal(result.operation, "reflect");
  assert.equal(result.status, "complete");
  assert.equal(calls, 1);
  assert.equal(
    Object.hasOwn(result.result, "memoryWrites"),
    false,
  );
});
