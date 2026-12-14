import assert from "node:assert/strict";
import test from "node:test";

import type {
  WorldIngestionResult,
  WorldObservationInput,
  WorldPropertyValue,
} from "@ludensagent/cognitive-resources/world";
import { parseAssetCounts } from "@ludensagent/core/context-state";
import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import type {
  ContextEntry,
  StateSnapshotDeclaration,
} from "@ludensagent/core/context/types.ts";
import type { ResourceService } from "@ludensagent/core/extensions/resources.ts";
import { worldStateEntryFromDomain } from "@ludensagent/core/extensions/cognitive-resource-mapping.ts";
import type { ResourceQueryResult } from "@ludensagent/core/extensions/types.ts";
import {
  STATE_SNAPSHOT_MAX_TOKENS,
  STATE_SNAPSHOT_MAX_VALUE_CHARS,
  STATE_SNAPSHOT_TIMEOUT_MS,
  buildStateSnapshotSignals,
  createStateSnapshotCache,
  createStateSnapshotSignal,
  extractWorkspaceRuntimeFacts,
  readStateSnapshotSignal,
  readStateSnapshotWithFacts,
} from "@ludensagent/core/extensions/state-snapshot.ts";
import type { ExecutionRef } from "@ludensagent/core/session/types.ts";

const SELF = { kind: "object", id: "atlas:player" } as const;

function fact(
  subject: { readonly kind: "entity" | "object"; readonly id: string },
  property: string,
  value: string,
  observedAt = 1_000,
): ContextEntry {
  const subjectText = `${subject.kind} ${subject.id}`;
  return {
    id: `${subject.kind}:${subject.id}:${property}`,
    type: "state",
    source: "world",
    title: `${subjectText} · ${property}`,
    content: `${subjectText} · ${property}: ${value}`,
    createdAt: observedAt,
    provenance: "source",
    freshness: "recent",
    metadata: {
      subject:
        subject.kind === "entity"
          ? { kind: "entity", entityId: subject.id }
          : { kind: "object", objectId: subject.id },
      property: { namespace: "atlas", name: property },
      freshness: { verifiedAt: observedAt },
    },
  };
}

function execution(
  capability: string,
  status: ExecutionRef["status"],
  startedAt: number,
  updatedAt: number,
): ExecutionRef {
  return {
    externalExecutionId: `exec-${capability}`,
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: "call_1",
    capability,
    status,
    startedAt,
    updatedAt,
  };
}

const DECLARATION: StateSnapshotDeclaration = {
  selfSubject: SELF,
  fields: {
    position: "self.position",
    dimension: "environment.dimension",
    health: "self.health",
    food: "self.food",
    held: "self.held_item",
    inventory: "inventory.slots",
    nearby: "world.entities",
  },
};

test("an empty snapshot is omitted instead of sending a hollow segment", () => {
  assert.equal(
    createStateSnapshotSignal({
      facts: [],
      executions: [],
      online: true,
      now: 2_000,
    }),
    undefined,
  );
});

test("declared fields render in a stable order with observation times", () => {
  const facts = [
    fact(SELF, "self.position", "{x: 1, y: 64, z: 2}"),
    fact({ kind: "object", id: "atlas:world" }, "environment.dimension", "surface"),
    fact(SELF, "self.health", "20"),
    fact(SELF, "self.food", "18"),
    fact(SELF, "self.held_item", "pick"),
    fact(SELF, "inventory.slots", "3 items"),
    fact({ kind: "object", id: "atlas:world" }, "world.entities", "[drone, beacon]"),
  ];
  const signal = createStateSnapshotSignal({
    declaration: DECLARATION,
    facts,
    executions: [],
    online: true,
    now: 2_000,
  });
  assert.equal(signal?.id, "session.state-snapshot");
  assert.equal(signal?.kind, "observation");
  assert.equal(signal?.source, "world");
  assert.equal(signal?.createdAt, 2_000);
  assert.equal(
    signal?.summary,
    [
      "Runtime state snapshot (facts only; online: online; observedAt 1000).",
      "- position: {x: 1, y: 64, z: 2}",
      "- dimension: surface",
      "- health: 20",
      "- food meter: 18",
      "- held: pick",
      "- inventory: 3 items",
      "- nearby: [drone, beacon]",
    ].join("\n"),
  );
});

test("hoists shared observedAt while preserving differing timestamps and compacts json 3D position", () => {
  const facts = [
    fact(SELF, "self.position", 'json atlas.vec3.v1 {"x":-772.4998,"y":1.0001,"z":369.3001}', 1_000),
    fact(SELF, "self.health", "20", 1_000),
    fact(SELF, "self.food", "18", 900),
  ];
  const signal = createStateSnapshotSignal({
    declaration: DECLARATION,
    facts,
    executions: [],
    online: true,
    now: 2_000,
  });
  assert.equal(
    signal?.summary,
    [
      "Runtime state snapshot (facts only; online: online; observedAt 1000).",
      "- position: (-772.5, 1, 369.3)",
      "- health: 20",
      "- food meter: 18 (observedAt 900)",
    ].join("\n"),
  );

  // Extra fields or malformed json payloads stay verbatim instead of dropping data.
  const preservedCases = [
    {
      name: "extra json keys",
      raw: 'json atlas.pose.v1 {"x":1,"y":2,"z":3,"yaw":90}',
    },
    {
      name: "malformed json",
      raw: "json atlas.vec3.v1 {broken}",
    },
  ];
  for (const item of preservedCases) {
    const out = createStateSnapshotSignal({
      declaration: { selfSubject: SELF, fields: { position: "self.position" } },
      facts: [fact(SELF, "self.position", item.raw, 1_000)],
      executions: [],
      online: true,
      now: 2_000,
    });
    assert.ok(out?.summary.includes(item.raw), item.name);
  }
});

test("self facts win, absent fields stay absent and values are bounded", () => {
  const long = "x".repeat(STATE_SNAPSHOT_MAX_VALUE_CHARS + 60);
  const facts = [
    fact({ kind: "object", id: "other" }, "self.health", "1"),
    fact(SELF, "self.health", "20"),
    fact(SELF, "inventory.slots", long),
    fact(SELF, "self.unknown", "ignored"),
  ];
  const signal = createStateSnapshotSignal({
    declaration: {
      selfSubject: SELF,
      fields: { health: "self.health", inventory: "inventory.slots" },
    },
    facts,
    executions: [],
    online: false,
    now: 2_000,
  });
  const summary = signal?.summary ?? "";
  assert.match(summary, /online: offline; observedAt 1000/);
  assert.match(summary, /- health: 20\n/);
  assert.match(
    summary,
    new RegExp(`- inventory: ${"x".repeat(STATE_SNAPSHOT_MAX_VALUE_CHARS - 1)}…`)
  );
  assert.equal(summary.includes("unknown"), false);
  assert.equal(summary.includes("food"), false);
});

test("a declaration without a self subject uses the first matching fact", () => {
  const signal = createStateSnapshotSignal({
    declaration: { fields: { health: "self.health" } },
    facts: [
      fact({ kind: "object", id: "other" }, "self.health", "7"),
      fact(SELF, "self.health", "20"),
    ],
    executions: [],
    online: true,
    now: 2_000,
  });
  assert.match(signal?.summary ?? "", /- health: 7 \(observedAt 1000\)/);
});

test("a declared self subject never borrows another subject's fact", () => {
  const signal = createStateSnapshotSignal({
    declaration: {
      selfSubject: { kind: "object", id: "missing" },
      fields: { health: "self.health" },
    },
    facts: [fact({ kind: "object", id: "other" }, "self.health", "9")],
    executions: [],
    online: true,
    now: 2_000,
  });
  assert.equal(signal, undefined);
});

test("facts without an observed time are labelled with createdAt", () => {
  const bare = {
    ...fact(SELF, "self.health", "9"),
    metadata: {
      subject: { kind: "object", objectId: SELF.id },
      property: { namespace: "atlas", name: "self.health" },
    },
  };
  const signal = createStateSnapshotSignal({
    declaration: {
      selfSubject: SELF,
      fields: { health: "self.health" },
    },
    facts: [bare],
    executions: [],
    online: true,
    now: 2_000,
  });
  assert.match(signal?.summary ?? "", /- health: 9 \(recordedAt 1000\)/);
});

test("without a declaration the snapshot lists bounded generic facts", () => {
  const facts = Array.from({ length: 8 }, (_, index) =>
    fact({ kind: "object", id: `thing-${index}` }, `p${index}`, `v${index}`)
  );
  const signal = createStateSnapshotSignal({
    facts,
    executions: [],
    online: undefined,
    now: 2_000,
  });
  const lines = signal?.summary.split("\n") ?? [];
  assert.match(lines[0] ?? "", /online: unknown/);
  assert.equal(lines.length, 7);
  assert.match(lines[1] ?? "", /object thing-0 · atlas:p0: v0/);
  assert.match(lines[6] ?? "", /object thing-5 · atlas:p5: v5/);
});

test("running and concluded executions are listed newest first", () => {
  const signal = createStateSnapshotSignal({
    declaration: DECLARATION,
    facts: [],
    executions: [
      execution("walk", "completed", 800, 900),
      execution("look", "running", 950, 960),
      execution("mine", "failed", 700, 750),
      execution("move", "running", 900, 910),
      execution("craft", "cancelled", 600, 650),
      execution("pick", "completed", 500, 550),
    ],
    online: true,
    now: 2_000,
  });
  const summary = signal?.summary ?? "";
  assert.match(
    summary,
    /- running: look \(started 950, observedAt 960\)\n- running: move \(started 900, observedAt 910\)/,
  );
  assert.match(
    summary,
    /- last: walk completed \(observedAt 900\)\n- last: mine failed \(observedAt 750\)\n- last: craft cancelled \(observedAt 650\)/,
  );
});

test("a snapshot over the character budget says it was truncated", () => {
  const fill = "y".repeat(STATE_SNAPSHOT_MAX_VALUE_CHARS - 1);
  const signal = createStateSnapshotSignal({
    declaration: DECLARATION,
    facts: [
      fact(SELF, "self.position", fill),
      fact(SELF, "environment.dimension", fill),
      fact(SELF, "self.health", fill),
      fact(SELF, "self.food", fill),
      fact(SELF, "self.held_item", fill),
      fact(SELF, "inventory.slots", fill),
      fact(SELF, "world.entities", fill),
    ],
    executions: Array.from({ length: 5 }, (_, index) =>
      execution(`running-${index}-${"z".repeat(400)}`, "running", 900, 950)
    ),
    online: true,
    now: 2_000,
  });
  assert.match(signal?.summary ?? "", /- \(snapshot truncated\)$/);
  const estimator = createTokenEstimator();
  assert.ok(
    estimator.estimateText(signal?.summary ?? "") <= STATE_SNAPSHOT_MAX_TOKENS,
    "the snapshot budget is counted in tokens"
  );
});

function service(
  query: ResourceService["query"]
): ResourceService {
  return {
    access: { sessionId: "ses_1", principalKey: "user_1" },
    createCallContext: (signal) => ({
      access: { sessionId: "ses_1", principalKey: "user_1" },
      generation: 1,
      requestId: "req_1",
      signal: signal ?? new AbortController().signal,
      limits: {
        maxProviders: 4,
        maxConcurrent: 2,
        maxItems: 12,
        maxContentChars: 8_000,
        maxResponseBytes: 32_000,
        maxReadChars: 4_000,
        timeoutMs: 10_000,
      },
    }),
    query,
    read: async () => null,
    listCapabilities: async () => {
      throw new Error("not used");
    },
  };
}

const RESULT: ResourceQueryResult = {
  entries: [fact(SELF, "self.health", "20")],
  references: [],
  completeness: "complete",
  issues: [],
  truncated: false,
};

test("a cold snapshot seeds the cache with one world-state query", async () => {
  const cache = createStateSnapshotCache({ selfSubject: SELF, fields: { health: "self.health" } });
  let queries = 0;
  const input = {
    service: service(async () => {
      queries += 1;
      return RESULT;
    }),
    declaration: cache.declaration,
    executions: async () => [],
    now: 2_000,
  };

  for (const label of ["cold", "warm"]) {
    const signal = await readStateSnapshotSignal(input);
    assert.match(signal?.summary ?? "", /- health: 20 \(observedAt 1000\)/, label);
    assert.equal(queries, 1, label);
  }
});

test("a partial live snapshot backfills missing slots once and keeps fresher evidence", async () => {
  const cache = createStateSnapshotCache({
    selfSubject: SELF,
    fields: { health: "self.health", food: "self.food" },
  });
  const world = { worldId: "world", generation: "generation", adapterId: "sample", gameId: "sample" };
  cache.ingest({
    world,
    observations: [{
      kind: "assertion",
      observationId: "new-health",
      world,
      subject: { kind: "object", worldId: world.worldId, objectId: SELF.id },
      property: { namespace: "atlas", name: "self.health" },
      value: { type: "number", value: 17 },
      origin: "observed",
      observedAt: 1_100,
      recordedAt: 1_100,
      source: { kind: "direct_observation", sourceId: world.adapterId, recordedAt: 1_100 },
      evidenceRefs: [],
    }],
  }, {
    revision: "r1",
    results: [{ status: "accepted", observationId: "new-health" }],
    diagnostics: { completeness: "complete", failedProviderIds: [], notQueriedProviderIds: [], truncated: false, issues: [] },
  }, "world-provider");

  let queries = 0;
  const input = {
    service: service(async () => {
      queries += 1;
      return { ...RESULT, entries: [...RESULT.entries, fact(SELF, "self.food", "18")] };
    }),
    declaration: cache.declaration,
    executions: async () => [],
    now: 2_000,
  };
  for (const label of ["backfill", "warm"]) {
    const signal = await readStateSnapshotSignal(input);
    assert.equal(queries, 1, label);
    assert.match(signal?.summary ?? "", /- health: 17 \(observedAt 1100\)/, label);
    assert.match(signal?.summary ?? "", /- food meter: 18 \(observedAt 1000\)/, label);
  }
});

test("a live snapshot retains only declared fields and projects their freshness at read time", async () => {
  let offlineSince: number | undefined;
  const cache = createStateSnapshotCache({
    selfSubject: SELF,
    fields: {
      health: "self.health",
      position: "self.position",
      dimension: "world:space",
      inventory: "inventory.slots",
    },
  }, {
    freshnessPolicy: { rules: [{ origin: "observed", recentAfterMs: 10, maxAgeMs: 100 }] },
    offlineSince: () => offlineSince,
  });
  const world = { worldId: "world", generation: "generation", adapterId: "sample", gameId: "sample" };
  const self = { kind: "object", objectId: SELF.id, worldId: world.worldId } as const;
  const other = { kind: "object", objectId: "other", worldId: world.worldId } as const;
  const region = { kind: "object", objectId: "world", worldId: world.worldId } as const;
  let observationSequence = 0;
  const assertion = (
    subject: { kind: "object"; objectId: string; worldId: string },
    property: string,
    value: WorldPropertyValue,
    observedAt: number,
    origin: "observed" | "reported" = "observed",
  ) => ({
    kind: "assertion",
    observationId: `obs-${++observationSequence}`,
    world,
    subject,
    property: { namespace: "world", name: property },
    value,
    origin,
    observedAt,
    recordedAt: observedAt + 1,
    source: { kind: "direct_observation", sourceId: "sample", recordedAt: observedAt + 1 },
    evidenceRefs: [],
  } as const);
  const initialHealth = assertion(self, "self.health", { type: "number", value: 20 }, 100);
  const nextHealth = assertion(self, "self.health", { type: "number", value: 17 }, 120);
  const retracted: WorldObservationInput = {
    ...nextHealth,
    kind: "retraction",
    observationId: "retraction",
    targetObservationId: nextHealth.observationId,
    observedAt: 125,
  };
  const diagnostics = { completeness: "complete", failedProviderIds: [], notQueriedProviderIds: [], truncated: false, issues: [] } as const;
  const cases: readonly {
    label: string;
    observations?: readonly WorldObservationInput[];
    statuses?: readonly WorldIngestionResult["results"][number]["status"][];
    now: number;
    online?: boolean;
    offlineSince?: number;
    health?: string;
    dimension: string;
    space?: string;
    position?: readonly [number, number, number];
  }[] = [
    {
      label: "initial observations",
      observations: [
        initialHealth,
        assertion(self, "self.position", { type: "string", value: "x: 1, y: 2, z: 3" }, 100),
        assertion(region, "space", { type: "string", value: "surface" }, 100),
        assertion(self, "inventory.slots", { type: "string", value: "fiber x4" }, 100, "reported"),
      ],
      now: 100, health: "20", dimension: "surface", space: "surface", position: [1, 2, 3],
    },
    {
      label: "unrelated subjects, properties and rejected observations",
      observations: [
        assertion(other, "self.health", { type: "number", value: 1 }, 110),
        assertion(self, "views", { type: "number", value: 2 }, 110),
        assertion(region, "space", { type: "string", value: "rejected" }, 110),
      ],
      statuses: ["accepted", "accepted", "rejected"],
      now: 115, health: "20", dimension: "surface", space: "surface", position: [1, 2, 3],
    },
    {
      label: "a reported offline boundary makes older evidence stale even while online",
      now: 116, offlineSince: 110, health: "stale; last known 20", dimension: "stale; last known surface",
    },
    {
      label: "incremental replacement and independent world-scoped update",
      observations: [
        nextHealth,
        assertion(region, "space", { type: "string", value: "underground" }, 120),
        assertion(self, "self.health", { type: "number", value: 19 }, 115),
      ],
      now: 125, health: "17", dimension: "underground", space: "underground",
    },
    {
      label: "disconnect makes the last known values stale",
      now: 130, online: false, health: "stale; last known 17", dimension: "stale; last known underground",
    },
    {
      label: "reconnect keeps evidence from before the gap stale",
      now: 131, offlineSince: 130, health: "stale; last known 17", dimension: "stale; last known underground",
    },
    {
      label: "re-observation restores freshness and retraction removes the prior health assertion",
      observations: [retracted, assertion(region, "space", { type: "string", value: "exit" }, 140)],
      now: 145, dimension: "exit", space: "exit",
    },
    {
      label: "freshness policy expiration preserves the last known value",
      now: 241, dimension: "stale; last known exit",
    },
  ];

  let queries = 0;
  for (const row of cases) {
    const observations = row.observations ?? [];
    cache.ingest({ world, observations }, {
      revision: "r1",
      results: observations.map(({ observationId }, index) => ({
        observationId,
        status: row.statuses?.[index] ?? "accepted",
      })),
      diagnostics,
    }, "world-provider");
    offlineSince = row.offlineSince;
    const result = await readStateSnapshotWithFacts({
      service: service(async () => {
        queries += 1;
        return RESULT;
      }),
      declaration: cache.declaration,
      executions: async () => [],
      online: () => row.online ?? true,
      now: row.now,
    });
    const lines = result.signal?.summary.split("\n") ?? [];
    const health = lines.find((line) => line.startsWith("- health: "));
    assert.equal(health?.split(" (observedAt")[0], row.health === undefined ? undefined : `- health: ${row.health}`, row.label);
    const dimension = result.inventorySignal?.summary.split("\n").find((line) => line.startsWith("- dimension: "));
    assert.equal(dimension?.split(" (observedAt")[0], `- dimension: ${row.dimension}`, row.label);
    assert.equal(result.runtimeFacts?.currentSpace, row.space, row.label);
    assert.deepEqual(result.runtimeFacts?.currentPosition, row.position, row.label);
    assert.equal(queries, 0, row.label);
    if (row.now === 100) {
      assert.match(result.signal?.summary ?? "", /observedAt 100\b/, row.label);
      assert.deepEqual(result.runtimeFacts?.reportedAssetCounts, new Map([["fiber", 4]]), row.label);
    }
  }
});

test("the reader adds world facts, executions and online state", async () => {
  const signal = await readStateSnapshotSignal({
    service: service(async () => RESULT),
    declaration: { selfSubject: SELF, fields: { health: "self.health" } },
    online: async () => true,
    executions: async () => [execution("look", "running", 950, 960)],
    now: 2_000,
  });
  assert.match(signal?.summary ?? "", /online: online/);
  assert.match(signal?.summary ?? "", /- health: 20 \(observedAt 1000\)/);
  assert.match(
    signal?.summary ?? "",
    /- running: look \(started 950, observedAt 960\)/
  );
});

test("a failing provider is reported without losing execution facts", async () => {
  const signal = await readStateSnapshotSignal({
    service: service(async () => {
      throw new Error("provider down");
    }),
    online: () => {
      throw new Error("health unknown");
    },
    executions: async () => [execution("look", "completed", 800, 900)],
    now: 2_000,
  });
  assert.match(signal?.summary ?? "", /online: unknown/);
  assert.match(signal?.summary ?? "", /world facts: unavailable \(provider down\)/);
  assert.match(
    signal?.summary ?? "",
    /- last: look completed \(observedAt 900\)/
  );
});

test("the world read deadline reports a snapshot timeout and retains execution facts", async () => {
  const keepAlive = setTimeout(() => {}, 2_000);
  try {
    const signal = await readStateSnapshotSignal({
      service: service(async (_request, call) => new Promise((_, reject) => {
        call.signal.addEventListener("abort", () => {
          reject(new Error("resource call was cancelled"));
        }, { once: true });
      })),
      executions: async () => [execution("look", "running", 950, 960)],
      now: 2_000,
    });
    assert.match(signal?.summary ?? "", /world facts: unavailable \(state snapshot timed out\)/);
    assert.match(signal?.summary ?? "", /running: look/);
    assert.equal(STATE_SNAPSHOT_TIMEOUT_MS, 1_500);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("a failing execution listing keeps the world facts", async () => {
  const signal = await readStateSnapshotSignal({
    service: service(async () => RESULT),
    declaration: { selfSubject: SELF, fields: { health: "self.health" } },
    executions: async () => {
      throw new Error("execution store unavailable");
    },
    now: 2_000,
  });
  assert.match(signal?.summary ?? "", /- health: 20 \(observedAt 1000\)/);
  assert.match(signal?.summary ?? "", /- executions: unavailable/);
});

test("an unavailable provider alone still reports availability", async () => {
  const signal = await readStateSnapshotSignal({
    service: service(async () => {
      throw new Error("down");
    }),
    executions: async () => [],
    now: 2_000,
  });
  assert.equal(
    signal?.summary,
    "Runtime state snapshot (facts only; online: unknown).\n- world facts: unavailable (down)",
  );
});

test("a cancelled Model Call does not render a snapshot", async () => {
  const controller = new AbortController();
  controller.abort();
  const signal = await readStateSnapshotSignal({
    service: service(async () => {
      throw new Error("cancelled");
    }),
    executions: async () => [],
    signal: controller.signal,
    now: 2_000,
  });
  assert.equal(signal, undefined);
});

test("an aborted query that throws is treated as cancellation", async () => {
  const controller = new AbortController();
  const result = await readStateSnapshotWithFacts({
    service: service(async () => {
      controller.abort();
      throw new Error("aborted");
    }),
    executions: async () => [],
    signal: controller.signal,
    now: 2_000,
  });
  assert.deepEqual(result, { signal: undefined, runtimeFacts: undefined });
});

test("cancellation arriving during any read stops the snapshot", async () => {
  for (const stage of ["query", "executions", "online"] as const) {
    const controller = new AbortController();
    const signal = await readStateSnapshotSignal({
      service: service(async () => {
        if (stage === "query") {
          controller.abort();
        }
        return RESULT;
      }),
      executions: async () => {
        if (stage === "executions") {
          controller.abort();
        }
        return [];
      },
      online: async () => {
        if (stage === "online") {
          controller.abort();
        }
        return true;
      },
      signal: controller.signal,
      now: 2_000,
    });
    assert.equal(signal, undefined, stage);
  }
});

test("unknown executions render as concluded facts instead of running", () => {
  const signal = createStateSnapshotSignal({
    facts: [],
    executions: [
      {
        ...execution("skill__execute", "running", 1_000, 1_500),
        status: "unknown",
      },
    ],
    online: true,
    now: 2_000,
  });
  assert.equal(signal?.summary.includes("- running:"), false);
  assert.match(
    signal?.summary ?? "",
    /- last: skill__execute unknown \(observedAt 1500\)/,
  );
});

test("reader filters worldState by declared fields and handles truncated selfSubject fallback", async () => {
  interface FallbackCase {
    readonly name: string;
    readonly declaration?: StateSnapshotDeclaration;
    readonly primaryEntries: readonly ContextEntry[];
    readonly truncated: boolean;
    readonly fallback?: (controller: AbortController) => Promise<ResourceQueryResult>;
    readonly expectedQueries: readonly string[];
    readonly expectedSummary?: readonly RegExp[];
    readonly expectUndefined?: boolean;
  }

  const cases: readonly FallbackCase[] = [
    {
      name: "omitted declaration queries worldState with empty query string",
      primaryEntries: [fact(SELF, "self.health", "20")],
      truncated: false,
      expectedQueries: [""],
      expectedSummary: [/object atlas:player · atlas:self\.health: 20/],
    },
    {
      name: "oversized declared field query falls back to empty query string",
      declaration: {
        selfSubject: SELF,
        fields: {
          position: "p".repeat(260),
          health: "   ",
        },
      },
      primaryEntries: [fact(SELF, "p".repeat(260), "ok")],
      truncated: true,
      expectedQueries: [""],
      expectedSummary: [/- position: ok/],
    },
    {
      name: "truncated primary missing self field queries selfSubject and deduplicates shared ids",
      declaration: {
        selfSubject: SELF,
        fields: {
          position: "self.position",
          dimension: "environment.dimension",
          health: "self.health",
        },
      },
      primaryEntries: [
        fact({ kind: "entity", id: "atlas:entity:1" }, "self.health", "10"),
        fact({ kind: "object", id: "atlas:world" }, "environment.dimension", "surface"),
        fact(SELF, "self.health", "20"),
      ],
      truncated: true,
      fallback: async () => ({
        entries: [
          fact(SELF, "self.health", "20"),
          fact(SELF, "self.position", "{x: -804.3, y: 90, z: -167.37}"),
        ],
        references: [],
        completeness: "complete",
        issues: [],
        truncated: false,
      }),
      expectedQueries: [
        "self.position environment.dimension self.health",
        "atlas:player",
      ],
      expectedSummary: [
        /- position: \{x: -804\.3, y: 90, z: -167\.37\}/,
        /- dimension: surface/,
        /- health: 20/,
      ],
    },
    {
      name: "non-truncated primary missing a self field skips fallback",
      declaration: {
        selfSubject: SELF,
        fields: {
          position: "self.position",
          health: "self.health",
        },
      },
      primaryEntries: [fact(SELF, "self.health", "20")],
      truncated: false,
      expectedQueries: ["self.position self.health"],
      expectedSummary: [/- health: 20/],
    },
    {
      name: "truncated primary missing only a world-scoped field skips fallback",
      declaration: {
        selfSubject: SELF,
        fields: {
          position: "self.position",
          dimension: "environment.dimension",
        },
      },
      primaryEntries: [fact(SELF, "self.position", "{x: 1, y: 64, z: 2}")],
      truncated: true,
      expectedQueries: ["self.position environment.dimension"],
      expectedSummary: [/- position: \{x: 1, y: 64, z: 2\}/],
    },
    {
      name: "blank selfSubject id skips fallback on truncation",
      declaration: {
        selfSubject: { kind: "object", id: "   " },
        fields: {
          position: "self.position",
          dimension: "environment.dimension",
        },
      },
      primaryEntries: [
        fact({ kind: "object", id: "atlas:world" }, "environment.dimension", "surface"),
      ],
      truncated: true,
      expectedQueries: ["self.position environment.dimension"],
      expectedSummary: [/- dimension: surface/],
    },
    {
      name: "truncated primary with all self fields present skips fallback",
      declaration: {
        selfSubject: SELF,
        fields: {
          position: "self.position",
          dimension: "environment.dimension",
          health: "self.position",
        },
      },
      primaryEntries: [
        fact(SELF, "self.position", "{x: 1, y: 64, z: 2}"),
        fact({ kind: "object", id: "atlas:world" }, "environment.dimension", "surface"),
      ],
      truncated: true,
      expectedQueries: ["self.position environment.dimension"],
      expectedSummary: [/- position: \{x: 1, y: 64, z: 2\}/, /- dimension: surface/],
    },
    {
      name: "fallback failure preserves primary facts without reporting world unavailable",
      declaration: {
        selfSubject: SELF,
        fields: {
          position: "self.position",
          dimension: "environment.dimension",
        },
      },
      primaryEntries: [
        fact({ kind: "object", id: "atlas:world" }, "environment.dimension", "surface"),
      ],
      truncated: true,
      fallback: async () => {
        throw new Error("fallback timeout");
      },
      expectedQueries: ["self.position environment.dimension", "atlas:player"],
      expectedSummary: [/- dimension: surface/],
    },
    {
      name: "caller abort during fallback suppresses the snapshot",
      declaration: {
        selfSubject: SELF,
        fields: {
          position: "self.position",
        },
      },
      primaryEntries: [],
      truncated: true,
      fallback: async (controller) => {
        controller.abort();
        throw new Error("aborted");
      },
      expectedQueries: ["self.position", "atlas:player"],
      expectUndefined: true,
    },
  ];

  for (const item of cases) {
    const controller = new AbortController();
    const calls: string[] = [];
    const signal = await readStateSnapshotSignal({
      service: service(async (request) => {
        assert.equal(request.source, "worldState", item.name);
        assert.equal(request.limit, 12, item.name);
        calls.push(request.query);
        if (calls.length === 1) {
          return {
            entries: [...item.primaryEntries],
            references: [],
            completeness: item.truncated ? "partial" : "complete",
            issues: [],
            truncated: item.truncated,
          };
        }
        assert.ok(item.fallback !== undefined, `${item.name}: unexpected fallback query`);
        return item.fallback(controller);
      }),
      ...(item.declaration === undefined ? {} : { declaration: item.declaration }),
      online: async () => true,
      executions: async () => [],
      signal: controller.signal,
      now: 2_000,
    });
    assert.deepEqual(calls, item.expectedQueries, item.name);
    if (item.expectUndefined) {
      assert.equal(signal, undefined, item.name);
      continue;
    }
    const summary = signal?.summary ?? "";
    assert.equal(summary.includes("world facts: unavailable"), false, item.name);
    for (const pattern of item.expectedSummary ?? []) {
      assert.match(summary, pattern, item.name);
    }
  }
});

test("readStateSnapshotWithFacts extracts self position and asset counts without a second query", async () => {
  let queryCount = 0;
  const declaration: StateSnapshotDeclaration = {
    selfSubject: SELF,
    fields: {
      position: "self.position",
      inventory: "inventory.summary",
    },
  };
  const entries = [
    fact(SELF, "self.position", '{"x":-539.5,"y":67,"z":133.5}'),
    fact(
      SELF,
      "inventory.summary",
      "pick x1 (240/250) [s36], pouch x12 [s37] (34 empty, e.g. s9,s10)"
    ),
    fact(
      { kind: "entity", id: "other:9" },
      "self.position",
      '{"x":999,"y":999,"z":999}'
    ),
  ];
  const { signal, runtimeFacts } = await readStateSnapshotWithFacts({
    service: service(async () => {
      queryCount += 1;
      return {
        entries,
        references: [],
        completeness: "complete",
        issues: [],
        truncated: false,
      };
    }),
    declaration,
    online: async () => true,
    executions: async () => [],
    now: 2_000,
  });

  assert.equal(queryCount, 1);
  assert.ok(signal !== undefined);
  assert.deepEqual(runtimeFacts?.currentPosition, [-539.5, 67, 133.5]);
  assert.equal(runtimeFacts?.assetCounts?.get("pick"), 1);
  assert.equal(runtimeFacts?.assetCounts?.get("pouch"), 12);
  assert.equal(extractWorkspaceRuntimeFacts(entries, undefined), undefined);
});

test("only fresh inventory exposes carried durability and preserves count provenance", () => {
  const worn = "lab:probe x1 (7/10) [s1], lab:probe x1 (3/10) [s2]";
  const wear = new Map([["lab:probe", { remaining: 10, maximum: 20, stacks: 2 }]]);
  const counts = new Map([["lab:probe", 2]]);
  for (const [label, raw, freshness, origin, expected] of [
    ["observed stacks", worn, "current", "observed", { assetCounts: counts, carriedDurability: wear }],
    ["reported stacks", worn, "recent", "reported", { reportedAssetCounts: counts, carriedDurability: wear }],
    ["durability-only envelope", 'json inventory.v1 {"items":[{"id":"lab:probe","durabilityUsed":3,"maxDurability":10}]}',
      "current", "observed", { carriedDurability: new Map([["lab:probe", { remaining: 7, maximum: 10, stacks: 1 }]]) }],
    ["counts only", "fiber x4", "recent", "reported", { reportedAssetCounts: new Map([["fiber", 4]]) }],
    ["empty inventory", "0 items", "current", "observed", { assetCounts: new Map() }],
    ["historical wear", worn, "historical", "observed", undefined],
    ["inferred wear", worn, "current", "inferred", undefined],
    ["opaque inventory", "unavailable", "recent", "reported", undefined],
  ] as const) {
    const entry = fact(SELF, "inventory.slots", raw);
    assert.deepEqual(extractWorkspaceRuntimeFacts([
      { ...entry, freshness, metadata: { ...entry.metadata, origin } },
    ], DECLARATION), expected, label);
  }
});

test("workspace space comes from a fresh declared dimension, even without a position or inventory", () => {
  const world = { kind: "object", id: "world" } as const;
  for (const [label, raw, freshness, origin, expected] of [
    ["observed", "  survey:upper  ", "current", "observed", "survey:upper"],
    ["reported", "lower", "recent", "reported", "lower"],
    ["historical", "upper", "historical", "observed", undefined],
    ["uncertain freshness", "lower", "unknown", "reported", undefined],
    ["inferred", "upper", "recent", "inferred", undefined],
    ["unknown value", " Unknown ", "current", "observed", undefined],
    ["blank value", "   ", "recent", "reported", undefined],
  ] as const) {
    const entry = fact(world, "environment.dimension", raw);
    const result = extractWorkspaceRuntimeFacts([
      { ...entry, freshness, metadata: { ...entry.metadata, origin } },
    ], DECLARATION);
    assert.deepEqual(result, expected === undefined ? undefined : { currentSpace: expected }, label);
  }
  assert.equal(extractWorkspaceRuntimeFacts([], DECLARATION), undefined, "absent dimension");
  const position = fact(SELF, "self.position", "(1, 2, 3)");
  assert.deepEqual(extractWorkspaceRuntimeFacts([position], DECLARATION), { currentPosition: [1, 2, 3] });
  const dimension = fact(world, "environment.dimension", "  Survey:Upper  ");
  assert.deepEqual(extractWorkspaceRuntimeFacts([position, dimension], DECLARATION), {
    currentSpace: "Survey:Upper", currentPosition: [1, 2, 3],
  });
  assert.equal(extractWorkspaceRuntimeFacts([dimension], { fields: { position: "self.position" } }), undefined);
});

test("state snapshot collapses consecutive identical last executions and compacts high-precision scalar floats", () => {
  const unrepresentable = `${"9".repeat(310)}.123`;
  const signal = createStateSnapshotSignal({
    declaration: {
      selfSubject: SELF,
      fields: {
        health: "self.health",
        food: "self.food",
        status: "self.status",
        held: "self.reading",
      },
    },
    facts: [
      fact(SELF, "self.health", "1.166666030883789"),
      fact(SELF, "self.food", "16.5"),
      fact(SELF, "self.status", "ok=1.2345"),
      fact(SELF, "self.reading", unrepresentable),
    ],
    executions: [
      { capability: "skill__execute", status: "unknown", startedAt: 900, updatedAt: 930 },
      { capability: "skill__execute", status: "unknown", startedAt: 850, updatedAt: 920 },
      { capability: "skill__execute", status: "unknown", startedAt: 800, updatedAt: 910 },
    ],
    online: true,
    now: 2_000,
  });
  const summary = signal?.summary ?? "";
  assert.match(summary, /- health: 1\.17/);
  assert.match(summary, /- food meter: 16\.5/);
  assert.match(summary, /^- status: ok=1\.23$/m);
  assert.ok(summary.includes(`- held: ${unrepresentable}`), "retains readings outside numeric range");
  assert.match(
    summary,
    /- last: skill__execute unknown x3 \(latest observedAt 930\)/
  );
  assert.equal(
     summary.match(/- last:/g)?.length,
    1
  );
});

test("snapshot text rounds high-precision measurements before truncation and preserves other tokens", () => {
  const padding = "x".repeat(STATE_SNAPSHOT_MAX_VALUE_CHARS - " 12.5 end".length);
  for (const [label, slot, raw, expected = raw] of [
    ["composite measurements", "status",
      "health=15.34333610534668/20, speed=-0.0004, temp=12.500",
      "health=15.34/20, speed=0, temp=12.5"],
    ["negative rounding tie", "status", "delta=-1.125", "delta=-1.12"],
    ["low precision and integers", "status", "15.3, 15.34, 0.0, 17/20, time=1795929722872"],
    ["versions beside a measurement", "status",
      "1.20.1, 1.20.100, 1.2.345, 12.3456.7, value=9.8765",
      "1.20.1, 1.20.100, 1.2.345, 12.3456.7, value=9.88"],
    ["adjacent dots", "status", ".12.3456 and 12.3456."],
    ["identifier prefixes and suffixes", "status", "v1.2345, foo_1.2345, v-12.3456, 12.3456ms, 12.3456_tag"],
    ["scientific notation", "status", "1.2345e-6, -12.3456E+03"],
    ["JSON object", "status", '{"value":15.34333610534668}'],
    ["JSON array", "status", "[12.500,-0.0004]"],
    ["tagged JSON", "status", 'json reading.v1 {"value":12.500}'],
    ["inventory slots and durability", "inventory", "gauge x1 (2.3456/12.500) [s1], clip x2 [s2]"],
    ["tail fits after rounding", "status", `${padding} 12.50000000 end`, `${padding} 12.5 end`],
    ["rounded text still exceeds limit", "status", `${padding} 12.50000000 end!`, `${padding} 12.5 en…`],
  ] as const) {
    const signal = createStateSnapshotSignal({
      declaration: { fields: { status: "status", inventory: "inventory" } },
      facts: [fact(SELF, slot, raw, 1_795_929_722_872)],
      executions: [], online: true, now: 1_795_929_722_873,
    });
    assert.equal(signal?.summary.split("\n")[1], `- ${slot}: ${expected} (observedAt 1795929722872)`, label);
  }
});

test("workspace extraction retains the source coordinates after snapshot rendering", async () => {
  for (const [label, raw, displayed] of [
    ["plain text", "x=-12.34567, y=-0.0004, z=12.500", "x=-12.35, y=0, z=12.5"],
    ["tagged JSON", 'json point.v1 {"x":-12.34567,"y":-0.0004,"z":12.500}', "(-12.3, 0, 12.5)"],
  ] as const) {
    const entry = fact(SELF, "self.position", raw);
    const sourceContent = entry.content;
    const result = await readStateSnapshotWithFacts({
      service: service(async () => ({ ...RESULT, entries: [entry] })),
      declaration: DECLARATION, executions: async () => [], now: 2_000,
    });
    assert.equal(result.signal?.summary.split("\n")[1], `- position: ${displayed} (observedAt 1000)`, label);
    assert.deepEqual(result.runtimeFacts?.currentPosition, [-12.34567, -0.0004, 12.5], label);
    assert.equal(entry.content, sourceContent, label);
  }
});

test("inventory slot coalesces duplicate qualifier-free stacks while preserving qualified items and raw runtime facts", () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly raw: string;
    readonly expected: string;
    readonly structure?: string;
    readonly counts?: Readonly<Record<string, number>>;
  }> = [
    {
      label: "coalesces repeated stacks and keeps durability-qualified items and empty suffix",
      raw: "gauge x1 (240/250) [s36], strip x16 [s11], strip x1 [s16], fiber x10 [s19], fiber x64 [s39], fiber x62 [s44], lamp x12 [s37] (2 empty, e.g. s30,s33)",
      expected:
        "gauge x1 (240/250) [s36], strip x17 [s11:16,s16:1], fiber x136 [s19:10,s39:64,s44:62], lamp x12 [s37] (2 empty, e.g. s30,s33)",
      structure: "multi-stack items: fiber (3 slots, x136), strip (2 slots, x17)",
      counts: { gauge: 1, strip: 17, fiber: 136, lamp: 12 },
    },
    {
      label: "four stacks show three slots and one omitted slot",
      raw: "fiber x10 [s1], fiber x64 [s2], fiber x62 [s3], fiber x12 [s4] (1 empty)",
      expected: "fiber x148 [s1:10,s2:64,s3:62,+1 slots] (1 empty)",
      structure: "multi-stack items: fiber (4 slots, x148)",
      counts: { fiber: 148 },
    },
    {
      label: "six stacks show the first three slots in observation order and three omitted slots",
      raw: "fiber x10 [s3], fiber x64 [s1], lamp x1 [s8], fiber x62 [s2], fiber x12 [s4], fiber x56 [s5], fiber x7 [s6] (0 empty)",
      expected: "fiber x211 [s3:10,s1:64,s2:62,+3 slots], lamp x1 [s8] (0 empty)",
      structure: "multi-stack items: fiber (6 slots, x211)",
      counts: { fiber: 211, lamp: 1 },
    },
    {
      label: "unique stacks stay unchanged",
      raw: "pouch x12 [s37], ration x4 [s38] (34 empty, e.g. s9,s10)",
      expected: "pouch x12 [s37], ration x4 [s38] (34 empty, e.g. s9,s10)",
    },
    {
      label: "single stack with comma only inside trailing empty suffix stays unchanged",
      raw: "pouch x12 [s37] (34 empty, e.g. s9,s10)",
      expected: "pouch x12 [s37] (34 empty, e.g. s9,s10)",
    },
    {
      label: "oversized integer quantity stays verbatim alongside coalesced stacks",
      raw: "rod x99999999999999999999 [s1], pouch x2 [s2], pouch x3 [s3]",
      expected: "rod x99999999999999999999 [s1], pouch x5 [s2:2,s3:3]",
    },
    {
      label: "json and non-slot summaries stay unchanged",
      raw: '{"fiber": 5, "ore": 12}',
      expected: '{"fiber": 5, "ore": 12}',
    },
  ];

  const declaration = { selfSubject: SELF, fields: { inventory: "inventory.slots" } };
  for (const tc of cases) {
    const entry = fact(SELF, "inventory.slots", tc.raw, 1_000);
    const signal = createStateSnapshotSignal({
      declaration,
      facts: [entry],
      executions: [],
      online: true,
      now: 2_000,
    });
    assert.equal(
      signal?.summary,
      `Runtime state snapshot (facts only; online: online).\n- inventory: ${tc.expected} (observedAt 1000)` +
        (tc.structure === undefined ? "" : `\n- inventory_structure: ${tc.structure}`),
      tc.label
    );
    if (tc.counts !== undefined) {
      const expectedCounts = new Map(Object.entries(tc.counts));
      const displayed = signal?.summary.split("\n")[1]?.match(/^- inventory: (.+) \(observedAt 1000\)$/)?.[1] ?? "";
      assert.deepEqual(parseAssetCounts(displayed, "complete"), expectedCounts, `${tc.label}: displayed counts`);
      assert.deepEqual(extractWorkspaceRuntimeFacts([entry], declaration)?.assetCounts, expectedCounts, `${tc.label}: raw counts`);
    }
  }

  const multiStackEntry = fact(
    SELF,
    "inventory.slots",
    "ingot x10 [s19], ingot x64 [s39] (2 empty)"
  );
  const runtimeFacts = extractWorkspaceRuntimeFacts([multiStackEntry], {
    selfSubject: SELF,
    fields: { inventory: "inventory.slots" },
  });
  assert.equal(runtimeFacts?.assetCounts?.get("ingot"), 74);
});

test("inventory slot groups duplicate durability-annotated tools highest-first while preserving metadata boundaries", () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly raw: string;
    readonly expected: string;
    readonly counts?: Readonly<Record<string, number>>;
  }> = [
    {
      label: "eight duplicate durable tools sort highest-first and keep top four plus lowest two slots visible",
      raw: [
        "cutter x1 (5/131) [s39]",
        "cutter x1 (131/131) [s22]",
        "cutter x1 (80/131) [s27]",
        "cutter x1 (131/131) [s19]",
        "cutter x1 (40/131) [s30]",
        "cutter x1 (131/131) [s9]",
        "cutter x1 (131/131) [s25]",
        "cutter x1 (131/131) [s24]",
      ].join(", ") + " (2 empty, e.g. s1,s2)",
      expected:
        "cutter x8 [s9:131/131, s19:131/131, s22:131/131, s24:131/131, +2 more, s30:40/131, s39:5/131] (2 empty, e.g. s1,s2)",
      counts: { cutter: 8 },
    },
    {
      label: "equal durability ratio sorts by higher remaining then ascending slot",
      raw: "cutter x1 (25/50) [s1], cutter x1 (50/100) [s2], cutter x1 (50/100) [s10], cutter x1 (50/100) [s3]",
      expected: "cutter x4 [s2:50/100, s3:50/100, s10:50/100, s1:25/50]",
      counts: { cutter: 4 },
    },
    {
      label: "distinct non-durability metadata and equipment slots are never merged",
      raw: [
        "cutter x1 (131/131) [s19]",
        "cutter x1 (100/131) [s45 off-hand]",
        "cutter x1 (90/131) [off-hand]",
        "cutter x1 (80/131) [equipped]",
        "cutter x1 (131/131; mod:a) [s1]",
        "cutter x1 (70/131; mod:a) [s2]",
        "cutter x1 (120/131; mod:b) [s3]",
        "cutter x1 (60/131) [s20]",
        "vial x1 (tonic) [s4]",
        "vial x1 (tonic) [s5]",
      ].join(", "),
      expected: [
        "cutter x2 [s19:131/131, s20:60/131]",
        "cutter x2 [s45 off-hand:100/131, off-hand:90/131]",
        "cutter x1 (80/131) [equipped]",
        "cutter x2 (mod:a) [s1:131/131, s2:70/131]",
        "cutter x1 (120/131; mod:b) [s3]",
        "vial x1 (tonic) [s4]",
        "vial x1 (tonic) [s5]",
      ].join(", "),
      counts: { cutter: 8, vial: 2 },
    },
    {
      label: "comma-separated and multi-parenthetical metadata stay intact and never merge across distinct tags",
      raw: "cutter x1 (131/131, mod:a, tier:2) [s1], cutter x1 (70/131) (mod:a; tier:2) [s2], cutter x1 (120/131, mod:b) [s3]",
      expected: "cutter x2 (mod:a; tier:2) [s1:131/131, s2:70/131], cutter x1 (120/131, mod:b) [s3]",
    },
    {
      label: "missing slot ids and mixed slotted/unslotted entries format cleanly",
      raw: "cutter x1 (50/100), cutter x1 (100/100), cutter x1 (100/100) [s4], cutter x1 (50/100)",
      expected: "cutter x4 [s4:100/100, 100/100, 50/100, 50/100]",
      counts: { cutter: 4 },
    },
    {
      label: "durability without max sorts by remaining descending and keeps formatting",
      raw: "probe x1 (40 dur) [s2], probe x1 (dur: 120) [s1], cell x1 (50/?) [s4], cell x1 (120/?) [s3], gauge x1 (0/0) [s6], gauge x1 (0/0) [s5]",
      expected: "probe x2 [s1:dur: 120, s2:40 dur], cell x2 [s3:120/?, s4:50/?], gauge x2 [s5:0/0, s6:0/0]",
      counts: { probe: 2, cell: 2, gauge: 2 },
    },
    {
      label: "stackable durable items preserve per-slot quantity and keep pre-compacted stacks intact",
      raw: "fiber x11 [s1:5,s2:3,s3:3], gauge x2 (20/100) [s4], gauge x1 (35/100) [s6]",
      expected: "fiber x11 [s1:5,s2:3,s3:3], gauge x3 [s6:35/100, s4:20/100x2]",
      counts: { fiber: 11, gauge: 3 },
    },
    {
      label: "malformed or ambiguous durability entries remain verbatim alongside valid groups",
      raw: [
        "bad0 x0 (10/10) [s1]",
        "bad2 x1 (10/20, 5/10) [s2]",
        "bad3 x1 (10/20, 5 dur) [s3]",
        "bad4 x1 (10/9999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999) [s4]",
        "bad5 x1 (9999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999 dur) [s5]",
        "bad6 x1 (   ) [s6]",
        "cutter x1 (10/100) [s7]",
        "cutter x1 (80/100) [s8]",
      ].join(", "),
      expected: [
        "bad0 x0 (10/10) [s1]",
        "bad2 x1 (10/20, 5/10) [s2]",
        "bad3 x1 (10/20, 5 dur) [s3]",
        "bad4 x1 (10/9999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999) [s4]",
        "bad5 x1 (9999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999 dur) [s5]",
        "bad6 x1 (   ) [s6]",
        "cutter x2 [s8:80/100, s7:10/100]",
      ].join(", "),
    },
    {
      label: "single durable item stays unchanged even alongside another unique item",
      raw: "cutter x1 (131/131) [s19], lamp x4 [s20]",
      expected: "cutter x1 (131/131) [s19], lamp x4 [s20]",
      counts: { cutter: 1, lamp: 4 },
    },
  ];

  const declaration = { selfSubject: SELF, fields: { inventory: "inventory.slots" } };
  for (const tc of cases) {
    const entry = fact(SELF, "inventory.slots", tc.raw, 1_000);
    const signal = createStateSnapshotSignal({
      declaration,
      facts: [entry],
      executions: [],
      online: true,
      now: 2_000,
    });
    const invLine = signal?.summary.split("\n")[1] ?? "";
    assert.equal(invLine, `- inventory: ${tc.expected} (observedAt 1000)`, tc.label);
    if (tc.counts !== undefined) {
      const expectedCounts = new Map(Object.entries(tc.counts));
      const displayed = invLine.match(/^- inventory: (.+) \(observedAt 1000\)$/)?.[1] ?? "";
      assert.deepEqual(parseAssetCounts(displayed, "complete"), expectedCounts, `${tc.label}: displayed counts`);
      assert.deepEqual(extractWorkspaceRuntimeFacts([entry], declaration)?.assetCounts, expectedCounts, `${tc.label}: raw counts`);
    }
  }

  // Large inventory of 25 duplicate durable items remains compact and within value budget.
  const many = Array.from({ length: 25 }, (_, i) => `cutter x1 (${i + 1}/131) [s${i + 1}]`).join(", ");
  const boundedSignal = createStateSnapshotSignal({
    declaration,
    facts: [fact(SELF, "inventory.slots", many, 1_000)],
    executions: [],
    online: true,
    now: 2_000,
  });
  const boundedLine = boundedSignal?.summary.split("\n")[1] ?? "";
  assert.equal(
    boundedLine,
    "- inventory: cutter x25 [s25:25/131, s24:24/131, s23:23/131, s22:22/131, +19 more, s2:2/131, s1:1/131] (observedAt 1000)",
  );
  assert.ok(boundedLine.length < STATE_SNAPSHOT_MAX_VALUE_CHARS);
});

test("tight inventory reports observed slot occupancy and combined wear for duplicate equipment", () => {
  const bulk = "fiber x11 [s1:5,s2:3,s3:3]";
  const worn = "gauge x2 (20/100) [s4], gauge x1 (1/30) [s5]";
  const longName = "p".repeat(60);
  const cases = [
    ["compacted bulk and worn stacks", `${bulk}, ${worn}, gauge x1 (35/100) [s6] (0 empty)`,
      "multi-stack items: fiber (3 slots, x11) | worn duplicates: gauge x3 (2 slots, combined 41/230 durability)"],
    ["uncompacted bulk", "fiber x4 [s2], fiber x1 [s8] (1 empty, e.g. s3)",
      "multi-stack items: fiber (2 slots, x5)"],
    ["nested capacity note with off-hand slot",
      "stone x64 [s13], stone x64 [s17], stone x58 [s22], slate x64 [s21], slate x44 [s19], guard x1 (336/336) [s45 off-hand] (0 empty slots in 9..44 (partial stacks absorb drops))",
      "multi-stack items: stone (3 slots, x186), slate (2 slots, x108)"],
    ["worn copies in one slot", "gauge x2 (0/100) [s3] (2 empty slots)",
      "worn duplicates: gauge x2 (1 slot, combined 0/200 durability)"],
    ["one slot repeated", "fiber x5 [s1], fiber x5 [s1] (0 empty)", undefined],
    ["unqualified, single worn, exactly 35%, and zero maximum", "fiber x5 [s2], gauge x1 (34/100) [s3], gauge x1 (35/100) [s4], gauge x1 (0/0) [s5], fiber x3 (tag) [s6] (0 empty)", undefined],
    ["invalid compacted breakdown", "fiber x12 [s1:1,s2:2], gauge x0 (3/50) [s3] (0 empty)", undefined],
    ["no slot quantities in compacted data", "fiber x3 [s1,s2] (1 empty)", undefined],
    ["unrepresentable durability", `gauge x2 (1/${"9".repeat(310)}) [s1] (1 empty)`, undefined],
    ["two largest groups and bounded labels",
      `x x2 [a:1,b:1], ${longName} x4 [c:1,d:1,e:1,f:1], y x3 [g:1,h:1,i:1] (0 empty)`,
      `multi-stack items: ${"p".repeat(47)}… (4 slots, x4), y (3 slots, x3)`],
    ["capacity absent", bulk, undefined],
    ["above tight capacity", `${worn} (3 empty)`, undefined],
    ["capacity alone", "empty (0 empty)", undefined],
  ] as const;
  for (const [label, raw, expected] of cases) {
    const signal = createStateSnapshotSignal({
      declaration: DECLARATION,
      facts: [fact(SELF, "inventory.slots", raw)],
      executions: [], online: true, now: 2_000,
    });
    const line = signal?.summary.split("\n").find((entry) => entry.startsWith("- inventory_structure:"));
    assert.equal(line, expected && `- inventory_structure: ${expected}`, label);
  }
});

test("fresh observed and reported inventory facts retain provenance while stale or inferred entries stay excluded", () => {
  const cases = [
    ["current", "observed", true, false, "- inventory_structure: multi-stack items: fiber (2 slots, x11)"],
    ["recent", "observed", true, false, "- inventory_structure: multi-stack items: fiber (2 slots, x11)"],
    ["unknown", "observed", false, false, undefined],
    ["historical", "observed", false, false, undefined],
    ["current", "reported", false, true, "- inventory_structure: multi-stack items: fiber (2 slots, x11) (reported)"],
    ["recent", "reported", false, true, "- inventory_structure: multi-stack items: fiber (2 slots, x11) (reported)"],
    ["historical", "reported", false, false, undefined],
    ["current", "inferred", false, false, undefined],
  ] as const;
  for (const [freshness, origin, observed, reported, expectedStructure] of cases) {
    const entry = fact(SELF, "inventory.slots", "fiber x5 [s1], fiber x6 [s2] (0 empty)");
    const facts = [{ ...entry, freshness, metadata: { ...entry.metadata, origin } }];
    const snapshot = createStateSnapshotSignal({ declaration: DECLARATION, facts, executions: [], online: true, now: 2_000 });
    const runtime = extractWorkspaceRuntimeFacts(facts, DECLARATION);
    const structureLine = snapshot?.summary.split("\n").find((line) => line.startsWith("- inventory_structure:"));
    assert.equal(structureLine, expectedStructure, `${freshness} ${origin}`);
    assert.equal(runtime?.assetCounts?.get("fiber"), observed ? 11 : undefined, `${freshness} ${origin}`);
    assert.equal(runtime?.reportedAssetCounts?.get("fiber"), reported ? 11 : undefined, `${freshness} ${origin}`);
  }
});

test("a full food meter and an empty carried inventory are independent facts", () => {
  const meter = fact(SELF, "self.food", "20/20");
  for (const [label, inventory, freshness, origin, zero] of [
    ["observed empty slots", "empty (36 empty, e.g. s1,s2)", "current", "observed", true],
    ["reported empty list", "json supplies.v1 []", "recent", "reported", true],
    ["observed empty map", "{}", "recent", "observed", true],
    ["reported zero only", 'json supplies.v1 {"ration":0}', "current", "reported", true],
    ["observed zero stack", '[{"name":"probe","count":0}]', "current", "observed", true],
    ["carried item with unknown properties", "probe x1 [s1] (35 empty)", "current", "observed", false],
    ["unavailable", "unavailable", "current", "reported", false],
    ["historical empty", "empty", "historical", "observed", false],
    ["inferred empty", "empty", "current", "inferred", false],
  ] as const) {
    const inv = fact(SELF, "inventory.slots", inventory);
    const summary = createStateSnapshotSignal({
      declaration: DECLARATION, facts: [meter, { ...inv, freshness, metadata: { ...inv.metadata, origin } }],
      executions: [], online: true, now: 2_000,
    })!.summary;
    assert.match(summary, /food meter: 20\/20/, label);
    assert.ok(summary.includes(inventory), label);
    assert.equal(summary.includes("0 carried items"), zero, label);
    assert.equal(summary.includes("0 carried items reported"), zero && origin === "reported", label);
  }
  const meterOnly = createStateSnapshotSignal({ declaration: DECLARATION, facts: [meter], executions: [], online: true, now: 2_000 });
  assert.doesNotMatch(meterOnly!.summary, /carried|inventory/);
});

test("truncated inventory summaries cannot establish workspace shortfalls", () => {
  for (const raw of ["probe x1 [s1], +3 more (2 empty)", "probe x1 [s1], ration…"]) {
    const facts = [fact(SELF, "inventory.slots", raw)];
    assert.equal(extractWorkspaceRuntimeFacts(facts, DECLARATION)?.assetCounts, undefined, raw);
    assert.ok(createStateSnapshotSignal({
      declaration: DECLARATION, facts, executions: [], online: true, now: 2_000,
    })?.summary.includes(raw), raw);
  }
  for (const raw of ["json supplies.v1 []", "empty (36 empty)", "0 items"]) {
    const facts = [fact(SELF, "inventory.slots", raw)];
    assert.equal(extractWorkspaceRuntimeFacts(facts, DECLARATION)?.assetCounts?.size, 0, raw);
  }
});

test("fresh truncated inventory exposes lower-bound quantities and wear with provenance", () => {
  const pick = { remaining: 12, maximum: 250, stacks: 1 };
  for (const [label, raw, origin, expected] of [
    ["omission count", "pick x1 (12/250) [s1], ingot x3 [s2], +2 more (2 empty)", "observed", {
      partialAssetCounts: new Map([["pick", 1], ["ingot", 3]]), partialCarriedDurability: new Map([["pick", pick]]), carriedOrigin: "observed",
    }],
    ["Unicode ellipsis", "pick x1 (12/250), ration…", "reported", {
      partialAssetCounts: new Map([["pick", 1]]), partialCarriedDurability: new Map([["pick", pick]]), carriedOrigin: "reported",
    }],
    ["ASCII ellipsis without durability", "ingot x3...", undefined, {
      partialAssetCounts: new Map([["ingot", 3]]), carriedOrigin: "observed",
    }],
    ["structured wear without a quantity", 'json supplies.v1 {"pick":{"durability":12,"maxDurability":250},"omitted":false}', "reported", {
      partialCarriedDurability: new Map([["pick", pick]]), carriedOrigin: "reported",
    }],
    ["unreadable", "+2 more", "reported", undefined],
  ] as const) {
    const entry = fact(SELF, "inventory.slots", raw);
    const facts = extractWorkspaceRuntimeFacts([{ ...entry, metadata: { ...entry.metadata, origin } }], DECLARATION);
    assert.deepEqual(facts, expected, label);
  }
});

test("only complete projected inventories supply workspace counts for exact resource IDs", () => {
  for (const [label, value, expected] of [
    ["tagged count map", { type: "json", schemaId: "supplies.v1", value: { "lab:part.alpha": 2 } }, 2],
    ["distinct qualified IDs", { type: "json", schemaId: "supplies.v1", value: { "lab:part-alpha": 1, "lab:part_alpha": 3, "lab:part.alpha": 4 } }, 4],
    ["tagged stack list", { type: "json", schemaId: "supplies.v1", value: [{ name: "lab:part.alpha", count: 3 }] }, 3],
    ["qualified dotted stacks", { type: "string", value: "lab:part.alpha x4 [s1:1,s2:3], other:part.alpha x2 [s3] (7 empty)" }, 4],
    ["qualified slot label", { type: "string", value: "lab:part.alpha x1 (4/9) [s45 off-hand] (2 empty, e.g. s2,s3)" }, 1],
    ["unrecognized text entry", { type: "string", value: "probe x1 [s1], unknown entry" }, undefined],
    ["unreadable list entry", { type: "json", schemaId: "supplies.v1", value: [{ name: "probe", count: 1 }, { label: "unknown" }] }, undefined],
    ["unreadable map value", { type: "json", schemaId: "supplies.v1", value: { probe: 1, other: "unknown" } }, undefined],
  ] as const) {
    const entry = worldStateEntryFromDomain({
      subject: { kind: "object", worldId: "lab", objectId: "self" },
      property: { namespace: "lab", name: "inventory" },
      ref: { providerId: "world", resourceType: "world-fact", resourceId: "inventory", revision: "r1" },
      state: { status: "known", value, origin: "reported", freshness: { status: "current" },
        confidence: { kind: "unknown" }, evidenceRefs: [], assertions: [] },
    }, 1_000);
    const counts = extractWorkspaceRuntimeFacts([entry], {
      fields: { inventory: "lab:inventory" }, selfSubject: { kind: "object", id: "self" },
    })?.reportedAssetCounts;
    if (expected === undefined) assert.equal(counts, undefined, label);
    else assert.equal(counts?.get("lab:part.alpha"), expected, label);
    if (label === "distinct qualified IDs") {
      assert.equal(counts?.get("lab:part-alpha"), 1);
      assert.equal(counts?.get("lab:part_alpha"), 3);
    }
  }
});

test("shares exact observation times across world facts and execution updates", () => {
  const signal = createStateSnapshotSignal({
    declaration: DECLARATION,
    facts: [
      fact(SELF, "self.position", "at gate", 1_795_929_722_872),
      fact(SELF, "self.health", "20", 1_795_929_722_871),
      {
        ...fact(SELF, "self.held_item", "rope", 1_795_929_722_872),
        metadata: {
          subject: { kind: "object", objectId: SELF.id },
          property: { namespace: "atlas", name: "self.held_item" },
        },
      },
    ],
    executions: [
      execution("scan", "running", 1_795_929_722_850, 1_795_929_722_872),
      execution("look", "completed", 1_795_929_722_840, 1_795_929_722_872),
      execution("walk", "completed", 1_795_929_722_830, 1_795_929_722_870),
    ],
    online: true,
    now: 1_795_929_722_873,
  });
  assert.equal(signal?.summary, [
    "Runtime state snapshot (facts only; online: online; observedAt 1795929722872).",
    "- position: at gate",
    "- health: 20 (observedAt 1795929722871)",
    "- held: rope (recordedAt 1795929722872)",
    "- running: scan (started 1795929722850)",
    "- last: look completed",
    "- last: walk completed (observedAt 1795929722870)",
  ].join("\n"));
});

test("uses the latest equally shared time and keeps grouped execution evidence", () => {
  const signal = createStateSnapshotSignal({
    declaration: DECLARATION,
    facts: [
      fact(SELF, "self.position", "at gate", 1_000),
      fact(SELF, "self.health", "20", 1_000),
    ],
    executions: [
      execution("scan", "running", 950, 1_001),
      execution("look", "completed", 990, 1_001),
      execution("look", "completed", 900, 960),
    ],
    online: true,
    now: 1_002,
  });
  assert.equal(signal?.summary, [
    "Runtime state snapshot (facts only; online: online; observedAt 1001).",
    "- position: at gate (observedAt 1000)",
    "- health: 20 (observedAt 1000)",
    "- running: scan (started 950)",
    "- last: look completed x2 (latest at snapshot time)",
  ].join("\n"));
});

test("asset values remain anchorable across fresh observations while pose carries their times", () => {
  const read = (time: number, quantity: number) => buildStateSnapshotSignals({
    declaration: DECLARATION,
    facts: [
      fact(SELF, "self.position", "at gate", time),
      fact(SELF, "environment.dimension", "upper", time),
      fact(SELF, "inventory.slots", `rope x${quantity} [s1], rope x2 [s2] (1 empty)`, time - 1),
    ],
    executions: [execution("scan", "running", 5, 10)],
    online: true, now: time + 100,
  });
  const first = read(200, 3);
  const next = read(300, 3);
  assert.equal(next.inventorySignal?.id, "session.state-inventory");
  assert.equal(first.inventorySignal?.summary, next.inventorySignal?.summary);
  assert.match(next.inventorySignal!.summary, /dimension: upper/);
  assert.match(next.inventorySignal!.summary, /inventory: rope x5/);
  assert.match(next.inventorySignal!.summary, /inventory_structure:/);
  assert.doesNotMatch(next.inventorySignal!.summary, /position:|running:|observedAt/);
  assert.match(next.signal!.summary, /online: online; observedAt 300/);
  assert.match(next.signal!.summary, /- Asset observation times: dimension \(snapshot time\), inventory \(observedAt 299\)/);
  assert.match(next.signal!.summary, /position: at gate/);
  assert.match(next.signal!.summary, /running: scan/);
  assert.doesNotMatch(next.signal!.summary, /rope x|dimension: upper/);
  assert.match(read(400, 4).inventorySignal!.summary, /rope x6/);
});

test("a large live status cannot evict unchanged assets from their snapshot", () => {
  const read = (status: string) => buildStateSnapshotSignals({
    declaration: { fields: { status: "status", held: "held", inventory: "pack" } },
    facts: [fact(SELF, "status", status), fact(SELF, "held", "9".repeat(600)), fact(SELF, "pack", "8".repeat(900))],
    executions: [], online: true, now: 42,
  });
  const short = read("ready");
  assert.ok(short.inventorySignal);
  assert.equal(read("6".repeat(1000)).inventorySignal?.summary, short.inventorySignal.summary);
});
