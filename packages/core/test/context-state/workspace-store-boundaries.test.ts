import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createFencedWorkingContextStore,
  createFileWorkingContextPersistence,
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
  type StoredWorkingContextRecord,
  type WorkingContextPersistence,
} from "@ludensagent/core/context-state/workspace-store.ts";
import { isWorkingContextError } from "@ludensagent/core/context-state/workspace-errors.ts";
import type { WorkingContextStore } from "@ludensagent/core/context-state/workspace-types.ts";
import { createClock } from "../session/helpers.ts";
import {
  SESSION,
  createTestStore,
  expectCases,
  expectWorkspaceError,
  updateOf,
} from "./workspace-test-helpers.ts";

/** Returns raw values so a malformed record can be stored without the
 * typed adapter rejecting it before the core parser sees it. */
function rawPersistence(value: unknown): WorkingContextPersistence {
  let stored = value;
  let active: string | null = "ws_1";
  return {
    async load() {
      return stored;
    },
    async save(_sessionId, record) {
      stored = record;
    },
    async listWorkspaceIds() {
      return ["ws_1"];
    },
    async loadActive() {
      return active;
    },
    async saveActive(_sessionId, workspaceId) {
      active = workspaceId;
    },
  };
}

async function expectCorrupt(
  mutate: (record: StoredWorkingContextRecord) => unknown
): Promise<void> {
  const base = createTestStore();
  await base.store.create({ sessionId: SESSION });
  const record = (await base.persistence.load(
    SESSION,
    "ws_1"
  )) as StoredWorkingContextRecord;
  const { store } = createTestStore({
    persistence: rawPersistence(mutate(record)),
  });
  await expectWorkspaceError(
    store.get(SESSION, "ws_1"),
    "workspace_corrupt"
  );
}

test("rejects every malformed stored-record shape", async () => {
  const findings = (overrides: Record<string, unknown>) => ({
    id: "f",
    statement: "x",
    kind: "extracted",
    evidenceRefs: [],
    createdAt: 1,
    ...overrides,
  });
  const variants: Array<(record: StoredWorkingContextRecord) => unknown> = [
    (record) => ({ ...record, formatVersion: 2 }),
    (record) => ({ ...record, workspace: null }),
    (record) => ({
      ...record,
      workspace: {
        ...(record.workspace as unknown as Record<string, unknown>),
        findings: [
          {
            id: "f",
            statement: "x",
            kind: "extracted",
            evidenceRefs: [],
            evidence: [{ ref: "other" }],
            createdAt: 1,
          },
        ],
      },
    }),
    (record) => ({
      ...record,
      workspace: {
        ...(record.workspace as unknown as Record<string, unknown>),
        constraints: [
          {
            id: "c",
            text: "x",
            evidenceRefs: [],
            evidence: [{ ref: "other" }],
          },
        ],
      },
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, workspaceId: "ws_other" },
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, sessionId: "ses_other" },
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, revision: 0 },
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, taskRef: 1 },
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, lifecycle: "bad" },
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, summary: 1 },
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, createdAt: -1 },
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, updatedAt: -1 },
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, worldBindingKey: 1 },
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, findings: {} },
    }),
    (record) => ({
      ...record,
      workspace: {
        ...record.workspace,
        findings: [findings({ id: "" })],
      },
    }),
    (record) => ({
      ...record,
      workspace: {
        ...record.workspace,
        findings: [findings({ kind: "guess" })],
      },
    }),
    (record) => ({
      ...record,
      workspace: {
        ...record.workspace,
        findings: [findings({ evidenceRefs: "x" })],
      },
    }),
    (record) => ({
      ...record,
      workspace: {
        ...record.workspace,
        findings: [findings({ assumptions: "x" })],
      },
    }),
    (record) => ({
      ...record,
      workspace: {
        ...record.workspace,
        findings: [findings({ applicability: 1 })],
      },
    }),
    (record) => ({
      ...record,
      workspace: {
        ...record.workspace,
        findings: [findings({ createdAt: -1 })],
      },
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, constraints: {} },
    }),
    (record) => ({
      ...record,
      workspace: {
        ...record.workspace,
        constraints: [{ id: "", text: "x", evidenceRefs: [] }],
      },
    }),
    (record) => ({
      ...record,
      workspace: {
        ...record.workspace,
        constraints: [{ id: "c", text: "x", evidenceRefs: "x" }],
      },
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, uncertainties: "x" },
    }),
    (record) => ({
      ...record,
      workspace: { ...record.workspace, uncertainties: [""] },
    }),
    (record) => ({ ...record, operations: {} }),
    (record) => ({ ...record, operations: [{ id: "", revision: 1 }] }),
    (record) => ({ ...record, operations: [{ id: "x", revision: 0 }] }),
  ];
  for (const [index, mutate] of variants.entries()) {
    try {
      await expectCorrupt(mutate);
    } catch (error) {
      throw new Error(`variant ${index} failed: ${String(error)}`);
    }
  }
});

test("rejects malformed direct inputs at the store boundary", async () => {
  const { store } = createTestStore({
    limits: { maxTaskRefChars: 5, maxOperations: 1 },
  });
  await store.create({ sessionId: SESSION });
  await expectCases([
    {
      label: "create non-record",
      run: () => store.create(null as never),
      code: "invalid_request",
    },
    {
      label: "create bad session",
      run: () => store.create({ sessionId: "bad id!" }),
      code: "invalid_request",
    },
    {
      label: "create empty taskRef",
      run: () => store.create({ sessionId: SESSION, taskRef: "" }),
      code: "invalid_request",
    },
    {
      label: "create long taskRef",
      run: () => store.create({ sessionId: SESSION, taskRef: "123456" }),
      code: "invalid_request",
    },
    {
      label: "create non-string summary",
      run: () => store.create({ sessionId: SESSION, summary: 1 as never }),
      code: "invalid_request",
    },
    {
      label: "create non-boolean select",
      run: () => store.create({ sessionId: SESSION, select: 1 as never }),
      code: "invalid_request",
    },
    {
      label: "get bad session",
      run: () => store.get("bad id!", "ws_1"),
      code: "invalid_request",
    },
    {
      label: "get bad workspace",
      run: () => store.get(SESSION, "bad id!"),
      code: "invalid_request",
    },
    {
      label: "list non-record options",
      run: () => store.list(SESSION, 1 as never),
      code: "invalid_request",
    },
    {
      label: "list zero limit",
      run: () => store.list(SESSION, { limit: 0 }),
      code: "invalid_request",
    },
    {
      label: "update non-record",
      run: () => store.update(null as never),
      code: "invalid_request",
    },
    {
      label: "update empty operation",
      run: () => store.update(updateOf(1, "")),
      code: "invalid_request",
    },
    {
      label: "update long operation",
      run: () => store.update(updateOf(1, "x".repeat(201))),
      code: "invalid_request",
    },
    {
      label: "update zero revision",
      run: () =>
        store.update({ ...updateOf(1, "call"), expectedRevision: 0 }),
      code: "invalid_request",
    },
    {
      label: "update invalid lifecycle",
      run: () =>
        store.update(
          updateOf(1, "call", { lifecycle: "archived" as never })
        ),
      code: "invalid_request",
    },
    {
      label: "update missing workspace",
      run: () =>
        store.update({ ...updateOf(1, "call"), workspaceId: "ws_missing" }),
      code: "workspace_not_found",
    },
    {
      label: "update non-string summary",
      run: () =>
        store.update(updateOf(1, "call", { summary: 1 as never })),
      code: "invalid_request",
    },
    {
      label: "update findings non-array",
      run: () =>
        store.update(updateOf(1, "call", { addFindings: {} as never })),
      code: "invalid_request",
    },
    {
      label: "update finding invalid",
      run: () =>
        store.update(updateOf(1, "call", { addFindings: [{} as never] })),
      code: "invalid_request",
    },
    {
      label: "update finding refs",
      run: () =>
        store.update(
          updateOf(1, "call", {
            addFindings: [
              {
                statement: "x",
                kind: "extracted",
                evidenceRefs: "x" as never,
              },
            ],
          })
        ),
      code: "invalid_request",
    },
    {
      label: "update constraints non-array",
      run: () =>
        store.update(updateOf(1, "call", { addConstraints: {} as never })),
      code: "invalid_request",
    },
    {
      label: "update constraint invalid",
      run: () =>
        store.update(
          updateOf(1, "call", { addConstraints: [{} as never] })
        ),
      code: "invalid_request",
    },
    {
      label: "update constraint refs",
      run: () =>
        store.update(
          updateOf(1, "call", {
            addConstraints: [
              { text: "x", evidenceRefs: "x" as never },
            ],
          })
        ),
      code: "invalid_request",
    },
    {
      label: "update empty uncertainty",
      run: () =>
        store.update(updateOf(1, "call", { addUncertainties: [""] })),
      code: "invalid_request",
    },
    {
      label: "setLifecycle non-record",
      run: () => store.setLifecycle(null as never),
      code: "invalid_request",
    },
    {
      label: "setLifecycle zero revision",
      run: () =>
        store.setLifecycle({
          sessionId: SESSION,
          workspaceId: "ws_1",
          expectedRevision: 0,
          operationId: "call",
          lifecycle: "closed",
        }),
      code: "invalid_request",
    },
    {
      label: "setLifecycle invalid lifecycle",
      run: () =>
        store.setLifecycle({
          sessionId: SESSION,
          workspaceId: "ws_1",
          expectedRevision: 1,
          operationId: "call",
          lifecycle: "open" as never,
        }),
      code: "invalid_request",
    },
    {
      label: "setLifecycle missing workspace",
      run: () =>
        store.setLifecycle({
          sessionId: SESSION,
          workspaceId: "ws_missing",
          expectedRevision: 1,
          operationId: "call",
          lifecycle: "closed",
        }),
      code: "workspace_not_found",
    },
    {
      label: "setLifecycle conflict",
      run: () =>
        store.setLifecycle({
          sessionId: SESSION,
          workspaceId: "ws_1",
          expectedRevision: 99,
          operationId: "call",
          lifecycle: "closed",
        }),
      code: "revision_conflict",
    },
  ]);
});

test("trims operation logs and supports reopening a suspended workspace", async () => {
  const { store, persistence } = createTestStore({
    limits: { maxOperations: 1 },
  });
  await store.create({ sessionId: SESSION });
  await store.update(updateOf(1, "call_1", { summary: "one" }));
  await store.update(updateOf(2, "call_2", { summary: "two" }));
  const updated = (await persistence.load(
    SESSION,
    "ws_1"
  )) as StoredWorkingContextRecord;
  assert.deepEqual(updated.operations, [{ id: "call_2", revision: 3 }]);
  await store.setLifecycle({
    sessionId: SESSION,
    workspaceId: "ws_1",
    expectedRevision: 3,
    operationId: "call_3",
    lifecycle: "suspended",
  });
  const suspended = (await persistence.load(
    SESSION,
    "ws_1"
  )) as StoredWorkingContextRecord;
  assert.deepEqual(suspended.operations, [{ id: "call_3", revision: 4 }]);
  const reopened = await store.update(
    updateOf(4, "call_4", { lifecycle: "open" })
  );
  assert.equal(reopened.lifecycle, "open");
  assert.equal(reopened.revision, 5);
});

test("covers selection, list limits, and total size bounds", async () => {
  const { store, persistence } = createTestStore({
    limits: { maxTotalChars: 500 },
  });
  await expectWorkspaceError(
    store.create({ sessionId: SESSION, summary: "s".repeat(300) }),
    "budget_exceeded"
  );
  const unselected = await store.create({
    sessionId: SESSION,
    select: false,
  });
  assert.equal(await store.getActive(SESSION), null);
  const second = await store.create({ sessionId: SESSION });
  assert.equal((await store.list(SESSION, { limit: 1 })).length, 1);
  const firstRecord = (await persistence.load(
    SESSION,
    unselected.workspaceId
  )) as StoredWorkingContextRecord;
  const secondRecord = (await persistence.load(
    SESSION,
    second.workspaceId
  )) as StoredWorkingContextRecord;
  await persistence.save(SESSION, {
    ...firstRecord,
    workspace: { ...firstRecord.workspace, updatedAt: 50 },
  });
  await persistence.save(SESSION, {
    ...secondRecord,
    workspace: { ...secondRecord.workspace, updatedAt: 50 },
  });
  const tied = await store.list(SESSION);
  assert.deepEqual(
    tied.map((item) => item.workspaceId),
    [unselected.workspaceId, second.workspaceId].sort()
  );
  await persistence.saveActive(SESSION, "ws_missing");
  assert.equal(await store.getActive(SESSION), null);
});

test("fails closed on create id exhaustion and invalid generated ids", async () => {
  const persistence = createInMemoryWorkingContextPersistence();
  const colliding = createWorkingContextStore({
    persistence,
    clock: createClock(),
    generateId: () => "ws_1",
  });
  await colliding.create({ sessionId: SESSION });
  await expectWorkspaceError(
    colliding.create({ sessionId: SESSION }),
    "storage_unavailable"
  );
  const invalid = createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    clock: createClock(),
    generateId: () => "bad id",
  });
  await expectWorkspaceError(
    invalid.create({ sessionId: SESSION }),
    "invalid_request"
  );
});

test("covers file-backend failure paths and active-record validation", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-workspace-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const persistence = createFileWorkingContextPersistence({ dataDir });
  const { store } = createTestStore({ persistence });
  await store.create({ sessionId: SESSION });

  await writeFile(
    join(dataDir, SESSION, "active.json"),
    JSON.stringify({ formatVersion: 2 }),
    "utf8"
  );
  await expectWorkspaceError(
    persistence.loadActive(SESSION),
    "workspace_corrupt"
  );

  const directoryAsFile = join(dataDir, SESSION, "ws_1.json");
  await rm(directoryAsFile);
  await mkdir(directoryAsFile);
  await expectWorkspaceError(
    persistence.load(SESSION, "ws_1"),
    "storage_unavailable"
  );

  const directoryAsActive = join(dataDir, SESSION, "active.json");
  await rm(directoryAsActive);
  await mkdir(directoryAsActive);
  await expectWorkspaceError(
    persistence.saveActive(SESSION, null),
    "storage_unavailable"
  );

  const fileAsDataDir = join(dataDir, "file-as-dir");
  await writeFile(fileAsDataDir, "not a directory", "utf8");
  const broken = createFileWorkingContextPersistence({
    dataDir: fileAsDataDir,
  });
  const invalidPath = createFileWorkingContextPersistence({
    dataDir: `${dataDir}\u0000`,
  });
  await expectWorkspaceError(
    invalidPath.listWorkspaceIds(SESSION),
    "storage_unavailable"
  );

  await expectWorkspaceError(
    broken.save(SESSION, {
      formatVersion: 1,
      workspace: {
        workspaceId: "ws_1",
        sessionId: SESSION,
        revision: 1,
        lifecycle: "open",
        summary: "",
        findings: [],
        constraints: [],
        uncertainties: [],
        conflicts: [],
        pendingQueries: [],
        decisionRefs: [],
        evidenceRefs: [],
        artifactRefs: [],
        createdAt: 1,
        updatedAt: 1,
      },
      operations: [],
    }),
    "storage_unavailable"
  );
});

test("uses defaults and rejects invalid construction dependencies", async (t) => {
  const defaults = createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
  });
  const created = await defaults.create({ sessionId: SESSION });
  assert.match(created.workspaceId, /^ws_/);
  assert.ok(created.createdAt > 0);
  const persistence = createInMemoryWorkingContextPersistence();
  for (const deps of [
    { persistence, clock: 1 as never },
    { persistence, generateId: 1 as never },
    { persistence, worldBindingKey: "" },
  ]) {
    assert.throws(
      () => createWorkingContextStore(deps),
      (error: unknown) => {
        assert.equal(isWorkingContextError(error), true);
        return true;
      }
    );
  }
  assert.throws(
    () =>
      createFencedWorkingContextStore(
        null as never,
        SESSION,
        async (task) => task()
      ),
    (error: unknown) => {
      assert.equal(isWorkingContextError(error), true);
      return true;
    }
  );
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-workspace-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const file = createFileWorkingContextPersistence({ dataDir });
  await expectWorkspaceError(
    file.load(SESSION, "../escape"),
    "invalid_request"
  );
});

test("rejects fenced-store misuse and invalid construction", async () => {
  const { store } = createTestStore();
  const fenced: WorkingContextStore = createFencedWorkingContextStore(
    store,
    SESSION,
    async (task) => task()
  );
  await expectCases([
    {
      label: "fenced create null",
      run: () => fenced.create(null as never),
      code: "invalid_request",
    },
    {
      label: "fenced get other session",
      run: () => fenced.get("ses_2", "ws_1"),
      code: "invalid_request",
    },
    {
      label: "fenced list other session",
      run: () => fenced.list("ses_2"),
      code: "invalid_request",
    },
    {
      label: "fenced getActive other session",
      run: () => fenced.getActive("ses_2"),
      code: "invalid_request",
    },
    {
      label: "fenced update other session",
      run: () =>
        fenced.update({ ...updateOf(1, "call"), sessionId: "ses_2" }),
      code: "invalid_request",
    },
    {
      label: "fenced setLifecycle other session",
      run: () =>
        fenced.setLifecycle({
          sessionId: "ses_2",
          workspaceId: "ws_1",
          expectedRevision: 1,
          operationId: "call",
          lifecycle: "closed",
        }),
      code: "invalid_request",
    },
  ]);
  assert.throws(
    () =>
      createFencedWorkingContextStore(
        store,
        "bad id!",
        async (task) => task()
      ),
    (error: unknown) => {
      assert.equal(isWorkingContextError(error), true);
      return true;
    }
  );
  assert.throws(
    () =>
      createFencedWorkingContextStore(store, SESSION, 1 as never),
    (error: unknown) => {
      assert.equal(isWorkingContextError(error), true);
      return true;
    }
  );
});
