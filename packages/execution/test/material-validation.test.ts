import assert from "node:assert/strict";
import test from "node:test";

import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  deriveMaterialRef,
} from "@ludensagent/execution";
import type { ExecutionMaterial } from "@ludensagent/execution";
import {
  createFakeAdapter,
  environment,
  fixedDescription,
} from "./helpers.ts";

const SESSION = "session-1";
const ORIGIN = {
  sessionId: SESSION,
  turnId: "turn-1",
  runId: "run-1",
  toolCallId: "call-1",
} as const;

function baseMaterial(): ExecutionMaterial {
  const adapter = createFakeAdapter();
  return createExecutionMaterial({
    materialRef: deriveMaterialRef({
      sessionId: SESSION,
      idempotencyKey: "origin:material-validation",
    }),
    sessionId: SESSION,
    origin: ORIGIN,
    description: fixedDescription(),
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
}

function record(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

type Mutator = (material: Record<string, unknown>) => void;

const CASES: ReadonlyArray<{
  readonly label: string;
  readonly code: string;
  readonly mutate: Mutator;
}> = [
  { label: "format", code: "persistence_failure", mutate: (m) => {
    m.format = "other";
  } },
  { label: "schema version", code: "unsupported_schema", mutate: (m) => {
    m.schemaVersion = 2;
  } },
  { label: "material ref", code: "persistence_failure", mutate: (m) => {
    m.materialRef = "";
  } },
  { label: "session id", code: "persistence_failure", mutate: (m) => {
    m.sessionId = "";
  } },
  { label: "description fingerprint", code: "persistence_failure", mutate: (m) => {
    m.descriptionFingerprint = "";
  } },
  { label: "version", code: "persistence_failure", mutate: (m) => {
    m.version = -1;
  } },
  { label: "execution id", code: "persistence_failure", mutate: (m) => {
    m.executionId = 5;
  } },
  { label: "origin", code: "persistence_failure", mutate: (m) => {
    m.origin = 5;
  } },
  { label: "description", code: "persistence_failure", mutate: (m) => {
    m.description = null;
  } },
  { label: "description format", code: "persistence_failure", mutate: (m) => {
    record(m.description).format = "other";
  } },
  { label: "description schema", code: "unsupported_schema", mutate: (m) => {
    record(m.description).schemaVersion = 2;
  } },
  { label: "description fingerprint field", code: "persistence_failure", mutate: (m) => {
    record(m.description).fingerprint = "";
  } },
  { label: "description root", code: "persistence_failure", mutate: (m) => {
    record(m.description).root = null;
  } },
  { label: "description nodes", code: "persistence_failure", mutate: (m) => {
    record(m.description).nodes = [];
  } },
  { label: "description order", code: "persistence_failure", mutate: (m) => {
    record(m.description).order = "bad";
  } },
  { label: "description environment", code: "persistence_failure", mutate: (m) => {
    record(m.description).environment = null;
  } },
  { label: "description authorization", code: "persistence_failure", mutate: (m) => {
    record(m.description).authorization = null;
  } },
  { label: "description budget", code: "persistence_failure", mutate: (m) => {
    record(m.description).budget = null;
  } },
  { label: "description validator", code: "persistence_failure", mutate: (m) => {
    record(m.description).validator = null;
  } },
  { label: "binding", code: "persistence_failure", mutate: (m) => {
    m.binding = null;
  } },
  { label: "binding port", code: "persistence_failure", mutate: (m) => {
    record(m.binding).portId = "";
  } },
  { label: "environment", code: "persistence_failure", mutate: (m) => {
    m.environment = null;
  } },
  { label: "environment game version", code: "persistence_failure", mutate: (m) => {
    record(m.environment).gameVersion = null;
  } },
  { label: "program", code: "persistence_failure", mutate: (m) => {
    m.program = null;
  } },
  { label: "program phase", code: "persistence_failure", mutate: (m) => {
    record(m.program).phase = "other";
  } },
  { label: "program counter", code: "persistence_failure", mutate: (m) => {
    record(m.program).programCounter = "bad";
  } },
  { label: "program calls", code: "persistence_failure", mutate: (m) => {
    record(m.program).calls = null;
  } },
  { label: "program cancellation", code: "persistence_failure", mutate: (m) => {
    record(m.program).cancellationRequested = "no";
  } },
  { label: "pending operation object", code: "persistence_failure", mutate: (m) => {
    record(m.program).pendingOperation = 5;
  } },
  { label: "pending operation path", code: "persistence_failure", mutate: (m) => {
    record(m.program).pendingOperation = {
      path: "",
      operationId: "op",
      implementation: {},
      status: "dispatching",
    };
  } },
  { label: "pending operation status", code: "persistence_failure", mutate: (m) => {
    record(m.program).pendingOperation = {
      path: "root",
      operationId: "op",
      implementation: {},
      status: "other",
    };
  } },
  { label: "pending operation implementation", code: "persistence_failure", mutate: (m) => {
    record(m.program).pendingOperation = {
      path: "root",
      operationId: "op",
      implementation: null,
      status: "dispatching",
    };
  } },
  { label: "pending operation call id", code: "persistence_failure", mutate: (m) => {
    record(m.program).pendingOperation = {
      path: "root",
      callId: "",
      operationId: "op",
      implementation: {},
      status: "dispatching",
    };
  } },
  { label: "pending operation ref", code: "persistence_failure", mutate: (m) => {
    record(m.program).pendingOperation = {
      path: "root",
      operationId: "op",
      implementation: {},
      ref: { namespace: "", skillId: "s", version: "1", contentHash: "h" },
      status: "dispatching",
    };
  } },
  { label: "program trace", code: "persistence_failure", mutate: (m) => {
    record(m.program).trace = [{ path: "", node: "call" }];
  } },
  { label: "oversized program trace", code: "persistence_failure", mutate: (m) => {
    record(m.program).trace = Array.from({ length: 513 }, (_, index) => ({
      path: `p${index}`,
      node: "call",
    }));
  } },
  { label: "completed loop iterations", code: "persistence_failure", mutate: (m) => {
    record(m.program).completedLoopIterations = "bad";
  } },
  { label: "budget", code: "persistence_failure", mutate: (m) => {
    m.budget = null;
  } },
  { label: "budget call count", code: "persistence_failure", mutate: (m) => {
    record(m.budget).calls = -1;
  } },
  { label: "budget effects", code: "persistence_failure", mutate: (m) => {
    record(m.budget).effects = null;
  } },
  { label: "budget effect entry", code: "persistence_failure", mutate: (m) => {
    record(m.budget).effects = {
      wood: { reserved: -1, consumed: 0 },
    };
  } },
  { label: "report", code: "persistence_failure", mutate: (m) => {
    m.report = null;
  } },
  { label: "report material ref", code: "persistence_failure", mutate: (m) => {
    record(m.report).materialRef = "";
  } },
  { label: "report root", code: "persistence_failure", mutate: (m) => {
    record(m.report).root = null;
  } },
  { label: "report description fingerprint", code: "persistence_failure", mutate: (m) => {
    record(m.report).descriptionFingerprint = "";
  } },
  { label: "report interpreter version", code: "persistence_failure", mutate: (m) => {
    record(m.report).interpreterVersion = "";
  } },
  { label: "report started at", code: "persistence_failure", mutate: (m) => {
    record(m.report).startedAt = "bad";
  } },
  { label: "report status", code: "persistence_failure", mutate: (m) => {
    record(m.report).status = "other";
  } },
  { label: "report calls", code: "persistence_failure", mutate: (m) => {
    record(m.report).calls = null;
  } },
  { label: "report observed effects", code: "persistence_failure", mutate: (m) => {
    record(m.report).observedEffects = [
      { effectKey: "wood", amount: -1 },
    ];
  } },
  { label: "report expected effects", code: "persistence_failure", mutate: (m) => {
    record(m.report).expectedEffects = "bad";
  } },
  { label: "report validations", code: "persistence_failure", mutate: (m) => {
    record(m.report).domainValidations = null;
  } },
  { label: "report budget request", code: "persistence_failure", mutate: (m) => {
    record(m.report).budgetRequested = null;
  } },
  { label: "report budget grant", code: "persistence_failure", mutate: (m) => {
    record(m.report).budgetGranted = null;
  } },
  { label: "report budget consumed", code: "persistence_failure", mutate: (m) => {
    record(m.report).budgetConsumed = null;
  } },
  { label: "report validator", code: "persistence_failure", mutate: (m) => {
    record(m.report).validator = null;
  } },
  { label: "report validator id", code: "persistence_failure", mutate: (m) => {
    record(record(m.report).validator).validatorId = "";
  } },
  { label: "report effect enforcement", code: "persistence_failure", mutate: (m) => {
    record(m.report).effectEnforcement = "other";
  } },
  { label: "report completeness", code: "persistence_failure", mutate: (m) => {
    record(m.report).completeness = "other";
  } },
  { label: "report evidence refs", code: "persistence_failure", mutate: (m) => {
    record(m.report).evidenceRefs = [1];
  } },
  { label: "report untried paths", code: "persistence_failure", mutate: (m) => {
    record(m.report).untriedPaths = "bad";
  } },
  { label: "report environment", code: "persistence_failure", mutate: (m) => {
    record(m.report).environment = null;
  } },
  { label: "report binding", code: "persistence_failure", mutate: (m) => {
    record(m.report).binding = null;
  } },
];

test("durable material rejects malformed nested state at the storage boundary", async () => {
  const valid = baseMaterial();
  for (const entry of CASES) {
    const candidate = structuredClone(valid) as unknown as Record<
      string,
      unknown
    >;
    entry.mutate(candidate);
    const store = createInMemoryExecutionMaterialStore();
    await assert.rejects(
      store.create(candidate as unknown as ExecutionMaterial),
      (error: unknown) =>
        typeof error === "object" &&
        error !== null &&
        (error as { code?: string }).code === entry.code,
      entry.label,
    );
  }
});
