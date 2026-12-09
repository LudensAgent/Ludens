import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SessionError } from "@ludensagent/core/session/errors.ts";
import type { FileOps } from "@ludensagent/core/session/session-io.ts";
import {
  appendJsonLines,
  createSessionDirectory,
  createSessionIo,
  isSafePathSegment,
  isValidWorldSessionId,
  listSessionArtifacts,
  nodeFileOps,
  readJsonFile,
  readJsonLines,
  readdirOrEmpty,
  statOrNull,
  truncateTrailingPartial,
  writeJsonAtomic,
} from "@ludensagent/core/session/session-io.ts";

function expectCode(fn: () => unknown, code: SessionError["code"]): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof SessionError);
    assert.equal(error.code, code);
    return true;
  });
}

async function expectCodeAsync(
  promise: Promise<unknown>,
  code: SessionError["code"]
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof SessionError);
    assert.equal(error.code, code);
    return true;
  });
}

test("validates path segments and world session ids", () => {
  const safe = ["ses_1", "ckpt-2", "abc", "A1_b-c"];
  const unsafe = ["", "..", ".", "a/b", "a\\b", "CON", "com1", "a b", "a:b"];
  for (const value of safe) {
    assert.equal(isSafePathSegment(value), true, value);
  }
  for (const value of unsafe) {
    assert.equal(isSafePathSegment(value), false, value);
  }

  assert.equal(isValidWorldSessionId("world_1"), true);
  assert.equal(isValidWorldSessionId(""), false);
  assert.equal(isValidWorldSessionId("a\u0000b"), false);
  assert.equal(isValidWorldSessionId("x".repeat(257)), false);
});

test("atomic JSON read and write", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-io-"));
  try {
    const io = createSessionIo({ dataDir: dir });
    await io.fileOps.mkdir(io.sessionsDir, { recursive: true });
    const path = join(io.sessionsDir, "test.json");

    assert.equal(
      await readJsonFile(io, path, {
        missing: "null",
        corruptCode: "session_corrupt",
        label: "test.json",
      }),
      null
    );
    await assert.rejects(
      readJsonFile(io, path, {
        missing: "error",
        corruptCode: "session_corrupt",
        label: "test.json",
      }),
      (error: unknown) =>
        error instanceof SessionError && error.code === "session_not_found"
    );

    await writeJsonAtomic(io, path, { a: 1 });
    assert.deepEqual(
      await readJsonFile(io, path, {
        missing: "error",
        corruptCode: "session_corrupt",
        label: "test.json",
      }),
      { a: 1 }
    );
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { a: 1 });

    await writeFile(path, "{", "utf8");
    await assert.rejects(
      readJsonFile(io, path, {
        missing: "null",
        corruptCode: "session_corrupt",
        label: "test.json",
      }),
      (error: unknown) =>
        error instanceof SessionError && error.code === "session_corrupt"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("atomic JSON write retries a transient Windows rename sharing violation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-io-rety-"));
  try {
    let failures = 2;
    const fileOps: FileOps = {
      ...nodeFileOps,
      rename: async (from, to) => {
        if (failures > 0) {
          failures -= 1;
          throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
        }
        await nodeFileOps.rename(from, to);
      },
    };
    const io = createSessionIo({ dataDir: dir, fileOps });
    await io.fileOps.mkdir(io.sessionsDir, { recursive: true });
    const path = join(io.sessionsDir, "retry.json");
    await writeJsonAtomic(io, path, { value: "new" });
    assert.equal(failures, 0);
    assert.deepEqual(
      await readJsonFile(io, path, {
        missing: "error",
        corruptCode: "session_corrupt",
        label: "retry.json",
      }),
      { value: "new" }
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("atomic JSON write gives up after bounded transient rename retries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-io-retry-fail-"));
  try {
    let attempts = 0;
    const fileOps: FileOps = {
      ...nodeFileOps,
      rename: async () => {
        attempts += 1;
        throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
      },
    };
    const io = createSessionIo({ dataDir: dir, fileOps });
    await io.fileOps.mkdir(io.sessionsDir, { recursive: true });
    await assert.rejects(
      writeJsonAtomic(io, join(io.sessionsDir, "never.json"), { value: 1 })
    );
    assert.equal(attempts, 9);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("atomic JSON write keeps the old file when rename fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-io-fail-"));
  try {
    let failRename = false;
    const fileOps: FileOps = {
      ...nodeFileOps,
      rename: async (from, to) => {
        if (failRename) {
          throw new Error("rename failed");
        }
        await nodeFileOps.rename(from, to);
      },
    };
    const io = createSessionIo({ dataDir: dir, fileOps });
    await io.fileOps.mkdir(io.sessionsDir, { recursive: true });
    const path = join(io.sessionsDir, "test.json");

    await writeJsonAtomic(io, path, { value: "old" });
    failRename = true;
    await assert.rejects(writeJsonAtomic(io, path, { value: "new" }));
    failRename = false;

    assert.deepEqual(
      await readJsonFile(io, path, {
        missing: "error",
        corruptCode: "session_corrupt",
        label: "test.json",
      }),
      { value: "old" }
    );
    const names = await io.fileOps.readdir(io.sessionsDir);
    assert.equal(names.some((name) => name.includes(".tmp-")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("JSONL reads complete lines and ignores a trailing partial line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-jsonl-"));
  try {
    const io = createSessionIo({ dataDir: dir });
    await io.fileOps.mkdir(io.sessionsDir, { recursive: true });
    const path = join(io.sessionsDir, "data.jsonl");

    assert.deepEqual(
      await readJsonLines(io, path, "transcript_corrupt", "data"),
      { entries: [], trailingPartial: false }
    );

    await writeFile(path, '{"a":1}\n{"a":2}\n', "utf8");
    assert.deepEqual(
      await readJsonLines(io, path, "transcript_corrupt", "data"),
      { entries: [{ a: 1 }, { a: 2 }], trailingPartial: false }
    );

    await writeFile(path, '{"a":1}\n{"a":2', "utf8");
    assert.deepEqual(
      await readJsonLines(io, path, "transcript_corrupt", "data"),
      { entries: [{ a: 1 }], trailingPartial: true }
    );

    await writeFile(path, '{"a":1}\n{bad}\n', "utf8");
    await assert.rejects(
      readJsonLines(io, path, "transcript_corrupt", "data"),
      (error: unknown) =>
        error instanceof SessionError && error.code === "transcript_corrupt"
    );

    await writeFile(path, '{"a":1}\n\n', "utf8");
    await assert.rejects(
      readJsonLines(io, path, "transcript_corrupt", "data"),
      (error: unknown) =>
        error instanceof SessionError && error.code === "transcript_corrupt"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("appends JSONL records after truncating an incomplete line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-jsonl-append-"));
  try {
    const io = createSessionIo({ dataDir: dir });
    await io.fileOps.mkdir(io.sessionsDir, { recursive: true });
    const path = join(io.sessionsDir, "data.jsonl");

    await writeFile(path, '{"a":1}\n{"partial"', "utf8");
    assert.equal(await truncateTrailingPartial(io, path), true);
    await appendJsonLines(io, path, [{ a: 2 }]);
    assert.deepEqual(
      await readJsonLines(io, path, "transcript_corrupt", "data"),
      { entries: [{ a: 1 }, { a: 2 }], trailingPartial: false }
    );

    await appendJsonLines(io, path, []);
    assert.deepEqual(
      await readJsonLines(io, path, "transcript_corrupt", "data"),
      { entries: [{ a: 1 }, { a: 2 }], trailingPartial: false }
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("checks and repairs JSONL tails without reading the whole file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-jsonl-tail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const io = createSessionIo({
    dataDir: dir,
    fileOps: {
      ...nodeFileOps,
      readFile: async () => assert.fail("unexpected full-file read"),
    },
  });
  const path = join(dir, "data.jsonl");
  assert.equal(await truncateTrailingPartial(io, path), false, "missing");
  const complete = '{"text":"你好🌍"}\n';
  const cases = [
    { label: "empty", kept: "", partial: "" },
    { label: "complete UTF-8", kept: complete, partial: "" },
    { label: "partial first line", kept: "", partial: '{"text":"界' },
    { label: "newline at first byte of chunk", kept: complete, partial: "界".repeat(21845) + "x" },
    { label: "newline just beyond chunk", kept: complete, partial: "界".repeat(21845) + "xx" },
    { label: "partial spanning several chunks", kept: complete, partial: "🌍".repeat(40000) },
  ];
  for (const { label, kept, partial } of cases) {
    await writeFile(path, kept + partial);
    assert.equal(await truncateTrailingPartial(io, path), partial.length > 0, label);
    assert.equal(await readFile(path, "utf8"), kept, label);
  }
});

test("creates session directories atomically and reports artifacts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-session-dir-"));
  try {
    const io = createSessionIo({ dataDir: dir });
    await io.fileOps.mkdir(io.sessionsDir, { recursive: true });

    await createSessionDirectory(io, {
      sessionId: "ses_1",
      session: { id: "ses_1" },
    });
    const sessionDir = io.sessionDir("ses_1");
    assert.equal(
      (await io.fileOps.stat(sessionDir)).isDirectory(),
      true
    );
    assert.deepEqual(
      JSON.parse(await readFile(io.sessionJson("ses_1"), "utf8")),
      { formatVersion: 1, session: { id: "ses_1" } }
    );
    assert.deepEqual(await listSessionArtifacts(io, "ses_1"), []);

    await assert.rejects(
      createSessionDirectory(io, {
        sessionId: "ses_1",
        session: { id: "ses_1" },
      }),
      (error: unknown) =>
        error instanceof SessionError &&
        error.code === "session_already_exists"
    );

    await writeFile(
      join(io.checkpointsDir("ses_1"), ".tmp-checkpoint"),
      "x",
      "utf8"
    );
    assert.deepEqual(await listSessionArtifacts(io, "ses_1"), [
      "checkpoints/.tmp-checkpoint",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("maps IO failures to storage_unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-io-errors-"));
  try {
    const ioFailure = (): Error => Object.assign(new Error("io failed"), { code: "EIO" });
    const readIo = createSessionIo({
      dataDir: dir,
      fileOps: {
        ...nodeFileOps,
        readTail: undefined,
        readFile: async () => {
          throw ioFailure();
        },
      },
    });
    await readIo.fileOps.mkdir(readIo.sessionsDir, { recursive: true });
    const path = join(readIo.sessionsDir, "test.json");

    await expectCodeAsync(
      readJsonFile(readIo, path, {
        missing: "null",
        corruptCode: "session_corrupt",
        label: "test",
      }),
      "storage_unavailable"
    );
    await expectCodeAsync(
      readJsonLines(readIo, path, "transcript_corrupt", "test"),
      "storage_unavailable"
    );
    await expectCodeAsync(
      truncateTrailingPartial(readIo, path),
      "storage_unavailable"
    );
    await writeFile(path, '{"partial"');
    const truncateIo = createSessionIo({
      dataDir: dir,
      fileOps: {
        ...nodeFileOps,
        truncate: async () => { throw ioFailure(); },
      },
    });
    await expectCodeAsync(truncateTrailingPartial(truncateIo, path), "storage_unavailable");

    const readdirIo = createSessionIo({
      dataDir: dir,
      fileOps: {
        ...nodeFileOps,
        readdir: async () => {
          throw ioFailure();
        },
      },
    });
    await expectCodeAsync(
      readdirOrEmpty(readdirIo, readdirIo.sessionsDir),
      "storage_unavailable"
    );

    const statIo = createSessionIo({
      dataDir: dir,
      fileOps: {
        ...nodeFileOps,
        stat: async () => {
          throw ioFailure();
        },
      },
    });
    await expectCodeAsync(statOrNull(statIo, path), "storage_unavailable");

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expectCodeAsync(
      writeJsonAtomic(readIo, path, circular),
      "invalid_input"
    );

    const existsIo = createSessionIo({
      dataDir: dir,
      fileOps: {
        ...nodeFileOps,
        rename: async (from, to) => {
          if (!to.includes(".tmp-")) {
            throw Object.assign(new Error("exists"), { code: "EEXIST" });
          }
          await nodeFileOps.rename(from, to);
        },
      },
    });
    await expectCodeAsync(
      createSessionDirectory(existsIo, {
        sessionId: "ses_1",
        session: { id: "ses_1" },
      }),
      "session_already_exists"
    );

    const renameIo = createSessionIo({
      dataDir: dir,
      fileOps: {
        ...nodeFileOps,
        rename: async (from, to) => {
          if (!to.includes(".tmp-")) {
            throw new Error("rename failed");
          }
          await nodeFileOps.rename(from, to);
        },
      },
    });
    await expectCodeAsync(
      createSessionDirectory(renameIo, {
        sessionId: "ses_2",
        session: { id: "ses_2" },
      }),
      "storage_unavailable"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects unsafe ids before touching the filesystem", () => {
  const io = createSessionIo({ dataDir: "/tmp/ludens-unsafe" });
  expectCode(() => io.sessionDir("../escape"), "invalid_input");
  expectCode(
    () => io.checkpointFile("ses_1", 1, "../escape"),
    "invalid_input"
  );
  expectCode(() => io.checkpointFile("ses_1", -1, "ckpt_1"), "invalid_input");
});
