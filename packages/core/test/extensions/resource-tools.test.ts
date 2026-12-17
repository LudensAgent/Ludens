import assert from "node:assert/strict";
import test from "node:test";

import { encodeSkillDocumentId } from "@ludensagent/capabilities/discovery";
import {
  createCapabilityResolver,
  resolveCapabilityAvailability,
} from "@ludensagent/core/extensions/capabilities.ts";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import { createResourceService } from "@ludensagent/core/extensions/resources.ts";
import {
  createResourceTools,
  WORLD_STATUS_TOOL_NAME,
} from "@ludensagent/core/extensions/resource-tools.ts";
import {
  activeSkillHandlesSignal,
  createSkillUsageLedger,
  type SkillUsageLedger,
} from "@ludensagent/core/extensions/skill-usage.ts";
import { createToolHandleStore } from "@ludensagent/core/extensions/tool-projection.ts";
import type { ResourceView } from "@ludensagent/core/extensions/resources.ts";
import type {
  CognitiveProvider,
  ResourceProvider,
  ResourceQueryLimits,
} from "@ludensagent/core/extensions/types.ts";
import type { ContextEntry } from "@ludensagent/core/context/types.ts";
import { createReferenceToolPackages } from "@ludensagent/core/tool-packages/index.ts";
import { createToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import { testContext, testTool, toolCall } from "../tools/helpers.ts";
import {
  capabilityDescriptor,
  capabilityEntry,
  capabilityProvider,
  completeResult,
  documentReference,
  knowledgeEntry,
  knowledgeProvider,
  memoryProvider,
  resourceEntry,
  TEST_ACCESS,
} from "./helpers.ts";
import { resourceView, TEST_LIMITS } from "./resource-helpers.ts";

const TOOL_ACCESS = { ...TEST_ACCESS, sessionId: "ses_test" };

function serviceFor(
  providers: ResourceProvider[],
  limits: ResourceQueryLimits = TEST_LIMITS
) {
  const viewRef = { current: resourceView(providers) };
  return createResourceService({
    access: TOOL_ACCESS,
    view: () => viewRef.current,
    limits,
    clock: () => 1_000,
    generateRequestId: () => "req_1",
  });
}

function json(content: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(content);
  assert.equal(typeof parsed, "object");
  assert.notEqual(parsed, null);
  return parsed as Record<string, unknown>;
}

function entriesOf(value: Record<string, unknown>): Array<
  Record<string, unknown>
> {
  const entries = value.entries;
  assert.ok(Array.isArray(entries));
  return entries as Array<Record<string, unknown>>;
}

function setup(
  providers: ResourceProvider[],
  limits: ResourceQueryLimits = TEST_LIMITS,
  skillUsage?: SkillUsageLedger
) {
  const service = serviceFor(providers, limits);
  const registry = createToolRegistry();
  for (const tool of createResourceTools({
    service,
    worldStateAvailable: providers.some(
      (provider) => provider.kind === "worldState",
    ),
    ...(skillUsage === undefined ? {} : { skillUsage }),
  })) {
    registry.register(tool);
  }
  const dispatcher = createToolDispatcher({ registry });
  return { service, registry, dispatcher };
}

test("resource__query returns bounded entries and a reusable ref", async () => {
  const knowledge = knowledgeProvider({
    async search() {
      return completeResult({
        entries: [
          knowledgeEntry({
            id: "entry",
            sourceId: "rules",
            content: "Rule text",
          }),
        ],
        references: [
          documentReference({ id: "ref", documentId: "rules" }),
        ],
      });
    },
  });
  const { dispatcher } = setup([knowledge]);
  const [result] = await dispatcher.dispatch(
    [
      toolCall("call_1", "resource__query", {
        source: "knowledge",
        query: "rules",
      }),
    ],
    testContext()
  );
  assert.equal(result.status, "completed");
  const body = json(result.content);
  assert.equal(body.completeness, "complete");
  const entries = entriesOf(body);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].content, "Rule text");
  assert.match(String(entries[0].ref), /^doc_[1-9]\d*$/);
  assert.equal(
    (result.metadata as { generation?: number }).generation,
    1
  );

  const references = body.references as Array<Record<string, unknown>>;
  assert.match(String(references[0].ref), /^doc_[1-9]\d*$/);
  assert.equal(result.content.includes("res_"), false);
});

test("resource__query preserves entry evidence and validity fields", async () => {
  const cognitive: CognitiveProvider = {
    id: "cognitive_1",
    kind: "cognitive",
    scope: "general",
    async query() {
      return completeResult({
        entries: [
          resourceEntry({
            id: "estimate",
            type: "state",
            source: "cognitive",
            content: "Estimated 20 minutes to gather the required stone.",
            provenance: "inferred",
            freshness: "recent",
            expiresAt: 9_999,
            references: ["observation:1"],
            synthetic: true,
            metadata: {
              assumptions: ["stone pickaxe is available"],
              confidence: 0.6,
              resourceProviderId: "forged_provider",
              resourceKind: "memory",
            },
          }),
        ],
      });
    },
  };
  const { dispatcher } = setup([cognitive]);
  const [result] = await dispatcher.dispatch(
    [
      toolCall("call_1", "resource__query", {
        source: "cognitive",
        query: "estimate the gathering time",
      }),
    ],
    testContext()
  );
  assert.equal(result.status, "completed");
  const entry = entriesOf(json(result.content))[0];
  assert.deepEqual(entry.metadata, {
    assumptions: ["stone pickaxe is available"],
    confidence: 0.6,
    resourceKind: "cognitive",
    resourceProviderId: "cognitive_1",
  });
  assert.deepEqual(entry.references, ["observation:1"]);
  assert.equal(entry.expiresAt, 9_999);
  assert.equal(entry.synthetic, true);
});

test("resource__read preserves entry evidence and validity fields", async () => {
  const knowledge = knowledgeProvider({
    async read() {
      return {
        ref: { providerId: "knowledge_1", documentId: "rules" },
        entry: knowledgeEntry({
          id: "rules",
          sourceId: "rules",
          content: "Rule text",
          references: ["rule:1"],
          expiresAt: 8_888,
          metadata: { section: "overview" },
        }),
        references: [],
        truncated: false,
      };
    },
  });
  const { dispatcher } = setup([knowledge]);
  const [result] = await dispatcher.dispatch(
    [
      toolCall("call_1", "resource__read", {
        providerId: "knowledge_1",
        documentId: "rules",
      }),
    ],
    testContext()
  );
  assert.equal(result.status, "completed");
  const body = json(result.content);
  const entry = body.entry as Record<string, unknown>;
  assert.deepEqual(entry.metadata, {
    section: "overview",
    resourceKind: "knowledge",
    resourceProviderId: "knowledge_1",
  });
  assert.deepEqual(entry.references, ["rule:1"]);
  assert.equal(entry.expiresAt, 8_888);
});

test("resource__read accepts a documentRef object unchanged", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const knowledge = knowledgeProvider({
    async read(request) {
      seen.push(request.ref as unknown as Record<string, unknown>);
      return {
        ref: {
          providerId: "knowledge_1",
          documentId: "rules",
          version: "2",
          contentHash: "sha256:abc",
        },
        entry: knowledgeEntry({
          id: "rules",
          sourceId: "rules",
          content: "Rule text",
        }),
        references: [],
        truncated: false,
      };
    },
  });
  const { dispatcher } = setup([knowledge]);
  const documentRef = {
    providerId: "knowledge_1",
    documentId: "rules",
    version: "2",
    contentHash: "sha256:abc",
  };
  const [result] = await dispatcher.dispatch(
    [toolCall("call_1", "resource__read", { documentRef })],
    testContext()
  );
  assert.equal(result.status, "completed", result.content);
  assert.deepEqual(seen[0], documentRef);
  const body = json(result.content);
  assert.match(String(body.ref), /^doc_[1-9]\d*$/);
  assert.equal(body.version, "2");
  assert.equal("requestedRef" in body, false);

  const [missing] = await dispatcher.dispatch(
    [toolCall("call_2", "resource__read", {})],
    testContext()
  );
  assert.equal(missing.status, "failed");
  assert.match(
    missing.content,
    /documentRef \{providerId, documentId, version\?, contentHash\?\}/,
  );
});

test("records only completed Skill contract reads for the session", async () => {
  const ledger = createSkillUsageLedger();
  const skillRef = {
    namespace: "game",
    skillId: "observe",
    version: "1.0.0",
    contentHash: "sha256:a",
  };
  const capability = capabilityProvider({
    async read(request) {
      if (request.ref.documentId !== "skill-doc") {
        return null;
      }
      return {
        ref: {
          providerId: "capability_1",
          documentId: "skill-doc",
          version: "1.0.0",
          contentHash: "sha256:a",
        },
        entry: capabilityEntry({
          id: "skill-doc",
          content: "Skill body",
          metadata: {
            skillRef,
            signature: "observe(target: string)",
          },
        }),
        references: [],
        truncated: false,
      };
    },
  });
  const knowledge = knowledgeProvider({
    async read() {
      return {
        ref: { providerId: "knowledge_1", documentId: "rules" },
        entry: knowledgeEntry({ id: "rules", content: "Rule text" }),
        references: [],
        truncated: false,
      };
    },
  });
  const { dispatcher } = setup([capability, knowledge], TEST_LIMITS, ledger);
  const results = await dispatcher.dispatch(
    [
      toolCall("call_skill", "resource__read", {
        providerId: "capability_1",
        documentId: "skill-doc",
      }),
      toolCall("call_knowledge", "resource__read", {
        providerId: "knowledge_1",
        documentId: "rules",
      }),
      toolCall("call_missing", "resource__read", {
        providerId: "capability_1",
        documentId: "missing",
      }),
    ],
    testContext()
  );
  assert.deepEqual(
    results.map((result) => result.status),
    ["completed", "completed", "failed"]
  );
  assert.deepEqual(ledger.snapshot("ses_test"), [
    {
      ref: skillRef,
      docRef: {
        providerId: "capability_1",
        documentId: "skill-doc",
        version: "1.0.0",
        contentHash: "sha256:a",
      },
      signature: "observe(target: string)",
    },
  ]);

  // A response that exceeds the byte budget is not delivered, so it is not
  // recorded as a contract the Agent can reuse.
  const tightLedger = createSkillUsageLedger();
  const tight = setup(
    [capability],
    { ...TEST_LIMITS, maxResponseBytes: 16 },
    tightLedger
  );
  const [overBudget] = await tight.dispatcher.dispatch(
    [
      toolCall("call_over_budget", "resource__read", {
        providerId: "capability_1",
        documentId: "skill-doc",
      }),
    ],
    testContext()
  );
  assert.equal(overBudget.status, "failed");
  assert.deepEqual(tightLedger.snapshot("ses_test"), []);
});

test("final serialized responses obey the response byte budget", async () => {
  const knowledge = knowledgeProvider({
    async search() {
      return completeResult({
        entries: [
          knowledgeEntry({
            id: "rules",
            sourceId: "rules",
            content: "Rule text",
            metadata: { note: "假设与证据" },
          }),
        ],
        references: [
          documentReference({ id: "ref", documentId: "rules" }),
        ],
      });
    },
    async read() {
      return {
        ref: { providerId: "knowledge_1", documentId: "rules" },
        entry: knowledgeEntry({
          id: "rules",
          sourceId: "rules",
          content: "Rule text",
          metadata: { note: "假设与证据" },
        }),
        references: [],
        truncated: false,
      };
    },
  });
  const calls = [
    {
      label: "query",
      // Pinned from the projected fixture; guards against silent payload drift.
      expectedFinalBytes: 338,
      call: toolCall("call_1", "resource__query", {
        source: "knowledge",
        query: "rules",
      }),
    },
    {
      label: "read",
      expectedFinalBytes: 295,
      call: toolCall("call_1", "resource__read", {
        providerId: "knowledge_1",
        documentId: "rules",
      }),
    },
    {
      label: "capability",
      expectedFinalBytes: 68,
      call: toolCall("call_1", "capability__list", {}),
    },
  ];
  const emptyCapability = capabilityProvider({
    async list() {
      return { items: [], truncated: false };
    },
  });
  for (const item of calls) {
    const wide = setup([knowledge, emptyCapability]);
    const [wideResult] = await wide.dispatcher.dispatch(
      [item.call],
      testContext()
    );
    assert.equal(wideResult.status, "completed", item.label);
    const measuredBytes = Buffer.byteLength(wideResult.content ?? "", "utf8");
    assert.equal(measuredBytes, item.expectedFinalBytes, item.label);

    // Exercise the tool-layer final byte budget directly with a fixed payload
    // so ResourceService's own pre-trimming does not mask finalBudgetFailure.
    const makeBudgetDispatcher = (maxResponseBytes: number) => {
      const fakeService = {
        access: TOOL_ACCESS,
        createCallContext() {
          return {
            access: TOOL_ACCESS,
            generation: 1,
            requestId: "req_budget",
            signal: new AbortController().signal,
            limits: { ...TEST_LIMITS, maxResponseBytes },
          };
        },
        async query() {
          return wide.service.query(
            { source: "knowledge", query: "rules" },
            wide.service.createCallContext(new AbortController().signal),
          );
        },
        async read() {
          return wide.service.read(
            {
              ref: { providerId: "knowledge_1", documentId: "rules" },
              mode: "latest",
            },
            wide.service.createCallContext(new AbortController().signal),
          );
        },
        async listCapabilities() {
          return {
            items: [],
            completeness: "complete",
            issues: [],
            truncated: false,
          };
        },
      } as unknown as Parameters<typeof createResourceTools>[0]["service"];
      const registry = createToolRegistry();
      for (const tool of createResourceTools({ service: fakeService })) {
        registry.register(tool);
      }
      return createToolDispatcher({ registry });
    };

    const [exactResult] = await makeBudgetDispatcher(
      item.expectedFinalBytes
    ).dispatch([item.call], testContext());
    assert.equal(exactResult.status, "completed", `${item.label} at limit`);
    assert.equal(
      Buffer.byteLength(exactResult.content ?? "", "utf8"),
      item.expectedFinalBytes,
      `${item.label} at limit`
    );

    const [tightResult] = await makeBudgetDispatcher(
      item.expectedFinalBytes - 1
    ).dispatch([item.call], testContext());
    assert.equal(tightResult.status, "failed", item.label);
    const metadata = tightResult.metadata as Record<string, unknown>;
    assert.equal(
      metadata.errorCode,
      "response_budget_exceeded",
      item.label
    );
    assert.equal(metadata.maxBytes, item.expectedFinalBytes - 1, item.label);
    assert.equal(metadata.actualBytes, item.expectedFinalBytes, item.label);
    assert.equal(
      tightResult.content?.includes("Rule text"),
      false,
      item.label
    );
  }
});

test("resource__read follows an exact ref and reports null as not found", async () => {
  const knowledge = knowledgeProvider({
    async search() {
      return completeResult({
        entries: [
          knowledgeEntry({ id: "entry", sourceId: "rules" }),
        ],
      });
    },
    async read(request) {
      if (request.ref.documentId === "missing") {
        return null;
      }
      return {
        ref: {
          providerId: "knowledge_1",
          documentId: request.ref.documentId,
          version: "1.0",
        },
        entry: knowledgeEntry({
          sourceId: request.ref.documentId,
          sourceVersion: "1.0",
          content: "Full rule body",
        }),
        references: [
          documentReference({
            id: "ref_1",
            documentId: "rules",
            contentHash: "hash_1",
          }),
        ],
        truncated: false,
      };
    },
  });
  const { dispatcher } = setup([knowledge]);
  const [found] = await dispatcher.dispatch(
    [
      toolCall("call_1", "resource__read", {
        providerId: "knowledge_1",
        documentId: "rules",
        mode: "latest",
      }),
    ],
    testContext()
  );
  assert.equal(found.status, "completed");
  const body = json(found.content);
  const entry = body.entry as Record<string, unknown>;
  assert.equal(entry.content, "Full rule body");
  const references = body.references as Array<Record<string, unknown>>;
  assert.match(String(references[0].ref), /^doc_[1-9]\d*$/);
  const [viaHandle] = await dispatcher.dispatch(
    [
      toolCall("call_1b", "resource__read", {
        ref: String(references[0].ref),
        mode: "latest",
      }),
    ],
    testContext()
  );
  assert.equal(viaHandle.status, "completed");
  assert.equal(
    (json(viaHandle.content).entry as Record<string, unknown>).content,
    "Full rule body",
  );

  const [missing] = await dispatcher.dispatch(
    [
      toolCall("call_2", "resource__read", {
        providerId: "knowledge_1",
        documentId: "missing",
        mode: "latest",
      }),
    ],
    testContext()
  );
  assert.equal(missing.status, "failed");
  assert.equal(
    (missing.metadata as { errorCode?: string }).errorCode,
    "resource_not_found"
  );
});

test("anchored reads default to exact and foreign sessions are denied", async () => {
  const modes: string[] = [];
  let reads = 0;
  let searches = 0;
  const knowledge = knowledgeProvider({
    async search() {
      searches += 1;
      return completeResult();
    },
    async read(request) {
      reads += 1;
      modes.push(request.mode);
      const version =
        request.mode === "latest" ? "2.0" : "1.0";
      return {
        ref: {
          providerId: "knowledge_1",
          documentId: request.ref.documentId,
          version,
          contentHash: request.ref.contentHash ?? "hash_1",
        },
        entry: knowledgeEntry({
          sourceId: request.ref.documentId,
          sourceVersion: version,
          content: `Version ${version}`,
        }),
        references: [],
        truncated: false,
      };
    },
  });
  const { dispatcher } = setup([knowledge]);
  const readArgs = (
    extra: Record<string, unknown>
  ): Record<string, unknown> => ({
    providerId: "knowledge_1",
    documentId: "rules",
    ...extra,
  });

  const [versioned] = await dispatcher.dispatch(
    [toolCall("call_v", "resource__read", readArgs({ version: "1.0" }))],
    testContext()
  );
  assert.equal(versioned.status, "completed");
  assert.equal(json(versioned.content).version, "1.0");

  const [hashed] = await dispatcher.dispatch(
    [
      toolCall(
        "call_h",
        "resource__read",
        readArgs({ contentHash: "hash_1" })
      ),
    ],
    testContext()
  );
  assert.equal(hashed.status, "completed");
  assert.equal(json(hashed.content).version, "1.0");

  const [bare] = await dispatcher.dispatch(
    [toolCall("call_b", "resource__read", readArgs({}))],
    testContext()
  );
  assert.equal(json(bare.content).version, "2.0");

  const [explicit] = await dispatcher.dispatch(
    [
      toolCall(
        "call_l",
        "resource__read",
        readArgs({ version: "1.0", mode: "latest" })
      ),
    ],
    testContext()
  );
  assert.equal(json(explicit.content).version, "2.0");
  assert.deepEqual(modes, ["exact", "exact", "latest", "latest"]);

  const foreign = { ...testContext(), sessionId: "ses_2" };
  const before = { reads, searches };
  const [foreignRead] = await dispatcher.dispatch(
    [toolCall("call_x", "resource__read", readArgs({}))],
    foreign
  );
  assert.equal(foreignRead.status, "failed");
  assert.equal(
    (foreignRead.metadata as { errorCode?: string }).errorCode,
    "resource_access_denied"
  );
  const [foreignQuery] = await dispatcher.dispatch(
    [
      toolCall("call_y", "resource__query", {
        source: "knowledge",
        query: "rules",
      }),
    ],
    foreign
  );
  assert.equal(foreignQuery.status, "failed");
  assert.equal(
    (foreignQuery.metadata as { errorCode?: string }).errorCode,
    "resource_access_denied"
  );
  const [foreignList] = await dispatcher.dispatch(
    [toolCall("call_z", "capability__list", {})],
    foreign
  );
  assert.equal(foreignList.status, "failed");
  assert.equal(
    (foreignList.metadata as { errorCode?: string }).errorCode,
    "resource_access_denied"
  );
  assert.deepEqual({ reads, searches }, before);
});

test("unauthorized sources and providers surface as failed tool results", async () => {
  const adapterProvider = memoryProvider({
    id: "memory_adapter",
    scope: "adapter",
    adapterId: "adapter_a",
  });
  const { dispatcher } = setup([adapterProvider]);
  const [result] = await dispatcher.dispatch(
    [
      toolCall("call_1", "resource__query", {
        source: "memory",
        query: "base",
      }),
    ],
    testContext()
  );
  assert.equal(result.status, "failed");
  assert.equal(
    (result.metadata as { errorCode?: string }).errorCode,
    "provider_not_found"
  );

  const [explicit] = await dispatcher.dispatch(
    [
      toolCall("call_2", "resource__query", {
        source: "memory",
        query: "base",
        providerIds: ["memory_adapter"],
      }),
    ],
    testContext()
  );
  assert.equal(explicit.status, "failed");
  assert.equal(
    (explicit.metadata as { errorCode?: string }).errorCode,
    "resource_access_denied"
  );
});

test("cancelled tool calls are reported without fabricating results", async () => {
  const memory = memoryProvider({
    async search() {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return completeResult({
        entries: [resourceEntry()],
      });
    },
  });
  const { dispatcher } = setup([memory]);
  const controller = new AbortController();
  controller.abort();
  const [result] = await dispatcher.dispatch(
    [
      toolCall("call_1", "resource__query", {
        source: "memory",
        query: "anything",
      }),
    ],
    testContext(controller.signal)
  );
  assert.equal(result.status, "cancelled");
  assert.equal(
    (result.metadata as { errorCode?: string }).errorCode,
    "aborted"
  );
});

test("capability__list requests a multi-item page and names pagination", async () => {
  let seenLimit: number | undefined;
  const capability = capabilityProvider({
    async list(input) {
      seenLimit = input.limit;
      return { items: [], truncated: false };
    },
  });
  const { registry, dispatcher } = setup([capability]);
  assert.match(
    registry.get("capability__list")?.description ?? "",
    /nextCursor/,
  );
  const [result] = await dispatcher.dispatch(
    [toolCall("call_page", "capability__list", {})],
    testContext(),
  );
  assert.equal(result.status, "completed");
  assert.equal(seenLimit, 12);
});

test("world__status reads current world facts without a lexical query", async () => {
  let seen:
    | { query: string; limit?: number; cursor?: string }
    | undefined;
  const world: ResourceProvider = {
    id: "world_1",
    kind: "worldState",
    scope: "general",
    async getCurrentState(request) {
      seen = {
        query: request.query,
        ...(request.limit === undefined ? {} : { limit: request.limit }),
        ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
      };
      return completeResult({
        entries: [
          resourceEntry({
            id: "world_entry",
            type: "state",
            source: "world",
            title:
              "entity minecraft:entity:468 · minecraft:entity.distance",
            content:
              "entity minecraft:entity:468 · minecraft:entity.distance: 15.05 block",
            freshness: "current",
            references: ["res_reference"],
            metadata: {
              subject: {
                kind: "entity",
                entityId: "minecraft:entity:468",
                nativeIdentity: { nativeEntityId: "468" },
              },
              property: {
                namespace: "minecraft",
                name: "entity.distance",
              },
              stateStatus: "known",
              freshness: { status: "current", verifiedAt: 1_795_199_640_013 },
              resourceRef: {
                providerId: "world:sqlite",
                resourceType: "world-state",
                resourceId: "entity/distance",
              },
              resourceProviderId: "world:sqlite",
              resourceKind: "worldState",
            },
          }),
          resourceEntry({
            id: "plain_entry",
            type: "observation",
            source: "world",
            content: "plain world fact",
          }),
          resourceEntry({
            id: "title_entry",
            type: "state",
            source: "world",
            title:
              "entity minecraft:entity:9 · minecraft:entity.health",
            content:
              "entity minecraft:entity:9 · minecraft:entity.health: 10",
          }),
          resourceEntry({
            id: "named_entry",
            type: "state",
            source: "world",
            content: "custom fact",
            metadata: {
              property: { name: "custom" },
              stateStatus: "unknown",
              freshness: { status: "current" },
            },
          }),
          resourceEntry({
            id: "stale_entry",
            type: "state",
            source: "world",
            freshness: "unknown",
            content: "stale fact",
            metadata: {
              stateStatus: "stale",
              lastVerifiedAt: 1_234,
            },
          }),
        ],
        issues: [
          {
            providerId: "world_1",
            code: "world_partial",
            retryable: true,
            message: "more state exists",
          },
        ],
        truncated: true,
        nextCursor: "provider-1",
      });
    },
  };
  const { dispatcher, registry } = setup([world]);
  assert.equal(
    registry.get(WORLD_STATUS_TOOL_NAME)?.availability,
    "available",
  );
  const [result] = await dispatcher.dispatch(
    [toolCall("call_world", WORLD_STATUS_TOOL_NAME, {})],
    testContext(),
  );
  assert.equal(result.status, "completed");
  assert.equal(seen?.query, "");
  assert.equal(seen?.limit, 12);
  const body = json(result.content);
  assert.equal(body.source, "worldState");
  const facts = body.facts as Array<Record<string, unknown>>;
  assert.equal(facts.length, 5);
  assert.deepEqual(facts[0], {
    subject: "entity minecraft:entity:468",
    property: "minecraft:entity.distance",
    value: "15.05 block",
    status: "known",
    freshness: "current",
    provenance: "source",
    observedAt: 1_795_199_640_013,
  });
  assert.deepEqual(facts[1], {
    value: "plain world fact",
    freshness: "recent",
    provenance: "source",
  });
  assert.deepEqual(facts[2], {
    subject: "entity minecraft:entity:9",
    property: "minecraft:entity.health",
    value: "10",
    freshness: "recent",
    provenance: "source",
  });
  assert.deepEqual(facts[3], {
    property: "custom",
    value: "custom fact",
    status: "unknown",
    freshness: "recent",
    provenance: "source",
  });
  assert.deepEqual(facts[4], {
    value: "stale fact",
    status: "stale",
    freshness: "unknown",
    provenance: "source",
    observedAt: 1_234,
  });
  assert.equal(body.entries, undefined);
  assert.equal(body.references, undefined);
  assert.equal(
    "id" in facts[0] ||
      "sourceId" in facts[0] ||
      "metadata" in facts[0] ||
      "references" in facts[0] ||
      "ref" in facts[0],
    false,
    "status facts must not carry the full resource identity surface"
  );
  assert.equal((body.issues as unknown[]).length, 1);
  assert.equal(body.truncated, true);
  assert.equal(typeof body.nextCursor, "string");
  assert.match(
    (result.metadata as { toolName?: string }).toolName ?? "",
    /^world__status$/,
  );

  const [continued] = await dispatcher.dispatch(
    [
      toolCall("call_world_page", WORLD_STATUS_TOOL_NAME, {
        cursor: body.nextCursor,
      }),
    ],
    testContext(),
  );
  assert.equal(continued.status, "completed");
  assert.equal(seen?.cursor, "provider-1");

  const [limited] = await dispatcher.dispatch(
    [toolCall("call_world_2", WORLD_STATUS_TOOL_NAME, { limit: 1 })],
    testContext(),
  );
  assert.equal(limited.status, "completed");
  assert.equal(seen?.limit, 1);

  const [clamped] = await dispatcher.dispatch(
    [toolCall("call_world_3", WORLD_STATUS_TOOL_NAME, { limit: 100 })],
    testContext(),
  );
  assert.equal(clamped.status, "completed");
  assert.equal(seen?.limit, 12);

  const missing = setup([]);
  assert.equal(
    missing.registry.get(WORLD_STATUS_TOOL_NAME)?.availability,
    "unavailable",
  );
  const [failed] = await missing.dispatcher.dispatch(
    [toolCall("call_world_missing", WORLD_STATUS_TOOL_NAME, {})],
    testContext(),
  );
  assert.equal(failed.status, "failed");
  assert.equal(
    (failed.metadata as { errorCode?: string }).errorCode,
    "unavailable",
  );

  const [foreign] = await dispatcher.dispatch(
    [toolCall("call_world_foreign", WORLD_STATUS_TOOL_NAME, {})],
    { ...testContext(), sessionId: "ses_other" },
  );
  assert.equal(foreign.status, "failed");
  assert.equal(
    (foreign.metadata as { errorCode?: string }).errorCode,
    "resource_access_denied",
  );

  const { dispatcher: tiny } = setup([world], {
    ...TEST_LIMITS,
    maxResponseBytes: 1,
  });
  const [overBudget] = await tiny.dispatch(
    [toolCall("call_world_over", WORLD_STATUS_TOOL_NAME, {})],
    testContext(),
  );
  assert.equal(overBudget.status, "failed");
  assert.equal(
    (overBudget.metadata as { errorCode?: string }).errorCode,
    "response_budget_exceeded",
  );
});

test("compact world facts are much smaller than full entries", async () => {
  const entries = Array.from({ length: 12 }, (_, index) =>
    resourceEntry({
      id: `world_entry_${index}`,
      type: "state",
      source: "world",
      title: `entity minecraft:entity:${index} · minecraft:entity.health`,
      content: `entity minecraft:entity:${index} · minecraft:entity.health: 20`,
      freshness: "current",
      metadata: {
        subject: { kind: "entity", entityId: `minecraft:entity:${index}` },
        property: { namespace: "minecraft", name: "entity.health" },
        stateStatus: "known",
        freshness: { status: "current", verifiedAt: 1_795_199_640_013 },
        resourceRef: {
          providerId: "world:sqlite",
          resourceType: "world-state",
          resourceId: `entity/${index}`,
        },
        nativeIdentity: { adapterId: "minecraft-mineflayer" },
      },
    })
  );
  const world: ResourceProvider = {
    id: "world_x",
    kind: "worldState",
    scope: "general",
    async getCurrentState() {
      return completeResult({ entries });
    },
  };
  const { dispatcher } = setup([world]);

  const [compact] = await dispatcher.dispatch(
    [toolCall("call_compact", WORLD_STATUS_TOOL_NAME, { limit: 12 })],
    testContext()
  );
  const [full] = await dispatcher.dispatch(
    [
      toolCall("call_full", "resource__query", {
        source: "worldState",
        query: "",
        limit: 12,
      }),
    ],
    testContext()
  );
  assert.equal(compact.status, "completed");
  assert.equal(full.status, "completed");
  const compactBytes = Buffer.byteLength(compact.content ?? "", "utf8");
  const fullBytes = Buffer.byteLength(full.content ?? "", "utf8");
  assert.ok(compactBytes < 4_000, `compact bytes ${compactBytes}`);
  assert.ok(
    compactBytes * 3 < fullBytes,
    `compact ${compactBytes} bytes vs full ${fullBytes} bytes`
  );
});

test("capability__list separates guides from executable skills", async () => {
  const capability = capabilityProvider({
    async list() {
      return {
        items: [
          capabilityDescriptor({
            id: "guide",
            name: "Guide",
            usage: { type: "guide" },
          }),
          capabilityDescriptor({
            id: "mine",
            name: "Mine",
            kind: "tool",
            usage: { type: "tool", executionToolName: "game__mine" },
          }),
          capabilityDescriptor({
            id: "missing",
            name: "Missing",
            kind: "tool",
            usage: {
              type: "tool",
              executionToolName: "game__missing",
            },
          }),
        ],
        truncated: false,
      };
    },
  });
  const service = serviceFor([capability]);
  const registry = createToolRegistry();
  registry.register(testTool({ name: "game__mine" }));
  for (const tool of createResourceTools({ service })) {
    registry.register(tool);
  }
  const resolver = createCapabilityResolver(registry);
  const resolvedService = createResourceService({
    access: TOOL_ACCESS,
    view: () => resourceView([capability]),
    limits: TEST_LIMITS,
    clock: () => 1_000,
    generateRequestId: () => "req_1",
    resolveCapability: resolver,
  });
  const resolvedRegistry = createToolRegistry();
  resolvedRegistry.register(testTool({ name: "game__mine" }));
  for (const tool of createResourceTools({ service: resolvedService })) {
    resolvedRegistry.register(tool);
  }
  const dispatcher = createToolDispatcher({
    registry: resolvedRegistry,
  });

  const [result] = await dispatcher.dispatch(
    [toolCall("call_1", "capability__list", {})],
    testContext()
  );
  assert.equal(result.status, "completed");
  const body = json(result.content);
  const items = body.items as Array<Record<string, unknown>>;
  assert.equal(items.length, 3);
  const guide = items.find((item) => item.name === "Guide");
  assert.equal(guide?.usage !== undefined, true);
  assert.equal(
    (guide?.usage as { type: string }).type,
    "guide"
  );
  const mine = items.find((item) => item.name === "Mine");
  assert.equal(mine?.availability, "available");
  const missing = items.find((item) => item.name === "Missing");
  assert.equal(missing?.availability, "unavailable");
  assert.match(
    String(missing?.unavailableReason),
    /game__missing/
  );
});

test("tool schemas reject missing required arguments before the handler", async () => {
  const { dispatcher } = setup([memoryProvider()]);
  const [result] = await dispatcher.dispatch(
    [toolCall("call_1", "resource__query", { source: "memory" })],
    testContext()
  );
  assert.equal(result.status, "failed");
  assert.equal(
    (result.metadata as { errorCode?: string }).errorCode,
    "invalid_arguments"
  );
});

test("resource tools declare bounded read-only contracts", () => {
  const { registry } = setup([memoryProvider()]);
  for (const tool of registry.list()) {
    assert.equal(tool.sideEffect, "none");
    assert.equal(tool.executionMode, "immediate");
    assert.deepEqual(tool.permissions, []);
    assert.equal(tool.category.length > 0, true);
  }
  const query = registry.get("resource__query");
  assert.match(query?.description ?? "", /knowledge \(game mechanics, rules, values, and operation manuals\)/);
  assert.match(query?.description ?? "", /spatial/);
  const queryProperties = (
    query?.parameters as {
      properties: Record<string, Record<string, unknown>>;
    }
  ).properties;
  assert.deepEqual(queryProperties.source.enum, [
    "memory",
    "knowledge",
    "cognitive",
    "worldState",
    "spatial",
    "capability",
  ]);
  assert.equal(queryProperties.providerIds.maxItems, 32);
  assert.equal(queryProperties.limit.minimum, 1);
  assert.equal(queryProperties.limit.maximum, 32);
  assert.equal(queryProperties.query.maxLength, 2_000);
  const read = registry.get("resource__read");
  const readProperties = (
    read?.parameters as {
      properties: Record<string, Record<string, unknown>>;
    }
  ).properties;
  assert.equal(readProperties.providerId.maxLength, 2_000);
  assert.equal(readProperties.cursor.maxLength, 64_000);
  assert.equal(registry.get("capability__list") !== undefined, true);
  const worldStatus = registry.get("world__status");
  assert.equal(worldStatus !== undefined, true);
  assert.equal(worldStatus?.sideEffect, "none");
  assert.match(worldStatus?.description ?? "", /without a lexical query/);
  assert.match(worldStatus?.description ?? "", /compact/);
  const worldPackage = createReferenceToolPackages().find(
    (item) => item.manifest.id === "world-status"
  );
  assert.match(worldPackage?.manifest.quickGuide ?? "", /compact/);
  assert.match(
    worldPackage?.manifest.quickGuide ?? "",
    /resource__query/
  );
});

test("resource__query reports the spatial provider timeout inside an aggregate failure", async () => {
  const { dispatcher } = setup([{
    id: "spatial_test",
    kind: "spatial",
    scope: "general",
    version: "1",
    async query() {
      throw new ExtensionError("provider_timeout", "spatial window read timed out");
    },
  }]);
  const [result] = await dispatcher.dispatch(
    [toolCall("call_timeout", "resource__query", { source: "spatial", query: "shaft" })],
    testContext()
  );
  assert.equal(result.status, "failed");
  assert.equal(result.content, "Resource call failed: provider_unavailable: all spatial providers failed (provider_timeout: spatial window read timed out)");
  assert.equal(result.metadata?.errorCode, "provider_unavailable");
  assert.equal(result.metadata?.retryable, true);
});

test("resource__query reports the first valid issue once and bounds its text", async () => {
  const timeout = { code: "provider_timeout", message: "window expired" };
  for (const [message, issues, expected] of [
    ["failed", [null, { code: 5 }, timeout, { code: "later", message: "unused" }], "failed (provider_timeout: window expired)"],
    ["window expired", [timeout], "window expired"],
    ["provider_timeout: window expired", [timeout], "provider_timeout: window expired"],
    ["failed", [{}], "failed"],
    ["failed", [{ ...timeout, message: "x".repeat(2_000) }], /failed \(provider_timeout: x+\.\.\.\)$/],
  ] as const) {
    const service = {
      ...serviceFor([]),
      async query() { throw new ExtensionError("provider_unavailable", message, { details: { issues } }); },
    };
    const query = createResourceTools({ service }).find((tool) => tool.name === "resource__query")!;
    const result = await query.handler({ source: "spatial", query: "scan" }, { ...testContext(), toolCallId: "call" });
    if (typeof expected === "string") {
      assert.equal(result.content, `Resource call failed: provider_unavailable: ${expected}`);
    } else {
      assert.match(result.content, expected);
      assert.ok(result.content.length < 512);
    }
  }
});

test("handler failures become failed or cancelled tool results", async () => {
  const cancelled = memoryProvider({
    async search() {
      throw new ExtensionError("cancelled", "provider stopped");
    },
  });
  const cancelledRun = setup([cancelled]);
  const [cancelledResult] = await cancelledRun.dispatcher.dispatch(
    [
      toolCall("call_1", "resource__query", {
        source: "memory",
        query: "q",
      }),
    ],
    testContext()
  );
  assert.equal(cancelledResult.status, "cancelled");
  assert.equal(
    (cancelledResult.metadata as { errorCode?: string }).errorCode,
    "cancelled"
  );

  const readFailure = knowledgeProvider({
    async read() {
      throw new ExtensionError(
        "provider_unavailable",
        "read backend down"
      );
    },
  });
  const readRun = setup([readFailure]);
  const [readResult] = await readRun.dispatcher.dispatch(
    [
      toolCall("call_2", "resource__read", {
        providerId: "knowledge_1",
        documentId: "doc",
        mode: "latest",
      }),
    ],
    testContext()
  );
  assert.equal(readResult.status, "failed");
  assert.equal(
    (readResult.metadata as { errorCode?: string }).errorCode,
    "provider_unavailable"
  );

  const listFailure = capabilityProvider({
    async list() {
      throw new ExtensionError("provider_unavailable", "catalog down");
    },
  });
  const listRun = setup([listFailure]);
  const [listResult] = await listRun.dispatcher.dispatch(
    [toolCall("call_3", "capability__list", {})],
    testContext()
  );
  assert.equal(listResult.status, "failed");
  assert.equal(
    (listResult.metadata as { errorCode?: string; retryable?: boolean })
      .errorCode,
    "provider_unavailable"
  );
  assert.equal(
    (listResult.metadata as { retryable?: boolean }).retryable,
    true
  );

  for (const [code, message] of [
    ["invalid_input", "cursor does not match query"],
    ["stale_resource_view", "catalog changed; query again"],
  ] as const) {
    const clientFailure = capabilityProvider({
      async list() {
        throw new ExtensionError(code, message);
      },
    });
    const run = setup([clientFailure]);
    const [result] = await run.dispatcher.dispatch(
      [toolCall(`call_${code}`, "capability__list", {})],
      testContext()
    );
    assert.equal(result.status, "failed", code);
    assert.equal(
      (result.metadata as { errorCode?: string }).errorCode,
      code,
      `${code}: errorCode`
    );
    assert.equal(
      (result.metadata as { retryable?: boolean }).retryable,
      false,
      `${code}: non-retryable`
    );
    assert.match(result.content, new RegExp(message), `${code}: message`);
  }
});

test("capability availability preserves an existing reason and limited tools", () => {
  const descriptor = capabilityDescriptor({
    kind: "tool",
    usage: { type: "tool", executionToolName: "game__mine" },
    unavailableReason: "requires a tool that is not installed",
  });
  const unavailable = resolveCapabilityAvailability(descriptor, {
    isToolAvailable: () => false,
  });
  assert.equal(unavailable.availability, "unavailable");
  assert.equal(
    unavailable.unavailableReason,
    "requires a tool that is not installed"
  );

  const registry = createToolRegistry();
  registry.register(
    testTool({ name: "game__mine", availability: "limited" })
  );
  const resolver = createCapabilityResolver(registry);
  const limited = resolver(descriptor);
  assert.equal(limited.availability, "available");
  const denied = createCapabilityResolver(registry, {
    isToolAuthorized: () => false,
  })(descriptor);
  assert.equal(denied.availability, "unavailable");
  const explicitUndefined = createCapabilityResolver(registry, {
    isToolAuthorized: undefined,
  })(descriptor);
  assert.equal(explicitUndefined.availability, "available");

  const bare = capabilityDescriptor({
    kind: "tool",
    usage: { type: "tool", executionToolName: "game__mine" },
  });
  const deniedBare = createCapabilityResolver(registry, {
    isToolAuthorized: () => false,
  })(bare);
  assert.equal(deniedBare.availability, "unavailable");
  assert.match(String(deniedBare.unavailableReason), /not authorized/);
  const authorizedAllowed = createCapabilityResolver(registry, {
    isToolAuthorized: () => true,
  })(bare);
  assert.equal(authorizedAllowed.availability, "available");

  registry.unregister("game__mine");
  registry.register(
    testTool({ name: "game__mine", availability: "unavailable" })
  );
  const disabled = resolver(descriptor);
  assert.equal(disabled.availability, "unavailable");
  const disabledBare = resolver(bare);
  assert.equal(disabledBare.availability, "unavailable");
  assert.match(
    String(disabledBare.unavailableReason),
    /not available in the current tool view/
  );
});

test("optional query, read, and catalog arguments are forwarded", async () => {
  const knowledge = knowledgeProvider({
    async search(request) {
      if (request.cursor === "page_2") {
        return completeResult({
          entries: [
            knowledgeEntry({
              id: "entry_2",
              sourceId: "doc",
              title: "Second",
              sourceVersion: "2.0",
              contentHash: "hash_2",
              content: "second",
            }),
          ],
        });
      }
      return completeResult({
        entries: [
          knowledgeEntry({
            id: "entry_1",
            sourceId: "doc",
            title: "First",
            sourceVersion: "1.0",
            contentHash: "hash_1",
            content: "first",
          }),
        ],
        references: [
          documentReference({
            id: "ref_1",
            documentId: "doc",
            version: "1.0",
            section: "rules",
          }),
        ],
        truncated: true,
        nextCursor: "page_2",
      });
    },
    async read(request) {
      return {
        ref: {
          providerId: "knowledge_1",
          documentId: request.ref.documentId,
          version: "1.0",
          section: "rules",
          contentHash: "hash_1",
        },
        entry: knowledgeEntry({
          sourceId: request.ref.documentId,
          title: "First",
          sourceVersion: "1.0",
          contentHash: "hash_1",
          content: "full body",
        }),
        references: [],
        truncated: false,
        nextCursor: "read_2",
      };
    },
  });
  const capability = capabilityProvider({
    async list() {
      return {
        items: [capabilityDescriptor({ id: "skill" })],
        truncated: true,
        nextCursor: "catalog_2",
      };
    },
  });
  const { dispatcher } = setup([knowledge, capability]);

  const [first] = await dispatcher.dispatch(
    [
      toolCall("call_1", "resource__query", {
        source: "knowledge",
        query: "rules",
        providerIds: ["knowledge_1"],
        limit: 2,
      }),
    ],
    testContext()
  );
  assert.equal(first.status, "completed");
  const firstBody = json(first.content);
  const firstEntries = entriesOf(firstBody);
  assert.equal(firstEntries[0].title, "First");
  assert.match(String(firstEntries[0].ref), /^doc_[1-9]\d*$/);
  const references = firstBody.references as Array<Record<string, unknown>>;
  assert.match(String(references[0].ref), /^doc_[1-9]\d*$/);
  assert.equal(references[0].section, "rules");
  assert.match(String(firstBody.nextCursor), /^cur_[1-9]\d*$/);

  const [second] = await dispatcher.dispatch(
    [
      toolCall("call_2", "resource__query", {
        source: "knowledge",
        query: "rules",
        providerIds: ["knowledge_1"],
        limit: 2,
        cursor: String(firstBody.nextCursor),
      }),
    ],
    testContext()
  );
  assert.equal(second.status, "completed");
  assert.equal(entriesOf(json(second.content))[0].title, "Second");

  const [read] = await dispatcher.dispatch(
    [
      toolCall("call_3", "resource__read", {
        ref: String(references[0].ref),
        mode: "latest",
      }),
    ],
    testContext()
  );
  assert.equal(read.status, "completed");
  const readBody = json(read.content);
  assert.equal(
    (readBody.entry as Record<string, unknown>).content,
    "full body"
  );
  assert.match(String(readBody.nextCursor), /^cur_[1-9]\d*$/);

  const [readPage] = await dispatcher.dispatch(
    [
      toolCall("call_3b", "resource__read", {
        providerId: "knowledge_1",
        documentId: "doc",
        mode: "latest",
        cursor: String(readBody.nextCursor),
      }),
    ],
    testContext()
  );
  assert.equal(readPage.status, "completed");

  const [exact] = await dispatcher.dispatch(
    [
      toolCall("call_4", "resource__read", {
        providerId: "knowledge_1",
        documentId: "doc",
      }),
    ],
    testContext()
  );
  assert.equal(exact.status, "completed");

  const [exactRead] = await dispatcher.dispatch(
    [
      toolCall("call_4b", "resource__read", {
        providerId: "knowledge_1",
        documentId: "doc",
        version: "1.0",
        mode: "exact",
      }),
    ],
    testContext()
  );
  assert.equal(exactRead.status, "completed");

  const [catalog] = await dispatcher.dispatch(
    [
      toolCall("call_5", "capability__list", {
        query: "craft",
        tags: ["skill"],
        limit: 2,
      }),
    ],
    testContext()
  );
  assert.equal(catalog.status, "completed");
  const catalogBody = json(catalog.content);
  assert.match(String(catalogBody.nextCursor), /^cur_[1-9]\d*$/);

  const [catalogPage] = await dispatcher.dispatch(
    [
      toolCall("call_6", "capability__list", {
        query: "craft",
        tags: ["skill"],
        limit: 2,
        cursor: String(catalogBody.nextCursor),
      }),
    ],
    testContext()
  );
  assert.equal(catalogPage.status, "completed");
});

test("defensive serialization and handler-error paths stay bounded", async () => {
  const fakeService = {
    access: TOOL_ACCESS,
    createCallContext() {
      return {
        access: TOOL_ACCESS,
        generation: 1,
        requestId: "req",
        signal: new AbortController().signal,
        limits: TEST_LIMITS,
      };
    },
    async query() {
      return {
        entries: [
          resourceEntry({
            id: "bad_ref",
            sourceId: "not-a-canonical-id",
          }),
        ],
        references: [],
        completeness: "complete",
        issues: [],
        truncated: false,
      };
    },
    async read() {
      throw new Error("unexpected read failure");
    },
    async listCapabilities() {
      throw new Error("unexpected catalog failure");
    },
  } as unknown as Parameters<typeof createResourceTools>[0]["service"];

  const registry = createToolRegistry();
  for (const tool of createResourceTools({ service: fakeService })) {
    registry.register(tool);
  }
  const dispatcher = createToolDispatcher({ registry });

  const [query] = await dispatcher.dispatch(
    [
      toolCall("call_1", "resource__query", {
        source: "memory",
        query: "q",
      }),
    ],
    testContext()
  );
  assert.equal(query.status, "completed");
  assert.equal(
    (entriesOf(json(query.content))[0].ref),
    undefined
  );

  const [read] = await dispatcher.dispatch(
    [
      toolCall("call_2", "resource__read", {
        providerId: "memory_1",
        documentId: "doc",
      }),
    ],
    testContext()
  );
  assert.equal(read.status, "failed");
  assert.equal(
    (read.metadata as { errorCode?: string }).errorCode,
    "handler_error"
  );

  const [catalog] = await dispatcher.dispatch(
    [toolCall("call_3", "capability__list", {})],
    testContext()
  );
  assert.equal(catalog.status, "failed");
  assert.equal(
    (catalog.metadata as { errorCode?: string }).errorCode,
    "handler_error"
  );
});

test("non-canonical read identities serialize without a ref", async () => {
  const fakeService = {
    access: TOOL_ACCESS,
    createCallContext() {
      return {
        access: TOOL_ACCESS,
        generation: 1,
        requestId: "req",
        signal: new AbortController().signal,
        limits: TEST_LIMITS,
      };
    },
    async query() {
      return {
        entries: [],
        references: [],
        completeness: "complete",
        issues: [],
        truncated: false,
      };
    },
    async read() {
      return {
        ref: { providerId: "memory_1", documentId: "doc" },
        entry: resourceEntry({ sourceId: "not-canonical" }),
        references: [
          {
            id: "ref",
            source: "knowledge",
            documentId: "not-canonical",
            contentHash: "hash",
          },
        ],
        truncated: false,
      };
    },
    async listCapabilities() {
      return { items: [], truncated: false };
    },
  } as unknown as Parameters<typeof createResourceTools>[0]["service"];
  const registry = createToolRegistry();
  for (const tool of createResourceTools({ service: fakeService })) {
    registry.register(tool);
  }
  const dispatcher = createToolDispatcher({ registry });
  const [result] = await dispatcher.dispatch(
    [
      toolCall("call_1", "resource__read", {
        providerId: "memory_1",
        documentId: "doc",
      }),
    ],
    testContext()
  );
  assert.equal(result.status, "completed");
  const body = json(result.content);
  assert.equal(
    (body.entry as Record<string, unknown>).ref,
    undefined
  );
  const references = body.references as Array<Record<string, unknown>>;
  assert.equal(references[0].ref, undefined);
});

test("short handles round-trip across capability__list and resource__read, and unknown/cross-kind handles fail closed", async () => {
  const handles = createToolHandleStore();
  let availability: "available" | "unavailable" = "available";
  let providerCalls = 0;
  const skillRef = {
    namespace: "minecraft.java",
    skillId: "move.explore_toward",
    version: "1.0.0",
    contentHash: `sha256:${"8".repeat(64)}`,
  };
  const docId = encodeSkillDocumentId(skillRef);
  const cap = capabilityProvider({
    async list() {
      providerCalls += 1;
      return {
        items: [
          capabilityDescriptor({
            id: "skill:explore",
            name: "move.explore_toward",
            description: "Explore along a bearing.",
            availability,
            usage: { type: "tool", executionToolName: "skill__execute" },
            kind: "skill",
            version: "1.0.0",
            documentRef: {
              providerId: "capability_1",
              documentId: docId,
              version: "1.0.0",
              contentHash: skillRef.contentHash,
            },
            skillRef,
          }),
        ],
        completeness: "complete",
        issues: [],
        truncated: false,
      };
    },
    async read(request) {
      providerCalls += 1;
      return {
        ref: request.ref,
        entry: capabilityEntry({
          id: "skill:explore",
          sourceId: docId,
          sourceVersion: "1.0.0",
          content: `Section ${request.ref.section ?? "default"}`,
        }),
        references: [],
        truncated: false,
      };
    },
  });
  const service = serviceFor([cap]);
  const registry = createToolRegistry();
  for (const tool of createResourceTools({
    service,
    worldStateAvailable: true,
    handles,
  })) {
    registry.register(tool);
  }
  const dispatcher = createToolDispatcher({ registry });

  const [listed] = await dispatcher.dispatch(
    [toolCall("c1", "capability__list", { query: "explore", limit: 4 })],
    testContext(),
  );
  assert.equal(listed.status, "completed");
  assert.equal(listed.content.includes("skill.Wy"), false);
  assert.equal(listed.content.includes("sha256:"), false);
  const item = (
    json(listed.content).items as Array<Record<string, unknown>>
  )[0];
  assert.equal(item?.ref, "doc_1");
  assert.equal("doc" in (item ?? {}), false);
  assert.equal(item?.skill, "move.explore_toward");
  assert.deepEqual(handles.resolveSkillRef("move.explore_toward"), skillRef);
  assert.deepEqual(handles.resolveSkillRef("sk_1"), skillRef);

  availability = "unavailable";
  const [relisted] = await dispatcher.dispatch(
    [toolCall("relist", "capability__list", { query: "explore" })], testContext(),
  );
  assert.equal(relisted.status, "completed");
  const [unavailable] = json(relisted.content).items as Array<Record<string, unknown>>;
  assert.equal(unavailable?.availability, "unavailable");
  assert.equal(unavailable.ref, "doc_1");
  assert.equal(activeSkillHandlesSignal(handles, 1000), undefined);
  const [readByRef] = await dispatcher.dispatch(
    [
      toolCall("c2", "resource__read", {
        ref: unavailable.ref,
        section: "inputContract",
      }),
    ],
    testContext(),
  );
  assert.equal(readByRef.status, "completed");
  assert.equal(
    (json(readByRef.content).entry as Record<string, unknown>).content,
    "Section inputContract",
  );

  const [readByStringDocumentRef] = await dispatcher.dispatch(
    [
      toolCall("c3", "resource__read", {
        documentRef: "doc_1",
        section: "overview",
      }),
    ],
    testContext(),
  );
  assert.equal(readByStringDocumentRef.status, "completed");
  assert.equal(
    (json(readByStringDocumentRef.content).entry as Record<string, unknown>)
      .content,
    "Section overview",
  );

  const callsBeforeInvalid = providerCalls;
  const invalidCases: ReadonlyArray<
    readonly [string, string, Record<string, unknown>, RegExp?]
  > = [
    ["unknown doc handle via ref", "resource__read", { ref: "doc_99" }, /handles reset across restarts/],
    ["unknown doc handle via documentRef", "resource__read", { documentRef: "doc_99" }, /handles reset across restarts/],
    ["cross-kind skill handle on read", "resource__read", { ref: "sk_1" }, /skill execution handle for skill__execute/],
    ["cross-kind cursor handle on read", "resource__read", { ref: "cur_1" }, /pagination cursor/],
    ["unknown cursor on read", "resource__read", { ref: "doc_1", cursor: "cur_99" }],
    ["cross-kind doc handle as cursor on read", "resource__read", { ref: "doc_1", cursor: "doc_1" }],
    ["cross-kind skill handle as cursor on query", "resource__query", { source: "capability", query: "explore", cursor: "sk_1" }],
    [
      "unknown cursor on query",
      "resource__query",
      { source: "capability", query: "explore", cursor: "cur_99" },
    ],
    ["unknown cursor on capability__list", "capability__list", { cursor: "cur_99" }],
    ["unknown cursor on world__status", WORLD_STATUS_TOOL_NAME, { cursor: "cur_99" }],
  ];
  for (const [label, toolName, args, pattern] of invalidCases) {
    const [failed] = await dispatcher.dispatch(
      [toolCall(`bad_${label}`, toolName, args)],
      testContext(),
    );
    assert.equal(failed.status, "failed", label);
    assert.equal(
      (failed.metadata as { errorCode?: string }).errorCode,
      "invalid_input",
      label,
    );
    if (pattern !== undefined) {
      assert.match(failed.content, pattern, label);
    }
  }
  assert.equal(
    providerCalls,
    callsBeforeInvalid,
    "unknown handles must fail closed without invoking providers",
  );

  // A raw non-handle cursor passes through to ResourceService for backwards compatibility.
  const [rawCursorResult] = await dispatcher.dispatch(
    [toolCall("raw_cur", "capability__list", { cursor: "ccur_raw_invalid" })],
    testContext(),
  );
  assert.equal(rawCursorResult.status, "failed");
});

test("ResourceService-mediated spatial, cognitive, capability, and worldState queries preserve round-trip refs and strip sha256/Base64 noise", async () => {
  const handles = createToolHandleStore();
  const skillRef = {
    namespace: "minecraft.java",
    skillId: "block.mine",
    version: "1.0.0",
    contentHash: `sha256:${"c".repeat(64)}`,
  };
  const skillDocId = encodeSkillDocumentId(skillRef);
  let lastReadVersion: string | undefined;
  let lastReadHash: string | undefined;

  const spatial: ResourceProvider = {
    id: "mc-spatial",
    kind: "spatial",
    scope: "general",
    async query() {
      return completeResult({
        entries: [
          {
            id: "spatial:mc-spatial:proj_1",
            type: "state",
            source: "spatial",
            // Real spatial adapters set sourceId to providerId, which
            // ResourceService namespaces as a document identity.
            sourceId: "mc-spatial",
            title: "Spatial overview",
            content: "freeRegions=2",
            createdAt: 1_000,
            references: ["mc-spatial:proj_1"],
            provenance: "summary",
            freshness: "recent",
            synthetic: true,
            metadata: {
              spatialRef: {
                providerId: "mc-spatial",
                resourceType: "spatial_projection",
                resourceId: "proj_1",
                revision: "rev-1",
              },
              spatialReadRef: {
                providerId: "mc-spatial",
                documentId: "spatial:proj_1",
                version: "rev-1",
              },
              validity: "current",
            },
          },
        ],
      });
    },
    async read(input) {
      lastReadVersion = input.ref.version;
      lastReadHash = input.ref.contentHash;
      if (input.ref.documentId !== "spatial:proj_1") {
        return null;
      }
      return {
        ref: {
          providerId: "mc-spatial",
          documentId: "spatial:proj_1",
          version: input.ref.version ?? "rev-1",
        },
        entry: {
          id: "spatial:mc-spatial:proj_1:detail",
          type: "state",
          source: "spatial",
          sourceId: "mc-spatial",
          content: "Detailed spatial topology",
          createdAt: 1_000,
          references: ["mc-spatial:proj_1"],
          provenance: "summary",
          freshness: "recent",
          synthetic: true,
        },
        references: [],
        truncated: false,
      };
    },
  };

  const cognitive: CognitiveProvider = {
    id: "cog_1",
    kind: "cognitive",
    scope: "general",
    async query() {
      return completeResult({
        entries: [
          {
            id: "cognitive:cog_1:goal:g1:1",
            type: "state",
            source: "cognitive",
            sourceId: "cog_1",
            sourceVersion: "1",
            title: "Gather wood",
            content: "status=active",
            createdAt: 2_000,
            references: ["cognitive:goal:g1:1"],
            provenance: "summary",
            freshness: "unknown",
            synthetic: true,
            metadata: {
              cognitiveRef: {
                providerId: "cog_1",
                resourceType: "goal",
                resourceId: "g1",
                revision: "1",
              },
              cognitiveReadRef: {
                providerId: "cog_1",
                documentId: "cognitive:goal:g1",
                version: "1",
              },
              evidenceReferences: [
                { providerId: "mem", resourceType: "memory", resourceId: "m1" },
              ],
            },
          },
        ],
      });
    },
    async read(input) {
      if (input.ref.documentId !== "cognitive:goal:g1") {
        return null;
      }
      return {
        ref: {
          providerId: "cog_1",
          documentId: "cognitive:goal:g1",
          version: "1",
        },
        entry: {
          id: "cognitive:cog_1:goal:g1:detail",
          type: "state",
          source: "cognitive",
          sourceId: "cog_1",
          content: "Detailed goal notes",
          createdAt: 2_000,
          references: ["cognitive:goal:g1:1"],
          provenance: "summary",
          freshness: "unknown",
          synthetic: true,
        },
        references: [],
        truncated: false,
      };
    },
  };

  const cap = capabilityProvider({
    async search() {
      return completeResult({
        entries: [
          capabilityEntry({
            id: skillDocId,
            sourceId: skillDocId,
            sourceVersion: "1.0.0",
            contentHash: skillRef.contentHash,
            content: "Mine one block",
            metadata: {
              resourceProviderId: "capability_1",
              documentId: skillDocId,
              skillRef,
              dependencyRefs: [skillRef],
            },
          }),
        ],
      });
    },
    async read(input) {
      if (input.ref.documentId !== skillDocId) {
        return null;
      }
      return {
        ref: {
          providerId: "capability_1",
          documentId: skillDocId,
          version: "1.0.0",
          contentHash: skillRef.contentHash,
        },
        entry: capabilityEntry({
          id: skillDocId,
          sourceId: skillDocId,
          sourceVersion: "1.0.0",
          contentHash: skillRef.contentHash,
          content: "Input schema: { x, y, z }",
          metadata: {
            resourceProviderId: "capability_1",
            documentId: skillDocId,
            skillRef,
            dependencyRefs: [skillRef],
          },
        }),
        references: [],
        truncated: false,
      };
    },
  });

  const world: ResourceProvider = {
    id: "world_1",
    kind: "worldState",
    scope: "general",
    async getCurrentState() {
      return completeResult({
        entries: [
          {
            id: "world:health",
            type: "state",
            source: "world",
            sourceId: "world_1",
            content: "health=20",
            createdAt: 3_000,
            provenance: "source",
            freshness: "current",
          },
        ],
      });
    },
  };

  const service = serviceFor([spatial, cognitive, cap, world]);
  const registry = createToolRegistry();
  for (const tool of createResourceTools({
    service,
    worldStateAvailable: true,
    handles,
  })) {
    registry.register(tool);
  }
  const dispatcher = createToolDispatcher({ registry });

  // Spatial query -> read via short handle, plus anchor override.
  const [spatialQuery] = await dispatcher.dispatch(
    [toolCall("q_sp", "resource__query", { source: "spatial", query: "overworld" })],
    testContext(),
  );
  assert.equal(spatialQuery.status, "completed", spatialQuery.content);
  const spatialEntry = (json(spatialQuery.content).entries as Array<Record<string, unknown>>)[0]!;
  assert.match(String(spatialEntry.ref), /^doc_\d+$/);
  assert.deepEqual(
    (spatialEntry.metadata as Record<string, unknown>).spatialRef,
    {
      providerId: "mc-spatial",
      resourceType: "spatial_projection",
      resourceId: "proj_1",
      revision: "rev-1",
    },
  );
  const [spatialRead] = await dispatcher.dispatch(
    [
      toolCall("r_sp", "resource__read", {
        ref: spatialEntry.ref,
        version: "rev-2",
        contentHash: "sha256:override",
        mode: "latest",
      }),
    ],
    testContext(),
  );
  assert.equal(spatialRead.status, "completed", spatialRead.content);
  assert.equal(lastReadVersion, "rev-2");
  assert.equal(lastReadHash, "sha256:override");
  assert.equal(
    (json(spatialRead.content).entry as Record<string, unknown>).ref,
    undefined,
    "spatial detail entry without spatialReadRef must not emit a bogus sourceId handle",
  );

  // Cognitive query -> read via short handle, keeping cognitiveRef and stripping evidenceReferences.
  const [cogQuery] = await dispatcher.dispatch(
    [toolCall("q_cog", "resource__query", { source: "cognitive", query: "wood" })],
    testContext(),
  );
  assert.equal(cogQuery.status, "completed");
  const cogEntry = (json(cogQuery.content).entries as Array<Record<string, unknown>>)[0]!;
  assert.match(String(cogEntry.ref), /^doc_\d+$/);
  assert.equal("evidenceReferences" in (cogEntry.metadata as Record<string, unknown>), false);
  assert.ok((cogEntry.metadata as Record<string, unknown>).cognitiveRef);
  const [cogRead] = await dispatcher.dispatch(
    [toolCall("r_cog", "resource__read", { ref: cogEntry.ref, mode: "latest" })],
    testContext(),
  );
  assert.equal(cogRead.status, "completed", cogRead.content);
  assert.equal(
    (json(cogRead.content).entry as Record<string, unknown>).content,
    "Detailed goal notes",
  );

  // Capability query -> read projects skillRef -> sk_N with zero sha256 or skill.Wy leak.
  const [capQuery] = await dispatcher.dispatch(
    [toolCall("q_cap", "resource__query", { source: "capability", query: "mine" })],
    testContext(),
  );
  assert.equal(capQuery.status, "completed");
  assert.equal(capQuery.content.includes("sha256:"), false);
  assert.equal(capQuery.content.includes("skill.Wy"), false);
  const capEntry = (json(capQuery.content).entries as Array<Record<string, unknown>>)[0]!;
  assert.match(String(capEntry.ref), /^doc_\d+$/);
  assert.equal(capEntry.skill, "block.mine");
  assert.deepEqual(handles.resolveSkillRef(String(capEntry.skill)), skillRef);
  assert.deepEqual(handles.resolveSkillRef("sk_1"), skillRef);
  const [capRead] = await dispatcher.dispatch(
    [toolCall("r_cap", "resource__read", { ref: capEntry.ref, mode: "exact" })],
    testContext(),
  );
  assert.equal(capRead.status, "completed", capRead.content);
  assert.equal(capRead.content.includes("sha256:"), false);
  assert.equal(capRead.content.includes("skill.Wy"), false);
  assert.equal(
    (json(capRead.content).entry as Record<string, unknown>).skill,
    capEntry.skill,
  );

  // worldState query emits no bogus document ref handle.
  const [worldQuery] = await dispatcher.dispatch(
    [toolCall("q_world", "resource__query", { source: "worldState", query: "health" })],
    testContext(),
  );
  assert.equal(worldQuery.status, "completed");
  const worldEntry = (json(worldQuery.content).entries as Array<Record<string, unknown>>)[0]!;
  assert.equal(worldEntry.ref, undefined);
});

test("provider_not_found diagnostics list available authorized providers for the view", async () => {
  const knowledge = knowledgeProvider({ id: "knowledge_main" });
  const memory = memoryProvider({ id: "memory_main" });
  const { dispatcher } = setup([knowledge, memory]);

  const [badSpatial] = await dispatcher.dispatch(
    [toolCall("q_bad_spatial", "resource__query", { source: "spatial", query: "cave", providerIds: ["memory_main"] })],
    testContext()
  );
  assert.equal(badSpatial.status, "failed");
  assert.match(badSpatial.content, /provider memory_main is not a spatial provider in this view \(no spatial providers are available in this view\)/);

  const [badKnowledge] = await dispatcher.dispatch(
    [toolCall("q_bad_knowledge", "resource__query", { source: "knowledge", query: "recipe", providerIds: ["memory_main"] })],
    testContext()
  );
  assert.equal(badKnowledge.status, "failed");
  assert.match(badKnowledge.content, /provider memory_main is not a knowledge provider in this view \(available knowledge providers: knowledge_main\)/);

  const [badRead] = await dispatcher.dispatch(
    [toolCall("r_bad", "resource__read", { documentRef: { providerId: "unknown_p", documentId: "doc_1", version: "1" }, mode: "exact" })],
    testContext()
  );
  assert.equal(badRead.status, "failed");
  assert.match(badRead.content, /provider unknown_p is not in this view \(available providers: knowledge_main, memory_main\)/);
});
