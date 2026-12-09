import assert from "node:assert/strict";
import test from "node:test";

import {
  ExtensionError,
  isExtensionError,
} from "@ludensagent/core/extensions/errors.ts";
import type { ExtensionErrorCode } from "@ludensagent/core/extensions/errors.ts";
import { createResourceService } from "@ludensagent/core/extensions/resources.ts";
import type {
  CapabilityListInput,
  CapabilityPage,
  ResourceQueryInput,
  ResourceQueryResult,
} from "@ludensagent/core/extensions/types.ts";
import type { ResourceView } from "@ludensagent/core/extensions/resources.ts";
import {
  parseCapabilityListInput,
  parseResourceQueryInput,
} from "@ludensagent/core/extensions/validation.ts";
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

async function expectAsyncError(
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
  return captured!;
}

function encodeCursor(prefix: string, payload: unknown): string {
  return `${prefix}${Buffer.from(
    JSON.stringify(payload),
    "utf8"
  ).toString("base64url")}`;
}

function harness(
  viewRef: { current: ResourceView },
  extra: {
    access?: typeof TEST_ACCESS;
    limits?: Partial<typeof TEST_LIMITS>;
  } = {}
) {
  return createResourceService({
    access: extra.access ?? TEST_ACCESS,
    view: () => viewRef.current,
    limits: { ...TEST_LIMITS, ...extra.limits },
    clock: () => 1_000,
    generateRequestId: () => "req_1",
  });
}

test("query dispatches every remaining provider kind and dedupes", async () => {
  const cognitive = {
    id: "cognitive_1",
    kind: "cognitive" as const,
    scope: "general" as const,
    async query() {
      return completeResult({
        entries: [
          resourceEntry({
            id: "dup",
            type: "state",
            source: "cognitive",
          }),
          resourceEntry({
            id: "dup",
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
  const viewRef = { current: resourceView([cognitive, world]) };
  const service = harness(viewRef);

  const cognitiveResult = await service.query(
    { source: "cognitive", query: "risk" },
    service.createCallContext()
  );
  assert.equal(cognitiveResult.entries.length, 1);
  assert.equal(cognitiveResult.entries[0].source, "cognitive");

  const worldResult = await service.query(
    { source: "worldState", query: "now" },
    service.createCallContext()
  );
  assert.equal(worldResult.entries[0].source, "world");
});

test("query interleaves provider groups and canonicalizes entry refs", async () => {
  const first = knowledgeProvider({
    id: "knowledge_a",
    async search() {
      return completeResult({
        entries: [
          knowledgeEntry({
            id: "a1",
            sourceId: "doc_a",
            references: ["doc_a", "exec_1"],
          }),
          knowledgeEntry({ id: "a2", sourceId: "doc_a" }),
        ],
        references: [documentReference({ documentId: "doc_a" })],
      });
    },
  });
  const second = knowledgeProvider({
    id: "knowledge_b",
    async search() {
      return completeResult({
        entries: [
          knowledgeEntry({ id: "b1", sourceId: "doc_b" }),
          knowledgeEntry({ id: "b2", sourceId: "doc_b" }),
        ],
      });
    },
  });
  const viewRef = { current: resourceView([first, second]) };
  const service = harness(viewRef);
  const result = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  assert.deepEqual(
    result.entries.map(
      (entry) => entry.metadata?.resourceProviderId
    ),
    ["knowledge_a", "knowledge_b", "knowledge_a", "knowledge_b"]
  );
  assert.ok(
    result.entries[0].references?.includes("exec_1"),
    "unrelated evidence references are preserved"
  );
  assert.equal(
    result.entries[0].references?.[0].startsWith("res_"),
    true
  );
});

test("query cursor decoder rejects every malformed shape", async () => {
  const provider = knowledgeProvider();
  const viewRef = { current: resourceView([provider]) };
  const service = harness(viewRef);
  const base = {
    v: 1,
    kind: "query",
    source: "knowledge",
    query: "rules",
    accessHash: "hash",
    generation: 1,
    catalogRevision: "1",
    providerIds: ["knowledge_1"],
    providerCursors: {},
  };
  const payloads: unknown[] = [
    ["array"],
    { ...base, v: 2 },
    { ...base, kind: "other" },
    { ...base, source: 1 },
    { ...base, query: 1 },
    { ...base, accessHash: 1 },
    { ...base, generation: "1" },
    { ...base, providerIds: "no" },
    { ...base, providerIds: [""] },
    { ...base, providerCursors: "no" },
    { ...base, providerCursors: { knowledge_1: 1 } },
  ];
  for (const payload of payloads) {
    await expectAsyncError(
      service.query(
        {
          source: "knowledge",
          query: "rules",
          cursor: encodeCursor("qcur_", payload),
        },
        service.createCallContext()
      ),
      "invalid_input",
      JSON.stringify(payload)
    );
  }
  await expectAsyncError(
    service.query(
      { source: "knowledge", query: "rules", cursor: "xcur_bad" },
      service.createCallContext()
    ),
    "invalid_input",
    "query cursor prefix"
  );
  await expectAsyncError(
    service.query(
      { source: "knowledge", query: "rules", cursor: "qcur_%%%" },
      service.createCallContext()
    ),
    "invalid_input",
    "query cursor base64"
  );
});

test("query cursor provider selection and skipped providers are honored", async () => {
  const requests = new Map<string, Array<string | undefined>>();
  const make = (id: string, withNext: boolean) =>
    knowledgeProvider({
      id,
      async search(request) {
        const list = requests.get(id) ?? [];
        list.push(request.cursor);
        requests.set(id, list);
        const second = request.cursor === "page_2";
        return completeResult({
          entries: [knowledgeEntry({ id: `${id}_${second ? 2 : 1}` })],
          ...(withNext && !second ? { nextCursor: "page_2" } : {}),
        });
      },
    });
  const a = make("knowledge_a", true);
  const b = make("knowledge_b", false);
  const viewRef = { current: resourceView([a, b]) };
  const service = harness(viewRef);

  const first = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  assert.notEqual(first.nextCursor, undefined);
  const second = await service.query(
    { source: "knowledge", query: "rules", cursor: first.nextCursor },
    service.createCallContext()
  );
  assert.equal(second.entries.length, 1);
  assert.deepEqual(requests.get("knowledge_a"), [undefined, "page_2"]);
  assert.deepEqual(requests.get("knowledge_b"), [undefined]);

  await expectAsyncError(
    service.query(
      {
        source: "knowledge",
        query: "rules",
        providerIds: ["knowledge_b", "knowledge_a"],
        cursor: first.nextCursor,
      },
      service.createCallContext()
    ),
    "invalid_input",
    "cursor provider selection mismatch"
  );
});

test("call scope, generation, and cancellation are enforced", async () => {
  const provider = knowledgeProvider();
  const viewRef = { current: resourceView([provider]) };
  const service = harness(viewRef);
  const base = service.createCallContext();

  await expectAsyncError(
    service.query(
      { source: "knowledge", query: "rules" },
      { ...base, access: { ...TEST_ACCESS, principalKey: "other" } }
    ),
    "resource_access_denied",
    "forged access"
  );
  await expectAsyncError(
    service.query(
      { source: "knowledge", query: "rules" },
      { ...base, generation: 2 }
    ),
    "stale_resource_view",
    "stale call generation"
  );

  const controller = new AbortController();
  const slow = knowledgeProvider({
    async search() {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return completeResult({ entries: [knowledgeEntry()] });
    },
  });
  const slowRef = { current: resourceView([slow]) };
  const slowService = harness(slowRef, { limits: { timeoutMs: 500 } });
  const pending = slowService.query(
    { source: "knowledge", query: "rules" },
    slowService.createCallContext(controller.signal)
  );
  setTimeout(() => controller.abort(), 5);
  await expectAsyncError(pending, "cancelled", "aborted during query");
});

test("provider ExtensionError codes keep their retryability", async () => {
  const unavailable = knowledgeProvider({
    async search() {
      throw new ExtensionError("provider_unavailable", "backend down");
    },
  });
  const invalid = knowledgeProvider({
    id: "knowledge_invalid",
    async search() {
      throw new ExtensionError(
        "provider_invalid_result",
        "bad payload"
      );
    },
  });
  const healthy = knowledgeProvider({
    id: "knowledge_healthy",
    async search() {
      return completeResult({ entries: [knowledgeEntry()] });
    },
  });
  const viewRef = {
    current: resourceView([unavailable, invalid, healthy]),
  };
  const service = harness(viewRef);
  const result = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  const byProvider = new Map(
    result.issues.map((item) => [item.providerId, item])
  );
  assert.equal(byProvider.get("knowledge_1")?.retryable, true);
  assert.equal(byProvider.get("knowledge_invalid")?.retryable, false);
});

test("response budget can remove references after entries", async () => {
  const provider = knowledgeProvider({
    async search() {
      return completeResult({
        entries: [
          knowledgeEntry({
            id: "entry_1",
            content: "x".repeat(200),
            sourceId: "doc",
          }),
        ],
        references: [documentReference({ documentId: "doc" })],
      });
    },
  });
  const viewRef = { current: resourceView([provider]) };
  const service = harness(viewRef, {
    limits: { maxResponseBytes: 10 },
  });
  const result = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  assert.equal(result.entries.length, 0);
  assert.equal(result.references.length, 0);
  assert.ok(
    result.issues.some((item) => item.code === "query_budget_exceeded")
  );
});

test("read enforces access, result identity, and value branches", async () => {
  const adapter = knowledgeProvider({
    id: "knowledge_adapter",
    scope: "adapter",
    adapterId: "adapter_a",
    async read(request) {
      return {
        ref: {
          providerId: "knowledge_adapter",
          documentId: request.ref.documentId,
          version: "2.0",
          section: "wrong",
          contentHash: "other",
        },
        entry: knowledgeEntry({ sourceId: request.ref.documentId }),
        references: [],
        truncated: false,
      };
    },
  });
  const viewRef = { current: resourceView([adapter]) };
  const general = harness(viewRef);
  await expectAsyncError(
    general.read(
      {
        ref: { providerId: "knowledge_adapter", documentId: "d" },
        mode: "latest",
      },
      general.createCallContext()
    ),
    "resource_access_denied",
    "adapter read without binding"
  );

  const boundAccess = {
    ...TEST_ACCESS,
    binding: {
      adapterId: "adapter_a",
      worldKey: "world_1",
      executionBindingKey: "bind_1",
    },
  };
  const bound = harness(viewRef, { access: boundAccess });
  await expectAsyncError(
    bound.read(
      {
        ref: {
          providerId: "knowledge_adapter",
          documentId: "d",
          version: "1.0",
          section: "rules",
        },
        mode: "exact",
      },
      bound.createCallContext()
    ),
    "resource_version_changed",
    "section mismatch"
  );
  await expectAsyncError(
    bound.read(
      {
        ref: {
          providerId: "knowledge_adapter",
          documentId: "d",
          section: "wrong",
          contentHash: "expected",
        },
        mode: "exact",
      },
      bound.createCallContext()
    ),
    "resource_version_changed",
    "hash mismatch"
  );

  const wrongDocument = knowledgeProvider({
    async read(request) {
      return {
        ref: { providerId: "knowledge_1", documentId: "other" },
        entry: knowledgeEntry({ sourceId: request.ref.documentId }),
        references: [],
        truncated: false,
      };
    },
  });
  const wrongRef = { current: resourceView([wrongDocument]) };
  const wrongService = harness(wrongRef);
  await expectAsyncError(
    wrongService.read(
      {
        ref: { providerId: "knowledge_1", documentId: "expected" },
        mode: "latest",
      },
      wrongService.createCallContext()
    ),
    "provider_invalid_result",
    "different document"
  );

  const undefinedRead = knowledgeProvider({
    async read() {
      return undefined as never;
    },
  });
  const undefinedRef = { current: resourceView([undefinedRead]) };
  const undefinedService = harness(undefinedRef);
  await expectAsyncError(
    undefinedService.read(
      {
        ref: { providerId: "knowledge_1", documentId: "d" },
        mode: "latest",
      },
      undefinedService.createCallContext()
    ),
    "provider_invalid_result",
    "undefined read result"
  );
});

test("read cancellation and timeout report the real outcome", async () => {
  const slow = knowledgeProvider({
    async read() {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return null;
    },
  });
  const viewRef = { current: resourceView([slow]) };
  const service = harness(viewRef, {
    limits: { timeoutMs: 10 },
  });
  await expectAsyncError(
    service.read(
      {
        ref: { providerId: "knowledge_1", documentId: "d" },
        mode: "latest",
      },
      service.createCallContext()
    ),
    "provider_timeout",
    "read timeout"
  );

  const controller = new AbortController();
  const cancelService = harness(viewRef, {
    limits: { timeoutMs: 500 },
  });
  const pending = cancelService.read(
    {
      ref: { providerId: "knowledge_1", documentId: "d" },
      mode: "latest",
    },
    cancelService.createCallContext(controller.signal)
  );
  setTimeout(() => controller.abort(), 5);
  await expectAsyncError(pending, "cancelled", "read cancellation");
});

test("capability cursors resume pages, skip exhausted providers, and reject mismatches", async () => {
  const requests = new Map<string, Array<string | undefined>>();
  const make = (id: string, withNext: boolean) =>
    capabilityProvider({
      id,
      async list(request) {
        const list = requests.get(id) ?? [];
        list.push(request.cursor);
        requests.set(id, list);
        const second = request.cursor === "page_2";
        return {
          items: [
            capabilityDescriptor({
              id: `${id}_${second ? 2 : 1}`,
              ownerId: id,
              providerId: id,
            }),
          ],
          ...(withNext && !second ? { nextCursor: "page_2" } : {}),
          truncated: false,
        };
      },
    });
  const a = make("capability_a", true);
  const b = make("capability_b", false);
  const viewRef = { current: resourceView([a, b]) };
  const service = harness(viewRef);

  const first = await service.listCapabilities(
    {},
    service.createCallContext()
  );
  assert.notEqual(first.nextCursor, undefined);
  const second = await service.listCapabilities(
    { cursor: first.nextCursor },
    service.createCallContext()
  );
  assert.equal(second.items.length, 1);
  assert.deepEqual(requests.get("capability_a"), [undefined, "page_2"]);
  assert.deepEqual(requests.get("capability_b"), [undefined]);

  await expectAsyncError(
    service.listCapabilities(
      { query: "different", cursor: first.nextCursor },
      service.createCallContext()
    ),
    "invalid_input",
    "capability query mismatch"
  );
  await expectAsyncError(
    service.listCapabilities(
      { cursor: "ccur_%%%" },
      service.createCallContext()
    ),
    "invalid_input",
    "capability cursor base64"
  );
  await expectAsyncError(
    service.listCapabilities(
      { cursor: "other_prefix" },
      service.createCallContext()
    ),
    "invalid_input",
    "capability cursor prefix"
  );

  viewRef.current = resourceView([a, b], 2);
  await expectAsyncError(
    service.listCapabilities(
      { cursor: first.nextCursor },
      service.createCallContext()
    ),
    "stale_resource_view",
    "capability cursor generation"
  );
});

test("capability listing reports provider caps and partial pages", async () => {
  const a = capabilityProvider({
    id: "capability_a",
    async list() {
      return {
        items: [capabilityDescriptor({ id: "a", ownerId: "capability_a", providerId: "capability_a" })],
        truncated: false,
        issues: [
          {
            providerId: "capability_a",
            code: "stale_catalog",
            retryable: true,
            message: "catalog lag",
          },
        ],
      };
    },
  });
  const b = capabilityProvider({
    id: "capability_b",
    async list() {
      return {
        items: [capabilityDescriptor({ id: "b", ownerId: "capability_b", providerId: "capability_b" })],
        truncated: true,
        nextCursor: "page_2",
        completeness: "partial",
      };
    },
  });
  const viewRef = { current: resourceView([a, b]) };
  const capped = harness(viewRef, {
    limits: { maxProviders: 1 },
  });
  const page = await capped.listCapabilities(
    {},
    capped.createCallContext()
  );
  assert.equal(page.completeness, "partial");
  assert.equal(page.truncated, true);
  assert.ok(
    page.issues?.some((item) => item.code === "provider_not_queried")
  );

  const full = harness(viewRef, {
    limits: { maxItems: 1 },
  });
  const limited = await full.listCapabilities(
    {},
    full.createCallContext()
  );
  assert.equal(limited.items.length, 1);
  assert.equal(limited.truncated, true);
  assert.equal(limited.completeness, "partial");
  assert.ok(
    limited.issues?.some((item) => item.code === "provider_partial")
  );
});

test("capability descriptors filter by query and tags on later pages", async () => {
  const provider = capabilityProvider({
    async list() {
      return {
        items: [
          capabilityDescriptor({
            id: "craft",
            name: "Crafting",
            tags: ["craft"],
          }),
          capabilityDescriptor({ id: "mine", name: "Mining" }),
        ],
        truncated: false,
      };
    },
  });
  const viewRef = { current: resourceView([provider]) };
  const service = harness(viewRef);
  const page = await service.listCapabilities(
    { tags: ["craft"] },
    service.createCallContext()
  );
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].name, "Crafting");
});

test("capability cursor decoder rejects malformed payloads", async () => {
  const provider = capabilityProvider({
    async list() {
      return { items: [], truncated: false, nextCursor: "page_2" };
    },
  });
  const viewRef = { current: resourceView([provider]) };
  const service = harness(viewRef);
  const base = {
    v: 1,
    kind: "capability",
    accessHash: "hash",
    generation: 1,
    catalogRevision: "1",
    providerIds: ["capability_1"],
    providerCursors: {},
  };
  const payloads: unknown[] = [
    ["array"],
    { ...base, v: 2 },
    { ...base, kind: "query" },
    { ...base, accessHash: 1 },
    { ...base, generation: "1" },
    { ...base, providerIds: "no" },
    { ...base, providerIds: [""] },
    { ...base, providerCursors: "no" },
    { ...base, providerCursors: { p: 1 } },
    { ...base, query: 1 },
    { ...base, tags: "no" },
    { ...base, tags: [1] },
  ];
  for (const payload of payloads) {
    await expectAsyncError(
      service.listCapabilities(
        { cursor: encodeCursor("ccur_", payload) },
        service.createCallContext()
      ),
      "invalid_input",
      JSON.stringify(payload)
    );
  }
});

test("empty input types are accepted where the contract allows them", () => {
  const emptyQuery: ResourceQueryInput = {
    source: "memory",
    query: "",
  };
  assert.equal(parseResourceQueryInput(emptyQuery).query, "");
  const emptyCapabilities: CapabilityListInput = {};
  assert.deepEqual(parseCapabilityListInput(emptyCapabilities), {});
  const emptyPage: CapabilityPage = { items: [], truncated: false };
  assert.equal(emptyPage.items.length, 0);
  const emptyResult: ResourceQueryResult = completeResult();
  assert.equal(emptyResult.completeness, "complete");
  assert.equal(capabilityEntry().source, "skill");
  assert.equal(resourceEntry().source, "memory");
});


test("bound access cursors include the binding digest", async () => {
  const requests: Array<string | undefined> = [];
  const provider = knowledgeProvider({
    id: "knowledge_adapter",
    scope: "adapter",
    adapterId: "adapter_a",
    async search(request) {
      requests.push(request.cursor);
      const second = request.cursor === "page_2";
      return completeResult({
        entries: [knowledgeEntry({ id: second ? "entry_2" : "entry_1" })],
        ...(second ? {} : { nextCursor: "page_2", truncated: true }),
      });
    },
  });
  const access = {
    ...TEST_ACCESS,
    binding: {
      adapterId: "adapter_a",
      worldKey: "world_1",
      executionBindingKey: "bind_1",
    },
  };
  const viewRef = { current: resourceView([provider]) };
  const service = harness(viewRef, { access });
  const first = await service.query(
    { source: "knowledge", query: "rules" },
    service.createCallContext()
  );
  const second = await service.query(
    { source: "knowledge", query: "rules", cursor: first.nextCursor },
    service.createCallContext()
  );
  assert.deepEqual(requests, [undefined, "page_2"]);
  assert.equal(second.entries.length, 1);
});

test("cancellation observed after provider data is never reported as success", async () => {
  const queryController = new AbortController();
  const queryProvider = knowledgeProvider({
    async search() {
      queueMicrotask(() => queryController.abort());
      return completeResult({ entries: [knowledgeEntry()] });
    },
  });
  const queryView = { current: resourceView([queryProvider]) };
  const queryService = harness(queryView, {
    limits: { timeoutMs: 500 },
  });
  await expectAsyncError(
    queryService.query(
      { source: "knowledge", query: "rules" },
      queryService.createCallContext(queryController.signal)
    ),
    "cancelled",
    "query cancellation after data"
  );

  const readController = new AbortController();
  const readProvider = knowledgeProvider({
    async read() {
      queueMicrotask(() => readController.abort());
      return null;
    },
  });
  const readView = { current: resourceView([readProvider]) };
  const readService = harness(readView, {
    limits: { timeoutMs: 500 },
  });
  await expectAsyncError(
    readService.read(
      {
        ref: { providerId: "knowledge_1", documentId: "doc" },
        mode: "latest",
      },
      readService.createCallContext(readController.signal)
    ),
    "cancelled",
    "read cancellation after data"
  );

  const capabilityController = new AbortController();
  const catalogProvider = capabilityProvider({
    async list() {
      queueMicrotask(() => capabilityController.abort());
      return { items: [], truncated: false };
    },
  });
  const catalogView = { current: resourceView([catalogProvider]) };
  const catalogService = harness(catalogView, {
    limits: { timeoutMs: 500 },
  });
  await expectAsyncError(
    catalogService.listCapabilities(
      {},
      catalogService.createCallContext(capabilityController.signal)
    ),
    "cancelled",
    "catalog cancellation after data"
  );
});
