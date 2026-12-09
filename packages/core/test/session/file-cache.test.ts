import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { createFileSessionStorage } from "@ludensagent/core/session/file-storage.ts";
import { createSessionIo, nodeFileOps } from "@ludensagent/core/session/session-io.ts";
import type { FileOps } from "@ludensagent/core/session/session-io.ts";
import type { SessionStores } from "@ludensagent/core/session/storage.ts";
import type { ExecutionRef, MindRun, MindTurn } from "@ludensagent/core/session/types.ts";
import { assistantToolCall, expectSessionError, userMessage } from "./helpers.ts";

const sessionId = "ses_1";
const turn: MindTurn = {
  id: "turn_1", sessionId, trigger: { type: "user_input", content: "go" },
  status: "queued", createdAt: 1,
};
const run: MindRun = {
  id: "run_1", sessionId, turnId: turn.id, reasoningMode: "fast",
  status: "queued", createdAt: 1, modelCallCount: 0, toolCallCount: 0,
};
const execution: ExecutionRef = {
  externalExecutionId: "exec_1", sessionId, turnId: turn.id, runId: run.id,
  toolCallId: "call_1", capability: "test", status: "running", startedAt: 1, updatedAt: 1,
};

async function createFixture(t: TestContext, overrides: Partial<FileOps> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-cache-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const fullReads: string[] = [];
  const storage = createFileSessionStorage({
    dataDir,
    fileOps: {
      ...nodeFileOps,
      readFile(path, encoding) {
        fullReads.push(path);
        return nodeFileOps.readFile(path, encoding);
      },
      ...overrides,
    },
  });
  await storage.init();
  t.after(() => storage.close());
  const io = createSessionIo({ dataDir });
  await io.fileOps.mkdir(io.sessionDir(sessionId));
  return { storage, io, fullReads };
}

test("session JSONL writes keep reads and subsequent writes warm across callbacks", async (t) => {
  const { storage, fullReads } = await createFixture(t);
  await storage.transaction(sessionId, async ({ sessions, transcript }) => {
    await sessions.insertTurn(turn);
    await sessions.insertRun(run);
    await sessions.upsertExecution(execution);
    await transcript.append(sessionId, [userMessage("msg_1")], 1);
  });
  const reads: [string, (stores: SessionStores) => Promise<unknown>, unknown][] = [
    ["listTurns", ({ sessions }) => sessions.listTurns(sessionId), [turn]],
    ["listRuns", ({ sessions }) => sessions.listRuns(sessionId), [run]],
    ["findActiveRun", ({ sessions }) => sessions.findActiveRun(sessionId), run],
    ["listExecutions", ({ sessions }) => sessions.listExecutions(sessionId), [execution]],
    ["lastSequence", ({ transcript }) => transcript.lastSequence(sessionId), 1],
    ["read transcript", ({ transcript }) => transcript.read(sessionId), [
      { sequence: 1, appendedAt: 1, message: userMessage("msg_1") },
    ]],
  ];
  for (const [label, read, expected] of reads) {
    assert.deepEqual(await storage.read(read), expected, label);
    assert.deepEqual(await storage.read(read), expected, label);
  }
  const appended = await storage.transaction(sessionId, ({ transcript }) =>
    transcript.append(sessionId, [userMessage("msg_2")], 2)
  );
  assert.deepEqual(appended, { firstSequence: 2, lastSequence: 2, version: 2 });
  await storage.transaction(sessionId, async ({ sessions }) => {
    await sessions.insertTurn({ ...turn, id: "turn_2", createdAt: 2 });
    await sessions.updateTurn({ ...turn, status: "running", createdAt: 3 });
    await sessions.updateRun({ ...run, status: "completed" });
    await sessions.upsertExecution({ ...execution, status: "completed" });
    await expectSessionError(sessions.insertTurn(turn), "invalid_input");
    await expectSessionError(sessions.updateTurn({ ...turn, id: "missing" }), "invalid_input");
    await expectSessionError(sessions.insertRun(run), "invalid_input");
    await expectSessionError(sessions.updateRun({ ...run, id: "missing" }), "invalid_input");
    assert.deepEqual((await sessions.listTurns(sessionId)).map(({ id }) => id), ["turn_2", "turn_1"]);
    assert.equal((await sessions.getTurn(turn.id))?.status, "running");
    assert.equal((await sessions.getRun(run.id))?.status, "completed");
    assert.equal(await sessions.findActiveRun(sessionId), null);
    assert.deepEqual(await sessions.listOpenExecutions(sessionId), []);
    assert.equal((await sessions.getExecution(execution.externalExecutionId))?.status, "completed");
  });
  assert.deepEqual(fullReads, []);
});

test("latest reads only newer invalid checkpoints and candidates tied at the winning version", async (t) => {
  const { storage, io, fullReads } = await createFixture(t);
  await storage.transaction(sessionId, async ({ checkpoints }) => {
    for (const [version, id, createdAt] of [
      [1, "old", 100], [2, "a", 5], [2, "b", 5], [2, "z", 4],
    ] as const) {
      await checkpoints.insert({
        id, sessionId, reason: "manual", createdAt,
        snapshot: {
          sessionId, version, checkpointId: id, transcriptAnchor: 0,
          items: [], documentRefs: [], createdAt, updatedAt: createdAt,
        },
        removedMessageIds: [], preservedReferences: [], tokensBefore: 0, tokensAfter: 0,
      });
    }
  });
  const corrupt = io.checkpointFile(sessionId, 3, "broken");
  await writeFile(corrupt, "{");
  assert.equal((await storage.read(({ checkpoints }) => checkpoints.latest(sessionId)))?.id, "b");
  assert.deepEqual(fullReads, [corrupt, ...["z", "b", "a"].map((id) => io.checkpointFile(sessionId, 2, id))]);
});

test("checkpoint discovery skips disappeared files and propagates read failures", async (t) => {
  let errorCode = "ENOENT";
  const { storage, io } = await createFixture(t, {
    async readFile(path, encoding) {
      if (path.endsWith("-stale.json")) throw Object.assign(new Error("cannot read checkpoint"), { code: errorCode });
      return nodeFileOps.readFile(path, encoding);
    },
  });
  await mkdir(io.checkpointsDir(sessionId));
  await writeFile(io.checkpointFile(sessionId, 1, "stale"), "{}");
  const latest = () => storage.read(({ checkpoints }) => checkpoints.latest(sessionId));
  const list = () => storage.read(({ checkpoints }) => checkpoints.list(sessionId));
  assert.equal(await latest(), null);
  assert.deepEqual(await list(), []);
  errorCode = "EACCES";
  await expectSessionError(latest(), "storage_unavailable");
  await expectSessionError(list(), "storage_unavailable");
});

test("warm record updates preserve sort ties without indexing unrelated records again", async (t) => {
  const { storage } = await createFixture(t);
  await storage.transaction(sessionId, async ({ sessions }) => {
    // Canonically equivalent IDs compare equal in the public list ordering.
    const first = "untouched_é";
    const second = "untouched_e\u0301";
    for (const id of [first, second]) {
      await sessions.insertTurn({ ...turn, id });
      await sessions.insertRun({ ...run, id });
      await sessions.upsertExecution({ ...execution, externalExecutionId: id });
    }
    const set = Map.prototype.set;
    let historicalWrites = 0;
    const writes = t.mock.method(Map.prototype, "set", function (
      this: Map<unknown, unknown>, key: unknown, value: unknown
    ) {
      if (key === first) historicalWrites++;
      return set.call(this, key, value);
    });
    await sessions.updateTurn({ ...turn, id: second, status: "running" });
    await sessions.updateRun({ ...run, id: second, status: "running" });
    await sessions.upsertExecution({ ...execution, externalExecutionId: second, status: "completed" });
    writes.mock.restore();
    assert.equal(historicalWrites, 0, "rewrote the index for an unrelated record");
    assert.deepEqual((await sessions.listTurns(sessionId)).map(({ id, status }) => [id, status]),
      [[first, "queued"], [second, "running"]]);
    assert.deepEqual((await sessions.listRuns(sessionId)).map(({ id, status }) => [id, status]),
      [[first, "queued"], [second, "running"]]);
    assert.deepEqual((await sessions.listExecutions(sessionId)).map(({ externalExecutionId, status }) => [externalExecutionId, status]),
      [[first, "running"], [second, "completed"]]);
  });
});

test("cached JSONL collections reload external replacements, corruption, and deletion", async (t) => {
  const { storage, io, fullReads } = await createFixture(t);
  const cases = [
    {
      path: io.turnsJsonl(sessionId),
      read: (stores: SessionStores) => stores.sessions.listTurns(sessionId),
      first: { record: turn },
      replacement: { record: { ...turn, status: "completed" } },
      code: "session_corrupt",
    },
    {
      path: io.runsJsonl(sessionId),
      read: (stores: SessionStores) => stores.sessions.listRuns(sessionId),
      first: { record: run },
      replacement: { record: { ...run, status: "completed" } },
      code: "session_corrupt",
    },
    {
      path: io.executionsJsonl(sessionId),
      read: (stores: SessionStores) => stores.sessions.listExecutions(sessionId),
      first: { record: execution },
      replacement: { record: { ...execution, status: "completed" } },
      code: "session_corrupt",
    },
    {
      path: io.transcriptJsonl(sessionId),
      read: (stores: SessionStores) => stores.transcript.read(sessionId),
      first: { sequence: 1, appendedAt: 1, message: userMessage("msg_1") },
      replacement: { sequence: 1, appendedAt: 1, message: userMessage("msg_replacement") },
      code: "transcript_corrupt",
    },
  ] as const;
  for (const { path, read, first, replacement, code } of cases) {
    await writeFile(path, `${JSON.stringify({ formatVersion: 1, ...first })}\n`);
    assert.deepEqual(await storage.read<unknown>(read), ["record" in first ? first.record : first], path);
    assert.deepEqual(await storage.read<unknown>(read), ["record" in first ? first.record : first], path);
    await writeFile(path, `${JSON.stringify({ formatVersion: 1, ...replacement })}\n`);
    assert.deepEqual(
      await storage.read<unknown>(read),
      ["record" in replacement ? replacement.record : replacement],
      path
    );
    await writeFile(path, "{broken}\n");
    await expectSessionError(storage.read<unknown>(read), code);
    await writeFile(path, `${JSON.stringify({ formatVersion: 1, ...first })}\n`);
    await storage.read<unknown>(read);
    await rm(path);
    assert.deepEqual(await storage.read<unknown>(read), [], path);
    assert.equal(fullReads.filter((file) => file === path).length, 4, path);
  }
});

test("run history revisions track both JSONL files including external writes and deletion", async (t) => {
  let ctimeMs = 1;
  const { storage, io, fullReads } = await createFixture(t, {
    async stat(path) {
      const stat = await nodeFileOps.stat(path);
      return { ...stat, mtimeMs: 1, ctimeMs };
    },
  });
  const revision = () => storage.read(async ({ sessions }) => {
    assert.ok(sessions.runHistoryRevision);
    return sessions.runHistoryRevision(sessionId);
  });
  const empty = await revision();
  assert.equal(typeof empty, "string");
  await storage.transaction(sessionId, ({ sessions }) => sessions.insertTurn(turn));
  const withTurn = await revision();
  assert.notEqual(withTurn, empty);
  const path = io.runsJsonl(sessionId);
  await writeFile(path, JSON.stringify({ formatVersion: 1, record: run }) + "\n");
  const withRun = await revision();
  assert.notEqual(withRun, withTurn);
  assert.equal(await revision(), withRun);
  ctimeMs++;
  await writeFile(path, JSON.stringify({ formatVersion: 1, record: { ...run, id: "run_2" } }) + "\n");
  assert.notEqual(await revision(), withRun);
  await rm(path);
  await rm(io.turnsJsonl(sessionId));
  assert.equal(await revision(), empty);
  assert.deepEqual(fullReads, []);
});

test("stat ctime changes invalidate same-size replacements with unchanged mtime", async (t) => {
  let ctimeMs = 1;
  const { storage, io } = await createFixture(t, {
    async stat(path) {
      const actual = await nodeFileOps.stat(path);
      return { ...actual, mtimeMs: 1, ctimeMs };
    },
  });
  const path = io.transcriptJsonl(sessionId);
  const read = ({ transcript }: SessionStores) => transcript.read(sessionId);
  const first = { formatVersion: 1, sequence: 1, appendedAt: 1, message: userMessage("msg_1") };
  await writeFile(path, `${JSON.stringify(first)}\n`);
  assert.equal((await storage.read(read))[0].message.id, "msg_1");
  ctimeMs++;
  await writeFile(path, `${JSON.stringify({ ...first, message: userMessage("msg_2") })}\n`);
  assert.equal((await storage.read(read))[0].message.id, "msg_2");
});

test("custom file operations without a stat fingerprint read from disk", async (t) => {
  const { storage, io, fullReads } = await createFixture(t, {
    async stat(path) {
      const actual = await nodeFileOps.stat(path);
      return { isDirectory: () => actual.isDirectory(), isFile: () => actual.isFile() };
    },
  });
  const path = io.transcriptJsonl(sessionId);
  await storage.transaction(sessionId, ({ transcript }) =>
    transcript.append(sessionId, [userMessage()], 1)
  );
  const read = ({ transcript }: SessionStores) => transcript.lastSequence(sessionId);
  assert.equal(await storage.read(read), 1);
  assert.equal(await storage.read(read), 1);
  assert.deepEqual(fullReads, [path, path]);
  await storage.transaction(sessionId, ({ sessions }) => sessions.insertRun(run));
  assert.equal(await storage.read(async ({ sessions }) => sessions.runHistoryRevision!(sessionId)), undefined);
});

test("transcript lookups preserve interleaved assistant output and isolate warm and cold results", async (t) => {
  const { storage } = await createFixture(t);
  const metadata = { runId: "r", turnId: "t" };
  await storage.transaction(sessionId, async ({ transcript }) => {
    await transcript.append(sessionId, [
      assistantToolCall("first", "a", sessionId, { metadata, content: "early" }),
      assistantToolCall("other", "a", sessionId, { metadata: { runId: "other", turnId: "other" } }),
    ], 1);
    assert.ok(transcript.lookup);
    const initial = await transcript.lookup(sessionId);
    assert.deepEqual(initial.assistantOutput("r"), { content: "early", toolCalls: [{ id: "a", name: "query_state" }] });
    assert.equal(initial.toolCallOwner("c"), undefined);
    await transcript.append(sessionId, [
      userMessage("question", sessionId, { metadata, content: "unrelated" }),
      userMessage("reply", sessionId, { role: "assistant", metadata, content: "intermediate reply" }),
      assistantToolCall("second", "b", sessionId, { metadata, content: "" }),
      assistantToolCall("last", "c", sessionId, { metadata }),
    ], 2);
  });
  for (const mode of ["warm", "cold"]) {
    if (mode === "cold") {
      await storage.close();
      await storage.init();
    }
    const index = await storage.read(async ({ transcript }) => {
      assert.ok(transcript.lookup);
      return transcript.lookup(sessionId);
    });
    assert.equal(index.get("absent"), undefined, mode);
    assert.equal(index.assistantOutput("absent"), undefined, mode);
    assert.deepEqual(index.assistantOutput("other"), { toolCalls: [{ id: "a", name: "query_state" }] }, mode);
    assert.equal(index.toolCallOwner("absent"), undefined, mode);
    const owner = index.toolCallOwner("a");
    assert.deepEqual(owner, { runId: "r", turnId: "t" }, mode);
    assert.deepEqual(index.toolCallOwner("c"), { runId: "r", turnId: "t" }, mode);
    owner.runId = "changed";
    const output = index.assistantOutput("r");
    assert.deepEqual(output, {
      content: "", toolCalls: [
        { id: "a", name: "query_state" }, { id: "b", name: "query_state" }, { id: "c", name: "query_state" },
      ],
    }, mode);
    output.toolCalls[0].name = "changed";
    index.get("first")!.message.toolCalls![0].arguments.changed = true;
    assert.deepEqual(index.get("first")?.message.toolCalls?.[0].arguments, {}, mode);
    assert.equal(index.assistantOutput("r")?.toolCalls[0].name, "query_state", mode);
    assert.equal(index.toolCallOwner("a")?.runId, "r", mode);
  }
});

test("repair reloads a warm transcript before choosing the next sequence", async (t) => {
  const { storage, io, fullReads } = await createFixture(t);
  const append = (id: string) => storage.transaction(sessionId, ({ transcript }) =>
    transcript.append(sessionId, [userMessage(id)], 1)
  );
  await append("msg_1");
  await append("msg_2");
  const path = io.transcriptJsonl(sessionId);
  await writeFile(path, '{"formatVersion":1,"sequence":1,"appendedAt":1,"message":{"id":"msg_1","role":"user","content":"hello","createdAt":1000}}\n');
  await appendFile(path, '{"formatVersion":1,"sequence":2,"message":"世界');
  assert.equal(await storage.read(({ transcript }) => transcript.lastSequence(sessionId)), 1);
  fullReads.length = 0;
  assert.equal((await append("msg_recovered")).firstSequence, 2);
  assert.deepEqual(fullReads, [path]);
  const entries = await storage.read(({ transcript }) => transcript.read(sessionId));
  assert.deepEqual(entries.map(({ message }) => message.id), ["msg_1", "msg_recovered"]);
  assert.deepEqual(fullReads, [path]);
});

test("tail, append, and post-write stat failures invalidate the affected collection", async (t) => {
  const readTail = nodeFileOps.readTail;
  assert.ok(readTail);
  for (const failure of ["tail check", "before append", "after append", "post-write stat"] as const) {
    await t.test(failure, async (subtest) => {
      let armed = false;
      let statFailed = false;
      const { storage, io, fullReads } = await createFixture(subtest, {
        readTail(path, length, end) {
          if (armed && failure === "tail check") throw new Error("tail read failed");
          return readTail(path, length, end);
        },
        async appendFile(path, data) {
          if (armed && failure === "before append") throw new Error("write failed");
          await nodeFileOps.appendFile(path, data);
          if (armed && failure === "after append") throw new Error("sync failed");
          if (armed && failure === "post-write stat") statFailed = true;
        },
        async stat(path) {
          if (statFailed) {
            statFailed = false;
            throw new Error("stat failed");
          }
          return nodeFileOps.stat(path);
        },
      });
      const append = (id: string) => storage.transaction(sessionId, ({ transcript }) =>
        transcript.append(sessionId, [userMessage(id)], 1)
      );
      await append("msg_1");
      armed = true;
      if (failure === "post-write stat") {
        assert.equal((await append("msg_2")).lastSequence, 2);
      } else {
        await expectSessionError(append("msg_2"), "storage_unavailable");
      }
      assert.deepEqual(fullReads, []);
      const entries = await storage.read(({ transcript }) => transcript.read(sessionId));
      assert.deepEqual(
        entries.map(({ message }) => message.id),
        failure === "tail check" || failure === "before append"
          ? ["msg_1"]
          : ["msg_1", "msg_2"]
      );
      assert.deepEqual(fullReads, [io.transcriptJsonl(sessionId)]);
    });
  }
});

test("a failed read stat rejects the read and discards the warm snapshot", async (t) => {
  let failNextStat = false;
  const { storage, io, fullReads } = await createFixture(t, {
    async stat(path) {
      if (failNextStat) {
        failNextStat = false;
        throw new Error("stat failed");
      }
      return nodeFileOps.stat(path);
    },
  });
  await storage.transaction(sessionId, ({ sessions }) => sessions.insertRun(run));
  const read = ({ sessions }: SessionStores) => sessions.listRuns(sessionId);
  failNextStat = true;
  await expectSessionError(storage.read(read), "storage_unavailable");
  assert.deepEqual(await storage.read(read), [run]);
  assert.deepEqual(fullReads, [io.runsJsonl(sessionId)]);
});

test("file JSONL snapshots isolate caller mutations to arrays and nested fields", async (t) => {
  const { storage, fullReads } = await createFixture(t);
  const message = userMessage("msg_1", sessionId, { metadata: { contextRefs: ["source"] } });
  await storage.transaction(sessionId, async ({ sessions, transcript }) => {
    await sessions.insertTurn(turn);
    await transcript.append(sessionId, [message, assistantToolCall("msg_2", "call_1")], 1);
  });
  message.metadata?.contextRefs?.push("changed input");
  const read = ({ transcript }: SessionStores) => transcript.read(sessionId);
  const entries = await storage.read(read);
  entries[0].message.metadata?.contextRefs?.push("changed output");
  entries[1].message.toolCalls![0].arguments.changed = true;
  entries.pop();
  const reread = await storage.read(read);
  assert.deepEqual(reread[0].message.metadata?.contextRefs, ["source"]);
  assert.deepEqual(reread[1].message.toolCalls?.[0].arguments, {});
  const ranges = [
    { range: { fromSequence: 0, limit: 1 }, expected: [1] },
    { range: { fromSequence: 0, toSequence: 0 }, expected: [] },
    { range: { fromSequence: 2, toSequence: 2 }, expected: [2] },
    { range: { fromSequence: 3 }, expected: [] },
  ];
  for (const { range, expected } of ranges) {
    const ranged = await storage.read(({ transcript }) => transcript.read(sessionId, range));
    assert.deepEqual(ranged.map(({ sequence }) => sequence), expected, JSON.stringify(range));
  }
  const readTurns = ({ sessions }: SessionStores) => sessions.listTurns(sessionId);
  const turns = await storage.read(readTurns);
  turns[0].trigger.type = "game_event";
  turns.pop();
  assert.equal((await storage.read(readTurns))[0].trigger.type, "user_input");
  assert.deepEqual(fullReads, []);
});

test("cache evicts the least recently used session and clears on close", async (t) => {
  const { storage, io, fullReads } = await createFixture(t);
  const append = async (id: string) => {
    await mkdir(io.sessionDir(id), { recursive: true });
    await storage.transaction(id, ({ transcript }) => transcript.append(id, [userMessage()], 1));
  };
  const lastSequence = (id: string) =>
    storage.read(({ transcript }) => transcript.lastSequence(id));
  for (let index = 1; index <= 16; index++) {
    await append(`ses_${index}`);
  }
  assert.equal(await lastSequence("ses_1"), 1);
  await append("ses_17");
  assert.equal(await lastSequence("ses_1"), 1);
  assert.deepEqual(fullReads, []);
  assert.equal(await lastSequence("ses_2"), 1);
  assert.deepEqual(fullReads, [io.transcriptJsonl("ses_2")]);
  await storage.close();
  await storage.init();
  assert.equal(await lastSequence("ses_2"), 1);
  assert.deepEqual(fullReads, [io.transcriptJsonl("ses_2"), io.transcriptJsonl("ses_2")]);
});
