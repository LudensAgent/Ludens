import assert from "node:assert/strict";
import test from "node:test";

import { parseDistillationReceipt } from "@ludensagent/core/context-state/distillation-receipt.ts";
import {
  SESSION,
  createTestStore,
  expectWorkspaceError,
} from "./workspace-test-helpers.ts";

function draft() {
  return {
    workspaceId: "ws_1",
    expectedRevision: 1,
    summary: "Summary",
    findings: [
      {
        id: "f1",
        statement: "The site is flat",
        kind: "extracted" as const,
        evidenceRefs: [{ ref: "world:site" }],
      },
    ],
    constraints: [
      { text: "Stay inside", evidenceRefs: [{ ref: "rule:1" }] },
    ],
    uncertainties: [],
    coverage: {
      reviewedRefs: [{ ref: "world:site" }],
      omittedRefs: [],
      unresolved: [],
    },
  };
}

async function pendingCandidate() {
  const { store } = createTestStore();
  await store.create({ sessionId: SESSION });
  const submitted = await store.submitCandidate({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_1",
    draft: draft(),
  });
  assert.equal(submitted.status, "accepted_pending_commit");
  if (submitted.status !== "accepted_pending_commit") {
    assert.fail("candidate was not accepted");
  }
  return { store, submitted };
}

test("publishes only when the receipt names the exact candidate", async () => {
  const { store, submitted } = await pendingCandidate();
  const published = await store.publishCandidate(
    SESSION,
    "ws_1",
    "call_1",
    {
      status: "accepted_pending_commit",
      candidateId: submitted.candidateId,
      workspaceId: "ws_1",
      revision: submitted.expectedRevision,
    }
  );
  assert.equal(published.revision, 2);
  assert.equal(
    await store.getCandidate(SESSION, "ws_1", "call_1"),
    null
  );
});

test("rejects mismatched receipts without publishing or retiring", async () => {
  const { store, submitted } = await pendingCandidate();
  const cases = [
    {
      candidateId: "other",
      workspaceId: "ws_1",
      revision: 1,
    },
    {
      candidateId: submitted.candidateId,
      workspaceId: "ws_other",
      revision: 1,
    },
    {
      candidateId: submitted.candidateId,
      workspaceId: "ws_1",
      revision: 2,
    },
  ];
  for (const receipt of cases) {
    await expectWorkspaceError(
      store.publishCandidate(SESSION, "ws_1", "call_1", {
        status: "accepted_pending_commit",
        ...receipt,
      }),
      "invalid_request"
    );
  }
  assert.notEqual(
    await store.getCandidate(SESSION, "ws_1", "call_1"),
    null
  );
});

test("rejects a malformed receipt before publishing", async () => {
  const { store } = await pendingCandidate();
  await expectWorkspaceError(
    store.publishCandidate(SESSION, "ws_1", "call_1", {} as never),
    "invalid_request"
  );
  assert.notEqual(
    await store.getCandidate(SESSION, "ws_1", "call_1"),
    null
  );
});

test("a stale candidate is settled by the conflict path", async () => {
  const { store, submitted } = await pendingCandidate();
  await store.update({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 1,
    operationId: "call_update",
    summary: "newer",
  });
  await expectWorkspaceError(
    store.publishCandidate(SESSION, "ws_1", "call_1", {
      status: "accepted_pending_commit",
      candidateId: submitted.candidateId,
      workspaceId: "ws_1",
      revision: 1,
    }),
    "revision_conflict"
  );
  assert.equal(
    await store.getCandidate(SESSION, "ws_1", "call_1"),
    null
  );
});

test("parses only success receipts with bounded optional fields", () => {
  const accepted = parseDistillationReceipt({
    status: "accepted_pending_commit",
    candidateId: "dc_1",
    workspaceId: "ws_1",
    revision: 1,
  });
  assert.deepEqual(accepted, {
    status: "accepted_pending_commit",
    candidateId: "dc_1",
    workspaceId: "ws_1",
    revision: 1,
  });
  assert.deepEqual(
    parseDistillationReceipt({ status: "already_published" }),
    { status: "already_published" }
  );
  for (const value of [
    null,
    {},
    { status: "failed" },
    { status: "accepted_pending_commit", revision: 0 },
    { status: "accepted_pending_commit", candidateId: "" },
  ]) {
    assert.equal(parseDistillationReceipt(value), null);
  }
});
