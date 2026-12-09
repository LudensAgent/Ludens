import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseContextEntry } from "@ludensagent/core/context/validation.ts";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import { createResourceService } from "@ludensagent/core/extensions/resources.ts";
import { readStateSnapshotWithFacts } from "@ludensagent/core/extensions/state-snapshot.ts";
import { createWorldStateContextPort } from "@ludensagent/core/extensions/world-state-context-adapter.ts";
import { createWorldStateResourceProvider } from "@ludensagent/core/extensions/world-state-resource-provider.ts";
import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import {
  createWorldModelProvider,
  type WorldFactAssertionRef,
  type WorldIdentity,
  type WorldKnowledgeState,
  type WorldModelCallContext,
  type WorldModelProvider,
  type WorldObservationBatch,
  type WorldPropertyValue,
  type WorldStateItem,
  type WorldStateQuery,
  type WorldStateQueryResult,
} from "@ludensagent/cognitive-resources/world";
import { createSqliteWorldStore } from "@ludensagent/cognitive-resources/world-sqlite";

import { TEST_ACCESS } from "./helpers.ts";
import { resourceView } from "./resource-helpers.ts";

const WORLD: WorldIdentity = {
  worldId: "world-1",
  generation: "gen-1",
  adapterId: "adapter:fixture",
};

const SCOPE = { type: "world", worldId: "world-1" } as const;

const SUBJECT = {
  kind: "entity",
  worldId: "world-1",
  generation: "gen-1",
  entityId: "player-1",
} as const;

const PROPERTY = { namespace: "fixture", name: "health" } as const;

const REF = {
  providerId: "world:fixture",
  resourceType: "world-state",
  resourceId: "entity/player-1/fixture/health",
  revision: "r2",
} as const;

const EMPTY_DIAGNOSTICS = {
  completeness: "complete" as const,
  failedProviderIds: [],
  notQueriedProviderIds: [],
  truncated: false,
  issues: [],
};

function assertionRef(
  observationId: string,
  origin: "observed" | "reported",
  value: WorldPropertyValue,
): WorldFactAssertionRef {
  return {
    observationId,
    sourceKind:
      origin === "observed" ? "direct_observation" : "adapter_report",
    origin,
    recordedAt: 1_000,
    evidenceRefs: [],
    value,
  };
}

function stateItem(
  state: WorldKnowledgeState<WorldPropertyValue>,
  overrides: Partial<WorldStateItem> = {},
): WorldStateItem {
  return {
    subject: SUBJECT,
    property: PROPERTY,
    state,
    ref: REF,
    ...overrides,
  };
}

function queryResult(
  items: readonly WorldStateItem[],
  diagnostics: WorldStateQueryResult["diagnostics"] = EMPTY_DIAGNOSTICS,
  nextCursor?: string,
): WorldStateQueryResult {
  return {
    worldId: WORLD.worldId,
    generation: "gen-1",
    revision: "r2",
    items,
    summary: "fixture",
    diagnostics,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  };
}

function fakeDomainProvider(
  result: WorldStateQueryResult,
  captured?: {
    readonly inputs: WorldStateQuery[];
    readonly contexts: WorldModelCallContext[];
  },
): WorldModelProvider {
  return {
    identity: {
      providerId: "world:fixture",
      domain: "world",
      implementationVersion: "1.0.0",
      contractVersion: "0.2.0",
    },
    async health() {
      return { status: "healthy" };
    },
    async ingest() {
      throw new Error("adapter must not ingest");
    },
    async getCurrent(input, context) {
      captured?.inputs.push(input);
      captured?.contexts.push(context);
      return result;
    },
    async getEntity() {
      throw new Error("adapter must not read entities");
    },
    async getChanges() {
      throw new Error("adapter must not read changes");
    },
    async getUnknowns() {
      throw new Error("adapter must not read unknowns");
    },
    async getAtRevision() {
      throw new Error("adapter must not read history");
    },
  };
}

test("P3 world-state adapter projects every state variant as bounded entries", async () => {
  const cases: readonly {
    readonly name: string;
    readonly state: WorldKnowledgeState<WorldPropertyValue>;
    readonly content: RegExp;
    readonly freshness: "current" | "recent" | "historical" | "unknown";
    readonly provenance: "source" | "extracted" | "inferred";
    readonly metadata: Readonly<Record<string, unknown>>;
  }[] = [
    {
      name: "known",
      state: {
        status: "known",
        value: { type: "number", value: 20, unit: "hp" },
        origin: "observed",
        freshness: { status: "recent", verifiedAt: 1_100 },
        confidence: { kind: "numeric", value: 0.9 },
        evidenceRefs: [],
        assertions: [
          assertionRef("obs-1", "observed", {
            type: "number",
            value: 20,
            unit: "hp",
          }),
        ],
      },
      content: /20 hp/,
      freshness: "recent",
      provenance: "source",
      metadata: { stateStatus: "known", origin: "observed" },
    },
    {
      name: "unknown",
      state: { status: "unknown", reason: "not_observed" },
      content: /unknown \(not_observed\)/,
      freshness: "unknown",
      provenance: "inferred",
      metadata: { stateStatus: "unknown", reason: "not_observed" },
    },
    {
      name: "stale",
      state: {
        status: "stale",
        lastKnown: { type: "number", value: 10 },
        lastVerifiedAt: 900,
        reason: "freshness_window_exceeded",
        origin: "observed",
        evidenceRefs: [],
      },
      content: /stale; last known 10/,
      freshness: "unknown",
      provenance: "source",
      metadata: { stateStatus: "stale", origin: "observed" },
    },
    {
      name: "conflict",
      state: {
        status: "conflict",
        assertions: [
          assertionRef("obs-a", "observed", { type: "number", value: 20 }),
          assertionRef("obs-b", "reported", { type: "number", value: 21 }),
        ],
      },
      content: /conflict among 2 assertions/,
      freshness: "unknown",
      provenance: "inferred",
      metadata: { stateStatus: "conflict", assertionCount: 2 },
    },
    {
      name: "unavailable",
      state: {
        status: "unavailable",
        reason: "adapter offline",
        lastKnown: { type: "number", value: 5 },
      },
      content: /unavailable: adapter offline/,
      freshness: "unknown",
      provenance: "inferred",
      metadata: { stateStatus: "unavailable", reason: "adapter offline" },
    },
    {
      name: "unavailable without last known",
      state: { status: "unavailable", reason: "adapter offline" },
      content: /unavailable: adapter offline/,
      freshness: "unknown",
      provenance: "inferred",
      metadata: { stateStatus: "unavailable", reason: "adapter offline" },
    },
    {
      name: "unknown without reason",
      state: {
        status: "unknown",
        lastKnown: { type: "number", value: 3 },
      },
      content: /: unknown$/,
      freshness: "unknown",
      provenance: "inferred",
      metadata: {
        stateStatus: "unknown",
        lastKnown: { type: "number", value: 3 },
      },
    },
    {
      name: "stale without verification metadata",
      state: {
        status: "stale",
        lastKnown: { type: "string", value: "x" },
      },
      content: /stale; last known x/,
      freshness: "unknown",
      provenance: "inferred",
      metadata: {
        stateStatus: "stale",
        lastKnown: { type: "string", value: "x" },
      },
    },
    {
      name: "conflict with one origin",
      state: {
        status: "conflict",
        assertions: [
          assertionRef("obs-a", "observed", { type: "number", value: 20 }),
          assertionRef("obs-b", "observed", { type: "number", value: 21 }),
        ],
      },
      content: /conflict among 2 assertions/,
      freshness: "unknown",
      provenance: "source",
      metadata: {
        stateStatus: "conflict",
        origin: "observed",
        assertionCount: 2,
      },
    },
  ];

  for (const entryCase of cases) {
    const port = createWorldStateContextPort({
      provider: fakeDomainProvider(queryResult([stateItem(entryCase.state)])),
      world: WORLD,
      scope: SCOPE,
      clock: () => 1_700,
    });
    const result = await port.getCurrentState({ query: "health" });
    const entry = result.entries[0];
    assert.equal(entry?.type, "state", entryCase.name);
    assert.equal(entry?.source, "world", entryCase.name);
    assert.equal(entry?.createdAt, 1_700, entryCase.name);
    assert.match(entry?.content ?? "", entryCase.content, entryCase.name);
    assert.equal(entry?.freshness, entryCase.freshness, entryCase.name);
    assert.equal(entry?.provenance, entryCase.provenance, entryCase.name);
    for (const [key, value] of Object.entries(entryCase.metadata)) {
      assert.deepEqual(entry?.metadata?.[key], value, `${entryCase.name}.${key}`);
    }
    const resourceRef = entry?.metadata?.resourceRef as
      | { readonly resourceId?: string }
      | undefined;
    assert.equal(resourceRef?.resourceId, REF.resourceId, entryCase.name);
    parseContextEntry(entry, entryCase.name);
  }
});

test("P3 world-state adapter forwards only bounded request fields and maps errors", async () => {
  const captured = {
    inputs: [] as WorldStateQuery[],
    contexts: [] as WorldModelCallContext[],
  };
  const port = createWorldStateContextPort({
    provider: fakeDomainProvider(queryResult([]), captured),
    world: WORLD,
    scope: SCOPE,
    actorId: "agent-1",
  });
  const controller = new AbortController();
  await port.getCurrentState({
    query: "  player-1  ",
    limit: 5,
    hints: ["ignored"],
    signal: controller.signal,
  });
  assert.deepEqual(captured.inputs[0], {
    world: WORLD,
    text: "player-1",
    limit: 5,
  });
  assert.deepEqual(captured.contexts[0]?.scope, SCOPE);
  assert.equal(captured.contexts[0]?.actorId, "agent-1");
  assert.equal(captured.contexts[0]?.signal, controller.signal);

  await port.getCurrentState({ query: "   " });
  assert.deepEqual(captured.inputs[1], { world: WORLD });

  const failing = createWorldStateContextPort({
    provider: {
      ...fakeDomainProvider(queryResult([])),
      async getCurrent() {
        throw new DomainProviderError("permission_denied", "no access");
      },
    },
    world: WORLD,
    scope: SCOPE,
  });
  await assert.rejects(
    () => failing.getCurrentState({ query: "health" }),
    (error: unknown) =>
      error instanceof ExtensionError &&
      error.code === "resource_access_denied" &&
      error.details?.providerId === "world:fixture",
  );

  const foreignRef = createWorldStateContextPort({
    provider: fakeDomainProvider(
      queryResult([
        stateItem(
          { status: "unknown" },
          { ref: { ...REF, providerId: "world:other" } },
        ),
      ]),
    ),
    world: WORLD,
    scope: SCOPE,
  });
  await assert.rejects(
    () => foreignRef.getCurrentState({ query: "health" }),
    (error: unknown) =>
      error instanceof ExtensionError &&
      error.code === "provider_invalid_result",
  );
});

test("world-state adapters reject a mismatched or global trusted scope", () => {
  const provider = fakeDomainProvider(queryResult([]));
  for (const run of [
    () =>
      createWorldStateContextPort({
        provider,
        world: WORLD,
        scope: { type: "world", worldId: "world-2" },
      }),
    () =>
      createWorldStateContextPort({
        provider,
        world: WORLD,
        scope: { type: "global" },
      }),
    () =>
      createWorldStateResourceProvider({
        provider,
        world: WORLD,
        scope: { type: "world", worldId: "world-2" },
      }),
  ]) {
    assert.throws(
      run,
      (error: unknown) =>
        error instanceof ExtensionError && error.code === "invalid_input",
    );
  }
});

test("world state value and provenance mapping covers every value type", async () => {
  const evidence = {
    id: "ev-1",
    source: {
      providerId: "adapter:fixture",
      resourceType: "block",
      resourceId: "log",
    },
    relation: "supports" as const,
  };
  const cases: readonly {
    readonly name: string;
    readonly value: WorldPropertyValue;
    readonly origin: "observed" | "reported" | "derived" | "inferred";
    readonly evidenceRefs: readonly (typeof evidence)[];
    readonly provenance: "source" | "extracted" | "inferred";
    readonly content: RegExp;
  }[] = [
    {
      name: "null",
      value: { type: "null" },
      origin: "inferred",
      evidenceRefs: [],
      provenance: "inferred",
      content: /: null$/,
    },
    {
      name: "boolean true",
      value: { type: "boolean", value: true },
      origin: "derived",
      evidenceRefs: [evidence],
      provenance: "extracted",
      content: /: true$/,
    },
    {
      name: "boolean false",
      value: { type: "boolean", value: false },
      origin: "observed",
      evidenceRefs: [],
      provenance: "source",
      content: /: false$/,
    },
    {
      name: "string",
      value: { type: "string", value: "hello" },
      origin: "derived",
      evidenceRefs: [],
      provenance: "inferred",
      content: /: hello$/,
    },
    {
      name: "enum",
      value: { type: "enum", value: "hostile", namespace: "fixture" },
      origin: "reported",
      evidenceRefs: [],
      provenance: "source",
      content: /hostile \(fixture\)/,
    },
    {
      name: "enum without namespace",
      value: { type: "enum", value: "hostile" },
      origin: "reported",
      evidenceRefs: [],
      provenance: "source",
      content: /: hostile$/,
    },
    {
      name: "reference",
      value: { type: "reference", value: REF },
      origin: "reported",
      evidenceRefs: [],
      provenance: "source",
      content: /reference entity\/player-1/,
    },
    {
      name: "json",
      value: { type: "json", schemaId: "fixture:stats", value: {} },
      origin: "reported",
      evidenceRefs: [],
      provenance: "source",
      content: /json fixture:stats \{\}/,
    },
    {
      name: "json with a small structured value",
      value: {
        type: "json",
        schemaId: "fixture:vec",
        value: { x: 1.5, y: 64, z: -3 },
      },
      origin: "reported",
      evidenceRefs: [],
      provenance: "source",
      content: /json fixture:vec \{"x":1\.5,"y":64,"z":-3\}/,
    },
    {
      name: "json with an oversized value keeps only the schema id",
      value: {
        type: "json",
        schemaId: "fixture:big",
        value: { blob: "x".repeat(400) },
      },
      origin: "reported",
      evidenceRefs: [],
      provenance: "source",
      content: /json fixture:big$/,
    },
  ];

  for (const entryCase of cases) {
    const state: WorldKnowledgeState<WorldPropertyValue> = {
      status: "known",
      value: entryCase.value,
      origin: entryCase.origin,
      freshness: { status: "unknown" },
      confidence: { kind: "unknown" },
      evidenceRefs: entryCase.evidenceRefs,
      assertions: [
        {
          observationId: "obs-1",
          sourceKind:
            entryCase.origin === "derived"
              ? "structured_extraction"
              : entryCase.origin === "inferred"
                ? "model_inference"
                : entryCase.origin === "reported"
                  ? "adapter_report"
                  : "direct_observation",
          origin: entryCase.origin,
          recordedAt: 1_000,
          evidenceRefs: entryCase.evidenceRefs,
          value: entryCase.value,
        },
      ],
    };
    const port = createWorldStateContextPort({
      provider: fakeDomainProvider(queryResult([stateItem(state)])),
      world: WORLD,
      scope: SCOPE,
    });
    const result = await port.getCurrentState({ query: "health" });
    const entry = result.entries[0];
    assert.match(entry?.content ?? "", entryCase.content, entryCase.name);
    assert.equal(entry?.provenance, entryCase.provenance, entryCase.name);
    parseContextEntry(entry, entryCase.name);
  }
});

test("world state entries bound long text and omit absent revision anchors", async () => {
  const longProperty = {
    namespace: "n".repeat(128),
    name: "p".repeat(128),
  };
  const refWithoutRevision = {
    providerId: "world:fixture",
    resourceType: "world-state",
    resourceId: "entity/player-1/long/long",
  };
  const state: WorldKnowledgeState<WorldPropertyValue> = {
    status: "known",
    value: { type: "string", value: "x".repeat(1_000) },
    origin: "observed",
    freshness: { status: "unknown" },
    confidence: { kind: "unknown" },
    evidenceRefs: [],
    assertions: [
      {
        observationId: "obs-long",
        sourceKind: "direct_observation",
        origin: "observed",
        recordedAt: 1_000,
        evidenceRefs: [],
        value: { type: "string", value: "x".repeat(1_000) },
      },
    ],
  };
  const port = createWorldStateContextPort({
    provider: fakeDomainProvider(
      queryResult([
        stateItem(state, {
          property: longProperty,
          ref: refWithoutRevision,
        }),
      ]),
    ),
    world: WORLD,
    scope: SCOPE,
  });
  const result = await port.getCurrentState({ query: "health" });
  const entry = result.entries[0];
  assert.ok((entry?.title?.length ?? 0) <= 200);
  assert.match(entry?.title ?? "", /…$/);
  assert.ok((entry?.content.length ?? 0) <= 512);
  assert.match(entry?.content ?? "", /…$/);
  assert.equal(entry?.sourceVersion, undefined);
  assert.deepEqual(entry?.metadata?.resourceRef, refWithoutRevision);
  parseContextEntry(entry, "bounded world entry");
});

test("P7 world-state provider returns a valid resource result and forwards cursors", async () => {
  const captured = {
    inputs: [] as WorldStateQuery[],
    contexts: [] as WorldModelCallContext[],
  };
  const diagnostics = {
    completeness: "partial" as const,
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated: true,
    issues: [
      {
        providerId: "world:fixture",
        code: "world_partial",
        retryable: true,
        message: "more state exists",
      },
    ],
    nextCursor: "cursor-2",
  };
  const provider = createWorldStateResourceProvider({
    provider: fakeDomainProvider(
      queryResult(
        [stateItem({ status: "unknown", reason: "not_observed" })],
        diagnostics,
        "cursor-2",
      ),
      captured,
    ),
    world: WORLD,
    scope: SCOPE,
    actorId: "agent-1",
    clock: () => 1_700,
  });
  assert.equal(provider.kind, "worldState");
  assert.equal(provider.id, "world:fixture");

  const call = {
    access: TEST_ACCESS,
    generation: 1,
    requestId: "req-1",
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
  };
  const result = await provider.getCurrentState(
    { query: "health", limit: 3, cursor: "cursor-1" },
    call,
  );
  assert.deepEqual(captured.inputs[0], {
    world: WORLD,
    text: "health",
    limit: 3,
    cursor: "cursor-1",
  });
  assert.equal(result.entries.length, 1);
  assert.equal(result.completeness, "partial");
  assert.equal(result.truncated, true);
  assert.equal(result.nextCursor, "cursor-2");
  assert.equal(result.issues[0]?.code, "world_partial");

  const service = createResourceService({
    access: TEST_ACCESS,
    view: () => resourceView([provider]),
  });
  const page = await service.query(
    { source: "worldState", query: "health", limit: 3 },
    service.createCallContext(),
  );
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0]?.source, "world");
  assert.equal(page.completeness, "partial");
  assert.equal(page.truncated, true);
  assert.match(page.nextCursor ?? "", /^qcur_/);

  await provider.getCurrentState({ query: "   " }, call);
  assert.deepEqual(captured.inputs[2], { world: WORLD });

  const foreign = createWorldStateResourceProvider({
    provider: fakeDomainProvider(
      queryResult([
        stateItem(
          { status: "unknown" },
          { ref: { ...REF, providerId: "world:other" } },
        ),
      ]),
    ),
    world: WORLD,
    scope: SCOPE,
  });
  await assert.rejects(
    () => foreign.getCurrentState({ query: "health" }, call),
    (error: unknown) =>
      error instanceof ExtensionError &&
      error.code === "provider_invalid_result",
  );

  const failing = createWorldStateResourceProvider({
    provider: {
      ...fakeDomainProvider(queryResult([])),
      async getCurrent() {
        throw new DomainProviderError("provider_unavailable", "store down");
      },
    },
    world: WORLD,
    scope: SCOPE,
  });
  await assert.rejects(
    () => failing.getCurrentState({ query: "health" }, call),
    (error: unknown) =>
      error instanceof ExtensionError &&
      error.code === "provider_unavailable" &&
      error.details?.providerId === "world:fixture",
  );
});

test("facts observed before the latest offline gap project as stale", async () => {
  const known = stateItem({
    status: "known",
    value: { type: "number", value: 20, unit: "hp" },
    origin: "observed",
    freshness: { status: "recent", verifiedAt: 1_000 },
    confidence: { kind: "numeric", value: 0.9 },
    evidenceRefs: [],
    assertions: [
      assertionRef("obs-1", "observed", {
        type: "number",
        value: 20,
        unit: "hp",
      }),
    ],
  });
  const call = {
    access: TEST_ACCESS,
    generation: 1,
    requestId: "req-offline",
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
  };
  const readAt = async (offlineSince: number | undefined) => {
    const provider = createWorldStateResourceProvider({
      provider: fakeDomainProvider(queryResult([known])),
      world: WORLD,
      scope: SCOPE,
      clock: () => 1_700,
      ...(offlineSince === undefined
        ? {}
        : { offlineSince: () => offlineSince }),
    });
    const result = await provider.getCurrentState({ query: "" }, call);
    assert.equal(result.entries.length, 1);
    return result.entries[0]!;
  };

  const stale = await readAt(1_001);
  assert.equal(stale.freshness, "unknown");
  assert.equal(stale.metadata?.stateStatus, "stale");
  assert.equal(stale.metadata?.reason, "offline_gap");
  assert.equal(stale.metadata?.lastVerifiedAt, 1_000);
  assert.match(stale.content, /20 hp/);

  const current = await readAt(999);
  assert.equal(current.freshness, "recent");
  assert.equal(current.metadata?.stateStatus, "known");

  const noGap = await readAt(undefined);
  assert.equal(noGap.freshness, "recent");
  assert.equal(noGap.metadata?.stateStatus, "known");

  // A projected known state without assertions still states when it was
  // verified; a gap after that time makes it stale for every freshness form
  // that carries a verification time.
  const fallbackFreshness = [
    { status: "recent", verifiedAt: 1_000 },
    { status: "current", verifiedAt: 1_000 },
    { status: "historical", recordedAt: 1_000 },
    { status: "stale", lastVerifiedAt: 1_000 },
  ] as const;
  for (const freshness of fallbackFreshness) {
    const withoutAssertions = createWorldStateResourceProvider({
      provider: fakeDomainProvider(
        queryResult([
          stateItem({
            status: "known",
            value: { type: "number", value: 1 },
            origin: "observed",
            freshness,
            confidence: { kind: "unknown" },
            evidenceRefs: [],
            assertions: [],
          }),
        ])
      ),
      world: WORLD,
      scope: SCOPE,
      clock: () => 1_700,
      offlineSince: () => 1_001,
    });
    const fallback = await withoutAssertions.getCurrentState(
      { query: "" },
      call
    );
    assert.equal(
      fallback.entries[0]?.metadata?.stateStatus,
      "stale",
      freshness.status
    );
    assert.equal(fallback.entries[0]?.metadata?.reason, "offline_gap");
    assert.equal(fallback.entries[0]?.metadata?.lastVerifiedAt, 1_000);
  }
});

test("P7 world-state provider explains an empty lexical match", async () => {
  const captured = {
    inputs: [] as WorldStateQuery[],
    contexts: [] as WorldModelCallContext[],
  };
  const base = fakeDomainProvider(queryResult([]), captured);
  const provider = createWorldStateResourceProvider({
    provider: {
      ...base,
      async getCurrent(input, context) {
        captured.inputs.push(input);
        captured.contexts.push(context);
        return input.text === undefined
          ? queryResult([
              stateItem({
                status: "known",
                value: { type: "number", value: 1 },
                origin: "observed",
                freshness: { status: "unknown" },
                confidence: { kind: "unknown" },
                evidenceRefs: [],
                assertions: [],
              }),
            ])
          : queryResult([]);
      },
    },
    world: WORLD,
    scope: SCOPE,
    clock: () => 1_700,
  });
  const call = {
    access: TEST_ACCESS,
    generation: 1,
    requestId: "req-empty",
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
  };
  const result = await provider.getCurrentState(
    { query: "current player state" },
    call,
  );
  assert.equal(result.entries.length, 0);
  const noMatch = result.issues.find(
    (issue) => issue.code === "query_no_match",
  );
  assert.ok(noMatch !== undefined);
  assert.match(noMatch.message, /matched no world-state fact/);
  assert.doesNotMatch(noMatch.message, /use a literal/);
  assert.deepEqual(
    captured.inputs.map((input) => input.text),
    ["current player state", undefined],
  );

  // A continuation page that is empty is not evidence that the text matched
  // nothing, so the provider must not probe or add the issue.
  const paged = await provider.getCurrentState(
    { query: "current player state", cursor: "cursor-1" },
    call,
  );
  assert.equal(
    paged.issues.some((issue) => issue.code === "query_no_match"),
    false,
  );
  assert.equal(captured.inputs.length, 3);
  assert.equal(captured.inputs[2]?.cursor, "cursor-1");

  const emptyWorld = createWorldStateResourceProvider({
    provider: fakeDomainProvider(queryResult([])),
    world: WORLD,
    scope: SCOPE,
  });
  const noFacts = await emptyWorld.getCurrentState(
    { query: "current player state" },
    call,
  );
  assert.equal(
    noFacts.issues.some((issue) => issue.code === "query_no_match"),
    false,
  );

  const probeFailure = createWorldStateResourceProvider({
    provider: {
      ...fakeDomainProvider(queryResult([])),
      async getCurrent(input) {
        if (input.text !== undefined) {
          return queryResult([]);
        }
        throw new DomainProviderError("provider_unavailable", "probe down");
      },
    },
    world: WORLD,
    scope: SCOPE,
  });
  const degraded = await probeFailure.getCurrentState(
    { query: "current player state" },
    call,
  );
  assert.equal(degraded.entries.length, 0);
  assert.equal(
    degraded.issues.some((issue) => issue.code === "query_no_match"),
    false,
  );

  const diagnosticCursor = createWorldStateResourceProvider({
    provider: fakeDomainProvider(
      queryResult([], {
        ...EMPTY_DIAGNOSTICS,
        nextCursor: "cursor-2",
      }),
    ),
    world: WORLD,
    scope: SCOPE,
  });
  const continued = await diagnosticCursor.getCurrentState(
    { query: "current player state" },
    call,
  );
  assert.equal(
    continued.issues.some((issue) => issue.code === "query_no_match"),
    false,
  );
  assert.equal(continued.nextCursor, "cursor-2");
});

test("world state flows from intake through P3 and P7", async () => {
  const provider = createWorldModelProvider({
    store: createSqliteWorldStore({
      filePath: ":memory:",
      providerId: "world:fixture",
    }),
  });
  const batch: WorldObservationBatch = {
    world: WORLD,
    observations: [
      {
        kind: "assertion",
        observationId: "obs-health",
        world: WORLD,
        subject: SUBJECT,
        property: PROPERTY,
        origin: "observed",
        observedAt: 1_000,
        recordedAt: 1_000,
        source: {
          kind: "direct_observation",
          recordedAt: 1_000,
          sourceId: "adapter:fixture",
        },
        evidenceRefs: [],
        value: { type: "number", value: 20, unit: "hp" },
      },
      {
        kind: "assertion",
        observationId: "obs-mana",
        world: WORLD,
        subject: SUBJECT,
        property: { namespace: "fixture", name: "mana" },
        origin: "observed",
        observedAt: 1_000,
        recordedAt: 1_000,
        source: {
          kind: "direct_observation",
          recordedAt: 1_000,
          sourceId: "adapter:fixture",
        },
        evidenceRefs: [],
        value: { type: "number", value: 10 },
      },
    ],
  };
  await provider.ingest(batch, {
    scope: SCOPE,
    actorId: "agent-1",
  });

  const port = createWorldStateContextPort({
    provider,
    world: WORLD,
    scope: SCOPE,
  });
  const current = await port.getCurrentState({ query: "health" });
  assert.equal(current.entries.length, 1);
  assert.match(current.entries[0]?.content ?? "", /20 hp/);
  assert.equal(
    (current.entries[0]?.metadata?.resourceRef as { revision?: string })
      .revision,
    "r1",
  );

  const bounded = await port.getCurrentState({ query: "", limit: 1 });
  assert.equal(bounded.entries.length, 1);
  assert.equal(bounded.diagnostics?.truncated, true);
  assert.equal(typeof bounded.diagnostics?.nextCursor, "string");

  const resourceProvider = createWorldStateResourceProvider({
    provider,
    world: WORLD,
    scope: SCOPE,
  });
  const resourceResult = await resourceProvider.getCurrentState(
    { query: "health" },
    {
      access: TEST_ACCESS,
      generation: 1,
      requestId: "req-e2e",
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
    },
  );
  assert.equal(resourceResult.entries.length, 1);
  assert.match(resourceResult.entries[0]?.content ?? "", /20 hp/);
  await provider.close?.();
});

test("SQLite world state recovers across restart through the P3 adapter", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-world-p3-"));
  const file = join(directory, "world.sqlite");
  const batch: WorldObservationBatch = {
    world: WORLD,
    observations: [
      {
        kind: "assertion",
        observationId: "obs-health",
        world: WORLD,
        subject: SUBJECT,
        property: PROPERTY,
        origin: "observed",
        observedAt: 1_000,
        recordedAt: 1_000,
        source: {
          kind: "direct_observation",
          recordedAt: 1_000,
          sourceId: "adapter:fixture",
        },
        evidenceRefs: [],
        value: { type: "number", value: 20, unit: "hp" },
      },
    ],
  };
  try {
    const first = createWorldModelProvider({
      store: createSqliteWorldStore({ filePath: file }),
    });
    await first.ingest(batch, { scope: SCOPE, actorId: "agent-1" });
    await first.close?.();

    const second = createWorldModelProvider({
      store: createSqliteWorldStore({ filePath: file }),
    });
    const port = createWorldStateContextPort({
      provider: second,
      world: WORLD,
      scope: SCOPE,
    });
    const current = await port.getCurrentState({ query: "health" });
    assert.equal(current.entries.length, 1);
    assert.match(current.entries[0]?.content ?? "", /20 hp/);
    const revision = (
      current.entries[0]?.metadata?.resourceRef as { revision?: string }
    ).revision;
    assert.equal(revision, "r1");

    // The exact ref from the P3 entry is readable through the domain read.
    const exact = await second.getAtRevision(
      { world: WORLD, revision: revision ?? "" },
      { scope: SCOPE, actorId: "agent-1" },
    );
    assert.equal(exact.revision, revision);
    const exactItem = exact.items[0];
    assert.equal(exactItem?.state.status, "known");
    if (exactItem?.state.status !== "known") {
      assert.fail("exact revision must be known");
    }
    assert.deepEqual(exactItem.state.value, {
      type: "number",
      value: 20,
      unit: "hp",
    });
    await second.close?.();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("snapshot lookup scopes self fields and retrieves world fields by exact property", async () => {
  const provider = createWorldModelProvider({
    store: createSqliteWorldStore({ filePath: ":memory:" }),
    clock: () => 2_000,
  });
  try {
    const position = { namespace: "fixture", name: "position" };
    const worldObject = { kind: "object", worldId: WORLD.worldId, objectId: "world" } as const;
    const observations = [
      { subject: SUBJECT, property: position, value: "(10, 64, -5)" },
      { subject: SUBJECT, property: { namespace: "fixture", name: "pack" }, value: "rope x4 [s1] (3 empty)" },
      ...Array.from({ length: 14 }, (_, index) => ({
        subject: { ...SUBJECT, entityId: `other-${index}` },
        property: position,
        value: "(0, 0, 0)",
      })),
      { subject: worldObject, property: { namespace: "fixture", name: "dimension" }, value: "upper" },
      { subject: worldObject, property: { namespace: "fixture", name: "nearby" }, value: "gate" },
      { subject: worldObject, property: { namespace: "another", name: "nearby" }, value: "other gate" },
    ];
    const ingested = await provider.ingest({
      world: WORLD,
      observations: observations.map(({ subject, property, value }, index) => ({
        kind: "assertion",
        observationId: `snapshot-${index}`,
        world: WORLD,
        subject,
        property,
        origin: "observed",
        observedAt: 1_000,
        recordedAt: 1_000,
        source: { kind: "direct_observation", recordedAt: 1_000, sourceId: "adapter:fixture" },
        evidenceRefs: [],
        value: { type: "string", value },
      })),
    }, { scope: SCOPE, actorId: "agent-1" });
    assert.deepEqual(ingested.results.map((item) => item.status), observations.map(() => "accepted"));

    const reads: WorldStateQuery[] = [];
    const resourceProvider = createWorldStateResourceProvider({
      provider: {
        ...provider,
        getCurrent(query, call) {
          reads.push(query);
          return provider.getCurrent(query, call);
        },
      },
      world: WORLD,
      scope: SCOPE,
    });
    const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([resourceProvider]) });
    const snapshot = await readStateSnapshotWithFacts({
      service,
      declaration: {
        selfSubject: { kind: "entity", id: SUBJECT.entityId },
        fields: {
          position: "position",
          dimension: "dimension",
          health: "fixture:unrepresentable:health",
          inventory: "fixture:pack",
          nearby: "fixture:nearby",
        },
      },
      executions: async () => [],
      now: 2_000,
    });
    assert.deepEqual([...reads], [
      { world: WORLD, subjects: [SUBJECT], propertyName: "position", limit: 1 },
      { world: WORLD, propertyName: "dimension", limit: 1 },
      { world: WORLD, subjects: [SUBJECT], properties: [{ namespace: "fixture", name: "pack" }], limit: 1 },
      { world: WORLD, properties: [{ namespace: "fixture", name: "nearby" }], limit: 1 },
    ]);
    assert.deepEqual(snapshot.runtimeFacts?.currentPosition, [10, 64, -5], snapshot.signal?.summary);
    assert.equal(snapshot.runtimeFacts?.assetCounts?.get("rope"), 4);
    assert.match(snapshot.inventorySignal?.summary ?? "", /- dimension: upper/);
    assert.match(snapshot.signal?.summary ?? "", /- nearby: gate/);

    reads.length = 0;
    const lexical = await service.query({ source: "worldState", query: "near" }, service.createCallContext());
    assert.equal(lexical.entries.length, 2);
    assert.equal(reads[0]?.text, "near");
  } finally {
    await provider.close?.();
  }
});

test("world-state provider prioritizes selfSubject on page 1 without breaking pagination", async () => {
  const provider = createWorldModelProvider({
    store: createSqliteWorldStore({ filePath: ":memory:" }),
    clock: () => 2_000,
  });
  const callContext = {
    access: TEST_ACCESS,
    generation: 1,
    requestId: "req-self-first",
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
  };
  await provider.ingest(
    {
      world: WORLD,
      observations: [
        ...["entity:01", "entity:02", "entity:03", "entity:04"].map(
          (entityId, index) => ({
            kind: "assertion" as const,
            observationId: `obs-e-${index}`,
            world: WORLD,
            subject: { kind: "entity" as const, worldId: WORLD.worldId, entityId },
            property: { namespace: "game", name: "position" },
            origin: "observed" as const,
            observedAt: 1_000 + index,
            recordedAt: 1_000 + index,
            source: {
              kind: "direct_observation" as const,
              recordedAt: 1_000 + index,
              sourceId: "adapter:fixture",
            },
            evidenceRefs: [],
            value: { type: "string" as const, value: `pos-${index}` },
          }),
        ),
        {
          kind: "assertion",
          observationId: "obs-self-pos",
          world: WORLD,
          subject: { kind: "entity", worldId: WORLD.worldId, entityId: "self" },
          property: { namespace: "game", name: "position" },
          origin: "observed",
          observedAt: 2_000,
          recordedAt: 2_000,
          source: {
            kind: "direct_observation",
            recordedAt: 2_000,
            sourceId: "adapter:fixture",
          },
          evidenceRefs: [],
          value: { type: "string", value: "(10, 64, -5)" },
        },
        {
          kind: "assertion",
          observationId: "obs-self-hp",
          world: WORLD,
          subject: { kind: "entity", worldId: WORLD.worldId, entityId: "self" },
          property: { namespace: "game", name: "health" },
          origin: "observed",
          observedAt: 2_000,
          recordedAt: 2_000,
          source: {
            kind: "direct_observation",
            recordedAt: 2_000,
            sourceId: "adapter:fixture",
          },
          evidenceRefs: [],
          value: { type: "number", value: 20, unit: "hp" },
        },
      ],
    },
    { scope: SCOPE, actorId: "agent-1" },
  );

  const resourceProvider = createWorldStateResourceProvider({
    provider,
    world: WORLD,
    scope: SCOPE,
    selfSubject: { kind: "entity", id: "self" },
  });

  // Page 1 (limit 4): both self facts come first even though "self" > "entity:01",
  // followed by the first 2 other entities, with a continuation cursor.
  const page1 = await resourceProvider.getCurrentState(
    { query: "", limit: 4 },
    callContext,
  );
  assert.equal(page1.entries.length, 4);
  assert.deepEqual(
    page1.entries.map((entry) => entry.title),
    [
      "entity self · game:health",
      "entity self · game:position",
      "entity entity:01 · game:position",
      "entity entity:02 · game:position",
    ],
  );
  assert.equal(page1.truncated, true);
  assert.equal(typeof page1.nextCursor, "string");

  // Page 2 resumes from nextCursor without dropping entity:03/entity:04 or duplicating self.
  const page2 = await resourceProvider.getCurrentState(
    { query: "", limit: 4, cursor: page1.nextCursor },
    callContext,
  );
  assert.deepEqual(
    page2.entries.map((entry) => entry.title),
    [
      "entity entity:03 · game:position",
      "entity entity:04 · game:position",
    ],
  );
  assert.equal(page2.truncated, false);
  assert.equal(page2.nextCursor, undefined);

  // Full page without truncation deduplicates self facts cleanly.
  const full = await resourceProvider.getCurrentState(
    { query: "", limit: 10 },
    callContext,
  );
  assert.equal(full.entries.length, 6);
  assert.equal(full.truncated, false);
  assert.equal(full.nextCursor, undefined);
  assert.equal(full.entries[0]?.title, "entity self · game:health");
  assert.equal(full.entries[1]?.title, "entity self · game:position");

  // When self facts exactly fill limit (2), truncated is true and page 2 starts
  // at entity:01 without skipping non-self subjects that sort before "self".
  const tiny = await resourceProvider.getCurrentState(
    { query: "", limit: 2 },
    callContext,
  );
  assert.deepEqual(
    tiny.entries.map((entry) => entry.title),
    ["entity self · game:health", "entity self · game:position"],
  );
  assert.equal(tiny.truncated, true);
  assert.equal(typeof tiny.nextCursor, "string");
  const tinyPage2 = await resourceProvider.getCurrentState(
    { query: "", limit: 2, cursor: tiny.nextCursor },
    callContext,
  );
  assert.deepEqual(
    tinyPage2.entries.map((entry) => entry.title),
    ["entity entity:01 · game:position", "entity entity:02 · game:position"],
  );
  assert.equal(tinyPage2.truncated, true);

  // When self exceeds limit (limit: 1), paging walks all self facts first and
  // then transitions to all non-self facts with zero duplicates or skips.
  const collected: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const next = await resourceProvider.getCurrentState(
      { query: "", limit: 1, ...(cursor === undefined ? {} : { cursor }) },
      callContext,
    );
    collected.push(...next.entries.map((entry) => entry.title ?? ""));
    cursor = next.nextCursor;
    if (cursor === undefined) {
      break;
    }
  }
  assert.deepEqual(collected, [
    "entity self · game:health",
    "entity self · game:position",
    "entity entity:01 · game:position",
    "entity entity:02 · game:position",
    "entity entity:03 · game:position",
    "entity entity:04 · game:position",
  ]);

  // Missing selfSubject falls back seamlessly to general world facts.
  const missingSelf = createWorldStateResourceProvider({
    provider,
    world: WORLD,
    scope: SCOPE,
    selfSubject: { kind: "object", id: "absent" },
  });
  const fallback = await missingSelf.getCurrentState(
    { query: "", limit: 2 },
    callContext,
  );
  assert.deepEqual(
    fallback.entries.map((entry) => entry.title),
    ["entity entity:01 · game:position", "entity entity:02 · game:position"],
  );
});
