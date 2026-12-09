import assert from "node:assert/strict";
import test from "node:test";

import {
  ExtensionError,
  isExtensionError,
} from "@ludensagent/core/extensions/errors.ts";
import type { ExtensionErrorCode } from "@ludensagent/core/extensions/errors.ts";
import {
  DEFAULT_RESOURCE_QUERY_LIMITS,
  RESOURCE_ENTRY_SOURCES,
  RESOURCE_KINDS,
} from "@ludensagent/core/extensions/types.ts";
import {
  decodeResourceIdentity,
  deriveExecutionBindingKey,
  encodeReferenceIdentity,
  encodeResourceIdentity,
  parseCapabilityDescriptor,
  parseCapabilityListInput,
  parseCapabilityPage,
  parseProviderQueryResult,
  parseProviderReadResult,
  parseResourceAccessContext,
  parseResourceCallContext,
  parseResourceProvider,
  providerMatchesAccess,
  parseResourceQueryInput,
  parseResourceReadRequest,
  parseResourceRef,
  resolveResourceQueryLimits,
  sameAccess,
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

function expectExtensionError(
  fn: () => unknown,
  code: ExtensionErrorCode,
  label: string
): void {
  assert.throws(
    fn,
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError, label);
      assert.equal(error.code, code, label);
      return true;
    },
    label
  );
}

test("each resource kind maps to one explicit ContextEntry source", () => {
  const expected = {
    memory: "memory",
    knowledge: "knowledge",
    cognitive: "cognitive",
    worldState: "world",
    spatial: "spatial",
    capability: "skill",
  } as const;

  assert.deepEqual([...RESOURCE_KINDS], Object.keys(expected));
  for (const kind of RESOURCE_KINDS) {
    assert.equal(RESOURCE_ENTRY_SOURCES[kind], expected[kind], kind);
  }
});

test("providers are validated by declared kind, scope, and methods", () => {
  const cases: Array<{
    name: string;
    provider: unknown;
    error?: ExtensionErrorCode;
  }> = [
    {
      name: "general memory provider",
      provider: memoryProvider(),
    },
    {
      name: "adapter knowledge provider",
      provider: knowledgeProvider({
        scope: "adapter",
        adapterId: "adapter_a",
      }),
    },
    {
      name: "adapter provider without adapterId",
      provider: {
        ...knowledgeProvider(),
        scope: "adapter",
      },
      error: "invalid_input",
    },
    {
      name: "general provider with adapterId",
      provider: {
        ...memoryProvider(),
        adapterId: "adapter_a",
      },
      error: "invalid_input",
    },
    {
      name: "memory provider with only query",
      provider: {
        id: "memory_1",
        kind: "memory",
        scope: "general",
        query: async () => completeResult(),
      },
      error: "invalid_input",
    },
    {
      name: "capability provider with non-function read",
      provider: {
        ...capabilityProvider(),
        read: 1,
      },
      error: "invalid_input",
    },
    {
      name: "world provider without getCurrentState",
      provider: {
        id: "world_1",
        kind: "worldState",
        scope: "general",
        search: async () => completeResult(),
      },
      error: "invalid_input",
    },
    {
      name: "unknown kind",
      provider: {
        id: "provider_1",
        kind: "database",
        scope: "general",
        search: async () => completeResult(),
      },
      error: "invalid_input",
    },
  ];

  for (const { name, provider, error } of cases) {
    if (error === undefined) {
      const parsed = parseResourceProvider(provider);
      assert.equal(
        parsed.id,
        (provider as { id: string }).id,
        name
      );
    } else {
      expectExtensionError(
        () => parseResourceProvider(provider),
        error,
        name
      );
    }
  }
});

test("access scope preserves binding and compares the full scope", () => {
  const binding = {
    adapterId: "adapter_a",
    worldKey: "world_1",
    executionBindingKey: "bind_1",
  };
  const access = parseResourceAccessContext({
    sessionId: "ses_1",
    principalKey: "user_1",
    binding,
    ignored: true,
  });
  assert.deepEqual(access, {
    sessionId: "ses_1",
    principalKey: "user_1",
    binding,
  });
  assert.equal(
    sameAccess(access, {
      sessionId: "ses_1",
      principalKey: "user_1",
      binding: { ...binding },
    }),
    true
  );
  assert.equal(
    sameAccess(access, {
      sessionId: "ses_1",
      principalKey: "user_2",
      binding: { ...binding },
    }),
    false
  );
  assert.equal(
    sameAccess(access, {
      sessionId: "ses_1",
      principalKey: "user_1",
      binding: { ...binding, worldKey: "world_2" },
    }),
    false
  );

  const invalid = [
    { name: "missing session", value: { principalKey: "user_1" } },
    {
      name: "missing principal",
      value: { sessionId: "ses_1" },
    },
    {
      name: "incomplete binding",
      value: {
        sessionId: "ses_1",
        principalKey: "user_1",
        binding: { adapterId: "adapter_a" },
      },
    },
  ];
  for (const { name, value } of invalid) {
    expectExtensionError(
      () => parseResourceAccessContext(value),
      "invalid_input",
      name
    );
  }
});

test("resource identity encoding is reversible and provider-qualified", () => {
  const first = encodeResourceIdentity({
    kind: "document",
    providerId: "provider:one/slash",
    key: "intro",
  });
  const second = encodeResourceIdentity({
    kind: "document",
    providerId: "provider:two/slash",
    key: "intro",
  });
  assert.notEqual(first, second);
  assert.deepEqual(decodeResourceIdentity(first), {
    kind: "document",
    providerId: "provider:one/slash",
    key: "intro",
  });

  const v1 = encodeReferenceIdentity("knowledge_1", "intro", "1.0", "rules");
  const v2 = encodeReferenceIdentity("knowledge_1", "intro", "2.0", "rules");
  const otherSection = encodeReferenceIdentity(
    "knowledge_1",
    "intro",
    "1.0",
    "recipes"
  );
  assert.notEqual(v1, v2);
  assert.notEqual(v1, otherSection);
  assert.deepEqual(decodeResourceIdentity(v1), {
    kind: "reference",
    providerId: "knowledge_1",
    key: "intro",
    version: "1.0",
    section: "rules",
  });

  const malformed = [
    "not-a-resource-id",
    "res_",
    "res_not-base64",
    `res_${Buffer.from("[]", "utf8").toString("base64url")}`,
    `res_${Buffer.from(
      JSON.stringify(["document", "", "intro", "", ""]),
      "utf8"
    ).toString("base64url")}`,
  ];
  for (const value of malformed) {
    assert.equal(decodeResourceIdentity(value), null, value);
  }
});

test("execution binding key derives deterministically from P6 binding", () => {
  const key = deriveExecutionBindingKey({
    portId: "port_1",
    scopeId: "scope_1",
  });
  assert.equal(
    key,
    deriveExecutionBindingKey({ portId: "port_1", scopeId: "scope_1" })
  );
  assert.notEqual(
    key,
    deriveExecutionBindingKey({ portId: "port_1", scopeId: "scope_2" })
  );
  expectExtensionError(
    () => deriveExecutionBindingKey({ portId: "", scopeId: "scope_1" }),
    "invalid_input",
    "empty port id"
  );
});

test("resource query input validates source, bounds, and narrowing", () => {
  assert.deepEqual(
    parseResourceQueryInput({
      source: "memory",
      query: "wolf",
      providerIds: ["memory_2", "memory_1", "memory_2"],
      limit: 3,
      cursor: "cursor_1",
    }),
    {
      source: "memory",
      query: "wolf",
      providerIds: ["memory_2", "memory_1"],
      limit: 3,
      cursor: "cursor_1",
    }
  );

  const invalid: Array<{ name: string; value: unknown }> = [
    { name: "unknown source", value: { source: "game", query: "q" } },
    { name: "non-string query", value: { source: "memory", query: 1 } },
    {
      name: "query too long",
      value: { source: "memory", query: "x".repeat(2_001) },
    },
    {
      name: "zero limit",
      value: { source: "memory", query: "q", limit: 0 },
    },
    {
      name: "provider id not a string",
      value: { source: "memory", query: "q", providerIds: [1] },
    },
    {
      name: "too many provider ids",
      value: {
        source: "memory",
        query: "q",
        providerIds: Array.from({ length: 33 }, (_, i) => `p${i}`),
      },
    },
    {
      name: "empty cursor",
      value: { source: "memory", query: "q", cursor: "" },
    },
  ];
  for (const { name, value } of invalid) {
    expectExtensionError(
      () => parseResourceQueryInput(value),
      "invalid_input",
      name
    );
  }
});

test("read requests require an exact or latest mode and a valid ref", () => {
  assert.deepEqual(
    parseResourceReadRequest({
      ref: {
        providerId: "knowledge_1",
        documentId: "intro",
        version: "1.0",
        section: "rules",
      },
      mode: "exact",
      cursor: "page_2",
    }),
    {
      ref: {
        providerId: "knowledge_1",
        documentId: "intro",
        version: "1.0",
        section: "rules",
      },
      mode: "exact",
      cursor: "page_2",
    }
  );

  expectExtensionError(
    () =>
      parseResourceReadRequest({
        ref: { providerId: "knowledge_1", documentId: "intro" },
        mode: "fuzzy",
      }),
    "invalid_input",
    "invalid mode"
  );
  expectExtensionError(
    () =>
      parseResourceReadRequest({
        ref: { providerId: "knowledge_1", documentId: "" },
        mode: "exact",
      }),
    "invalid_input",
    "empty document id"
  );
  expectExtensionError(
    () => parseResourceRef({ providerId: "knowledge_1" }),
    "invalid_input",
    "missing document id"
  );
});

test("resource limits resolve against documented defaults", () => {
  assert.equal(
    resolveResourceQueryLimits(undefined),
    DEFAULT_RESOURCE_QUERY_LIMITS
  );
  const resolved = resolveResourceQueryLimits({ maxItems: 3 });
  assert.equal(resolved.maxItems, 3);
  assert.equal(
    resolved.maxContentChars,
    DEFAULT_RESOURCE_QUERY_LIMITS.maxContentChars
  );
  expectExtensionError(
    () => resolveResourceQueryLimits({ maxItems: -1 }),
    "invalid_input",
    "negative limit"
  );
});

test("provider results fail closed on wrong source, fake refs, and blame", () => {
  const memory = memoryProvider();
  const valid = parseProviderQueryResult(memory, completeResult());
  assert.deepEqual(valid, {
    entries: [],
    references: [],
    completeness: "complete",
    issues: [],
    truncated: false,
  });

  const knowledge = knowledgeProvider();
  const parsed = parseProviderQueryResult(
    knowledge,
    completeResult({
      entries: [
        knowledgeEntry({ sourceId: "intro", sourceVersion: "1.0" }),
      ],
      references: [
        documentReference({ version: "1.0", section: "rules" }),
      ],
      truncated: true,
      nextCursor: "page_2",
    })
  );
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.references.length, 1);
  assert.match(parsed.entries[0].id, /^res_/);
  assert.match(parsed.references[0].id, /^res_/);
  assert.equal(
    parsed.entries[0].metadata?.resourceProviderId,
    "knowledge_1"
  );
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.nextCursor, "page_2");

  const cases: Array<{ name: string; value: unknown }> = [
    {
      name: "wrong source for kind",
      value: completeResult({ entries: [knowledgeEntry()] }),
    },
    {
      name: "memory provider returning document refs",
      value: completeResult({ references: [documentReference()] }),
    },
    {
      name: "issue blamed on another provider",
      value: completeResult({
        issues: [
          {
            providerId: "other",
            code: "failed",
            retryable: false,
            message: "down",
          },
        ],
      }),
    },
    {
      name: "missing completeness",
      value: { entries: [], references: [], issues: [], truncated: false },
    },
    {
      name: "non-boolean truncated",
      value: completeResult({ truncated: "no" as unknown as boolean }),
    },
  ];
  for (const { name, value } of cases) {
    expectExtensionError(
      () => parseProviderQueryResult(memory, value),
      "provider_invalid_result",
      name
    );
  }
  expectExtensionError(
    () =>
      parseProviderQueryResult(
        knowledge,
        completeResult({
          references: [documentReference({ source: "file" })],
        })
      ),
    "provider_invalid_result",
    "knowledge provider declaring a file reference"
  );
});

test("provider read results must route back to the called provider", () => {
  const knowledge = knowledgeProvider({
    async read() {
      return null;
    },
  });
  const parsed = parseProviderReadResult(knowledge, {
    ref: { providerId: "knowledge_1", documentId: "intro", version: "2.0" },
    entry: knowledgeEntry({ sourceId: "intro" }),
    references: [documentReference({ version: "2.0" })],
    truncated: false,
  });
  assert.equal(parsed.ref.version, "2.0");
  assert.equal(parsed.entry.source, "knowledge");

  expectExtensionError(
    () =>
      parseProviderReadResult(knowledge, {
        ref: { providerId: "knowledge_2", documentId: "intro" },
        entry: knowledgeEntry(),
        references: [],
        truncated: false,
      }),
    "provider_invalid_result",
    "cross-provider read result"
  );
});

test("capability descriptors cannot spoof owner, provider, or refs", () => {
  const provider = capabilityProvider();
  const parsed = parseCapabilityDescriptor(
    provider,
    capabilityDescriptor()
  );
  assert.equal(parsed.ownerId, "capability_1");
  assert.equal(parsed.providerId, "capability_1");

  const cases: Array<{ name: string; value: unknown }> = [
    {
      name: "owner spoof",
      value: capabilityDescriptor({ ownerId: "other" }),
    },
    {
      name: "provider spoof",
      value: capabilityDescriptor({ providerId: "other" }),
    },
    {
      name: "tool usage without entry",
      value: capabilityDescriptor({
        usage: { type: "tool", executionToolName: "" },
      }),
    },
    {
      name: "document ref owned elsewhere",
      value: capabilityDescriptor({
        documentRef: {
          providerId: "other",
          documentId: "intro",
        },
      }),
    },
    {
      name: "invalid availability",
      value: capabilityDescriptor({
        availability: "maybe" as never,
      }),
    },
  ];
  for (const { name, value } of cases) {
    expectExtensionError(
      () => parseCapabilityDescriptor(provider, value),
      "provider_invalid_result",
      name
    );
  }

  const capabilityResult = parseProviderQueryResult(
    provider,
    completeResult({ entries: [capabilityEntry()] })
  );
  assert.equal(capabilityResult.entries[0].source, "skill");
  assert.equal(resourceEntry().source, "memory");
});

test("ExtensionError preserves code, cause, and details", () => {
  const cause = new Error("root");
  const error = new ExtensionError("provider_timeout", "timed out", {
    cause,
    details: { providerId: "memory_1" },
  });
  assert.equal(isExtensionError(error), true);
  assert.equal(isExtensionError(new Error("plain")), false);
  assert.equal(error.name, "ExtensionError");
  assert.equal(error.code, "provider_timeout");
  assert.equal(error.cause, cause);
  assert.deepEqual(error.details, { providerId: "memory_1" });
});


test("provider identities are qualified at the receive boundary", () => {
  const first = knowledgeProvider({ id: "knowledge_a" });
  const second = knowledgeProvider({ id: "knowledge_b" });
  const value = completeResult({
    entries: [
      knowledgeEntry({
        id: "entry",
        sourceId: "doc",
        references: ["doc", "exec_1"],
      }),
    ],
    references: [documentReference({ id: "ref", documentId: "doc" })],
  });
  const a = parseProviderQueryResult(first, value);
  const b = parseProviderQueryResult(second, value);
  assert.notEqual(a.entries[0].id, b.entries[0].id);
  assert.notEqual(a.entries[0].sourceId, b.entries[0].sourceId);
  assert.notEqual(
    a.references[0].documentId,
    b.references[0].documentId
  );
  assert.deepEqual(a.entries[0].references, [
    a.entries[0].sourceId,
    "exec_1",
  ]);
  assert.equal(
    a.entries[0].metadata?.resourceProviderId,
    "knowledge_a"
  );

  const forged = parseProviderQueryResult(
    first,
    completeResult({
      entries: [knowledgeEntry({ id: "res_FORGED" })],
    })
  );
  assert.notEqual(forged.entries[0].id, "res_FORGED");
  assert.match(forged.entries[0].id, /^res_/);
});

test("provider freshness cannot promote non-world data to current", () => {
  const memory = memoryProvider();
  expectExtensionError(
    () =>
      parseProviderQueryResult(
        memory,
        completeResult({
          entries: [resourceEntry({ freshness: "current" })],
        })
      ),
    "provider_invalid_result",
    "memory current freshness"
  );

  const world = {
    id: "world_1",
    kind: "worldState" as const,
    scope: "general" as const,
    async getCurrentState() {
      return completeResult();
    },
  };
  const parsed = parseProviderQueryResult(
    world,
    completeResult({
      entries: [
        resourceEntry({
          id: "world_entry",
          type: "observation",
          source: "world",
          freshness: "current",
        }),
      ],
    })
  );
  assert.equal(parsed.entries[0].freshness, "current");
});

test("provider results are bounded before aggregation", () => {
  const knowledge = knowledgeProvider();
  const cases: Array<{ name: string; value: unknown }> = [
    {
      name: "too many entries",
      value: completeResult({
        entries: Array.from({ length: 257 }, (_, index) =>
          knowledgeEntry({ id: `e${index}` })
        ),
      }),
    },
    {
      name: "too many references",
      value: completeResult({
        references: Array.from({ length: 257 }, (_, index) =>
          documentReference({ id: `r${index}` })
        ),
      }),
    },
    {
      name: "content too large",
      value: completeResult({
        entries: [
          knowledgeEntry({ content: "x".repeat(100_001) }),
        ],
      }),
    },
    {
      name: "cursor too long",
      value: completeResult({ nextCursor: "x".repeat(2_001) }),
    },
  ];
  for (const { name, value } of cases) {
    expectExtensionError(
      () => parseProviderQueryResult(knowledge, value),
      "provider_invalid_result",
      name
    );
  }

  const truncatedIssues = parseProviderQueryResult(
    knowledge,
    completeResult({
      issues: [
        {
          providerId: "knowledge_1",
          code: "x",
          retryable: false,
          message: "m".repeat(2_001),
        },
      ],
    })
  );
  assert.equal(truncatedIssues.issues[0].message.length, 2_000);
  assert.match(truncatedIssues.issues[0].message, /\.\.\.$/);
});

test("invalid provider results retain the provider id as evidence", () => {
  const knowledge = knowledgeProvider();
  assert.throws(
    () =>
      parseProviderQueryResult(
        knowledge,
        completeResult({ entries: [knowledgeEntry({ source: "world" })] })
      ),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "provider_invalid_result");
      assert.equal(error.details?.providerId, "knowledge_1");
      assert.ok(error.cause !== undefined);
      return true;
    }
  );
});

test("access matching, call contexts, and capability pages validate", () => {
  const binding = {
    adapterId: "adapter_a",
    worldKey: "world_1",
    executionBindingKey: "bind_1",
  };
  const general = parseResourceAccessContext(TEST_ACCESS);
  assert.equal(
    providerMatchesAccess(general, {
      scope: "adapter",
      adapterId: "adapter_a",
    }),
    false
  );
  const bound = parseResourceAccessContext({
    ...TEST_ACCESS,
    binding,
  });
  assert.equal(
    providerMatchesAccess(bound, {
      scope: "adapter",
      adapterId: "adapter_a",
    }),
    true
  );

  const call = parseResourceCallContext({
    access: TEST_ACCESS,
    generation: 0,
    requestId: "req_1",
    signal: new AbortController().signal,
    limits: {
      maxProviders: 4,
      maxConcurrent: 2,
      maxItems: 12,
      maxContentChars: 8_000,
      maxResponseBytes: 32_000,
      maxReadChars: 4_000,
      timeoutMs: 1_000,
    },
  });
  assert.equal(call.generation, 0);

  assert.deepEqual(
    parseCapabilityListInput({
      query: "craft",
      tags: ["skill"],
      limit: 2,
    }),
    { query: "craft", tags: ["skill"], limit: 2 }
  );

  const provider = capabilityProvider();
  const page = parseCapabilityPage(provider, {
    items: [capabilityDescriptor()],
    truncated: false,
  });
  assert.equal(page.items[0].ownerId, "capability_1");
  assert.match(page.items[0].id, /^res_/);
});
