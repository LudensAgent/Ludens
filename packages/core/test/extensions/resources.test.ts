import assert from "node:assert/strict";
import test from "node:test";

import {
  ExtensionError,
  isExtensionError,
} from "@ludensagent/core/extensions/errors.ts";
import type { ExtensionErrorCode } from "@ludensagent/core/extensions/errors.ts";
import { createResourceService } from "@ludensagent/core/extensions/resources.ts";
import { decodeResourceIdentity } from "@ludensagent/core/extensions/validation.ts";
import type {
  CapabilityDescriptor,
  ResourceAccessContext,
  ResourceProvider,
  ResourceQueryLimits,
  ResourceQueryResult,
} from "@ludensagent/core/extensions/types.ts";
import type { ResourceView } from "@ludensagent/core/extensions/resources.ts";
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

interface ServiceHarness {
  service: ReturnType<typeof createResourceService>;
  setView(view: ResourceView): void;
}

function makeService(
  providers: ResourceProvider[],
  options: {
    access?: ResourceAccessContext;
    limits?: Partial<ResourceQueryLimits>;
    resolveCapability?: (
      descriptor: CapabilityDescriptor
    ) => CapabilityDescriptor;
  } = {}
): ServiceHarness {
  let view = resourceView(providers);
  const service = createResourceService({
    access: options.access ?? TEST_ACCESS,
    view: () => view,
    limits: { ...TEST_LIMITS, ...options.limits },
    clock: () => 1_000,
    generateRequestId: () => "req_1",
    ...(options.resolveCapability === undefined
      ? {}
      : { resolveCapability: options.resolveCapability }),
  });
  return {
    service,
    setView(next) {
      view = next;
    },
  };
}

async function expectResourceError(
  promise: Promise<unknown>,
  code: ExtensionErrorCode,
  label: string
): Promise<ExtensionError> {
  let captured: ExtensionError | undefined;
  await assert.rejects(
    promise,
    (error: unknown) => {
      assert.ok(isExtensionError(error), label);
      assert.equal(error.code, code, label);
      captured = error;
      return true;
    },
    label
  );
  assert.notEqual(captured, undefined, label);
  return captured!;
}

test("query dispatches by kind and namespaces provider identities", async () => {
  let memoryCalls = 0;
  let knowledgeCalls = 0;
  const memory = memoryProvider({
    async search() {
      memoryCalls += 1;
      return completeResult({ entries: [resourceEntry()] });
    },
  });
  const knowledge = knowledgeProvider({
    async search() {
      knowledgeCalls += 1;
      return completeResult({
        entries: [knowledgeEntry()],
        references: [documentReference()],
      });
    },
  });
  const { service } = makeService([memory, knowledge]);

  const result = await service.query(
    { source: "memory", query: "wolf" },
    service.createCallContext()
  );
  assert.equal(memoryCalls, 1);
  assert.equal(knowledgeCalls, 0);
  assert.equal(result.entries.length, 1);
  assert.match(result.entries[0].id, /^res_/);
  assert.equal(
    result.entries[0].metadata?.resourceProviderId,
    "memory_1"
  );
  assert.equal(result.completeness, "complete");
  assert.deepEqual(result.issues, []);
});

test("partial provider failure keeps entries; all failures are unavailable", async () => {
  const good = knowledgeProvider({
    id: "knowledge_good",
    async search() {
      return completeResult({ entries: [knowledgeEntry()] });
    },
  });
  const bad = knowledgeProvider({
    id: "knowledge_bad",
    async search() {
      throw new Error("index down");
    },
  });
  const { service } = makeService([good, bad]);

  const partial = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  assert.equal(partial.completeness, "partial");
  assert.equal(partial.entries.length, 1);
  assert.ok(
    partial.issues.some(
      (item) =>
        item.providerId === "knowledge_bad" &&
        item.code === "provider_unavailable"
    )
  );

  const failing = makeService([bad]).service;
  const error = await expectResourceError(
    failing.query(
      { source: "knowledge", query: "rules" },
      failing.createCallContext()
    ),
    "provider_unavailable",
    "all providers failed"
  );
  const details = error.details?.issues;
  assert.ok(Array.isArray(details));
  assert.equal(
    (details[0] as { providerId: string }).providerId,
    "knowledge_bad"
  );
});

test("query cancellation and timeout do not return a fake completion", async () => {
  const slow = knowledgeProvider({
    async search() {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return completeResult({ entries: [knowledgeEntry()] });
    },
  });

  const cancelledHarness = makeService([slow]);
  const controller = new AbortController();
  const call = cancelledHarness.service.createCallContext(controller.signal);
  controller.abort();
  await expectResourceError(
    cancelledHarness.service.query(
      { source: "knowledge", query: "rules" },
      call
    ),
    "cancelled",
    "pre-aborted call"
  );

  const timeoutHarness = makeService([slow], { limits: { timeoutMs: 10 } });
  const error = await expectResourceError(
    timeoutHarness.service.query(
      { source: "knowledge", query: "rules" },
      timeoutHarness.service.createCallContext()
    ),
    "provider_unavailable",
    "timed out provider"
  );
  const issues = error.details?.issues as Array<{ code: string }>;
  assert.equal(issues[0].code, "provider_timeout");
});

test("provider concurrency is bounded", async () => {
  let active = 0;
  let maxActive = 0;
  const providers = Array.from({ length: 4 }, (_, index) =>
    memoryProvider({
      id: `memory_${index}`,
      async search() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return completeResult({
          entries: [resourceEntry({ id: `entry_${index}` })],
        });
      },
    })
  );
  const { service } = makeService(providers, {
    limits: { maxProviders: 4, maxConcurrent: 2 },
  });
  const result = await service.query(
    { source: "memory", query: "anything" },
    service.createCallContext()
  );
  assert.equal(result.entries.length, 4);
  assert.ok(maxActive <= 2, `max concurrency was ${maxActive}`);
});

test("item, content, provider, and response limits are visible", async () => {
  const many = knowledgeProvider({
    async search() {
      return completeResult({
        entries: Array.from({ length: 3 }, (_, index) =>
          knowledgeEntry({
            id: `entry_${index}`,
            content: "0123456789",
          })
        ),
      });
    },
  });
  const itemHarness = makeService([many], { limits: { maxItems: 2 } });
  const itemPage = await itemHarness.service.query(
    { source: "knowledge", query: "rules" },
    itemHarness.service.createCallContext()
  );
  assert.equal(itemPage.entries.length, 2);
  assert.equal(itemPage.truncated, true);

  const contentHarness = makeService([many], {
    limits: { maxContentChars: 15 },
  });
  const contentPage = await contentHarness.service.query(
    { source: "knowledge", query: "rules" },
    contentHarness.service.createCallContext()
  );
  assert.equal(contentPage.entries.length, 1);
  assert.equal(contentPage.truncated, true);

  const second = knowledgeProvider({ id: "knowledge_2" });
  const providerHarness = makeService([many, second], {
    limits: { maxProviders: 1 },
  });
  const providerPage = await providerHarness.service.query(
    { source: "knowledge", query: "rules" },
    providerHarness.service.createCallContext()
  );
  assert.equal(providerPage.completeness, "partial");
  assert.equal(providerPage.truncated, true);
  assert.ok(
    providerPage.issues.some((item) => item.code === "provider_not_queried")
  );

  const byteHarness = makeService([many], {
    limits: { maxResponseBytes: 250 },
  });
  const bytePage = await byteHarness.service.query(
    { source: "knowledge", query: "rules" },
    byteHarness.service.createCallContext()
  );
  assert.ok(bytePage.entries.length < 3);
  assert.ok(
    bytePage.issues.some((item) => item.code === "query_budget_exceeded")
  );
});

test("byte-budget trimming drops references from providers without entries", async () => {
  const first = knowledgeProvider({
    id: "knowledge_a",
    async search() {
      return completeResult({
        entries: [
          knowledgeEntry({
            id: "entry_a",
            sourceId: "doc_a",
            content: "a".repeat(1_200),
          }),
        ],
        references: [
          documentReference({
            id: "ref_a",
            documentId: "doc_a",
            contentHash: "hash_a",
          }),
        ],
      });
    },
  });
  const second = knowledgeProvider({
    id: "knowledge_b",
    async search() {
      return completeResult({
        entries: [
          knowledgeEntry({
            id: "entry_b",
            sourceId: "doc_b",
            content: "b".repeat(1_200),
          }),
        ],
        references: [
          documentReference({
            id: "ref_b",
            documentId: "doc_b",
            contentHash: "hash_b",
          }),
        ],
      });
    },
  });
  const { service } = makeService([first, second], {
    limits: { maxResponseBytes: 2_400 },
  });

  const result = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  assert.equal(result.entries.length, 1);
  assert.equal(
    result.references.length,
    1,
    "references belong only to providers with accepted entries"
  );
  assert.deepEqual(
    decodeResourceIdentity(result.entries[0]?.sourceId),
    { kind: "document", providerId: "knowledge_a", key: "doc_a" },
    "the retained entry belongs to the first provider"
  );
  assert.deepEqual(
    decodeResourceIdentity(result.references[0]?.documentId),
    { kind: "document", providerId: "knowledge_a", key: "doc_a" },
    "the retained reference belongs to the same provider as the entry"
  );
  assert.equal(result.truncated, true);
});

test("entry trimming does not pay for another provider's references", async () => {
  const small = knowledgeProvider({
    id: "knowledge_a",
    async search() {
      return completeResult({
        entries: [knowledgeEntry({ id: "entry_a", sourceId: "doc_a" })],
        references: [
          documentReference({ id: "ref_a", documentId: "doc_a" }),
        ],
      });
    },
  });
  const heavyDocuments = Array.from(
    { length: 200 },
    (_, index) => `doc_b_${index}`
  );
  const referenceHeavy = knowledgeProvider({
    id: "knowledge_b",
    async search() {
      return completeResult({
        entries: [
          knowledgeEntry({
            id: "entry_b",
            sourceId: "doc_b",
            references: heavyDocuments,
          }),
        ],
        references: heavyDocuments.map((documentId, index) =>
          documentReference({
            id: `ref_b_${index}`,
            documentId,
            contentHash: `hash_b_${index}`,
          })
        ),
      });
    },
  });
  const { service } = makeService([small, referenceHeavy], {
    limits: { maxResponseBytes: 5_000 },
  });

  const result = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  assert.equal(
    result.entries.length,
    1,
    "the entry is affordable once the removed provider's references are gone"
  );
  assert.equal(result.references.length, 1);
  assert.deepEqual(
    decodeResourceIdentity(result.references[0]?.documentId),
    { kind: "document", providerId: "knowledge_a", key: "doc_a" }
  );
});

test("same-provider references follow document linkage", async () => {
  const provider = knowledgeProvider({
    async search() {
      return completeResult({
        entries: [
          knowledgeEntry({
            id: "entry_1",
            sourceId: "doc_1",
            content: "a".repeat(1_200),
          }),
          knowledgeEntry({
            id: "entry_2",
            sourceId: "doc_2",
            content: "b".repeat(1_200),
          }),
        ],
        references: [
          documentReference({ id: "ref_1", documentId: "doc_1" }),
          documentReference({ id: "ref_2", documentId: "doc_2" }),
        ],
      });
    },
  });
  const { service } = makeService([provider], {
    limits: { maxResponseBytes: 2_400 },
  });

  const result = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  assert.equal(result.entries.length, 1);
  assert.deepEqual(
    result.references
      .map((reference) => decodeResourceIdentity(reference.documentId))
      .map((identity) => identity?.key),
    ["doc_1"],
    "a reference for a removed document is not retained by provider identity alone"
  );
});

test("associated and shared document references survive trimming", async () => {
  const provider = knowledgeProvider({
    async search() {
      return completeResult({
        entries: [
          knowledgeEntry({
            id: "entry_1",
            sourceId: "doc_1",
            references: ["doc_2", "doc_shared"],
            content: "a".repeat(1_200),
          }),
          knowledgeEntry({
            id: "entry_2",
            sourceId: "doc_2",
            references: ["doc_shared"],
            content: "b".repeat(1_200),
          }),
        ],
        references: [
          documentReference({ id: "ref_1", documentId: "doc_1" }),
          documentReference({ id: "ref_2", documentId: "doc_2" }),
          documentReference({
            id: "ref_shared",
            documentId: "doc_shared",
          }),
        ],
      });
    },
  });
  const { service } = makeService([provider], {
    limits: { maxResponseBytes: 3_200 },
  });

  const result = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  assert.equal(result.entries.length, 1);
  assert.deepEqual(
    result.references
      .map((reference) => decodeResourceIdentity(reference.documentId))
      .map((identity) => identity?.key)
      .sort(),
    ["doc_1", "doc_2", "doc_shared"],
    "associated and shared references linked by the retained entry stay"
  );
});

test("the same local document id from two providers never collides", async () => {
  const first = knowledgeProvider({
    id: "knowledge_a",
    async search() {
      return completeResult({
        entries: [knowledgeEntry({ id: "entry", sourceId: "intro" })],
        references: [
          documentReference({ id: "ref", documentId: "intro" }),
        ],
      });
    },
  });
  const second = knowledgeProvider({
    id: "knowledge_b",
    async search() {
      return completeResult({
        entries: [knowledgeEntry({ id: "entry", sourceId: "intro" })],
        references: [
          documentReference({ id: "ref", documentId: "intro" }),
        ],
      });
    },
  });
  const { service } = makeService([first, second]);
  const result = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );

  assert.equal(result.entries.length, 2);
  assert.notEqual(result.entries[0].id, result.entries[1].id);
  assert.equal(result.references.length, 2);
  assert.notEqual(
    result.references[0].documentId,
    result.references[1].documentId
  );
  assert.deepEqual(
    new Set(result.entries.map((entry) => entry.sourceId)),
    new Set(result.references.map((reference) => reference.documentId))
  );
});

test("adapter providers stay hidden outside the matching binding", async () => {
  const adapterProvider = memoryProvider({
    id: "memory_adapter",
    scope: "adapter",
    adapterId: "adapter_a",
  });
  const general = makeService([adapterProvider]);
  await expectResourceError(
    general.service.query(
      { source: "memory", query: "base" },
      general.service.createCallContext()
    ),
    "provider_not_found",
    "general access"
  );
  await expectResourceError(
    general.service.query(
      { source: "memory", query: "base", providerIds: ["memory_adapter"] },
      general.service.createCallContext()
    ),
    "resource_access_denied",
    "explicit unauthorized provider"
  );

  const bound = makeService([adapterProvider], {
    access: {
      ...TEST_ACCESS,
      binding: {
        adapterId: "adapter_a",
        worldKey: "world_1",
        executionBindingKey: "bind_1",
      },
    },
  });
  const result = await bound.service.query(
    { source: "memory", query: "base" },
    bound.service.createCallContext()
  );
  assert.equal(result.entries.length, 0);
  assert.equal(result.completeness, "complete");
});

test("providerIds can only narrow the authorized set", async () => {
  const { service } = makeService([memoryProvider()]);
  await expectResourceError(
    service.query(
      { source: "memory", query: "q", providerIds: ["missing"] },
      service.createCallContext()
    ),
    "provider_not_found",
    "unknown provider id"
  );
});

test("provider cursors resume pages and reject stale bindings", async () => {
  const requests: Array<string | undefined> = [];
  const provider = knowledgeProvider({
    async search(request) {
      requests.push(request.cursor);
      const second = request.cursor === "page_2";
      return completeResult({
        entries: [
          knowledgeEntry({ id: second ? "entry_2" : "entry_1" }),
        ],
        truncated: !second,
        ...(second ? {} : { nextCursor: "page_2" }),
      });
    },
  });
  const harness = makeService([provider]);
  const first = await harness.service.query(
    { source: "knowledge", query: "rules" },
    harness.service.createCallContext()
  );
  assert.notEqual(first.nextCursor, undefined);
  assert.equal(first.truncated, true);

  const second = await harness.service.query(
    {
      source: "knowledge",
      query: "rules",
      cursor: first.nextCursor,
    },
    harness.service.createCallContext()
  );
  assert.deepEqual(requests, [undefined, "page_2"]);
  assert.equal(second.entries.length, 1);
  assert.equal(second.nextCursor, undefined);

  await assert.rejects(
    harness.service.query(
      { source: "knowledge", query: "different", cursor: first.nextCursor },
      harness.service.createCallContext()
    ),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "invalid_input");
      assert.match(error.message, /resource query cursor does not match this query/);
      assert.match(error.message, /omit cursor/i);
      return true;
    }
  );
  await assert.rejects(
    harness.service.query(
      { source: "worldState", query: "rules", cursor: first.nextCursor },
      harness.service.createCallContext()
    ),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "invalid_input");
      assert.match(error.message, /source changed/i);
      assert.match(error.message, /omit cursor/i);
      return true;
    }
  );
  await expectResourceError(
    harness.service.query(
      { source: "knowledge", query: "rules", cursor: "qcur_garbage" },
      harness.service.createCallContext()
    ),
    "invalid_input",
    "malformed cursor"
  );

  harness.setView(resourceView([provider], 2));
  await expectResourceError(
    harness.service.query(
      { source: "knowledge", query: "rules", cursor: first.nextCursor },
      harness.service.createCallContext()
    ),
    "stale_resource_view",
    "cursor generation mismatch"
  );
});

test("read routes exactly and enforces version, null, and support", async () => {
  const reads: string[] = [];
  const knowledge = knowledgeProvider({
    async read(request) {
      reads.push(`${request.mode}:${request.ref.version ?? "none"}`);
      return {
        ref: {
          providerId: "knowledge_1",
          documentId: request.ref.documentId,
          version: "2.0",
        },
        entry: knowledgeEntry({ sourceId: request.ref.documentId }),
        references: [],
        truncated: false,
      };
    },
  });
  const harness = makeService([knowledge, memoryProvider()]);
  const call = harness.service.createCallContext();

  await expectResourceError(
    harness.service.read(
      {
        ref: {
          providerId: "knowledge_1",
          documentId: "intro",
          version: "1.0",
        },
        mode: "exact",
      },
      call
    ),
    "resource_version_changed",
    "exact version changed"
  );

  const latest = await harness.service.read(
    {
      ref: { providerId: "knowledge_1", documentId: "intro" },
      mode: "latest",
    },
    call
  );
  assert.equal(latest?.ref.version, "2.0");
  assert.match(latest?.entry.id ?? "", /^res_/);

  await expectResourceError(
    harness.service.read(
      {
        ref: { providerId: "memory_1", documentId: "intro" },
        mode: "latest",
      },
      call
    ),
    "unsupported_operation",
    "memory provider does not read"
  );
  await expectResourceError(
    harness.service.read(
      {
        ref: { providerId: "missing", documentId: "intro" },
        mode: "latest",
      },
      call
    ),
    "provider_not_found",
    "missing provider"
  );

  const missing = makeService([
    knowledgeProvider({
      async read() {
        return null;
      },
    }),
  ]).service;
  assert.equal(
    await missing.read(
      {
        ref: { providerId: "knowledge_1", documentId: "absent" },
        mode: "latest",
      },
      missing.createCallContext()
    ),
    null
  );

  const long = makeService(
    [
      knowledgeProvider({
        async read(request) {
          return {
            ref: {
              providerId: "knowledge_1",
              documentId: request.ref.documentId,
            },
            entry: knowledgeEntry({
              content: "abcdef",
              sourceId: request.ref.documentId,
            }),
            references: [],
            truncated: false,
            nextCursor: "ignored",
          };
        },
      }),
    ],
    { limits: { maxReadChars: 3 } }
  ).service;
  const excerpt = await long.read(
    {
      ref: { providerId: "knowledge_1", documentId: "intro" },
      mode: "latest",
    },
    long.createCallContext()
  );
  assert.equal(excerpt?.truncated, true);
  assert.equal(excerpt?.nextCursor, undefined);
  assert.equal(excerpt?.entry.content, "abc");
});

test("capability listing filters, qualifies ids, and reports partial pages", async () => {
  const provider = capabilityProvider({
    async list() {
      return {
        items: [
          capabilityDescriptor({
            id: "guide_1",
            name: "Guide",
            tags: ["craft"],
          }),
          capabilityDescriptor({
            id: "tool_1",
            name: "Mine",
            kind: "tool",
            usage: { type: "tool", executionToolName: "game__mine" },
          }),
        ],
        truncated: false,
      };
    },
  });
  const harness = makeService([provider], {
    resolveCapability(descriptor) {
      return descriptor.usage.type === "tool"
        ? {
            ...descriptor,
            availability: "unavailable",
            unavailableReason: "execution tool is not registered",
          }
        : descriptor;
    },
  });
  const page = await harness.service.listCapabilities(
    { query: "guide" },
    harness.service.createCallContext()
  );
  assert.equal(page.items.length, 1);
  assert.match(page.items[0].id, /^res_/);
  assert.equal(page.items[0].ownerId, "capability_1");

  const tagged = await harness.service.listCapabilities(
    { tags: ["craft"] },
    harness.service.createCallContext()
  );
  assert.equal(tagged.items.length, 1);
  assert.equal(tagged.items[0].name, "Guide");

  const all = await harness.service.listCapabilities(
    {},
    harness.service.createCallContext()
  );
  assert.equal(all.items.length, 2);
  assert.equal(
    all.items.find((item) => item.name === "Mine")?.availability,
    "unavailable"
  );

  const noList = makeService([capabilityProvider()]).service;
  await expectResourceError(
    noList.listCapabilities({}, noList.createCallContext()),
    "unsupported_operation",
    "provider without list"
  );

  const failing = makeService([
    capabilityProvider({
      async list() {
        throw new Error("catalog down");
      },
    }),
  ]).service;
  await expectResourceError(
    failing.listCapabilities({}, failing.createCallContext()),
    "provider_unavailable",
    "catalog failure"
  );
});

test("capability entries stay available as search results", async () => {
  const provider = capabilityProvider({
    async search() {
      return completeResult({ entries: [capabilityEntry()] });
    },
  });
  const { service } = makeService([provider]);
  const result = await service.query(
    { source: "capability", query: "guide" },
    service.createCallContext()
  );
  assert.equal(result.entries[0].source, "skill");
});

test("provider partial completeness is preserved in the aggregate", async () => {
  const provider = knowledgeProvider({
    async search() {
      return completeResult({
        entries: [knowledgeEntry()],
        completeness: "partial",
        issues: [
          {
            providerId: "knowledge_1",
            code: "stale_index",
            retryable: true,
            message: "index is behind",
          },
        ],
      });
    },
  });
  const { service } = makeService([provider]);
  const result: ResourceQueryResult = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  assert.equal(result.completeness, "partial");
  assert.ok(
    result.issues.some((item) => item.code === "stale_index")
  );
  assert.ok(
    result.issues.some((item) => item.code === "provider_partial")
  );
});

test("fixed inputs produce deterministic query output", async () => {
  const provider = knowledgeProvider({
    async search() {
      return completeResult({
        entries: [
          knowledgeEntry({ id: "entry_1", sourceId: "intro" }),
          knowledgeEntry({ id: "entry_2", sourceId: "intro" }),
        ],
        references: [
          documentReference({ id: "ref", documentId: "intro" }),
        ],
      });
    },
  });
  const { service } = makeService([provider]);
  const first = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  const second = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  assert.deepEqual(second, first);
});

test("forged call limits and oversized cursors are rejected", async () => {
  const { service } = makeService([memoryProvider()]);
  const call = service.createCallContext();
  await expectResourceError(
    service.query(
      { source: "memory", query: "q" },
      {
        ...call,
        limits: { ...call.limits, maxItems: 999 },
      }
    ),
    "resource_access_denied",
    "forged limits"
  );
  await expectResourceError(
    service.query(
      { source: "memory", query: "q", cursor: `qcur_${"x".repeat(256_001)}` },
      service.createCallContext()
    ),
    "invalid_input",
    "oversized query cursor"
  );

  const capability = makeService([
    capabilityProvider({
      async list() {
        return { items: [], truncated: false };
      },
    }),
  ]).service;
  await expectResourceError(
    capability.listCapabilities(
      { cursor: `ccur_${"x".repeat(256_001)}` },
      capability.createCallContext()
    ),
    "invalid_input",
    "oversized capability cursor"
  );
});

test("default clock and request id generation are usable", async () => {
  const viewRef = { current: resourceView([memoryProvider()]) };
  const service = createResourceService({
    access: TEST_ACCESS,
    view: () => viewRef.current,
  });
  const call = service.createCallContext();
  assert.equal(typeof call.requestId, "string");
  assert.ok(call.requestId.length > 0);
  const result = await service.query(
    { source: "memory", query: "q" },
    call
  );
  assert.equal(result.completeness, "complete");
});

test("per-provider page budgets bound each provider", async () => {
  const limits: Array<number | undefined> = [];
  const make = (id: string) =>
    knowledgeProvider({
      id,
      async search(request) {
        limits.push(request.limit);
        return completeResult({
          entries: [knowledgeEntry({ id: `${id}_entry` })],
        });
      },
    });
  const { service } = makeService([make("knowledge_a"), make("knowledge_b")], {
    limits: { maxItems: 4 },
  });
  await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  assert.deepEqual([...limits].sort(), [2, 2]);
});

test("cursors bind the committed catalog revision", async () => {
  const provider = knowledgeProvider({
    async search(request) {
      const second = request.cursor === "page_2";
      return completeResult({
        entries: [knowledgeEntry({ id: second ? "entry_2" : "entry_1" })],
        ...(second ? {} : { nextCursor: "page_2" }),
      });
    },
  });
  const viewRef = { current: resourceView([provider]) };
  const service = createResourceService({
    access: TEST_ACCESS,
    view: () => viewRef.current,
    limits: TEST_LIMITS,
    clock: () => 1_000,
    generateRequestId: () => "req_1",
  });
  const first = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  viewRef.current = {
    ...viewRef.current,
    info: {
      ...viewRef.current.info,
      catalogRevision: "changed",
    },
  };
  await expectResourceError(
    service.query(
      { source: "knowledge", query: "rules", cursor: first.nextCursor },
      service.createCallContext()
    ),
    "stale_resource_view",
    "cursor catalog revision"
  );
});

test("read cursors bind target, generation, and exact anchors", async () => {
  const providerCursors: Array<string | undefined> = [];
  const provider = knowledgeProvider({
    async read(request) {
      providerCursors.push(request.cursor);
      return {
        ref: {
          providerId: "knowledge_1",
          documentId: request.ref.documentId,
        },
        entry: knowledgeEntry({ sourceId: request.ref.documentId }),
        references: [],
        truncated: false,
        nextCursor: "provider_page",
      };
    },
  });
  const viewRef = { current: resourceView([provider]) };
  const service = createResourceService({
    access: TEST_ACCESS,
    view: () => viewRef.current,
    limits: TEST_LIMITS,
    clock: () => 1_000,
    generateRequestId: () => "req_1",
  });
  const first = await service.read(
    {
      ref: { providerId: "knowledge_1", documentId: "doc" },
      mode: "latest",
    },
    service.createCallContext()
  );
  assert.match(first?.nextCursor ?? "", /^rcur_/);
  assert.deepEqual(providerCursors, [undefined]);

  const second = await service.read(
    {
      ref: { providerId: "knowledge_1", documentId: "doc" },
      mode: "latest",
      cursor: first?.nextCursor,
    },
    service.createCallContext()
  );
  assert.notEqual(second, null);
  assert.deepEqual(providerCursors, [undefined, "provider_page"]);

  await expectResourceError(
    service.read(
      {
        ref: { providerId: "knowledge_1", documentId: "other" },
        mode: "latest",
        cursor: first?.nextCursor,
      },
      service.createCallContext()
    ),
    "invalid_input",
    "read cursor document mismatch"
  );
  await expectResourceError(
    service.read(
      {
        ref: { providerId: "knowledge_1", documentId: "doc" },
        mode: "exact",
      },
      service.createCallContext()
    ),
    "invalid_input",
    "exact anchor required"
  );

  viewRef.current = resourceView([provider], 2);
  await expectResourceError(
    service.read(
      {
        ref: { providerId: "knowledge_1", documentId: "doc" },
        mode: "latest",
        cursor: first?.nextCursor,
      },
      service.createCallContext()
    ),
    "stale_resource_view",
    "read cursor generation"
  );
});

test("read responses respect the byte budget", async () => {
  const provider = knowledgeProvider({
    async read(request) {
      return {
        ref: {
          providerId: "knowledge_1",
          documentId: request.ref.documentId,
        },
        entry: knowledgeEntry({
          sourceId: request.ref.documentId,
          content: "x".repeat(3_000),
        }),
        references: Array.from({ length: 20 }, (_, index) =>
          documentReference({
            id: `ref_${index}`,
            documentId: `doc_${index}`,
          })
        ),
        truncated: false,
      };
    },
  });
  const { service } = makeService([provider], {
    limits: { maxResponseBytes: 1_000, maxReadChars: 4_000 },
  });
  const result = await service.read(
    {
      ref: { providerId: "knowledge_1", documentId: "doc" },
      mode: "latest",
    },
    service.createCallContext()
  );
  assert.equal(result?.truncated, true);
  assert.ok((result?.references.length ?? 0) < 20);
  assert.ok((result?.entry.content.length ?? 0) < 3_000);
});

test("capability pages respect the byte budget", async () => {
  const provider = capabilityProvider({
    async list() {
      return {
        items: Array.from({ length: 20 }, (_, index) =>
          capabilityDescriptor({
            id: `cap_${index}`,
            name: `Skill ${index}`,
          })
        ),
        truncated: false,
      };
    },
  });
  const { service } = makeService([provider], {
    limits: { maxResponseBytes: 500 },
  });
  const page = await service.listCapabilities(
    {},
    service.createCallContext()
  );
  assert.ok(page.items.length < 20);
  assert.equal(page.truncated, true);
});

test("read cursor decoding rejects malformed and oversized cursors", async () => {
  const provider = knowledgeProvider({
    async read() {
      return null;
    },
  });
  const { service } = makeService([provider]);
  const invalid = [
    "not-a-read-cursor",
    "rcur_%%%",
    `rcur_${Buffer.from(
      JSON.stringify({ v: 1, kind: "read" }),
      "utf8"
    ).toString("base64url")}`,
    `rcur_${"x".repeat(256_001)}`,
  ];
  for (const cursor of invalid) {
    await expectResourceError(
      service.read(
        {
          ref: { providerId: "knowledge_1", documentId: "doc" },
          mode: "latest",
          cursor,
        },
        service.createCallContext()
      ),
      "invalid_input",
      cursor.slice(0, 20)
    );
  }
});

test("query byte budget drops an unaffordable cursor", async () => {
  const provider = knowledgeProvider({
    async search() {
      return completeResult({
        entries: [knowledgeEntry({ id: "entry_1" })],
        truncated: true,
        nextCursor: "page_2",
      });
    },
  });
  const { service } = makeService([provider], {
    limits: { maxResponseBytes: 50 },
  });
  const result = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  assert.equal(result.nextCursor, undefined);
  assert.equal(result.truncated, true);
  assert.ok(
    result.issues.some((item) => item.code === "query_budget_exceeded")
  );
});

test("read truncation keeps the body within maxReadChars", async () => {
  const provider = knowledgeProvider({
    async read(request) {
      return {
        ref: {
          providerId: "knowledge_1",
          documentId: request.ref.documentId,
        },
        entry: knowledgeEntry({
          sourceId: request.ref.documentId,
          content: "x".repeat(100),
        }),
        references: [],
        truncated: false,
        nextCursor: "page_2",
      };
    },
  });
  const { service } = makeService([provider], {
    limits: { maxReadChars: 20, maxResponseBytes: 10_000 },
  });
  const result = await service.read(
    {
      ref: { providerId: "knowledge_1", documentId: "doc" },
      mode: "latest",
    },
    service.createCallContext()
  );
  assert.equal(result?.entry.content.length, 20);
  assert.match(result?.entry.content ?? "", /\[truncated\]$/);
  assert.equal(result?.nextCursor, undefined);
});

test("read byte budget drops a cursor that cannot fit", async () => {
  const provider = knowledgeProvider({
    async read(request) {
      return {
        ref: {
          providerId: "knowledge_1",
          documentId: request.ref.documentId,
        },
        entry: knowledgeEntry({
          sourceId: request.ref.documentId,
          content: "",
        }),
        references: [],
        truncated: false,
        nextCursor: "page_2",
      };
    },
  });
  const { service } = makeService([provider], {
    limits: { maxResponseBytes: 10 },
  });
  const result = await service.read(
    {
      ref: { providerId: "knowledge_1", documentId: "doc" },
      mode: "latest",
    },
    service.createCallContext()
  );
  assert.equal(result?.nextCursor, undefined);
  assert.equal(result?.truncated, true);
});

test("capability byte budget drops an unaffordable cursor", async () => {
  const provider = capabilityProvider({
    async list() {
      return {
        items: [capabilityDescriptor({ id: "cap_1", name: "Skill" })],
        truncated: true,
        nextCursor: "page_2",
      };
    },
  });
  const { service } = makeService([provider], {
    limits: { maxResponseBytes: 10 },
  });
  const page = await service.listCapabilities(
    {},
    service.createCallContext()
  );
  assert.equal(page.nextCursor, undefined);
  assert.equal(page.truncated, true);
});

test("read cursors bind the requested source version", async () => {
  const provider = knowledgeProvider({
    async read(request) {
      return {
        ref: {
          providerId: "knowledge_1",
          documentId: request.ref.documentId,
          version: "2.0",
        },
        entry: knowledgeEntry({
          sourceId: request.ref.documentId,
          sourceVersion: "2.0",
        }),
        references: [],
        truncated: false,
        nextCursor: "page_2",
      };
    },
  });
  const viewRef = { current: resourceView([provider]) };
  const service = createResourceService({
    access: TEST_ACCESS,
    view: () => viewRef.current,
    limits: TEST_LIMITS,
    clock: () => 1_000,
    generateRequestId: () => "req_1",
  });
  const first = await service.read(
    {
      ref: { providerId: "knowledge_1", documentId: "doc" },
      mode: "latest",
    },
    service.createCallContext()
  );
  assert.notEqual(first?.nextCursor, undefined);

  await expectResourceError(
    service.read(
      {
        ref: {
          providerId: "knowledge_1",
          documentId: "doc",
          version: "1.0",
        },
        mode: "exact",
        cursor: first?.nextCursor,
      },
      service.createCallContext()
    ),
    "invalid_input",
    "cursor version mismatch"
  );

  const continued = await service.read(
    {
      ref: { providerId: "knowledge_1", documentId: "doc" },
      mode: "latest",
      cursor: first?.nextCursor,
    },
    service.createCallContext()
  );
  assert.notEqual(continued, null);
});

test("provider errors are sanitized before they reach the model", async () => {
  const provider = knowledgeProvider({
    async search() {
      throw new Error('{"password":"hunter2"} token: Bearer eyJhbGciOiJ.payload backend down');
    },
  });
  const { service } = makeService([provider]);
  const error = await expectResourceError(
    service.query(
      { source: "knowledge", query: "rules" },
      service.createCallContext()
    ),
    "provider_unavailable",
    "sanitized failure"
  );
  const issues = error.details?.issues as Array<{ message: string }>;
  assert.match(issues[0].message, /\[redacted\]/);
  assert.equal(/hunter2|eyJhbGciOiJ/.test(issues[0].message), false);
});

test("maximum legal provider cursors round-trip through the service cursor", async () => {
  const providerCursor = "c".repeat(2_000);
  const make = (id: string) =>
    knowledgeProvider({
      id,
      async search(request) {
        return completeResult({
          entries: [knowledgeEntry({ id: `${id}_entry` })],
          truncated: request.cursor === undefined,
          ...(request.cursor === undefined
            ? { nextCursor: providerCursor }
            : {}),
        });
      },
    });
  const { service } = makeService(
    ["knowledge_a", "knowledge_b", "knowledge_c", "knowledge_d"].map(
      make
    ),
    { limits: { maxProviders: 4, maxItems: 12 } }
  );
  const first = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  assert.notEqual(first.nextCursor, undefined);
  assert.ok((first.nextCursor?.length ?? 0) < 64_000);
  const second = await service.query(
    { source: "knowledge", query: "rules", cursor: first.nextCursor },
    service.createCallContext()
  );
  assert.equal(second.entries.length, 4);
  assert.equal(second.nextCursor, undefined);
});

test("read errors are sanitized as well", async () => {
  const provider = knowledgeProvider({
    async read() {
      throw new Error("password=hunter2 read failed");
    },
  });
  const { service } = makeService([provider]);
  const error = await expectResourceError(
    service.read(
      {
        ref: { providerId: "knowledge_1", documentId: "doc" },
        mode: "latest",
      },
      service.createCallContext()
    ),
    "provider_unavailable",
    "sanitized read failure"
  );
  assert.match(error.message, /\[redacted\]/);
  assert.equal(/hunter2/.test(error.message), false);
});

test("read cursor pages cannot switch document versions", async () => {
  const provider = knowledgeProvider({
    async read(request) {
      const version =
        request.cursor === undefined ? "2.0" : "3.0";
      return {
        ref: {
          providerId: "knowledge_1",
          documentId: request.ref.documentId,
          version,
        },
        entry: knowledgeEntry({
          sourceId: request.ref.documentId,
          sourceVersion: version,
        }),
        references: [],
        truncated: false,
        nextCursor: "page_2",
      };
    },
  });
  const { service } = makeService([provider]);
  const first = await service.read(
    {
      ref: { providerId: "knowledge_1", documentId: "doc" },
      mode: "latest",
    },
    service.createCallContext()
  );
  assert.equal(first?.ref.version, "2.0");
  await expectResourceError(
    service.read(
      {
        ref: { providerId: "knowledge_1", documentId: "doc" },
        mode: "latest",
        cursor: first?.nextCursor,
      },
      service.createCallContext()
    ),
    "resource_version_changed",
    "read page version switch"
  );
});

test("the service never emits a cursor larger than it accepts", async () => {
  const providerCursor = "c".repeat(2_000);
  const make = (index: number) =>
    knowledgeProvider({
      id: `knowledge_${index}`,
      async search(request) {
        return completeResult({
          entries: [
            knowledgeEntry({ id: `entry_${index}` }),
          ],
          truncated: request.cursor === undefined,
          ...(request.cursor === undefined
            ? { nextCursor: providerCursor }
            : {}),
        });
      },
    });
  const { service } = makeService(
    Array.from({ length: 32 }, (_, index) => make(index)),
    {
      limits: {
        maxProviders: 32,
        maxItems: 32,
        maxResponseBytes: 200_000,
      },
    }
  );
  const first = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  assert.equal(first.entries.length, 32);
  assert.notEqual(first.nextCursor, undefined);
  assert.ok(
    (first.nextCursor?.length ?? 0) <= 256_000,
    `cursor length ${first.nextCursor?.length}`
  );
  const second = await service.query(
    { source: "knowledge", query: "rules", cursor: first.nextCursor },
    service.createCallContext()
  );
  assert.equal(second.entries.length, 32);
  assert.equal(second.nextCursor, undefined);
});

test("all-provider client/cursor failures propagate their real error code instead of provider_unavailable", async () => {
  const cases: readonly {
    readonly name: string;
    readonly codes: readonly ("invalid_input" | "stale_resource_view" | "provider_unavailable")[];
    readonly expectedCode: "invalid_input" | "stale_resource_view" | "provider_unavailable";
    readonly expectedMessage?: RegExp;
  }[] = [
    {
      name: "single invalid_input",
      codes: ["invalid_input"],
      expectedCode: "invalid_input",
      expectedMessage: /bad cursor 0/,
    },
    {
      name: "multiple invalid_input",
      codes: ["invalid_input", "invalid_input"],
      expectedCode: "invalid_input",
      expectedMessage: /input or cursor is invalid/,
    },
    {
      name: "single stale_resource_view",
      codes: ["stale_resource_view"],
      expectedCode: "stale_resource_view",
      expectedMessage: /bad cursor 0/,
    },
    {
      name: "multiple stale_resource_view",
      codes: ["stale_resource_view", "stale_resource_view"],
      expectedCode: "stale_resource_view",
      expectedMessage: /stale view/,
    },
    {
      name: "mixed invalid_input and stale_resource_view",
      codes: ["invalid_input", "stale_resource_view"],
      expectedCode: "invalid_input",
      expectedMessage: /invalid or stale/,
    },
    {
      name: "mixed invalid_input and provider_unavailable stays provider_unavailable",
      codes: ["invalid_input", "provider_unavailable"],
      expectedCode: "provider_unavailable",
    },
  ];

  for (const entry of cases) {
    const capProviders = entry.codes.map((code, index) =>
      capabilityProvider({
        id: `cap_${index}`,
        async list() {
          throw new ExtensionError(code, `bad cursor ${index}`);
        },
        async search() {
          throw new ExtensionError(code, `bad cursor ${index}`);
        },
      })
    );
    const { service } = makeService(capProviders);
    const listError = await expectResourceError(
      service.listCapabilities({}, service.createCallContext()),
      entry.expectedCode,
      `listCapabilities: ${entry.name}`
    );
    if (entry.expectedMessage !== undefined) {
      assert.match(listError.message, entry.expectedMessage, `listCapabilities: ${entry.name}`);
    }
    const queryError = await expectResourceError(
      service.query(
        { source: "capability", query: "mine" },
        service.createCallContext()
      ),
      entry.expectedCode,
      `query: ${entry.name}`
    );
    if (entry.expectedMessage !== undefined) {
      assert.match(queryError.message, entry.expectedMessage, `query: ${entry.name}`);
    }
  }
});

test("capabilityMatches honors exact namespace and whitespace queries without matching namespace substrings", async () => {
  const hash = `sha256:${"b".repeat(64)}`;
  const provider = capabilityProvider({
    async list() {
      return {
        items: [
          {
            id: "block_mine",
            ownerId: "capability_1",
            name: "block.mine",
            description: "Break a target block.",
            kind: "skill" as const,
            availability: "available" as const,
            skillRef: {
              namespace: "minecraft.java",
              skillId: "block.mine",
              version: "0.1.0",
              contentHash: hash,
            },
            usage: { type: "tool" as const, executionToolName: "skill__execute" },
          },
          {
            id: "move_step",
            ownerId: "capability_1",
            name: "move.step",
            description: "Walk forward.",
            kind: "skill" as const,
            availability: "available" as const,
            skillRef: {
              namespace: "minecraft.java",
              skillId: "move.step",
              version: "0.1.0",
              contentHash: hash,
            },
            usage: { type: "tool" as const, executionToolName: "skill__execute" },
          },
        ],
        completeness: "complete",
        issues: [],
        truncated: false,
      };
    },
  });
  const { service } = makeService([provider]);

  const byExactNamespace = await service.listCapabilities(
    { query: "minecraft.java" },
    service.createCallContext()
  );
  assert.deepEqual(
    byExactNamespace.items.map((item) => item.name),
    ["block.mine", "move.step"]
  );

  const byMine = await service.listCapabilities(
    { query: "mine" },
    service.createCallContext()
  );
  assert.deepEqual(
    byMine.items.map((item) => item.name),
    ["block.mine"]
  );

  const byWhitespace = await service.listCapabilities(
    { query: "   " },
    service.createCallContext()
  );
  assert.deepEqual(
    byWhitespace.items.map((item) => item.name),
    ["block.mine", "move.step"]
  );
});
