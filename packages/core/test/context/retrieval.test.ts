import assert from "node:assert/strict";
import test from "node:test";

import { ContextError } from "@ludensagent/core/context/errors.ts";
import { createContextRetriever } from "@ludensagent/core/context/retriever.ts";
import type {
  ContextEntry,
  ContextPortSearchRequest,
  DocumentReference,
} from "@ludensagent/core/context/types.ts";
import type { TranscriptSearchResult } from "@ludensagent/core/session/types.ts";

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

const documentRef = (
  id: string,
  overrides: Partial<DocumentReference> = {}
): DocumentReference => ({
  id,
  source: "knowledge",
  documentId: `doc_${id}`,
  contentHash: `hash_${id}`,
  ...overrides,
});

async function expectContextRejection(
  promise: Promise<unknown>,
  code: ContextError["code"],
  label: string
): Promise<void> {
  await assert.rejects(
    promise,
    (error: unknown) => {
      assert.ok(error instanceof ContextError, label);
      assert.equal(error.code, code, label);
      return true;
    },
    label
  );
}

test("retrieval without a plan does not query any provider", async () => {
  let calls = 0;
  const retriever = createContextRetriever({
    ports: {
      memory: {
        search: async () => {
          calls += 1;
          return { entries: [], references: [] };
        },
      },
    },
  });

  const result = await retriever.retrieve({ sessionId: "ses_1" });
  assert.equal(calls, 0);
  assert.deepEqual(result, {
    entries: [],
    references: [],
    unavailableSources: [],
    traces: [],
  });
});

test("retrieval queries only planned sources and deduplicates results", async () => {
  const requests: ContextPortSearchRequest[] = [];
  let capabilityCalls = 0;
  const retriever = createContextRetriever({
    clock: () => 100,
    ports: {
      memory: {
        search: async (request) => {
          requests.push(request);
          return {
            entries: [entry("mem_1")],
            references: [documentRef("doc_1")],
          };
        },
      },
      knowledge: {
        search: async () => ({
          entries: [
            entry("mem_1"),
            entry("know_1", { source: "knowledge" }),
          ],
          references: [documentRef("doc_1"), documentRef("doc_2")],
        }),
      },
      capability: {
        search: async () => {
          capabilityCalls += 1;
          return { entries: [], references: [] };
        },
      },
    },
  });

  const result = await retriever.retrieve({
    sessionId: "ses_1",
    plan: {
      sources: ["memory", "knowledge"],
      query: "state",
      limit: 2,
    },
  });

  assert.deepEqual(requests, [{ query: "state", limit: 2 }]);
  assert.equal(capabilityCalls, 0);
  assert.deepEqual(
    result.entries.map((item) => item.id),
    ["mem_1", "know_1"]
  );
  assert.deepEqual(
    result.references.map((item) => item.id),
    ["doc_1", "doc_2"]
  );
  assert.deepEqual(result.unavailableSources, []);
  assert.deepEqual(result.traces, [
    { source: "memory", status: "ok", entryCount: 1, durationMs: 0 },
    {
      source: "knowledge",
      status: "ok",
      entryCount: 2,
      durationMs: 0,
      omittedEntryIds: ["mem_1"],
      omittedReferenceIds: ["doc_1"],
    },
  ]);
});

test("an empty retrieval plan is an explicit no-op", async () => {
  let calls = 0;
  const retriever = createContextRetriever({
    ports: {
      memory: {
        search: async () => {
          calls += 1;
          return { entries: [], references: [] };
        },
      },
    },
  });

  const result = await retriever.retrieve({
    sessionId: "ses_1",
    plan: { sources: [] },
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, {
    entries: [],
    references: [],
    unavailableSources: [],
    traces: [],
  });
});

test("references from a source without selected entries are omitted", async () => {
  const retriever = createContextRetriever({
    ports: {
      memory: {
        search: async () => ({
          entries: [entry("mem_1")],
          references: [documentRef("doc_1")],
        }),
      },
      capability: {
        search: async () => ({
          entries: [entry("mem_1")],
          references: [documentRef("cap_doc")],
        }),
      },
    },
  });

  const result = await retriever.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["memory", "capability"] },
  });
  assert.deepEqual(
    result.references.map((item) => item.id),
    ["doc_1"]
  );
  assert.deepEqual(result.traces[1].omittedEntryIds, ["mem_1"]);
  assert.deepEqual(result.traces[1].omittedReferenceIds, ["cap_doc"]);
});

test("optional failures are unavailable while other sources continue", async () => {
  const retriever = createContextRetriever({
    ports: {
      memory: {
        search: async () => ({
          entries: [entry("mem_1")],
          references: [],
        }),
      },
      knowledge: {
        search: async () => {
          throw new Error("knowledge down");
        },
      },
    },
  });

  const result = await retriever.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["memory", "knowledge", "capability"] },
  });

  assert.deepEqual(
    result.entries.map((item) => item.id),
    ["mem_1"]
  );
  assert.deepEqual(result.unavailableSources, ["knowledge", "capability"]);
  assert.deepEqual(
    result.traces.map((trace) => [trace.source, trace.status]),
    [
      ["memory", "ok"],
      ["knowledge", "failed"],
      ["capability", "unavailable"],
    ]
  );
  assert.match(result.traces[1].error ?? "", /knowledge down/);
});

test("required sources block the request", async () => {
  const missing = createContextRetriever({});
  await expectContextRejection(
    missing.retrieve({
      sessionId: "ses_1",
      plan: { sources: ["capability"], requiredSources: ["capability"] },
    }),
    "provider_required_unavailable",
    "missing required port"
  );

  const failing = createContextRetriever({
    ports: {
      knowledge: {
        search: async () => {
          throw new Error("down");
        },
      },
    },
  });
  await expectContextRejection(
    failing.retrieve({
      sessionId: "ses_1",
      plan: { sources: ["knowledge"], requiredSources: ["knowledge"] },
    }),
    "provider_required_unavailable",
    "failing required port"
  );
});

test("malformed provider entries are treated as provider failures", async () => {
  const retriever = createContextRetriever({
    ports: {
      memory: {
        search: async () =>
          ({ entries: [{ id: "bad" }], references: [] }) as never,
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

  const required = createContextRetriever({
    ports: {
      memory: {
        search: async () =>
          ({ entries: [{ id: "bad" }], references: [] }) as never,
      },
    },
  });
  await assert.rejects(
    required.retrieve({
      sessionId: "ses_1",
      plan: { sources: ["memory"], requiredSources: ["memory"] },
    }),
    (error: unknown) => {
      assert.ok(error instanceof ContextError, "malformed required entry");
      assert.equal(error.code, "invalid_context", "malformed required entry");
      assert.deepEqual(error.details?.source, "memory");
      assert.ok(
        typeof error.details?.trace === "object",
        "required failure carries a trace"
      );
      return true;
    },
    "malformed required entry"
  );
});

test("transcript retrieval converts search results into traceable entries", async () => {
  const results: TranscriptSearchResult[] = [
    {
      sequence: 3,
      messageId: "msg_3",
      role: "user",
      snippet: "found it",
      createdAt: 50,
    },
  ];
  const retriever = createContextRetriever({
    transcript: {
      search: async () => results,
    },
    clock: () => 10,
  });

  const result = await retriever.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["transcript"], query: "found", limit: 1 },
  });

  assert.deepEqual(result.entries, [
    {
      id: "transcript:msg_3",
      type: "observation",
      source: "session",
      sourceId: "msg_3",
      transcriptSequence: 3,
      title: "user",
      content: "found it",
      createdAt: 50,
      provenance: "source",
      freshness: "historical",
      references: ["transcript:msg_3"],
      metadata: { sessionId: "ses_1" },
    },
  ]);
  assert.deepEqual(result.traces, [
    { source: "transcript", status: "ok", entryCount: 1, durationMs: 0 },
  ]);

  const missing = createContextRetriever({});
  const unavailable = await missing.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["transcript"] },
  });
  assert.deepEqual(unavailable.unavailableSources, ["transcript"]);
  assert.equal(unavailable.traces[0].status, "unavailable");
});

test("retrieval honors cancellation and validates boundary input", async () => {
  const controller = new AbortController();
  controller.abort();
  const retriever = createContextRetriever({
    ports: {
      memory: {
        search: async () => ({ entries: [], references: [] }),
      },
    },
  });

  await expectContextRejection(
    retriever.retrieve({
      sessionId: "ses_1",
      plan: { sources: ["memory"] },
      signal: controller.signal,
    }),
    "cancelled",
    "pre-aborted retrieval"
  );

  const live = new AbortController();
  const aborting = createContextRetriever({
    ports: {
      memory: {
        search: async () => {
          live.abort();
          return { entries: [], references: [] };
        },
      },
    },
  });
  await expectContextRejection(
    aborting.retrieve({
      sessionId: "ses_1",
      plan: { sources: ["memory"] },
      signal: live.signal,
    }),
    "cancelled",
    "abort during the final source"
  );

  const between = new AbortController();
  const abortingBetween = createContextRetriever({
    ports: {
      memory: {
        search: async () => {
          between.abort();
          return { entries: [], references: [] };
        },
      },
      knowledge: {
        search: async () => ({ entries: [], references: [] }),
      },
    },
  });
  await expectContextRejection(
    abortingBetween.retrieve({
      sessionId: "ses_1",
      plan: { sources: ["memory", "knowledge"] },
      signal: between.signal,
    }),
    "cancelled",
    "abort between sources"
  );

  await expectContextRejection(
    retriever.retrieve({
      sessionId: "ses_1",
      signal: {} as AbortSignal,
    }),
    "invalid_request",
    "invalid signal"
  );

  const cases: Array<{ name: string; plan: unknown }> = [
    { name: "non-object plan", plan: null },
    { name: "non-array sources", plan: { sources: "memory" } },
    { name: "invalid source", plan: { sources: ["unknown"] } },
    {
      name: "required outside sources",
      plan: { sources: ["memory"], requiredSources: ["knowledge"] },
    },
    {
      name: "invalid limit",
      plan: { sources: ["memory"], limit: 0 },
    },
    {
      name: "invalid query",
      plan: { sources: ["memory"], query: 1 },
    },
  ];
  for (const { name, plan } of cases) {
    await expectContextRejection(
      retriever.retrieve({
        sessionId: "ses_1",
        plan: plan as never,
      }),
      "invalid_request",
      name
    );
  }
});

test("retrieval covers world-state, cognitive, and capability ports", async () => {
  const retriever = createContextRetriever({
    ports: {
      worldState: {
        getCurrentState: async () => ({
          entries: [entry("world_1", { source: "world" })],
          references: [],
        }),
      },
      cognitive: {
        query: async () => ({
          entries: [entry("cog_1", { source: "cognitive" })],
          references: [],
        }),
      },
      capability: {
        search: async () => ({
          entries: [entry("cap_1", { source: "runtime" })],
          references: [],
        }),
      },
    },
  });

  const result = await retriever.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["worldState", "cognitive", "capability"] },
  });
  assert.deepEqual(
    result.entries.map((item) => item.id),
    ["world_1", "cog_1", "cap_1"]
  );
});

test("retrieval validates required sources, result shapes, and duplicates", async () => {
  const retriever = createContextRetriever({});
  const invalidPlans: Array<{ name: string; plan: unknown }> = [
    {
      name: "required sources not an array",
      plan: { sources: ["memory"], requiredSources: "memory" },
    },
    {
      name: "unknown required source",
      plan: { sources: ["memory"], requiredSources: ["unknown"] },
    },
  ];
  for (const { name, plan } of invalidPlans) {
    await expectContextRejection(
      retriever.retrieve({ sessionId: "ses_1", plan: plan as never }),
      "invalid_request",
      name
    );
  }

  for (const result of [null, {}]) {
    const malformed = createContextRetriever({
      ports: {
        memory: {
          search: async () => result as never,
        },
      },
    });
    const response = await malformed.retrieve({
      sessionId: "ses_1",
      plan: { sources: ["memory"] },
    });
    assert.deepEqual(response.unavailableSources, ["memory"]);
    assert.equal(response.traces[0].status, "failed");
  }

  let calls = 0;
  const duplicate = createContextRetriever({
    ports: {
      memory: {
        search: async () => {
          calls += 1;
          return { entries: [entry("mem_1")], references: [] };
        },
      },
    },
  });
  const response = await duplicate.retrieve({
    sessionId: "ses_1",
    plan: {
      sources: ["memory", "memory"],
      requiredSources: ["memory", "memory"],
    },
  });
  assert.equal(calls, 1);
  assert.equal(response.traces.length, 1);
});

test("retrieval handles cancelled and failed transcript providers", async () => {
  const cancelled = createContextRetriever({
    transcript: {
      search: async () => {
        throw new ContextError("cancelled", "stop");
      },
    },
  });
  await expectContextRejection(
    cancelled.retrieve({
      sessionId: "ses_1",
      plan: { sources: ["transcript"] },
    }),
    "cancelled",
    "cancelled transcript provider"
  );

  const malformed = createContextRetriever({
    transcript: {
      search: async () => ({}) as never,
    },
  });
  const malformedResult = await malformed.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["transcript"] },
  });
  assert.deepEqual(malformedResult.unavailableSources, ["transcript"]);
  assert.equal(malformedResult.traces[0].status, "failed");

  const failing = createContextRetriever({
    transcript: {
      search: async () => {
        throw new Error("transcript down");
      },
    },
  });
  const failingResult = await failing.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["transcript"] },
  });
  assert.match(failingResult.traces[0].error ?? "", /transcript down/);
});

test("transcript results are validated at the boundary", async () => {
  const malformedResults: Array<{ name: string; result: unknown }> = [
    {
      name: "non-object result",
      result: null,
    },
    {
      name: "zero sequence",
      result: {
        sequence: 0,
        messageId: "msg_1",
        role: "user",
        snippet: "text",
        createdAt: 1,
      },
    },
    {
      name: "missing message id",
      result: {
        sequence: 1,
        messageId: "",
        role: "user",
        snippet: "text",
        createdAt: 1,
      },
    },
    {
      name: "invalid role",
      result: {
        sequence: 1,
        messageId: "msg_1",
        role: "unknown",
        snippet: "text",
        createdAt: 1,
      },
    },
    {
      name: "non-string snippet",
      result: {
        sequence: 1,
        messageId: "msg_1",
        role: "user",
        snippet: 1,
        createdAt: 1,
      },
    },
    {
      name: "negative createdAt",
      result: {
        sequence: 1,
        messageId: "msg_1",
        role: "user",
        snippet: "text",
        createdAt: -1,
      },
    },
  ];

  for (const { name, result } of malformedResults) {
    const retriever = createContextRetriever({
      transcript: {
        search: async () => [result] as never,
      },
    });
    const response = await retriever.retrieve({
      sessionId: "ses_1",
      plan: { sources: ["transcript"] },
    });
    assert.deepEqual(response.unavailableSources, ["transcript"], name);
    assert.equal(response.traces[0].status, "failed", name);
  }

  const required = createContextRetriever({
    transcript: {
      search: async () => ({}) as never,
    },
  });
  await expectContextRejection(
    required.retrieve({
      sessionId: "ses_1",
      plan: { sources: ["transcript"], requiredSources: ["transcript"] },
    }),
    "invalid_context",
    "malformed required transcript"
  );
});

test("transcript duplicates are recorded as omitted evidence", async () => {
  const retriever = createContextRetriever({
    clock: () => 10,
    transcript: {
      search: async () => [
        {
          sequence: 1,
          messageId: "msg_1",
          role: "user",
          snippet: "first",
          createdAt: 1,
        },
        {
          sequence: 2,
          messageId: "msg_1",
          role: "user",
          snippet: "second",
          createdAt: 2,
        },
      ],
    },
  });

  const result = await retriever.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["transcript"] },
  });
  assert.deepEqual(
    result.entries.map((item) => item.id),
    ["transcript:msg_1"]
  );
  assert.deepEqual(result.traces[0], {
    source: "transcript",
    status: "ok",
    entryCount: 2,
    durationMs: 0,
    omittedEntryIds: ["transcript:msg_1"],
  });
});

test("retrieval distinguishes missing ports from invalid responses", async () => {
  const invalid = createContextRetriever({
    ports: {
      memory: {
        search: async () => undefined as never,
      },
    },
  });
  const invalidResult = await invalid.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["memory"] },
  });
  assert.equal(invalidResult.traces[0].status, "failed");

  const missing = createContextRetriever({});
  const missingResult = await missing.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["memory"] },
  });
  assert.equal(missingResult.traces[0].status, "unavailable");

  const requiredInvalid = createContextRetriever({
    ports: {
      memory: {
        search: async () => undefined as never,
      },
    },
  });
  await expectContextRejection(
    requiredInvalid.retrieve({
      sessionId: "ses_1",
      plan: { sources: ["memory"], requiredSources: ["memory"] },
    }),
    "invalid_context",
    "required invalid response"
  );
});

test("pre-aborted retrieval with no plan is cancelled", async () => {
  const controller = new AbortController();
  controller.abort();
  const retriever = createContextRetriever({});
  await expectContextRejection(
    retriever.retrieve({
      sessionId: "ses_1",
      signal: controller.signal,
    }),
    "cancelled",
    "pre-aborted without plan"
  );
});

test("retrieval forwards the cancellation signal to providers", async () => {
  const controller = new AbortController();
  let observed: AbortSignal | undefined;
  const retriever = createContextRetriever({
    ports: {
      memory: {
        search: async (request) => {
          observed = request.signal;
          return { entries: [], references: [] };
        },
      },
    },
  });

  await retriever.retrieve({
    sessionId: "ses_1",
    plan: { sources: ["memory"] },
    signal: controller.signal,
  });
  assert.equal(observed, controller.signal);
});
