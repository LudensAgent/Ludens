import assert from "node:assert/strict";
import test from "node:test";

import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import type { ExtensionErrorCode } from "@ludensagent/core/extensions/errors.ts";
import type { ResourceProvider } from "@ludensagent/core/extensions/types.ts";
import {
  decodeResourceIdentity,
  deriveExecutionBindingKey,
  encodeResourceIdentity,
  parseCapabilityDescriptor,
  parseCapabilityListInput,
  parseCapabilityPage,
  parseProviderQueryResult,
  parseProviderReadResult,
  parseResourceAccessContext,
  parseResourceCallContext,
  parseResourceProvider,
  parseResourceQueryInput,
  parseResourceQueryLimits,
  parseResourceReadRequest,
  parseResourceRef,
  providerMatchesAccess,
  resolveResourceQueryLimits,
  sameAccess,
} from "@ludensagent/core/extensions/validation.ts";
import {
  capabilityDescriptor,
  capabilityProvider,
  completeResult,
  documentReference,
  knowledgeEntry,
  knowledgeProvider,
  memoryProvider,
  resourceEntry,
  TEST_ACCESS,
} from "./helpers.ts";

function expectError(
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

const SIGNAL = new AbortController().signal;

const VALIDATION_LIMITS = {
  maxProviders: 4,
  maxConcurrent: 2,
  maxItems: 12,
  maxContentChars: 8_000,
  maxResponseBytes: 32_000,
  maxReadChars: 4_000,
  timeoutMs: 1_000,
};

function callContext(): {
  access: typeof TEST_ACCESS;
  generation: number;
  requestId: string;
  signal: AbortSignal;
  limits: typeof VALIDATION_LIMITS;
} {
  return {
    access: TEST_ACCESS,
    generation: 1,
    requestId: "req_1",
    signal: SIGNAL,
    limits: VALIDATION_LIMITS,
  };
}

function encodeCursor(prefix: string, payload: unknown): string {
  return `${prefix}${Buffer.from(
    JSON.stringify(payload),
    "utf8"
  ).toString("base64url")}`;
}

test("validation rejects malformed access, provider, and call shapes", () => {
  const cases: Array<{
    name: string;
    run: () => unknown;
    code?: ExtensionErrorCode;
  }> = [
    {
      name: "access is not an object",
      run: () => parseResourceAccessContext(null),
      code: "invalid_input",
    },
    {
      name: "access session is empty",
      run: () =>
        parseResourceAccessContext({
          sessionId: "",
          principalKey: "user",
        }),
      code: "invalid_input",
    },
    {
      name: "access principal is empty",
      run: () =>
        parseResourceAccessContext({
          sessionId: "ses",
          principalKey: "",
        }),
      code: "invalid_input",
    },
    {
      name: "access binding is not an object",
      run: () =>
        parseResourceAccessContext({
          sessionId: "ses",
          principalKey: "user",
          binding: "world",
        }),
      code: "invalid_input",
    },
    {
      name: "provider is not an object",
      run: () => parseResourceProvider({}),
      code: "invalid_input",
    },
    {
      name: "provider is null",
      run: () => parseResourceProvider(null),
      code: "invalid_input",
    },
    {
      name: "provider id is empty",
      run: () =>
        parseResourceProvider({
          id: "",
          kind: "memory",
          scope: "general",
          search: async () => completeResult(),
        }),
      code: "invalid_input",
    },
    {
      name: "provider scope is invalid",
      run: () =>
        parseResourceProvider({
          id: "m",
          kind: "memory",
          scope: "world",
          search: async () => completeResult(),
        }),
      code: "invalid_input",
    },
    {
      name: "provider version is empty",
      run: () => {
        const provider = memoryProvider();
        return parseResourceProvider({ ...provider, version: "" });
      },
      code: "invalid_input",
    },
    {
      name: "limits are not an object",
      run: () => parseResourceQueryLimits(null),
      code: "invalid_input",
    },
    {
      name: "call is not an object",
      run: () => parseResourceCallContext(null),
      code: "invalid_input",
    },
    {
      name: "call generation is invalid",
      run: () =>
        parseResourceCallContext({ ...callContext(), generation: -1 }),
      code: "invalid_input",
    },
    {
      name: "call requestId is empty",
      run: () =>
        parseResourceCallContext({ ...callContext(), requestId: "" }),
      code: "invalid_input",
    },
    {
      name: "call signal is invalid",
      run: () => parseResourceCallContext({ ...callContext(), signal: {} }),
      code: "invalid_input",
    },
    {
      name: "ref is not an object",
      run: () => parseResourceRef(null),
      code: "invalid_input",
    },
    {
      name: "ref provider is empty",
      run: () => parseResourceRef({ providerId: "", documentId: "d" }),
      code: "invalid_input",
    },
    {
      name: "ref version is empty",
      run: () =>
        parseResourceRef({
          providerId: "p",
          documentId: "d",
          version: "",
        }),
      code: "invalid_input",
    },
    {
      name: "read request is not an object",
      run: () => parseResourceReadRequest(null),
      code: "invalid_input",
    },
    {
      name: "read cursor is empty",
      run: () =>
        parseResourceReadRequest({
          ref: { providerId: "p", documentId: "d" },
          mode: "latest",
          cursor: "",
        }),
      code: "invalid_input",
    },
    {
      name: "query input is not an object",
      run: () => parseResourceQueryInput(null),
      code: "invalid_input",
    },
    {
      name: "empty providerIds",
      run: () =>
        parseResourceQueryInput({
          source: "memory",
          query: "q",
          providerIds: [],
        }),
      code: "invalid_input",
    },
    {
      name: "capability input is not an object",
      run: () => parseCapabilityListInput(null),
      code: "invalid_input",
    },
    {
      name: "capability query is too long",
      run: () =>
        parseCapabilityListInput({ query: "x".repeat(2_001) }),
      code: "invalid_input",
    },
    {
      name: "capability limit is zero",
      run: () => parseCapabilityListInput({ limit: 0 }),
      code: "invalid_input",
    },
    {
      name: "capability cursor is empty",
      run: () => parseCapabilityListInput({ cursor: "" }),
      code: "invalid_input",
    },
    {
      name: "capability tags are not an array",
      run: () => parseCapabilityListInput({ tags: "craft" }),
      code: "invalid_input",
    },
    {
      name: "too many capability tags",
      run: () =>
        parseCapabilityListInput({
          tags: Array.from({ length: 33 }, (_, i) => `t${i}`),
        }),
      code: "invalid_input",
    },
    {
      name: "empty capability tag",
      run: () => parseCapabilityListInput({ tags: [""] }),
      code: "invalid_input",
    },
  ];

  for (const item of cases) {
    expectError(item.run, item.code ?? "invalid_input", item.name);
  }

  assert.equal(
    resolveResourceQueryLimits(undefined).maxItems,
    VALIDATION_LIMITS.maxItems
  );
  expectError(
    () => resolveResourceQueryLimits({ timeoutMs: 0 }),
    "invalid_input",
    "zero timeout"
  );
});

test("provider result shapes fail closed with specific evidence", () => {
  const memory = memoryProvider();
  const knowledge = knowledgeProvider();
  const tooManyIssues = Array.from({ length: 17 }, () => ({
    providerId: "knowledge_1",
    code: "x",
    retryable: false,
    message: "m",
  }));
  const cases: Array<{
    name: string;
    provider: ResourceProvider;
    value: unknown;
  }> = [
    { name: "result is not an object", provider: memory, value: null },
    {
      name: "entries is not an array",
      provider: memory,
      value: { ...completeResult(), entries: "no" },
    },
    {
      name: "references is not an array",
      provider: memory,
      value: { ...completeResult(), references: "no" },
    },
    {
      name: "completeness is invalid",
      provider: memory,
      value: completeResult({ completeness: "unknown" as never }),
    },
    {
      name: "nextCursor is not a string",
      provider: memory,
      value: completeResult({ nextCursor: 1 as never }),
    },
    {
      name: "issues is not an array",
      provider: memory,
      value: completeResult({ issues: "no" as never }),
    },
    {
      name: "issue item is not an object",
      provider: memory,
      value: completeResult({ issues: [null as never] }),
    },
    {
      name: "entry fails context validation",
      provider: memory,
      value: completeResult({
        entries: [{ id: "bad", type: "memory", source: "memory" } as never],
      }),
    },
    {
      name: "reference fails document validation",
      provider: knowledge,
      value: completeResult({
        references: [
          { id: "bad", source: "knowledge", documentId: "doc" } as never,
        ],
      }),
    },
    {
      name: "issue code is empty",
      provider: memory,
      value: completeResult({
        issues: [
          {
            providerId: "memory_1",
            code: "",
            retryable: false,
            message: "m",
          },
        ],
      }),
    },
    {
      name: "issue retryable is not boolean",
      provider: memory,
      value: completeResult({
        issues: [
          {
            providerId: "memory_1",
            code: "x",
            retryable: "no" as never,
            message: "m",
          },
        ],
      }),
    },
    {
      name: "issue message is not a string",
      provider: memory,
      value: completeResult({
        issues: [
          {
            providerId: "memory_1",
            code: "x",
            retryable: false,
            message: 1 as never,
          },
        ],
      }),
    },
    {
      name: "too many issues",
      provider: knowledge,
      value: completeResult({ issues: tooManyIssues }),
    },
    {
      name: "read result is not an object",
      provider: knowledge,
      value: null,
    },
  ];

  for (const item of cases) {
    if (item.name === "read result is not an object") {
      expectError(
        () => parseProviderReadResult(knowledge, item.value),
        "provider_invalid_result",
        item.name
      );
    } else {
      expectError(
        () => parseProviderQueryResult(item.provider, item.value),
        "provider_invalid_result",
        item.name
      );
    }
  }

  const readCases: Array<{ name: string; value: unknown }> = [
    {
      name: "read ref is invalid",
      value: {
        ref: { providerId: "knowledge_1" },
        entry: knowledgeEntry(),
        references: [],
        truncated: false,
      },
    },
    {
      name: "read references are not an array",
      value: {
        ref: { providerId: "knowledge_1", documentId: "d" },
        entry: knowledgeEntry(),
        references: "no",
        truncated: false,
      },
    },
    {
      name: "read truncated is not boolean",
      value: {
        ref: { providerId: "knowledge_1", documentId: "d" },
        entry: knowledgeEntry(),
        references: [],
        truncated: "no",
      },
    },
    {
      name: "read nextCursor is not a string",
      value: {
        ref: { providerId: "knowledge_1", documentId: "d" },
        entry: knowledgeEntry(),
        references: [],
        truncated: false,
        nextCursor: 1,
      },
    },
  ];
  for (const item of readCases) {
    expectError(
      () => parseProviderReadResult(knowledge, item.value),
      "provider_invalid_result",
      item.name
    );
  }
});

test("capability descriptor and page validation reject malformed shapes", () => {
  const provider = capabilityProvider();
  const descriptorCases: Array<{ name: string; value: unknown }> = [
    { name: "descriptor is not an object", value: null },
    {
      name: "missing description",
      value: { ...capabilityDescriptor(), description: "" },
    },
    {
      name: "invalid kind",
      value: capabilityDescriptor({ kind: "recipe" as never }),
    },
    {
      name: "tags are not strings",
      value: capabilityDescriptor({ tags: [1] as never }),
    },
    {
      name: "unavailableReason is not a string",
      value: capabilityDescriptor({ unavailableReason: 1 as never }),
    },
    {
      name: "version is empty",
      value: capabilityDescriptor({ version: "" }),
    },
    {
      name: "usage is not an object",
      value: capabilityDescriptor({ usage: null as never }),
    },
    {
      name: "guide relatedTools are invalid",
      value: capabilityDescriptor({
        usage: { type: "guide", relatedTools: "tool" as never },
      }),
    },
    {
      name: "usage type is unknown",
      value: capabilityDescriptor({ usage: { type: "other" } as never }),
    },
  ];
  for (const item of descriptorCases) {
    expectError(
      () => parseCapabilityDescriptor(provider, item.value),
      "provider_invalid_result",
      item.name
    );
  }

  const pageCases: Array<{ name: string; value: unknown }> = [
    { name: "page is not an object", value: null },
    {
      name: "items are not an array",
      value: { items: "no", truncated: false },
    },
    {
      name: "truncated is not boolean",
      value: { items: [], truncated: "no" },
    },
    {
      name: "nextCursor is not a string",
      value: { items: [], truncated: false, nextCursor: 1 },
    },
    {
      name: "item is invalid",
      value: { items: [null], truncated: false },
    },
  ];
  for (const item of pageCases) {
    expectError(
      () => parseCapabilityPage(provider, item.value),
      "provider_invalid_result",
      item.name
    );
  }
});

test("identity helpers reject malformed input", () => {
  expectError(
    () =>
      encodeResourceIdentity({
        kind: "document",
        providerId: "",
        key: "d",
      }),
    "invalid_input",
    "empty provider"
  );
  expectError(
    () =>
      encodeResourceIdentity({
        kind: "document",
        providerId: "p",
        key: "",
      }),
    "invalid_input",
    "empty key"
  );
  expectError(
    () => deriveExecutionBindingKey({ portId: "p" } as never),
    "invalid_input",
    "missing scope"
  );
  expectError(
    () => deriveExecutionBindingKey(null as never),
    "invalid_input",
    "binding is not an object"
  );
  assert.equal(decodeResourceIdentity("other"), null);
  assert.equal(decodeResourceIdentity("res_%%%"), null);
  assert.equal(
    decodeResourceIdentity(
      encodeCursor("res_", ["document", "p", "d"])
    ),
    null
  );

  const noBinding: typeof TEST_ACCESS = {
    sessionId: "s",
    principalKey: "u",
  };
  assert.equal(sameAccess(noBinding, { ...noBinding }), true);
  assert.equal(
    sameAccess(noBinding, {
      ...noBinding,
      binding: {
        adapterId: "a",
        worldKey: "w",
        executionBindingKey: "b",
      },
    }),
    false
  );
  assert.equal(
    providerMatchesAccess(noBinding, {
      scope: "general",
    }),
    true
  );
  assert.equal(
    providerMatchesAccess(noBinding, {
      scope: "adapter",
      adapterId: "a",
    }),
    false
  );
});

test("hard bounds cover entries, references, descriptors, and pages", () => {
  const knowledge = knowledgeProvider();
  const cases: Array<{ name: string; run: () => unknown }> = [
    {
      name: "entry title too long",
      run: () =>
        parseProviderQueryResult(
          knowledge,
          completeResult({
            entries: [
              knowledgeEntry({ title: "x".repeat(1_001) }),
            ],
          })
        ),
    },
    {
      name: "too many entry references",
      run: () =>
        parseProviderQueryResult(
          knowledge,
          completeResult({
            entries: [
              knowledgeEntry({
                references: Array.from(
                  { length: 65 },
                  (_, index) => `ref_${index}`
                ),
              }),
            ],
          })
        ),
    },
    {
      name: "reference identity too long",
      run: () =>
        parseProviderQueryResult(
          knowledge,
          completeResult({
            references: [
              documentReference({ id: "x".repeat(2_001) }),
            ],
          })
        ),
    },
    {
      name: "read result returns too many references",
      run: () =>
        parseProviderReadResult(knowledge, {
          ref: { providerId: "knowledge_1", documentId: "doc" },
          entry: knowledgeEntry({ sourceId: "doc" }),
          references: Array.from({ length: 257 }, (_, index) =>
            documentReference({
              id: `ref_${index}`,
              documentId: "doc",
            })
          ),
          truncated: false,
        }),
    },
    {
      name: "descriptor name too long",
      run: () =>
        parseCapabilityDescriptor(
          capabilityProvider(),
          capabilityDescriptor({ name: "x".repeat(201) })
        ),
    },
    {
      name: "descriptor description too long",
      run: () =>
        parseCapabilityDescriptor(
          capabilityProvider(),
          capabilityDescriptor({ description: "x".repeat(2_001) })
        ),
    },
    {
      name: "capability page returns too many items",
      run: () =>
        parseCapabilityPage(capabilityProvider(), {
          items: Array.from({ length: 257 }, () =>
            capabilityDescriptor()
          ),
          truncated: false,
        }),
    },
    {
      name: "provider id too long",
      run: () =>
        parseResourceQueryInput({
          source: "memory",
          query: "q",
          providerIds: ["x".repeat(201)],
        }),
    },
    {
      name: "descriptor id too long",
      run: () =>
        parseCapabilityDescriptor(
          capabilityProvider(),
          capabilityDescriptor({ id: "x".repeat(201) })
        ),
    },
    {
      name: "descriptor tag too long",
      run: () =>
        parseCapabilityDescriptor(
          capabilityProvider(),
          capabilityDescriptor({ tags: ["x".repeat(101)] })
        ),
    },
    {
      name: "too many related tools",
      run: () =>
        parseCapabilityDescriptor(
          capabilityProvider(),
          capabilityDescriptor({
            usage: {
              type: "guide",
              relatedTools: Array.from(
                { length: 33 },
                (_, index) => `tool_${index}`
              ),
            },
          })
        ),
    },
    {
      name: "related tool name too long",
      run: () =>
        parseCapabilityDescriptor(
          capabilityProvider(),
          capabilityDescriptor({
            usage: {
              type: "guide",
              relatedTools: ["x".repeat(101)],
            },
          })
        ),
    },
    {
      name: "execution tool name too long",
      run: () =>
        parseCapabilityDescriptor(
          capabilityProvider(),
          capabilityDescriptor({
            kind: "tool",
            usage: {
              type: "tool",
              executionToolName: "x".repeat(201),
            },
          })
        ),
    },
    {
      name: "issue code too long",
      run: () =>
        parseProviderQueryResult(
          knowledge,
          completeResult({
            issues: [
              {
                providerId: "knowledge_1",
                code: "x".repeat(201),
                retryable: false,
                message: "m",
              },
            ],
          })
        ),
    },
    {
      name: "reference field too long",
      run: () =>
        parseProviderQueryResult(
          knowledge,
          completeResult({
            references: [
              documentReference({
                documentId: "x".repeat(2_001),
              }),
            ],
          })
        ),
    },
  ];
  for (const item of cases) {
    const isInputError = item.name === "provider id too long";
    expectError(
      item.run,
      isInputError ? "invalid_input" : "provider_invalid_result",
      item.name
    );
  }

  const toolDescriptor = parseCapabilityDescriptor(
    capabilityProvider(),
    capabilityDescriptor({
      kind: "tool",
      usage: { type: "tool", executionToolName: "game__mine" },
    })
  );
  assert.equal(toolDescriptor.usage.type, "tool");
});

test("optional descriptor, reference, and cursor fields are preserved", () => {
  const provider = capabilityProvider();
  const descriptor = parseCapabilityDescriptor(
    provider,
    capabilityDescriptor({
      version: "1.0.0",
      tags: ["craft"],
      documentRef: {
        providerId: "capability_1",
        documentId: "doc",
        version: "1.0",
        section: "rules",
        contentHash: "hash",
      },
      unavailableReason: "missing tool",
      usage: { type: "guide", relatedTools: ["game__mine"] },
    })
  );
  assert.deepEqual(descriptor.tags, ["craft"]);
  assert.equal(descriptor.documentRef?.section, "rules");
  assert.equal(descriptor.unavailableReason, "missing tool");
  assert.deepEqual(
    descriptor.usage.type === "guide"
      ? descriptor.usage.relatedTools
      : undefined,
    ["game__mine"]
  );

  const read = parseProviderReadResult(knowledgeProvider(), {
    ref: {
      providerId: "knowledge_1",
      documentId: "doc",
      version: "1.0",
      section: "rules",
      contentHash: "hash",
    },
    entry: knowledgeEntry({
      sourceId: "doc",
      metadata: { observedAt: 1 },
    }),
    references: [
      documentReference({ version: "1.0", section: "rules" }),
    ],
    truncated: false,
    nextCursor: "page_2",
  });
  assert.equal(read.nextCursor, "page_2");
  assert.equal(read.entry.metadata?.observedAt, 1);
});

test("capability list tags are bounded", () => {
  expectError(
    () => parseCapabilityListInput({ tags: ["x".repeat(101)] }),
    "invalid_input",
    "capability tag too long"
  );
});

test("resource refs are bounded", () => {
  expectError(
    () =>
      parseResourceReadRequest({
        ref: {
          providerId: "knowledge_1",
          documentId: "x".repeat(2_001),
        },
        mode: "latest",
      }),
    "invalid_input",
    "ref document id too long"
  );
});
