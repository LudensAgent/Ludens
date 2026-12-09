import assert from "node:assert/strict";
import test from "node:test";

import type { ResourceView } from "@ludensagent/core/extensions/resources.ts";
import type { ResourceProvider } from "@ludensagent/core/extensions/types.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type {
  RegisteredTool,
  ToolCallContext,
} from "@ludensagent/core/tools/types.ts";
import {
  createDelegatedResearchResources,
  validateDelegationAdmissionPolicy,
  validateResearchBudget,
  validateResearchGrant,
} from "@ludensagent/core/subagents/delegation.ts";
import { createSharedAdmissionWindow } from "@ludensagent/core/subagents/admission.ts";
import {
  isSubagentError,
  SubagentError,
  type DelegatedResourcesOptions,
  type ResearchGrant,
} from "@ludensagent/core/subagents/types.ts";
import {
  capabilityProvider,
  completeResult,
  knowledgeEntry,
  knowledgeProvider,
  memoryProvider,
} from "../extensions/helpers.ts";

const binding = {
  adapterId: "game",
  worldKey: "world_1",
  executionBindingKey: "exec_1",
};

function view(overrides: Partial<ResourceView> = {}): ResourceView {
  return {
    generation: 7,
    providers: [
      knowledgeProvider({ id: "knowledge_1" }),
      memoryProvider({ id: "memory_1" }),
      memoryProvider({
        id: "memory_private",
        scope: "adapter",
        adapterId: "game",
      }),
    ],
    info: {
      generation: 7,
      sessionId: "ses_parent",
      adapterId: "game",
      worldKey: "world_1",
      providerIds: ["knowledge_1", "memory_1", "memory_private"],
      toolNames: ["resource__query", "resource__read", "capability__list"],
      catalogRevision: "7",
    },
    ...overrides,
  };
}

function parentTool(
  name: string,
  overrides: Partial<RegisteredTool> = {}
): RegisteredTool {
  return {
    name,
    description: `parent ${name}`,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    category: "information",
    executionMode: "immediate",
    sideEffect: "none",
    availability: "available",
    version: "1",
    permissions: [],
    handler: async () => ({ status: "completed", content: "parent handler" }),
    ...overrides,
  };
}

function parentRegistry(names = ["resource__query", "resource__read", "capability__list"]) {
  const registry = createToolRegistry();
  for (const name of names) {
    registry.register(parentTool(name));
  }
  return registry;
}

function grant(overrides: Partial<ResearchGrant> = {}): ResearchGrant {
  return {
    delegationId: "delegation_1",
    ownerSessionId: "ses_main",
    principalKey: "principal_1",
    binding,
    providerIds: ["knowledge_1"],
    toolNames: ["resource__query", "resource__read"],
    expiresAt: 10_000,
    authorizationVersion: "auth_v1",
    ...overrides,
  };
}

function options(
  overrides: Partial<DelegatedResourcesOptions> = {}
): DelegatedResourcesOptions {
  return {
    childSessionId: "ses_child",
    grant: grant(),
    view: view(),
    parentTools: parentRegistry(),
    approvedToolNames: ["resource__query", "resource__read", "capability__list"],
    clock: () => 1_000,
    ...overrides,
  };
}

function callContext(
  sessionId = "ses_child",
  toolCallId = "call_1"
): ToolCallContext {
  return {
    sessionId,
    turnId: "turn_1",
    runId: "run_1",
    toolCallId,
    signal: new AbortController().signal,
  };
}

test("child resources use fresh tools, a fixed view, and the child session", async () => {
  const parentSpy = parentRegistry();
  let secondProviderCalls = 0;
  const source = view();
  const resources = createDelegatedResearchResources(
    options({
      view: source,
      parentTools: parentSpy,
    })
  );
  assert.equal(resources.childSessionId, "ses_child");
  assert.equal(resources.delegationId, "delegation_1");
  assert.equal(resources.generation, 7);
  assert.deepEqual(
    resources.tools.list().map((tool) => tool.name).sort(),
    ["resource__query", "resource__read"]
  );
  assert.notEqual(resources.ports?.knowledge, undefined);
  assert.notEqual(resources.ports?.knowledge?.read, undefined);
  assert.equal(resources.ports?.memory, undefined);

  (source.providers as ResourceProvider[]).push(
    knowledgeProvider({
      id: "knowledge_late",
      async search() {
        secondProviderCalls += 1;
        return completeResult();
      },
    })
  );

  const query = resources.tools.get("resource__query")!;
  const result = await query.handler(
    { source: "knowledge", query: "rule" },
    callContext()
  );
  assert.equal(result.status, "completed");
  assert.equal(result.metadata?.delegationId, "delegation_1");
  assert.equal(result.metadata?.resourceGeneration, 7);
  assert.equal(secondProviderCalls, 0);

  const parentHandler = parentSpy.get("resource__query")!.handler;
  assert.equal(
    (await parentHandler({ source: "knowledge", query: "rule" }, callContext()))
      .content,
    "parent handler"
  );
  assert.equal(result.content.includes("parent handler"), false);
});

test("parent-session and released calls are denied", async () => {
  const resources = createDelegatedResearchResources(options());
  const query = resources.tools.get("resource__query")!;
  const wrong = await query.handler(
    { source: "knowledge", query: "x" },
    callContext("ses_parent")
  );
  assert.equal(wrong.status, "failed");
  assert.equal(wrong.metadata?.errorCode, "delegation_denied");

  const child = await query.handler(
    { source: "knowledge", query: "x" },
    callContext()
  );
  assert.equal(child.status, "completed");

  await resources.release();
  assert.equal(resources.isActive(), false);
  const released = await query.handler(
    { source: "knowledge", query: "x" },
    callContext()
  );
  assert.equal(released.status, "failed");
  assert.equal(released.metadata?.errorCode, "delegation_denied");
});

test("grant expiry and revocation are hard per-call boundaries", async () => {
  let now = 1_000;
  let revoked = false;
  const resources = createDelegatedResearchResources(
    options({
      clock: () => now,
      grant: grant({ expiresAt: 2_000 }),
      isGrantActive: () => !revoked,
    })
  );
  const query = resources.tools.get("resource__query")!;
  assert.equal((await query.handler({ source: "knowledge", query: "x" }, callContext())).status, "completed");

  revoked = true;
  const revokedResult = await query.handler(
    { source: "knowledge", query: "x" },
    callContext()
  );
  assert.equal(revokedResult.status, "failed");
  assert.equal(revokedResult.metadata?.errorCode, "delegation_denied");
  revoked = false;
  now = 2_000;
  const expiredResult = await query.handler(
    { source: "knowledge", query: "x" },
    callContext()
  );
  assert.equal(expiredResult.status, "failed");
  assert.equal(expiredResult.metadata?.errorCode, "delegation_expired");

  assert.throws(
    () =>
      createDelegatedResearchResources(
        options({ clock: () => 2_000, grant: grant({ expiresAt: 2_000 }) })
      ),
    (error: unknown) =>
      error instanceof SubagentError && error.code === "delegation_expired"
  );
  const revokedError = (() => {
    try {
      createDelegatedResearchResources(
        options({ isGrantActive: () => false })
      );
      return undefined;
    } catch (error) {
      return error;
    }
  })();
  assert.equal(isSubagentError(revokedError), true);
  assert.equal((revokedError as SubagentError).code, "delegation_denied");
  assert.throws(
    () =>
      createDelegatedResearchResources(
        options({
          isGrantActive: () => {
            throw new Error("revocation check failed");
          },
        })
      ),
    (error: unknown) =>
      error instanceof SubagentError && error.code === "delegation_denied"
  );
});

test("providers are granted explicitly and never widened", async () => {
  assert.throws(
    () =>
      createDelegatedResearchResources(
        options({ grant: grant({ providerIds: ["missing_provider"] }) })
      ),
    (error: unknown) =>
      error instanceof SubagentError && error.code === "provider_not_granted"
  );
  assert.throws(
    () =>
      createDelegatedResearchResources(
        options({
          grant: grant({
            providerIds: ["memory_private"],
            binding: { ...binding, adapterId: "other" },
          }),
        })
      ),
    (error: unknown) =>
      error instanceof SubagentError && error.code === "provider_not_granted"
  );

  const privateResources = createDelegatedResearchResources(
    options({
      grant: grant({
        providerIds: ["memory_private"],
        toolNames: ["resource__query"],
      }),
      approvedToolNames: ["resource__query"],
      parentTools: parentRegistry(["resource__query"]),
    })
  );
  assert.equal(privateResources.ports?.knowledge, undefined);
  assert.notEqual(privateResources.ports?.memory, undefined);

  const empty = createDelegatedResearchResources(
    options({
      grant: grant({ providerIds: [] }),
    })
  );
  const result = await empty.tools
    .get("resource__query")!
    .handler({ source: "knowledge", query: "x" }, callContext());
  assert.equal(result.status, "failed");
  assert.equal(empty.ports?.knowledge, undefined);
});

test("tool intersection requires runtime approval, parent eligibility, and a child implementation", () => {
  const cases: Array<{
    name: string;
    options: DelegatedResourcesOptions;
  }> = [
    {
      name: "not runtime approved",
      options: options({
        approvedToolNames: ["resource__query"],
      }),
    },
    {
      name: "not in parent task",
      options: options({
        parentTools: parentRegistry(["resource__query"]),
      }),
    },
    {
      name: "parent tool has side effects",
      options: options({
        parentTools: (() => {
          const registry = parentRegistry(["resource__query"]);
          registry.register(
            parentTool("resource__read", { sideEffect: "external" })
          );
          return registry;
        })(),
      }),
    },
    {
      name: "parent tool is only limited",
      options: options({
        parentTools: (() => {
          const registry = parentRegistry(["resource__query"]);
          registry.register(
            parentTool("resource__read", { availability: "limited" })
          );
          return registry;
        })(),
      }),
    },
    {
      name: "no delegated implementation",
      options: options({
        grant: grant({
          toolNames: ["resource__query", "wiki__search"],
        }),
        parentTools: parentRegistry([
          "resource__query",
          "wiki__search",
        ]),
        approvedToolNames: ["resource__query", "wiki__search"],
      }),
    },
  ];
  for (const item of cases) {
    assert.throws(
      () => createDelegatedResearchResources(item.options),
      (error: unknown) =>
        error instanceof SubagentError && error.code === "tool_not_delegable",
      item.name
    );
  }
});

test("grant and budget validation reject malformed input", () => {
  const badGrants: Array<{ name: string; value: unknown }> = [
    { name: "not object", value: null },
    { name: "empty delegation", value: grant({ delegationId: "" }) },
    { name: "empty tools", value: grant({ toolNames: [] }) },
    { name: "bad expiry", value: grant({ expiresAt: Number.NaN }) },
    { name: "bad binding", value: grant({ binding: { adapterId: 1 } as never }) },
    { name: "non-object binding", value: grant({ binding: "x" as never }) },
    { name: "incomplete binding", value: grant({ binding: { adapterId: "a" } as never }) },
    { name: "empty owner", value: grant({ ownerSessionId: "" }) },
    { name: "empty principal", value: grant({ principalKey: "" }) },
    { name: "empty authorization", value: grant({ authorizationVersion: "" }) },
    { name: "provider ids not array", value: grant({ providerIds: "x" as never }) },
    { name: "provider ids not strings", value: grant({ providerIds: [1] as never }) },
  ];
  for (const item of badGrants) {
    assert.throws(
      () => validateResearchGrant(item.value),
      (error: unknown) => error instanceof SubagentError,
      item.name
    );
  }
  assert.deepEqual(validateResearchGrant(grant({ providerIds: ["a", "a"] })).providerIds, ["a"]);
  assert.equal(
    "binding" in validateResearchGrant({ ...grant(), binding: undefined }),
    false
  );
  assert.throws(
    () => validateDelegationAdmissionPolicy(null),
    (error: unknown) =>
      error instanceof SubagentError && error.code === "invalid_policy"
  );

  const budget = {
    maxModelCalls: 1,
    maxToolCalls: 1,
    maxDurationMs: 1,
    maxInputTokensPerCall: 1,
    maxOutputTokensPerCall: 1,
    maxTotalInputTokens: 1,
    maxTotalOutputTokens: 1,
    maxResultBytes: 1,
    maxEvidenceItems: 1,
  };
  assert.deepEqual(validateResearchBudget(budget), budget);
  assert.throws(
    () => validateResearchBudget(null),
    (error: unknown) =>
      error instanceof SubagentError && error.code === "invalid_budget"
  );
  assert.throws(
    () => validateResearchBudget({ ...budget, maxModelCalls: 0 }),
    (error: unknown) =>
      error instanceof SubagentError && error.code === "invalid_budget"
  );
  assert.throws(
    () => validateResearchBudget({ ...budget, maxEvidenceItems: -1 }),
    (error: unknown) =>
      error instanceof SubagentError && error.code === "invalid_budget"
  );
});

test("delegated resource options are validated", () => {
  const invalid: Array<{ name: string; value: unknown }> = [
    { name: "null options", value: null },
    { name: "empty child", value: options({ childSessionId: "" }) },
    {
      name: "same owner and child",
      value: options({ childSessionId: "ses_main" }),
    },
    {
      name: "bad requested tools",
      value: options({ requestedToolNames: [1] as never }),
    },
    {
      name: "bad authorization check",
      value: options({ currentAuthorizationVersion: 1 as never }),
    },
    {
      name: "bad lease release",
      value: options({ releaseLease: 1 as never }),
    },
    {
      name: "bad approved",
      value: options({ approvedToolNames: [1] as never }),
    },
    {
      name: "bad parent registry",
      value: options({ parentTools: {} as never }),
    },
    {
      name: "bad view generation",
      value: options({ view: { ...view(), generation: -1 } }),
    },
    { name: "bad clock", value: options({ clock: 1 as never }) },
    {
      name: "bad active callback",
      value: options({ isGrantActive: 1 as never }),
    },
  ];
  for (const item of invalid) {
    assert.throws(
      () => createDelegatedResearchResources(item.value as DelegatedResourcesOptions),
      SubagentError,
      item.name
    );
  }
  const defaultClock = createDelegatedResearchResources(
    options({
      clock: undefined,
      grant: grant({ expiresAt: Date.now() + 60_000 }),
    })
  );
  assert.equal(defaultClock.generation, 7);
});

test("ports follow the delegated tool allowlist and re-check the grant", async () => {
  const queryOnly = createDelegatedResearchResources(
    options({
      grant: grant({ toolNames: ["resource__query"] }),
      approvedToolNames: ["resource__query"],
      parentTools: parentRegistry(["resource__query"]),
    })
  );
  assert.notEqual(queryOnly.ports?.knowledge, undefined);
  assert.equal(queryOnly.ports?.knowledge?.read, undefined);

  const readOnly = createDelegatedResearchResources(
    options({
      grant: grant({ toolNames: ["resource__read"] }),
      approvedToolNames: ["resource__read"],
      parentTools: parentRegistry(["resource__read"]),
    })
  );
  assert.equal(readOnly.ports, undefined);

  const resources = createDelegatedResearchResources(options());
  await resources.release();
  await assert.rejects(
    resources.ports!.knowledge!.search({ query: "rule" }),
    (error: unknown) =>
      error instanceof SubagentError && error.code === "delegation_denied"
  );

  let now = 1_000;
  const expiring = createDelegatedResearchResources(
    options({ clock: () => now, grant: grant({ expiresAt: 2_000 }) })
  );
  now = 2_000;
  await assert.rejects(
    expiring.ports!.knowledge!.search({ query: "rule" }),
    (error: unknown) =>
      error instanceof SubagentError && error.code === "delegation_expired"
  );
});

test("task-requested tools narrow but never widen the grant", () => {
  const narrowed = createDelegatedResearchResources(
    options({ requestedToolNames: ["resource__read"] })
  );
  assert.deepEqual(
    narrowed.tools.list().map((tool) => tool.name),
    ["resource__read"]
  );
  assert.equal(narrowed.ports, undefined);

  const cannotWiden = createDelegatedResearchResources(
    options({
      grant: grant({ toolNames: ["resource__query"] }),
      requestedToolNames: ["resource__query", "resource__read"],
      approvedToolNames: ["resource__query", "resource__read"],
      parentTools: parentRegistry(["resource__query", "resource__read"]),
    })
  );
  assert.deepEqual(
    cannotWiden.tools.list().map((tool) => tool.name),
    ["resource__query"]
  );

  const unknown = createDelegatedResearchResources(
    options({ requestedToolNames: ["wiki__search"] })
  );
  assert.deepEqual(unknown.tools.list(), []);
  assert.equal(unknown.ports, undefined);
});

test("child and owner sessions must differ, and release releases the lease", async () => {
  assert.throws(
    () =>
      createDelegatedResearchResources(
        options({ childSessionId: "ses_main" })
      ),
    (error: unknown) =>
      error instanceof SubagentError && error.code === "invalid_grant"
  );

  let releases = 0;
  const resources = createDelegatedResearchResources(
    options({
      releaseLease: () => {
        releases += 1;
      },
    })
  );
  await resources.release();
  await resources.release();
  assert.equal(releases, 1);

  const window = createSharedAdmissionWindow();
  const lease = window.acquireReadLease({
    ownerSessionId: "ses_main",
    kind: "subagent",
  });
  assert.equal(lease.kind, "acquired");
  if (lease.kind === "acquired") {
    const leased = createDelegatedResearchResources(
      options({
        releaseLease: () => {
          window.releaseReadLease(lease.lease);
        },
      })
    );
    assert.equal(window.snapshot().readLeases, 1);
    await leased.release();
    assert.equal(window.snapshot().readLeases, 0);
  }
});

test("authorization version changes deny new calls", async () => {
  let version = "auth_v1";
  const resources = createDelegatedResearchResources(
    options({ currentAuthorizationVersion: () => version })
  );
  const query = resources.tools.get("resource__query")!;
  assert.equal(
    (await query.handler({ source: "knowledge", query: "x" }, callContext()))
      .status,
    "completed"
  );
  version = "auth_v2";
  const denied = await query.handler(
    { source: "knowledge", query: "x" },
    callContext()
  );
  assert.equal(denied.status, "failed");
  assert.equal(denied.metadata?.errorCode, "delegation_denied");
  assert.throws(
    () =>
      createDelegatedResearchResources(
        options({ currentAuthorizationVersion: () => "other" })
      ),
    (error: unknown) =>
      error instanceof SubagentError && error.code === "delegation_denied"
  );
  assert.throws(
    () =>
      createDelegatedResearchResources(
        options({
          currentAuthorizationVersion: () => {
            throw new Error("version check failed");
          },
        })
      ),
    (error: unknown) =>
      error instanceof SubagentError && error.code === "delegation_denied"
  );
});

test("guarded read and capability listing stay inside the grant", async () => {
  const knowledge = knowledgeProvider({
    id: "knowledge_1",
    async read() {
      return {
        ref: { providerId: "knowledge_1", documentId: "doc_1" },
        entry: knowledgeEntry({ id: "doc_1", title: "Rules" }),
        references: [],
        truncated: false,
      };
    },
  });
  const capabilities = capabilityProvider({
    id: "capability_1",
    async list() {
      return { items: [], truncated: false };
    },
  });
  const resources = createDelegatedResearchResources(
    options({
      view: view({
        providers: [knowledge, capabilities],
      }),
      grant: grant({
        providerIds: ["knowledge_1", "capability_1"],
        toolNames: [
          "resource__query",
          "resource__read",
          "capability__list",
        ],
      }),
      parentTools: parentRegistry([
        "resource__query",
        "resource__read",
        "capability__list",
      ]),
    })
  );
  const readResult = await resources.tools
    .get("resource__read")!
    .handler(
      { providerId: "knowledge_1", documentId: "doc_1" },
      callContext()
    );
  assert.equal(readResult.status, "completed");
  const listResult = await resources.tools
    .get("capability__list")!
    .handler({ limit: 3 }, callContext());
  assert.equal(listResult.status, "completed");

  await resources.release();
  const deniedRead = await resources.tools
    .get("resource__read")!
    .handler(
      { providerId: "knowledge_1", documentId: "doc_1" },
      callContext()
    );
  assert.equal(deniedRead.metadata?.errorCode, "delegation_denied");
  const deniedList = await resources.tools
    .get("capability__list")!
    .handler({ limit: 3 }, callContext());
  assert.equal(deniedList.metadata?.errorCode, "delegation_denied");
});
