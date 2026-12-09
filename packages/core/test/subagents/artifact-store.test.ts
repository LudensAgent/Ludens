import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createFileResearchArtifactStore,
  createInMemoryResearchArtifactStore,
  type ResearchExecutionRecord,
} from "@ludensagent/core/subagents/artifact-store.ts";

function record(taskId = "task_1"): ResearchExecutionRecord {
  return {
    taskId,
    fingerprint: "fp_1",
    origin: {
      sessionId: "ses_main",
      turnId: "turn_1",
      runId: "run_1",
      toolCallId: "call_1",
    },
    binding: { portId: "compute_port", scopeId: "compute" },
    capability: "subagent_research",
    acceptedAt: 1_000,
    updatedAt: 2_000,
    revision: 2,
    status: "completed",
    workerEpoch: "epoch_1",
    specDigest: "digest_1",
    generation: 1,
    grantDelegationId: "delegation_1",
    grantAuthorizationVersion: "v1",
    profileProvider: "fake",
    profileModel: "model-a",
    profileMode: "fast",
    summary: "Research completed.",
    resultRef: "research:task_1",
    usage: {
      usageReportedCalls: 1,
      usageMissingCalls: 0,
      unsettledCalls: 0,
    },
    artifact: {
      taskId,
      revision: 2,
      savedAt: 2_000,
      status: "completed",
      contentHash: "hash_1",
      report: {
        summary: "A furnace needs eight cobblestone.",
        conclusions: [],
        limitations: [],
      },
      evidence: [],
      references: [],
      completeness: "complete",
      truncated: false,
      modelCalls: 1,
      toolCalls: 1,
      durationMs: 5,
      usage: {
        usageReportedCalls: 1,
        usageMissingCalls: 0,
        unsettledCalls: 0,
      },
    },
  };
}

test("the in-memory artifact store returns isolated copies", async () => {
  const store = createInMemoryResearchArtifactStore();
  const original = record();
  await store.put(original);
  const first = await store.get("task_1");
  assert.deepEqual(first, original);
  if (first === null) {
    throw new Error("expected a stored record");
  }
  first.summary = "mutated";
  assert.equal((await store.get("task_1"))?.summary, "Research completed.");
  assert.equal(await store.get("missing"), null);
});

test("the file artifact store round-trips records across rebuilds", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-artifact-"));
  t.after(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });
  const original = record("task/with space");
  await createFileResearchArtifactStore({ dataDir }).put(original);
  assert.equal(await createFileResearchArtifactStore({ dataDir }).get("missing"), null);

  const read = await createFileResearchArtifactStore({ dataDir }).get(
    "task/with space"
  );
  assert.deepEqual(read, original);
});

test("the file artifact store overwrites sequentially and reads the latest complete record", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-artifact-"));
  t.after(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });
  const store = createFileResearchArtifactStore({ dataDir });
  await store.put(record());
  const updated = record();
  updated.revision = 3;
  updated.summary = "Updated.";
  await store.put(updated);
  const read = await store.get("task_1");
  assert.equal(read?.revision, 3);
  assert.equal(read?.summary, "Updated.");
});

test("the file artifact store rejects invalid options and corrupt records", async (t) => {
  for (const options of [null, {}, { dataDir: "" }]) {
    assert.throws(
      () => createFileResearchArtifactStore(options as never),
      TypeError,
      String(options)
    );
  }

  const dataDir = await mkdtemp(join(tmpdir(), "ludens-artifact-"));
  t.after(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });
  const store = createFileResearchArtifactStore({ dataDir });
  await assert.rejects(
    store.get(""),
    (error: unknown) =>
      error instanceof TypeError && error.message.includes("taskId")
  );
  await assert.rejects(
    store.put(Object.assign(record(), { taskId: "" })),
    (error: unknown) =>
      error instanceof TypeError && error.message.includes("task id")
  );

  const cases: Array<{ name: string; file: string; body: string }> = [
    { name: "invalid json", file: "broken.json", body: "{" },
    {
      name: "unsupported version",
      file: "version.json",
      body: JSON.stringify({ formatVersion: 99, record: record("version") }),
    },
    {
      name: "task id mismatch",
      file: "mismatch.json",
      body: JSON.stringify({
        formatVersion: 1,
        record: record("another"),
      }),
    },
    {
      name: "invalid artifact",
      file: "bad_artifact.json",
      body: JSON.stringify({
        formatVersion: 1,
        record: {
          ...record("bad_artifact"),
          artifact: { ...record().artifact, status: "unknown" },
        },
      }),
    },
  ];
  for (const item of cases) {
    await writeFile(join(dataDir, item.file), item.body, "utf8");
    const taskId = item.file.slice(0, -5);
    await assert.rejects(
      store.get(taskId),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes("is unreadable"),
      item.name
    );
  }
});

test("the file artifact store reports an unreadable directory", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-artifact-"));
  t.after(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });
  await mkdir(join(dataDir, "task_1.json"), { recursive: true });
  const store = createFileResearchArtifactStore({ dataDir });
  await assert.rejects(
    store.get("task_1"),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes("is unreadable")
  );
  await assert.rejects(
    store.put(record()),
    (error: unknown) =>
      error instanceof Error && error.message.includes("is not writable")
  );

  const parentFile = join(dataDir, "parent_file");
  await writeFile(parentFile, "blocked", "utf8");
  const nested = createFileResearchArtifactStore({
    dataDir: join(parentFile, "child"),
  });
  await assert.rejects(
    nested.put(record()),
    (error: unknown) =>
      error instanceof Error && error.message.includes("is not writable")
  );
});

type Mutable = Record<string, unknown>;

function asMutable(value: unknown): Mutable {
  return value as Mutable;
}

test("the file artifact store validates optional and failure fields", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-artifact-"));
  t.after(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });
  const store = createFileResearchArtifactStore({ dataDir });

  const minimal: Mutable = { ...(record("minimal") as unknown as Mutable) };
  delete minimal.artifact;
  delete minimal.resultRef;
  delete minimal.usage;
  await store.put(minimal as never);
  assert.deepEqual(await store.get("minimal"), minimal);

  const fractional = record("fractional") as unknown as Mutable;
  fractional.acceptedAt = 1_000.25;
  fractional.updatedAt = 2_000.75;
  fractional.cancelRequestedAt = 2_500.5;
  asMutable(fractional.artifact).durationMs = 12.345;
  await store.put(fractional as never);
  assert.deepEqual(await store.get("fractional"), fractional);

  const failed: Mutable = { ...(record("failed") as unknown as Mutable) };
  failed.failure = { code: "worker_lost", message: "worker stopped" };
  failed.usage = {
    usageReportedCalls: 0,
    usageMissingCalls: 1,
    unsettledCalls: 0,
    reportedInputTokens: 10,
    reportedOutputTokens: 5,
  };
  asMutable(failed.artifact).failure = {
    code: "failed",
    message: "model failed",
  };
  asMutable(failed.artifact).omitted = {
    conclusions: 1,
    evidence: 2,
    references: 3,
    limitations: 4,
  };
  await store.put(failed as never);
  const readFailed = await store.get("failed");
  assert.deepEqual(readFailed, failed);
});

test("the file artifact store rejects invalid stored fields", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-artifact-"));
  t.after(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });
  const store = createFileResearchArtifactStore({ dataDir });
  const artifactOf = (value: Mutable): Mutable =>
    asMutable(value.artifact);
  const originOf = (value: Mutable): Mutable =>
    asMutable(value.origin);
  const bindingOf = (value: Mutable): Mutable =>
    asMutable(value.binding);
  const cases: Array<{ name: string; apply(record: Mutable): void }> = [
    { name: "artifact not object", apply: (r) => { r.artifact = "no"; } },
    { name: "artifact task id", apply: (r) => { artifactOf(r).taskId = "other"; } },
    { name: "artifact revision", apply: (r) => { artifactOf(r).revision = -1; } },
    { name: "artifact savedAt type", apply: (r) => { artifactOf(r).savedAt = "no"; } },
    { name: "artifact status type", apply: (r) => { artifactOf(r).status = 1; } },
    { name: "artifact status value", apply: (r) => { artifactOf(r).status = "unknown"; } },
    { name: "artifact hash", apply: (r) => { artifactOf(r).contentHash = ""; } },
    { name: "artifact evidence", apply: (r) => { artifactOf(r).evidence = {}; } },
    { name: "artifact references", apply: (r) => { artifactOf(r).references = {}; } },
    { name: "artifact completeness", apply: (r) => { artifactOf(r).completeness = "partial_"; } },
    { name: "artifact truncated", apply: (r) => { artifactOf(r).truncated = "no"; } },
    { name: "artifact model calls", apply: (r) => { artifactOf(r).modelCalls = -1; } },
    { name: "artifact tool calls", apply: (r) => { artifactOf(r).toolCalls = -1; } },
    { name: "artifact duration", apply: (r) => { artifactOf(r).durationMs = -1; } },
    { name: "artifact usage", apply: (r) => { artifactOf(r).usage = {}; } },
    { name: "artifact usage object", apply: (r) => { artifactOf(r).usage = "no"; } },
    { name: "artifact omitted object", apply: (r) => { artifactOf(r).omitted = "no"; } },
    { name: "artifact omitted conclusions", apply: (r) => { const a = artifactOf(r); a.omitted = { conclusions: 0, evidence: 0, references: 0, limitations: 0 }; asMutable(a.omitted).conclusions = -1; } },
    { name: "artifact omitted evidence", apply: (r) => { const a = artifactOf(r); a.omitted = { conclusions: 0, evidence: 0, references: 0, limitations: 0 }; asMutable(a.omitted).evidence = -1; } },
    { name: "artifact omitted references", apply: (r) => { const a = artifactOf(r); a.omitted = { conclusions: 0, evidence: 0, references: 0, limitations: 0 }; asMutable(a.omitted).references = -1; } },
    { name: "artifact omitted limitations", apply: (r) => { const a = artifactOf(r); a.omitted = { conclusions: 0, evidence: 0, references: 0, limitations: 0 }; asMutable(a.omitted).limitations = -1; } },
    { name: "artifact report object", apply: (r) => { artifactOf(r).report = "no"; } },
    { name: "artifact report summary", apply: (r) => { asMutable(artifactOf(r).report).summary = 1; } },
    { name: "artifact report conclusions", apply: (r) => { asMutable(artifactOf(r).report).conclusions = {}; } },
    { name: "artifact report limitations", apply: (r) => { asMutable(artifactOf(r).report).limitations = [1]; } },
    { name: "origin object", apply: (r) => { r.origin = "no"; } },
    { name: "origin session", apply: (r) => { originOf(r).sessionId = ""; } },
    { name: "origin turn", apply: (r) => { originOf(r).turnId = ""; } },
    { name: "origin run", apply: (r) => { originOf(r).runId = ""; } },
    { name: "origin tool call", apply: (r) => { originOf(r).toolCallId = ""; } },
    { name: "binding object", apply: (r) => { r.binding = "no"; } },
    { name: "binding port", apply: (r) => { bindingOf(r).portId = ""; } },
    { name: "binding scope", apply: (r) => { bindingOf(r).scopeId = ""; } },
    { name: "fingerprint", apply: (r) => { r.fingerprint = ""; } },
    { name: "capability", apply: (r) => { r.capability = ""; } },
    { name: "worker epoch", apply: (r) => { r.workerEpoch = ""; } },
    { name: "spec digest", apply: (r) => { r.specDigest = ""; } },
    { name: "delegation id", apply: (r) => { r.grantDelegationId = ""; } },
    { name: "authorization version", apply: (r) => { r.grantAuthorizationVersion = ""; } },
    { name: "profile provider", apply: (r) => { r.profileProvider = ""; } },
    { name: "profile model", apply: (r) => { r.profileModel = ""; } },
    { name: "profile mode", apply: (r) => { r.profileMode = ""; } },
    { name: "summary", apply: (r) => { r.summary = 1; } },
    { name: "status", apply: (r) => { r.status = "bogus"; } },
    { name: "acceptedAt", apply: (r) => { r.acceptedAt = -1; } },
    { name: "updatedAt", apply: (r) => { r.updatedAt = -1; } },
    { name: "revision", apply: (r) => { r.revision = -1; } },
    { name: "generation", apply: (r) => { r.generation = -1; } },
    { name: "budget reservation", apply: (r) => { r.budgetReservationId = ""; } },
    { name: "cancel timestamp", apply: (r) => { r.cancelRequestedAt = -1; } },
    { name: "result ref", apply: (r) => { r.resultRef = ""; } },
    { name: "diagnostics", apply: (r) => { r.diagnostics = [1]; } },
    { name: "failure object", apply: (r) => { r.failure = "no"; } },
    { name: "failure code", apply: (r) => { r.failure = { code: "x", message: "y" }; asMutable(r.failure).code = ""; } },
    { name: "failure message", apply: (r) => { r.failure = { code: "x", message: "y" }; asMutable(r.failure).message = 1; } },
    { name: "usage counts", apply: (r) => { r.usage = { usageReportedCalls: -1 }; } },
    { name: "usage object", apply: (r) => { r.usage = "no"; } },
    { name: "usage input tokens", apply: (r) => { r.usage = { usageReportedCalls: 1, usageMissingCalls: 0, unsettledCalls: 0, reportedInputTokens: -1 }; } },
    { name: "usage output tokens", apply: (r) => { r.usage = { usageReportedCalls: 1, usageMissingCalls: 0, unsettledCalls: 0, reportedOutputTokens: -1 }; } },
    { name: "artifact failure object", apply: (r) => { artifactOf(r).failure = "no"; } },
    { name: "artifact failure code", apply: (r) => { artifactOf(r).failure = { code: "", message: "x" }; } },
    { name: "artifact failure message", apply: (r) => { artifactOf(r).failure = { code: "x", message: 1 }; } },
    { name: "conclusion object", apply: (r) => { const a = artifactOf(r); a.report = { summary: "s", conclusions: [1], limitations: [] }; } },
    { name: "conclusion statement", apply: (r) => { const a = artifactOf(r); a.report = { summary: "s", conclusions: [{ statement: 1, kind: "supported", evidenceIds: [] }], limitations: [] }; } },
    { name: "conclusion kind", apply: (r) => { const a = artifactOf(r); a.report = { summary: "s", conclusions: [{ statement: "x", kind: "guess", evidenceIds: [] }], limitations: [] }; } },
    { name: "conclusion evidence", apply: (r) => { const a = artifactOf(r); a.report = { summary: "s", conclusions: [{ statement: "x", kind: "supported", evidenceIds: [1] }], limitations: [] }; } },
    { name: "record status type", apply: (r) => { r.status = 1; } },
  ];
  for (const [index, item] of cases.entries()) {
    const taskId = `corrupt_${index}`;
    const value = record(taskId) as unknown as Mutable;
    item.apply(value);
    await writeFile(
      join(dataDir, `${taskId}.json`),
      JSON.stringify({ formatVersion: 1, record: value }),
      "utf8"
    );
    await assert.rejects(
      store.get(taskId),
      (error: unknown) =>
        error instanceof Error && error.message.includes("is unreadable"),
      item.name
    );
  }

  const infinite = record("infinite") as unknown as Mutable;
  const raw = JSON.stringify({ formatVersion: 1, record: infinite }).replace(
    '"savedAt":2000',
    '"savedAt":1e999'
  );
  await writeFile(join(dataDir, "infinite.json"), raw, "utf8");
  await assert.rejects(store.get("infinite"), /is unreadable/);
});
