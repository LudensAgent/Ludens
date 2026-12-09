import assert from "node:assert/strict";
import test from "node:test";

import { createContextEngine } from "@ludensagent/core/context/context-engine.ts";
import { ContextError } from "@ludensagent/core/context/errors.ts";
import { createContextRetriever } from "@ludensagent/core/context/retriever.ts";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import { DEFAULT_FAST_CONTEXT_PROFILE } from "@ludensagent/core/context/types.ts";
import type { ContextRetrievalPlan } from "@ludensagent/core/context/types.ts";
import {
  createResourceService,
} from "@ludensagent/core/extensions/resources.ts";
import { createContextPorts } from "@ludensagent/core/extensions/context-router.ts";
import { encodeDocumentIdentity } from "@ludensagent/core/extensions/validation.ts";
import type { ResourceView } from "@ludensagent/core/extensions/resources.ts";
import type { ResourceProvider } from "@ludensagent/core/extensions/types.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import {
  createInMemoryHarness,
  userMessage,
} from "../session/helpers.ts";
import {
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

function serviceFor(
  viewRef: { current: ResourceView },
  providers: ResourceProvider[],
  limits: Partial<typeof TEST_LIMITS> = {}
) {
  viewRef.current = resourceView(providers);
  return createResourceService({
    access: TEST_ACCESS,
    view: () => viewRef.current,
    limits: { ...TEST_LIMITS, ...limits },
    clock: () => 1_000,
    generateRequestId: () => "req_1",
  });
}

test("the facade omits unavailable sources and maps partial diagnostics", async () => {
  const viewRef = { current: resourceView([]) };
  const knowledge = knowledgeProvider({
    async search() {
      return completeResult({
        entries: [
          knowledgeEntry({ id: "entry_1", sourceId: "intro" }),
        ],
        references: [
          documentReference({ id: "ref_1", documentId: "intro" }),
        ],
        completeness: "partial",
        truncated: true,
        nextCursor: "page_2",
        issues: [
          {
            providerId: "knowledge_1",
            code: "provider_unavailable",
            retryable: true,
            message: "index lag",
          },
        ],
      });
    },
  });
  const second = knowledgeProvider({ id: "knowledge_2" });
  const service = serviceFor(viewRef, [knowledge, second], {
    maxProviders: 1,
  });
  const ports = createContextPorts({
    service,
    isAvailable: (source) => source === "knowledge",
  });

  assert.equal(ports.memory, undefined);
  assert.equal(ports.cognitive, undefined);
  assert.equal(ports.worldState, undefined);
  assert.equal(ports.capability, undefined);
  assert.notEqual(ports.knowledge, undefined);

  const result = await ports.knowledge!.search({ query: "rules" });
  assert.equal(result.entries[0].id.startsWith("res_"), true);
  assert.equal(result.diagnostics?.completeness, "partial");
  assert.deepEqual(result.diagnostics?.failedProviderIds, [
    "knowledge_1",
  ]);
  assert.deepEqual(result.diagnostics?.notQueriedProviderIds, [
    "knowledge_2",
  ]);
  assert.equal(result.diagnostics?.truncated, true);
  assert.equal(result.diagnostics?.nextCursor, undefined);
  assert.ok(
    result.diagnostics?.issues.some(
      (issue) => issue.code === "provider_unavailable"
    )
  );
});

test("the facade reads provider-qualified document identities", async () => {
  const viewRef = { current: resourceView([]) };
  const knowledge = knowledgeProvider({
    async read(request) {
      if (request.ref.documentId === "absent") {
        return null;
      }
      return {
        ref: {
          providerId: "knowledge_1",
          documentId: request.ref.documentId,
          version: "2.0",
        },
        entry: knowledgeEntry({
          id: "entry_1",
          sourceId: request.ref.documentId,
        }),
        references: [],
        truncated: false,
      };
    },
  });
  const service = serviceFor(viewRef, [knowledge]);
  const ports = createContextPorts({ service });
  const documentId = encodeDocumentIdentity("knowledge_1", "intro");

  const entry = await ports.knowledge!.read!(documentId);
  assert.equal(entry?.source, "knowledge");
  assert.match(entry?.id ?? "", /^res_/);
  assert.equal(await ports.knowledge!.read!("unencoded"), null);
  assert.equal(
    await ports.knowledge!.read!(
      encodeDocumentIdentity("knowledge_1", "absent")
    ),
    null
  );
});

test("each port call holds the committed view captured at entry", async () => {
  const viewRef = { current: resourceView([]) };
  const firstProvider = memoryProvider({
    id: "memory_first",
    async search() {
      viewRef.current = resourceView(
        [
          memoryProvider({
            id: "memory_second",
            async search() {
              return completeResult({
                entries: [resourceEntry({ id: "second" })],
              });
            },
          }),
        ],
        2
      );
      return completeResult({
        entries: [resourceEntry({ id: "first" })],
      });
    },
  });
  const service = serviceFor(viewRef, [firstProvider]);
  const ports = createContextPorts({ service });

  const first = await ports.memory!.search({ query: "one" });
  assert.equal(
    first.entries[0].metadata?.resourceProviderId,
    "memory_first"
  );
  const second = await ports.memory!.search({ query: "two" });
  assert.equal(
    second.entries[0].metadata?.resourceProviderId,
    "memory_second"
  );
});

test("P3 builds with partial diagnostics and blocks required partial sources", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_1");
    await base.manager.appendMessages(session.id, [
      userMessage("msg_user", session.id, { content: "go" }),
    ]);
    const knowledge = knowledgeProvider({
      async search() {
        return completeResult({
          entries: [
            knowledgeEntry({
              id: "entry_1",
              sourceId: "intro",
              content: "Observed rule.",
            }),
          ],
          references: [
            documentReference({ id: "ref_1", documentId: "intro" }),
          ],
          completeness: "partial",
          issues: [
            {
              providerId: "knowledge_1",
              code: "provider_unavailable",
              retryable: true,
              message: "index lag",
            },
          ],
        });
      },
    });
    const viewRef = { current: resourceView([]) };
    const service = serviceFor(viewRef, [knowledge]);
    const ports = createContextPorts({
      service,
      isAvailable: (source) => source === "knowledge",
    });
    const engine = createContextEngine({
      sessions: base.manager,
      prompts: {
        systemPrompt: () => "SYSTEM",
        runtimeInstructions: () => "",
      },
      ports,
      validateModelRequest,
      clock: () => 5_000,
      generateMessageId: (() => {
        let next = 0;
        return (prefix) => `${prefix}_${++next}` as never;
      })(),
    });

    const request = (
      plan: ContextRetrievalPlan
    ) => ({
      sessionId: session.id,
      turnId: "turn_1",
      runId: "run_1",
      modelCallId: "mcall_1",
      model: "test-model",
      profile: DEFAULT_FAST_CONTEXT_PROFILE,
      trigger: {
        type: "user_input" as const,
        content: "go",
      },
      focus: {},
      retrievalPlan: plan,
    });

    const built = await engine.buildRequest(request({
      sources: ["knowledge"],
      query: "rules",
    }));
    const rendered = JSON.stringify(built.request.messages);
    assert.match(rendered, /Observed rule\./);
    assert.match(rendered, /Retrieval diagnostic/);
    assert.equal(built.retrievalDiagnostics?.[0].source, "knowledge");
    assert.equal(
      built.trace.retrievalDiagnostics?.[0].completeness,
      "partial"
    );
    assert.equal(built.documentRefs.length, 1);

    await assert.rejects(
      engine.buildRequest(
        request({
          sources: ["knowledge"],
          requiredSources: ["knowledge"],
          query: "rules",
        })
      ),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "provider_required_unavailable");
        return true;
      }
    );
  } finally {
    await base.cleanup();
  }
});

test("the facade exposes authorized sources and routes every method", async () => {
  const viewRef = { current: resourceView([]) };
  const memory = memoryProvider({
    async search() {
      return completeResult({
        entries: [resourceEntry()],
        truncated: true,
        nextCursor: "page_2",
      });
    },
  });
  const knowledge = knowledgeProvider();
  const cognitive = {
    id: "cognitive_1",
    kind: "cognitive" as const,
    scope: "general" as const,
    async query() {
      return completeResult({
        entries: [
          resourceEntry({
            id: "cognitive_entry",
            type: "state",
            source: "cognitive",
          }),
        ],
      });
    },
  };
  const world = {
    id: "world_1",
    kind: "worldState" as const,
    scope: "general" as const,
    async getCurrentState() {
      return completeResult({
        entries: [
          resourceEntry({
            id: "world_entry",
            type: "observation",
            source: "world",
          }),
        ],
      });
    },
  };
  const capability = capabilityProvider({
    async search() {
      return completeResult({ entries: [capabilityEntry()] });
    },
    async read(request) {
      return {
        ref: {
          providerId: "capability_1",
          documentId: request.ref.documentId,
        },
        entry: capabilityEntry({
          sourceId: request.ref.documentId,
        }),
        references: [],
        truncated: false,
      };
    },
  });
  const service = serviceFor(viewRef, [
    memory,
    knowledge,
    cognitive,
    world,
    capability,
  ]);
  const ports = createContextPorts({ service });
  assert.deepEqual(
    Object.keys(ports).sort(),
    [
      "capability",
      "cognitive",
      "knowledge",
      "memory",
      "spatial",
      "worldState",
    ]
  );

  const memoryResult = await ports.memory!.search({ query: "m" });
  assert.equal(memoryResult.entries.length, 1);
  assert.match(
    memoryResult.diagnostics?.nextCursor ?? "",
    /^qcur_/
  );
  const knowledgeResult = await ports.knowledge!.search({ query: "k" });
  assert.equal(knowledgeResult.entries.length, 0);
  const worldResult = await ports.worldState!.getCurrentState({
    query: "w",
  });
  assert.equal(worldResult.entries[0].source, "world");
  const cognitiveResult = await ports.cognitive!.query({ query: "c" });
  assert.equal(cognitiveResult.entries[0].source, "cognitive");
  const capabilityResult = await ports.capability!.search({ query: "s" });
  assert.equal(capabilityResult.entries[0].source, "skill");
  const read = await ports.capability!.read!(
    encodeDocumentIdentity("capability_1", "skill_doc")
  );
  assert.equal(read?.source, "skill");

  const hidden = createContextPorts({
    service,
    isAvailable: () => false,
  });
  assert.equal(hidden.memory, undefined);
  assert.equal(hidden.knowledge, undefined);
  assert.equal(hidden.worldState, undefined);
  assert.equal(hidden.spatial, undefined);
  assert.equal(hidden.cognitive, undefined);
  assert.equal(hidden.capability, undefined);
});

test("diagnostics are emitted for truncation, issues, and cursors", async () => {
  const cases: Array<{
    name: string;
    result: {
      entries: never[];
      references: never[];
      completeness: "complete" | "partial";
      issues: Array<{
        providerId: string;
        code: string;
        retryable: boolean;
        message: string;
      }>;
      truncated: boolean;
      nextCursor?: string;
    };
    check: (diagnostics: {
      issues: Array<{ code: string }>;
      truncated: boolean;
      nextCursor?: string;
    }) => void;
  }> = [
    {
      name: "issues only",
      result: {
        entries: [],
        references: [],
        completeness: "complete",
        issues: [
          {
            providerId: "memory_1",
            code: "provider_partial",
            retryable: true,
            message: "lag",
          },
        ],
        truncated: false,
      },
      check: (diagnostics) =>
        assert.equal(diagnostics.issues[0].code, "provider_partial"),
    },
    {
      name: "cursor only",
      result: {
        entries: [],
        references: [],
        completeness: "complete",
        issues: [],
        truncated: false,
        nextCursor: "cursor",
      },
      check: (diagnostics) =>
        assert.equal(diagnostics.nextCursor, "cursor"),
    },
    {
      name: "truncated only",
      result: {
        entries: [],
        references: [],
        completeness: "complete",
        issues: [],
        truncated: true,
      },
      check: (diagnostics) =>
        assert.equal(diagnostics.truncated, true),
    },
  ];
  for (const item of cases) {
    const service = {
      access: TEST_ACCESS,
      createCallContext: () => ({
        access: TEST_ACCESS,
        generation: 1,
        requestId: "req",
        signal: new AbortController().signal,
        limits: TEST_LIMITS,
      }),
      async query() {
        return item.result;
      },
      async read() {
        return null;
      },
      async listCapabilities() {
        return { items: [], truncated: false };
      },
    };
    const ports = createContextPorts({ service });
    const result = await ports.memory!.search({ query: "q" });
    assert.notEqual(result.diagnostics, undefined, item.name);
    item.check(result.diagnostics!);
  }
});

test("port availability is resolved at each access", async () => {
  let available = false;
  const viewRef = { current: resourceView([memoryProvider()]) };
  const service = serviceFor(viewRef, [memoryProvider()]);
  const ports = createContextPorts({
    service,
    isAvailable: () => available,
  });
  assert.equal(ports.memory, undefined);
  available = true;
  assert.notEqual(ports.memory, undefined);
  const result = await ports.memory!.search({ query: "q" });
  assert.equal(result.entries.length, 0);
});

test("only failed providers are listed as failed; partial issues stay evidence", async () => {
  const service = {
    access: TEST_ACCESS,
    createCallContext: () => ({
      access: TEST_ACCESS,
      generation: 1,
      requestId: "req",
      signal: new AbortController().signal,
      limits: TEST_LIMITS,
    }),
    async query() {
      return {
        entries: [],
        references: [],
        completeness: "partial" as const,
        issues: [
          {
            providerId: "memory_failed",
            code: "provider_unavailable",
            retryable: true,
            message: "down",
          },
          {
            providerId: "memory_partial",
            code: "provider_partial",
            retryable: true,
            message: "lag",
          },
          {
            providerId: "memory_skipped",
            code: "provider_not_queried",
            retryable: false,
            message: "skipped",
          },
        ],
        truncated: false,
      };
    },
    async read() {
      return null;
    },
    async listCapabilities() {
      return { items: [], truncated: false };
    },
  };
  const ports = createContextPorts({ service });
  const result = await ports.memory!.search({ query: "q" });
  assert.deepEqual(result.diagnostics?.failedProviderIds, [
    "memory_failed",
  ]);
  assert.deepEqual(result.diagnostics?.notQueriedProviderIds, [
    "memory_skipped",
  ]);
  assert.equal(result.diagnostics?.issues.length, 3);
});

test("a P7 cancellation rejects required retrieval as cancelled", async () => {
  const memory = memoryProvider({
    async search() {
      throw new ExtensionError("cancelled", "provider stopped");
    },
  });
  const viewRef = { current: resourceView([memory]) };
  const service = serviceFor(viewRef, [memory]);
  const ports = createContextPorts({ service });
  const retriever = createContextRetriever({ ports });
  await assert.rejects(
    retriever.retrieve({
      sessionId: "ses_1",
      plan: {
        sources: ["memory"],
        requiredSources: ["memory"],
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof ContextError);
      assert.equal(error.code, "cancelled");
      return true;
    }
  );
});
