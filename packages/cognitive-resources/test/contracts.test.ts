import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CONTRACT_VERSION,
  DomainProviderError,
  isDomainProviderError,
  normalizeDomainProviderError,
  parseConfidence,
  parseDomainOperationDeclaration,
  parseEvidenceRef,
  parseFreshness,
  parseProvenance,
  parseResourceDiagnostics,
  parseResourceRef,
  parseResourceIssue,
  parseResourceScope,
} from "@ludensagent/cognitive-resources/contracts";

const sourceRef = {
  providerId: "knowledge:wiki",
  resourceType: "document",
  resourceId: "furnace",
  revision: "r2",
  contentHash: "sha256:abc",
};

function expectInvalid(
  action: () => unknown,
  path: string,
  caseId: string,
): void {
  try {
    action();
  } catch (error) {
    assert.ok(
      error instanceof DomainProviderError,
      `${caseId}: expected DomainProviderError`,
    );
    assert.equal(error.code, "invalid_input", `${caseId}: error code`);
    assert.equal(
      String(error.details?.field ?? "").startsWith(path),
      true,
      `${caseId}: field path ${String(error.details?.field)} should start with ${path}`,
    );
    return;
  }
  assert.fail(`${caseId}: expected invalid_input`);
}

test("contract version advances without reinterpreting opaque identity versions", () => {
  assert.equal(CONTRACT_VERSION, "0.2.0");
});

test("domain operation declarations preserve schema anchors without executing them", () => {
  const declaration = {
    operationId: "fixture.spatial.readWindow",
    contractVersion: "1.0.0",
    inputSchema: {
      schemaId: "fixture.spatial.windowInput",
      revision: "schema-r3",
    },
    outputSchema: {
      schemaId: "fixture.spatial.windowOutput",
      revision: "schema-r4",
    },
  };
  const parsed = parseDomainOperationDeclaration(declaration);
  assert.deepEqual(parsed, declaration);
  assert.ok(Object.isFrozen(parsed));
  assert.ok(Object.isFrozen(parsed.inputSchema));
  assert.ok(Object.isFrozen(parsed.outputSchema));

  const cases: readonly {
    id: string;
    path: string;
    value: unknown;
  }[] = [
    { id: "not object", path: "operation", value: null },
    {
      id: "unknown field",
      path: "operation.constraints",
      value: { ...declaration, constraints: {} },
    },
    {
      id: "empty operation id",
      path: "operation.operationId",
      value: { ...declaration, operationId: "" },
    },
    {
      id: "operation id too long",
      path: "operation.operationId",
      value: { ...declaration, operationId: "x".repeat(201) },
    },
    {
      id: "empty contract version",
      path: "operation.contractVersion",
      value: { ...declaration, contractVersion: "" },
    },
    {
      id: "contract version too long",
      path: "operation.contractVersion",
      value: { ...declaration, contractVersion: "x".repeat(101) },
    },
    {
      id: "missing input schema",
      path: "operation.inputSchema",
      value: {
        operationId: declaration.operationId,
        contractVersion: declaration.contractVersion,
        outputSchema: declaration.outputSchema,
      },
    },
    {
      id: "schema unknown field",
      path: "operation.inputSchema.extra",
      value: {
        ...declaration,
        inputSchema: { ...declaration.inputSchema, extra: true },
      },
    },
    {
      id: "empty schema id",
      path: "operation.inputSchema.schemaId",
      value: {
        ...declaration,
        inputSchema: { ...declaration.inputSchema, schemaId: "" },
      },
    },
    {
      id: "schema id too long",
      path: "operation.outputSchema.schemaId",
      value: {
        ...declaration,
        outputSchema: {
          ...declaration.outputSchema,
          schemaId: "x".repeat(501),
        },
      },
    },
    {
      id: "schema revision too long",
      path: "operation.outputSchema.revision",
      value: {
        ...declaration,
        outputSchema: {
          ...declaration.outputSchema,
          revision: "x".repeat(201),
        },
      },
    },
  ];
  for (const entry of cases) {
    expectInvalid(
      () => parseDomainOperationDeclaration(entry.value),
      entry.path,
      entry.id,
    );
  }
});

test("resource refs preserve exact identity and optional coordinates", () => {
  assert.deepEqual(parseResourceRef(sourceRef), sourceRef);
  assert.deepEqual(
    parseResourceRef({
      providerId: "memory:experience",
      resourceType: "episode",
      resourceId: "ep-1",
    }),
    {
      providerId: "memory:experience",
      resourceType: "episode",
      resourceId: "ep-1",
    },
  );
  const parsed = parseResourceRef({ ...sourceRef, revision: "r3" });
  assert.equal(parsed.revision, "r3");
  // A timestamp-looking value is data, not a parsed timestamp.
  assert.equal(
    parseResourceRef({
      ...sourceRef,
      revision: "2026-11-17T00:00:00.000Z",
    }).revision,
    "2026-11-17T00:00:00.000Z",
  );
  expectInvalid(
    () =>
      parseResourceRef({
        ...sourceRef,
        revision: 20261117,
      }),
    "resourceRef.revision",
    "revision is not a number",
  );
  assert.ok(Object.isFrozen(parsed));
});

test("all resource scopes parse as bounded discriminators", () => {
  const cases: readonly [unknown, unknown][] = [
    [{ type: "global" }, { type: "global" }],
    [{ type: "agent", agentId: "agent-1" }, { type: "agent", agentId: "agent-1" }],
    [{ type: "world", worldId: "world-1" }, { type: "world", worldId: "world-1" }],
    [
      { type: "session", sessionId: "session-1" },
      { type: "session", sessionId: "session-1" },
    ],
    [
      { type: "project", projectId: "project-1" },
      { type: "project", projectId: "project-1" },
    ],
    [
      { type: "adapter", adapterId: "adapter-1" },
      { type: "adapter", adapterId: "adapter-1" },
    ],
  ];
  for (const [input, expected] of cases) {
    assert.deepEqual(parseResourceScope(input), expected);
  }
});

test("provenance keeps source kind separate from confidence", () => {
  const kinds = [
    "direct_observation",
    "adapter_report",
    "execution_result",
    "agent_experience",
    "external_source",
    "structured_extraction",
    "model_inference",
    "user_supplied",
    "system_generated",
  ] as const;
  for (const kind of kinds) {
    assert.deepEqual(
      parseProvenance({ kind, recordedAt: 1_000 }),
      { kind, recordedAt: 1_000 },
    );
  }
  const detailed = parseProvenance({
    kind: "structured_extraction",
    recordedAt: 2_000,
    sourceId: "wiki",
    sourceRef,
    method: "section-parser",
    actorId: "importer",
  });
  assert.deepEqual(detailed.sourceRef, sourceRef);
  assert.equal(detailed.method, "section-parser");
});

test("evidence references retain exact source and relation", () => {
  const relations = [
    "supports",
    "contradicts",
    "derived_from",
    "observed_at",
  ] as const;
  for (const relation of relations) {
    assert.deepEqual(
      parseEvidenceRef({ id: `e-${relation}`, source: sourceRef, relation }),
      { id: `e-${relation}`, source: sourceRef, relation },
    );
  }
  assert.equal(
    parseEvidenceRef({
      id: "e-excerpt",
      source: sourceRef,
      relation: "supports",
      excerpt: "eight cobblestone",
    }).excerpt,
    "eight cobblestone",
  );
});

test("freshness distinguishes current, historical, stale and unknown", () => {
  const cases: readonly [unknown, unknown][] = [
    [{ status: "current", verifiedAt: 1 }, { status: "current", verifiedAt: 1 }],
    [{ status: "recent" }, { status: "recent" }],
    [
      { status: "historical", recordedAt: 2 },
      { status: "historical", recordedAt: 2 },
    ],
    [
      { status: "recent", verifiedAt: 10, validUntil: 40 },
      { status: "recent", verifiedAt: 10, validUntil: 40 },
    ],
    [
      { status: "current", verifiedAt: 5, validUntil: 15 },
      { status: "current", verifiedAt: 5, validUntil: 15 },
    ],
    [{ status: "stale" }, { status: "stale" }],
    [
      { status: "stale", lastVerifiedAt: 3 },
      { status: "stale", lastVerifiedAt: 3 },
    ],
    [{ status: "unknown" }, { status: "unknown" }],
  ];
  for (const [input, expected] of cases) {
    assert.deepEqual(parseFreshness(input), expected);
  }
  assert.deepEqual(parseFreshness({ status: "unknown" }), { status: "unknown" });
});

test("confidence has no implicit high default and numeric values are bounded", () => {
  assert.deepEqual(parseConfidence({ kind: "unknown" }), { kind: "unknown" });
  assert.deepEqual(
    parseConfidence({ kind: "qualitative", level: "medium" }),
    { kind: "qualitative", level: "medium" },
  );
  assert.deepEqual(
    parseConfidence({ kind: "numeric", value: 0 }),
    { kind: "numeric", value: 0 },
  );
  assert.deepEqual(
    parseConfidence({ kind: "numeric", value: 1 }),
    { kind: "numeric", value: 1 },
  );
});

test("issues and diagnostics preserve partial-result evidence", () => {
  const issue = {
    providerId: "memory:experience",
    code: "provider_timeout",
    retryable: true,
    message: "timed out",
  };
  assert.deepEqual(parseResourceIssue(issue), issue);
  const diagnostics = {
    completeness: "partial",
    failedProviderIds: ["memory:experience"],
    notQueriedProviderIds: ["knowledge:wiki"],
    truncated: true,
    issues: [issue],
    nextCursor: "cursor-1",
  };
  assert.deepEqual(parseResourceDiagnostics(diagnostics), diagnostics);
  assert.deepEqual(
    parseResourceDiagnostics({
      completeness: "complete",
      failedProviderIds: [],
      notQueriedProviderIds: [],
      truncated: false,
      issues: [],
    }),
    {
      completeness: "complete",
      failedProviderIds: [],
      notQueriedProviderIds: [],
      truncated: false,
      issues: [],
    },
  );
});

test("domain provider errors are identifiable without leaking framework state", () => {
  const error = new DomainProviderError("permission_denied", "denied", {
    retryable: false,
  });
  assert.equal(isDomainProviderError(error), true);
  assert.equal(error.name, "DomainProviderError");
  assert.equal(error.code, "permission_denied");
  assert.equal(isDomainProviderError(new Error("other")), false);
  assert.equal(isDomainProviderError({ code: "permission_denied" }), false);
});

test("parsed contracts survive a JSON round-trip", () => {
  const parsed = parseResourceDiagnostics({
    completeness: "partial",
    failedProviderIds: ["p"],
    notQueriedProviderIds: [],
    truncated: true,
    issues: [
      {
        providerId: "p",
        code: "source_unavailable",
        retryable: false,
        message: "offline",
      },
    ],
  });
  const roundTrip = JSON.parse(JSON.stringify(parsed)) as unknown;
  assert.deepEqual(parseResourceDiagnostics(roundTrip), parsed);
});

test("invalid shared contract values fail with field paths", () => {
  const symbolKeyed = {
    providerId: "p",
    resourceType: "t",
    resourceId: "r",
    [Symbol("hidden")]: true,
  };
  const arrayWithSymbol: string[] = ["p"];
  Object.defineProperty(arrayWithSymbol, Symbol("hidden"), { value: true });

  const cases: readonly {
    id: string;
    path: string;
    run: () => unknown;
  }[] = [
    { id: "ref null", path: "resourceRef", run: () => parseResourceRef(null) },
    {
      id: "ref missing provider",
      path: "resourceRef.providerId",
      run: () => parseResourceRef({ resourceType: "t", resourceId: "r" }),
    },
    {
      id: "ref empty id",
      path: "resourceRef.resourceId",
      run: () =>
        parseResourceRef({ providerId: "p", resourceType: "t", resourceId: "" }),
    },
    {
      id: "ref unknown field",
      path: "resourceRef.extra",
      run: () => parseResourceRef({ ...sourceRef, extra: true }),
    },
    {
      id: "ref symbol key",
      path: "resourceRef",
      run: () => parseResourceRef(symbolKeyed),
    },
    {
      id: "ref not plain object",
      path: "resourceRef",
      run: () => parseResourceRef(new Date(0)),
    },
    {
      id: "scope unknown type",
      path: "scope.type",
      run: () => parseResourceScope({ type: "team", teamId: "t" }),
    },
    {
      id: "scope global extra",
      path: "scope.worldId",
      run: () => parseResourceScope({ type: "global", worldId: "w" }),
    },
    {
      id: "scope missing agent id",
      path: "scope.agentId",
      run: () => parseResourceScope({ type: "agent" }),
    },
    {
      id: "provenance invalid kind",
      path: "provenance.kind",
      run: () => parseProvenance({ kind: "guess", recordedAt: 1 }),
    },
    {
      id: "provenance negative time",
      path: "provenance.recordedAt",
      run: () => parseProvenance({ kind: "external_source", recordedAt: -1 }),
    },
    {
      id: "provenance fractional time",
      path: "provenance.recordedAt",
      run: () =>
        parseProvenance({ kind: "external_source", recordedAt: 1.5 }),
    },
    {
      id: "provenance bad source ref",
      path: "provenance.sourceRef.providerId",
      run: () =>
        parseProvenance({
          kind: "external_source",
          recordedAt: 1,
          sourceRef: { resourceType: "t", resourceId: "r" },
        }),
    },
    {
      id: "evidence bad relation",
      path: "evidenceRef.relation",
      run: () =>
        parseEvidenceRef({ id: "e", source: sourceRef, relation: "same" }),
    },
    {
      id: "evidence long excerpt",
      path: "evidenceRef.excerpt",
      run: () =>
        parseEvidenceRef({
          id: "e",
          source: sourceRef,
          relation: "supports",
          excerpt: "x".repeat(513),
        }),
    },
    {
      id: "freshness unknown with time",
      path: "freshness.verifiedAt",
      run: () => parseFreshness({ status: "unknown", verifiedAt: 1 }),
    },
    {
      id: "freshness historical without time",
      path: "freshness.recordedAt",
      run: () => parseFreshness({ status: "historical" }),
    },
    {
      id: "freshness invalid status",
      path: "freshness.status",
      run: () => parseFreshness({ status: "expired" }),
    },
    {
      id: "confidence numeric NaN",
      path: "confidence.value",
      run: () => parseConfidence({ kind: "numeric", value: Number.NaN }),
    },
    {
      id: "freshness negative validUntil",
      path: "freshness.validUntil",
      run: () => parseFreshness({ status: "recent", validUntil: -1 }),
    },
    {
      id: "freshness validUntil disallowed on historical",
      path: "freshness.validUntil",
      run: () =>
        parseFreshness({ status: "historical", recordedAt: 1, validUntil: 2 }),
    },
    {
      id: "confidence numeric high",
      path: "confidence.value",
      run: () => parseConfidence({ kind: "numeric", value: 1.1 }),
    },
    {
      id: "confidence qualitative invalid",
      path: "confidence.level",
      run: () => parseConfidence({ kind: "qualitative", level: "certain" }),
    },
    {
      id: "confidence unknown extra",
      path: "confidence.value",
      run: () => parseConfidence({ kind: "unknown", value: 1 }),
    },
    {
      id: "confidence invalid kind",
      path: "confidence.kind",
      run: () => parseConfidence({ kind: "certain" }),
    },
    {
      id: "issue retryable not boolean",
      path: "issue.retryable",
      run: () =>
        parseResourceIssue({
          providerId: "p",
          code: "c",
          retryable: "yes",
          message: "m",
        }),
    },
    {
      id: "diagnostics sparse ids",
      path: "diagnostics.failedProviderIds",
      run: () =>
        parseResourceDiagnostics({
          completeness: "partial",
          failedProviderIds: ["p", , "q"],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [],
        }),
    },
    {
      id: "diagnostics ids not array",
      path: "diagnostics.failedProviderIds",
      run: () =>
        parseResourceDiagnostics({
          completeness: "partial",
          failedProviderIds: "no",
          notQueriedProviderIds: [],
          truncated: false,
          issues: [],
        }),
    },
    {
      id: "diagnostics ids with symbol",
      path: "diagnostics.failedProviderIds",
      run: () =>
        parseResourceDiagnostics({
          completeness: "partial",
          failedProviderIds: arrayWithSymbol,
          notQueriedProviderIds: [],
          truncated: false,
          issues: [],
        }),
    },
    {
      id: "diagnostics truncated not boolean",
      path: "diagnostics.truncated",
      run: () =>
        parseResourceDiagnostics({
          completeness: "partial",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: "no",
          issues: [],
        }),
    },
    {
      id: "issue message too long",
      path: "issue.message",
      run: () =>
        parseResourceIssue({
          providerId: "p",
          code: "c",
          retryable: false,
          message: "x".repeat(1_001),
        }),
    },
    {
      id: "diagnostics invalid issue",
      path: "diagnostics.issues[0].code",
      run: () =>
        parseResourceDiagnostics({
          completeness: "partial",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [
            { providerId: "p", code: "", retryable: true, message: "m" },
          ],
        }),
    },
  ];

  for (const entry of cases) {
    expectInvalid(entry.run, entry.path, entry.id);
  }
});

test("isDomainProviderError and normalizeDomainProviderError recognize local and cross-bundle errors", () => {
  class CrossRealmDomainProviderError extends Error {
    readonly code: string;
    readonly retryable: boolean;
    readonly details?: unknown;
    constructor(
      code: string,
      message: string,
      retryable: boolean,
      details?: unknown,
    ) {
      super(message);
      this.name = "DomainProviderError";
      this.code = code;
      this.retryable = retryable;
      if (details !== undefined) {
        this.details = details;
      }
    }
  }

  const brand = Symbol.for("ludens.cognitive-resources.DomainProviderError");
  const localError = new DomainProviderError(
    "provider_unavailable",
    "local failure",
    { retryable: true, details: { reason: "closed" } },
  );
  const crossRealmError = new CrossRealmDomainProviderError(
    "provider_unavailable",
    "spatial memory is not initialized",
    false,
    { phase: "closed" },
  );
  const brandedObject = {
    [brand]: true,
    code: "permission_denied",
    retryable: false,
    message: "scope mismatch",
  };

  const cases: readonly {
    readonly id: string;
    readonly input: unknown;
    readonly expectedMatch: boolean;
    readonly expectedCode?: string;
    readonly expectedMessage?: string;
    readonly expectedRetryable?: boolean;
    readonly expectSameRef?: boolean;
  }[] = [
    {
      id: "same-realm DomainProviderError",
      input: localError,
      expectedMatch: true,
      expectedCode: "provider_unavailable",
      expectedMessage: "local failure",
      expectedRetryable: true,
      expectSameRef: true,
    },
    {
      id: "cross-bundle Error subclass",
      input: crossRealmError,
      expectedMatch: true,
      expectedCode: "provider_unavailable",
      expectedMessage: "spatial memory is not initialized",
      expectedRetryable: false,
    },
    {
      id: "branded cross-realm error object",
      input: brandedObject,
      expectedMatch: true,
      expectedCode: "permission_denied",
      expectedMessage: "scope mismatch",
      expectedRetryable: false,
    },
    {
      id: "unknown error code rejected",
      input: new CrossRealmDomainProviderError("bogus_code", "bad", false),
      expectedMatch: false,
    },
    {
      id: "array details rejected",
      input: new CrossRealmDomainProviderError(
        "invalid_input",
        "bad",
        false,
        ["not", "record"],
      ),
      expectedMatch: false,
    },
    {
      id: "non-boolean retryable rejected",
      input: Object.assign(new Error("bad"), {
        name: "DomainProviderError",
        code: "invalid_input",
        retryable: "yes",
      }),
      expectedMatch: false,
    },
    {
      id: "plain Error rejected",
      input: new Error("plain"),
      expectedMatch: false,
    },
    {
      id: "null rejected",
      input: null,
      expectedMatch: false,
    },
  ];

  for (const entry of cases) {
    assert.equal(isDomainProviderError(entry.input), entry.expectedMatch, entry.id);
    const normalized = normalizeDomainProviderError(entry.input);
    if (!entry.expectedMatch) {
      assert.equal(normalized, null, `${entry.id}: normalized`);
      continue;
    }
    assert.ok(normalized instanceof DomainProviderError, `${entry.id}: instanceof`);
    assert.equal(normalized.code, entry.expectedCode, `${entry.id}: code`);
    assert.equal(normalized.message, entry.expectedMessage, `${entry.id}: message`);
    assert.equal(normalized.retryable, entry.expectedRetryable, `${entry.id}: retryable`);
    if (entry.expectSameRef) {
      assert.equal(normalized, entry.input, `${entry.id}: same ref`);
    } else {
      assert.equal(normalized.cause, entry.input, `${entry.id}: preserves cause`);
    }
  }
});
