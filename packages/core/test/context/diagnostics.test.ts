import assert from "node:assert/strict";
import test from "node:test";

import { ContextError } from "@ludensagent/core/context/errors.ts";
import { createContextRetriever } from "@ludensagent/core/context/retriever.ts";
import type {
  ContextEntry,
  ContextRetrievalDiagnostics,
} from "@ludensagent/core/context/types.ts";

function entry(
  id: string,
  overrides: Partial<ContextEntry> = {}
): ContextEntry {
  return {
    id,
    type: "observation",
    source: "memory",
    content: `content ${id}`,
    createdAt: 1,
    provenance: "source",
    freshness: "recent",
    ...overrides,
  };
}

function diagnostics(
  overrides: Partial<ContextRetrievalDiagnostics> = {}
): ContextRetrievalDiagnostics {
  return {
    completeness: "partial",
    failedProviderIds: ["memory_2"],
    notQueriedProviderIds: [],
    truncated: true,
    issues: [
      {
        providerId: "memory_2",
        code: "provider_unavailable",
        retryable: true,
        message: "backend down",
      },
    ],
    ...overrides,
  };
}

test("optional partial diagnostics keep entries and add a runtime note", async () => {
  const retriever = createContextRetriever({
    clock: () => 100,
    ports: {
      memory: {
        async search() {
          return {
            entries: [entry("mem_1")],
            references: [],
            diagnostics: diagnostics({
              notQueriedProviderIds: ["memory_3"],
            }),
          };
        },
      },
    },
  });

  const result = await retriever.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["memory"], query: "wolf" },
  });

  assert.deepEqual(
    result.entries.map((item) => item.id),
    ["mem_1", "ctx_retrieval_diagnostic_memory"]
  );
  const diagnostic = result.entries[1];
  assert.equal(diagnostic.source, "runtime");
  assert.equal(diagnostic.type, "observation");
  assert.equal(diagnostic.provenance, "source");
  assert.equal(diagnostic.freshness, "current");
  assert.match(diagnostic.content, /memory results are incomplete/);
  assert.match(diagnostic.content, /memory_2/);
  assert.match(diagnostic.content, /provider_unavailable/);

  assert.equal(result.diagnostics?.length, 1);
  assert.equal(result.diagnostics?.[0].source, "memory");
  assert.equal(result.diagnostics?.[0].completeness, "partial");
  assert.equal(result.traces[0].status, "ok");
  assert.equal(result.traces[0].diagnostics?.completeness, "partial");
  assert.deepEqual(result.unavailableSources, []);
});

test("a required source that reports partial completeness blocks the build", async () => {
  const retriever = createContextRetriever({
    ports: {
      memory: {
        async search() {
          return {
            entries: [entry("mem_1")],
            references: [],
            diagnostics: diagnostics(),
          };
        },
      },
    },
  });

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
      assert.equal(error.code, "provider_required_unavailable");
      const details = error.details;
      assert.equal(details?.source, "memory");
      assert.ok(details?.diagnostics !== undefined);
      return true;
    }
  );
});

test("required complete pagination or truncation is not a source failure", async () => {
  const retriever = createContextRetriever({
    ports: {
      knowledge: {
        async search() {
          return {
            entries: [
              entry("know_1", {
                source: "knowledge",
                type: "knowledge",
              }),
            ],
            references: [],
            diagnostics: {
              completeness: "complete",
              failedProviderIds: [],
              notQueriedProviderIds: [],
              truncated: true,
              issues: [],
              nextCursor: "page_2",
            },
          };
        },
      },
    },
  });

  const result = await retriever.retrieve({
    sessionId: "ses_1",
    plan: {
      sources: ["knowledge"],
      query: "rules",
      requiredSources: ["knowledge"],
    },
  });
  assert.deepEqual(
    result.entries.map((item) => item.id),
    ["know_1"]
  );
  assert.equal(result.diagnostics?.[0].truncated, true);
  assert.equal(result.diagnostics?.[0].nextCursor, "page_2");
  assert.equal(result.traces[0].diagnostics?.nextCursor, "page_2");
});

test("malformed diagnostics fail the source instead of becoming empty success", async () => {
  const retriever = createContextRetriever({
    ports: {
      memory: {
        async search() {
          return {
            entries: [entry("mem_1")],
            references: [],
            diagnostics: {
              completeness: "partial",
              failedProviderIds: "memory_2" as never,
              notQueriedProviderIds: [],
              truncated: false,
              issues: [],
            },
          };
        },
      },
    },
  });

  const optional = await retriever.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["memory"] },
  });
  assert.deepEqual(optional.entries, []);
  assert.deepEqual(optional.unavailableSources, ["memory"]);
  assert.equal(optional.traces[0].status, "failed");
  assert.match(optional.traces[0].error ?? "", /failedProviderIds/);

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
      assert.equal(error.code, "invalid_context");
      return true;
    }
  );
});

test("malformed diagnostics variants fail the optional source", async () => {
  const base = {
    completeness: "partial",
    failedProviderIds: ["memory_2"],
    notQueriedProviderIds: [],
    truncated: false,
    issues: [
      {
        providerId: "memory_2",
        code: "provider_unavailable",
        retryable: true,
        message: "down",
      },
    ],
  };
  const variants: unknown[] = [
    null,
    { ...base, completeness: "unknown" },
    { ...base, truncated: "no" },
    { ...base, issues: "no" },
    { ...base, issues: [null] },
    { ...base, issues: [{ ...base.issues[0], providerId: "" }] },
    { ...base, issues: [{ ...base.issues[0], code: "" }] },
    { ...base, issues: [{ ...base.issues[0], retryable: "no" }] },
    { ...base, issues: [{ ...base.issues[0], message: 1 }] },
    { ...base, nextCursor: 1 },
    { ...base, failedProviderIds: "no" },
    { ...base, notQueriedProviderIds: [""] },
  ];
  for (const [index, variant] of variants.entries()) {
    const retriever = createContextRetriever({
      ports: {
        memory: {
          async search() {
            return {
              entries: [entry("mem_1")],
              references: [],
              diagnostics: variant as never,
            };
          },
        },
      },
    });
    const result = await retriever.retrieve({
      sessionId: "ses_1",
      plan: { sources: ["memory"] },
    });
    const label = `variant ${index}`;
    assert.deepEqual(result.entries, [], label);
    assert.deepEqual(result.unavailableSources, ["memory"], label);
    assert.equal(result.traces[0].status, "failed", label);
  }
});

test("partial diagnostics without issues still produce a bounded note", async () => {
  const retriever = createContextRetriever({
    clock: () => 100,
    ports: {
      memory: {
        async search() {
          return {
            entries: [],
            references: [],
            diagnostics: {
              completeness: "partial",
              failedProviderIds: ["memory_2", "memory_2"],
              notQueriedProviderIds: [],
              truncated: false,
              issues: [],
            },
          };
        },
      },
    },
  });
  const result = await retriever.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["memory"] },
  });
  const diagnostic = result.entries.find((item) =>
    item.id.startsWith("ctx_retrieval_diagnostic_")
  );
  assert.ok(diagnostic !== undefined);
  assert.match(diagnostic.content, /memory_2/);
  assert.equal(result.diagnostics?.[0].failedProviderIds.length, 1);
});

test("diagnostics issue lists are capped and messages bounded", async () => {
  const retriever = createContextRetriever({
    ports: {
      memory: {
        async search() {
          return {
            entries: [],
            references: [],
            diagnostics: {
              completeness: "partial",
              failedProviderIds: [],
              notQueriedProviderIds: [],
              truncated: false,
              issues: Array.from({ length: 40 }, (_, index) => ({
                providerId: "memory_2",
                code: `code_${index}`,
                retryable: true,
                message: "m".repeat(600),
              })),
            },
          };
        },
      },
    },
  });
  const result = await retriever.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["memory"] },
  });
  assert.equal(result.diagnostics?.[0].issues.length, 32);
  assert.equal(result.diagnostics?.[0].issues[0].message.length, 500);
});

test("required partial diagnostics cannot mask cancellation", async () => {
  const controller = new AbortController();
  const retriever = createContextRetriever({
    ports: {
      memory: {
        async search() {
          controller.abort();
          return {
            entries: [entry("mem_1")],
            references: [],
            diagnostics: diagnostics(),
          };
        },
      },
    },
  });
  await assert.rejects(
    retriever.retrieve({
      sessionId: "ses_1",
      plan: {
        sources: ["memory"],
        requiredSources: ["memory"],
      },
      signal: controller.signal,
    }),
    (error: unknown) => {
      assert.ok(error instanceof ContextError);
      assert.equal(error.code, "cancelled");
      return true;
    }
  );
});

test("pre-aborted retrieval with a plan is cancelled", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const retriever = createContextRetriever({
    ports: {
      memory: {
        async search() {
          calls += 1;
          return { entries: [], references: [] };
        },
      },
    },
  });
  await assert.rejects(
    retriever.retrieve({
      sessionId: "ses_1",
      plan: { sources: ["memory"] },
      signal: controller.signal,
    }),
    (error: unknown) => {
      assert.ok(error instanceof ContextError);
      assert.equal(error.code, "cancelled");
      return true;
    }
  );
  assert.equal(calls, 0);
});

test("optional provider results are rejected after cancellation", async () => {
  const controller = new AbortController();
  const retriever = createContextRetriever({
    ports: {
      memory: {
        async search() {
          controller.abort();
          return {
            entries: [entry("mem_1")],
            references: [],
          };
        },
      },
    },
  });
  await assert.rejects(
    retriever.retrieve({
      sessionId: "ses_1",
      plan: { sources: ["memory"] },
      signal: controller.signal,
    }),
    (error: unknown) => {
      assert.ok(error instanceof ContextError);
      assert.equal(error.code, "cancelled");
      return true;
    }
  );
});

test("diagnostic content is bounded for many providers and codes", async () => {
  const failedProviderIds = Array.from(
    { length: 8 },
    (_, index) => `provider_${index}_${"p".repeat(190)}`
  );
  const issues = Array.from({ length: 8 }, (_, index) => ({
    providerId: "memory_1",
    code: `code_${index}_${"c".repeat(190)}`,
    retryable: true,
    message: "m",
  }));
  const retriever = createContextRetriever({
    clock: () => 100,
    ports: {
      memory: {
        async search() {
          return {
            entries: [],
            references: [],
            diagnostics: {
              completeness: "partial",
              failedProviderIds,
              notQueriedProviderIds: [],
              truncated: false,
              issues,
            },
          };
        },
      },
    },
  });
  const result = await retriever.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["memory"] },
  });
  const diagnostic = result.entries.find((item) =>
    item.id.startsWith("ctx_retrieval_diagnostic_")
  );
  assert.ok(diagnostic !== undefined);
  assert.ok(diagnostic.content.length <= 600);
  assert.match(diagnostic.content, /\.\.\.$/);
});

test("provider cancellation errors cancel the retrieval", async () => {
  for (const required of [false, true]) {
    const retriever = createContextRetriever({
      ports: {
        memory: {
          async search() {
            throw { code: "cancelled", message: "stopped" };
          },
        },
      },
    });
    await assert.rejects(
      retriever.retrieve({
        sessionId: "ses_1",
        plan: {
          sources: ["memory"],
          ...(required
            ? { requiredSources: ["memory"] }
            : {}),
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "cancelled");
        return true;
      },
      `required=${required}`
    );
  }
});
