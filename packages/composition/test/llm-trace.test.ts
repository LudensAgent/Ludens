import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs, { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import type { ModelProvider } from "@ludensagent/core/providers";
import type { ModelResponse } from "@ludensagent/core/protocol";

import {
  createLlmTraceRecorder,
  DEFAULT_LLM_TRACE_MAX_TOTAL_BYTES,
  DEFAULT_LLM_TRACE_MAX_TRACES,
  DEFAULT_LLM_TRACE_RETENTION_MS,
} from "@ludensagent/composition/llm-trace";

const NOW = 1_700_000_000_000;

const USAGE = {
  inputTokens: 10,
  outputTokens: 4,
  totalTokens: 14,
  cacheReadTokens: 6,
  cacheMissTokens: 4,
  cacheWriteTokens: 1,
} as const;

function response(): ModelResponse {
  return {
    content: "I will inspect the area.",
    reasoningContent: "The player is underground; check the floor first.",
    toolCalls: [
      {
        id: "call-1",
        name: "resource__query",
        arguments: { source: "worldState", query: "position" },
        rawArguments: '{"source":"worldState","query":"position"}',
      },
    ],
    finishReason: "tool_calls",
    usage: USAGE,
    metadata: { providerId: "fake", model: "fast", requestId: "mcall_1" },
  };
}

function provider(
  generate: ModelProvider["generate"]
): ModelProvider {
  return { id: "fake", generate };
}

async function putSummary(root: string, name: string, atMs: number): Promise<void> {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "meta.json"), JSON.stringify({
    callId: name, at: new Date(atMs).toISOString(), atMs, model: "fast",
    messageCount: 0, toolCount: 0, maxOutputTokens: 8, durationMs: 1, status: "success",
  }));
}

describe("LLM trace recorder", () => {
  it("delivers the model response and lists its summary while the index append is stalled", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-trace-provider-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const recorder = createLlmTraceRecorder({ dataDir: dir, sessionKey: "s" });
    await mkdir(join(dir, "sessions", "s", "llm-traces"), { recursive: true });
    assert.deepEqual(await recorder.list(1), []);
    let markEntered!: () => void;
    let unblock!: () => void;
    let finishAppend!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const release = new Promise<void>((resolve) => { unblock = resolve; });
    const finished = new Promise<void>((resolve) => { finishAppend = resolve; });
    const original = fs.appendFile;
    const slow = t.mock.method(fs, "appendFile", async (...args: Parameters<typeof original>) => {
      markEntered();
      await release;
      await original(...args).finally(finishAppend);
    });
    syncBuiltinESMExports();
    t.after(() => { slow.mock.restore(); syncBuiltinESMExports(); });
    const writer = recorder.wrap(provider(async () => response()));
    let delivered = false;
    const call = writer.generate({ requestId: "call", model: "fast", messages: [], tools: [], maxOutputTokens: 8 })
      .then(() => { delivered = true; });
    await entered;
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(delivered, "the index append delayed model delivery");
      const visible = await Promise.race([
        recorder.list(1).then((page) => page[0]?.callId),
        new Promise<void>((resolve) => { setTimeout(resolve, 1500).unref(); }),
      ]);
      assert.equal(visible, "call", "the index append delayed a warm reader");
    } finally {
      unblock();
      await Promise.all([call, finished]);
    }
    assert.equal((await recorder.list(1))[0]?.callId, "call");
  });

  it("publishes the durable summary immediately and isolates it from the provider response", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-trace-revision-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const options = { dataDir: dir, sessionKey: "revision", clock: () => NOW };
    const recorder = createLlmTraceRecorder(options);
    const result = { ...response(), usage: { ...USAGE } };
    await recorder.wrap(provider(async () => result)).generate({
      requestId: "index.json", model: "fast", messages: [], tools: [], maxOutputTokens: 8,
    });
    Reflect.set(result.usage, "inputTokens", 83);
    const [item] = await createLlmTraceRecorder(options).list(1);
    assert.equal(item?.callId, "index.json");
    assert.deepEqual(item?.usage, USAGE);
    assert.deepEqual((await recorder.read("index.json"))?.summary, item);
  });

  it("reuses recorded summaries across readers and detects changes anywhere in a large history", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-trace-index-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    let now = NOW;
    const options = { dataDir: dir, sessionKey: "large", clock: () => now };
    const root = join(dir, "sessions", "large", "llm-traces");
    const writer = createLlmTraceRecorder(options).wrap(provider(async () => response()));
    const request = { model: "fast", messages: [], tools: [], maxOutputTokens: 8 };
    // IDs and file creation order have no relationship to the model call's start time.
    for (let i = 0; i < 160; i++) {
      now = NOW - i;
      await writer.generate({ ...request, requestId: `call-${i}` });
    }
    const meta = JSON.parse(await readFile(join(root, "call-5", "meta.json"), "utf8"));
    const rewrite = (id: string, atMs: number) =>
      writeFile(join(root, id, "meta.json"), JSON.stringify({ ...meta, callId: id, atMs }));
    await mkdir(join(root, "imported"));
    await rewrite("imported", NOW + 5);
    await utimes(join(root, "imported"), 1, 1);
    const reads = t.mock.method(fs, "readFile");
    syncBuiltinESMExports();
    t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
    const list = async () => (await createLlmTraceRecorder(options).list(20)).map((item) => item.callId);
    const first19 = Array.from({ length: 19 }, (_, i) => `call-${i}`);
    assert.deepEqual(await list(), ["imported", ...first19]);
    const metaReads = reads.mock.calls.map((call) => call.arguments[0])
      .filter((path) => String(path).endsWith("meta.json"));
    assert.deepEqual(metaReads, [join(root, "imported", "meta.json")]);
    reads.mock.resetCalls();
    assert.deepEqual(await list(), ["imported", ...first19]);
    assert.equal(reads.mock.callCount(), 0, "unchanged history was read again");
    await rm(join(root, "imported"), { recursive: true });
    await rm(join(root, "call-0"), { recursive: true });
    await mkdir(join(root, "inflight"));
    await mkdir(join(root, "later"));
    await rewrite("later", NOW + 11);
    assert.deepEqual(await list(), ["later", ...first19.slice(1), "call-19"]);
    assert.equal(reads.mock.callCount(), 2, "refresh should read just the new directories");
    reads.mock.resetCalls();
    await rewrite("inflight", NOW + 12);
    assert.deepEqual(await list(), ["inflight", "later", ...first19.slice(1)]);
    assert.equal(reads.mock.callCount(), 1, "only the in-flight directory needed a retry");
  });

  it("lists 2,560 immutable traces with one warm root stat and reconciles a restart from disk", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-cold-traces-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const options = { dataDir: dir, sessionKey: "cold" };
    const root = join(dir, "sessions", "cold", "llm-traces");
    const template = { at: "arbitrary", model: "fast", messageCount: 0, toolCount: 0,
      maxOutputTokens: 8, durationMs: 1, status: "success" };
    const count = 2560;
    for (let start = 0; start < count; start += 32) {
      await Promise.all(Array.from({ length: 32 }, async (_, offset) => {
        const i = start + offset;
        const directory = join(root, `dir-${String(i).padStart(4, "0")}`);
        await mkdir(directory, { recursive: true });
        const summary = { ...template, callId: `meta-${i}`, atMs: count - i };
        await writeFile(join(directory, "meta.json"), JSON.stringify(summary));
      }));
    }
    await utimes(join(root, "dir-0000"), 1, 1);
    const reader = createLlmTraceRecorder(options);
    const expected = Array.from({ length: 20 }, (_, i) => `meta-${i}`);
    const top = await reader.list(20);
    assert.deepEqual(top.map((item) => item.callId), expected);
    Reflect.set(top[0]!, "callId", "mutated-by-reader");
    const reads = t.mock.method(fs, "readFile");
    const stats = t.mock.method(fs, "stat");
    const scans = t.mock.method(fs, "readdir");
    syncBuiltinESMExports();
    t.after(() => { reads.mock.restore(); stats.mock.restore(); scans.mock.restore(); syncBuiltinESMExports(); });
    const times: number[] = [];
    for (let i = 0; i < 15; i++) {
      const start = performance.now();
      const page = await createLlmTraceRecorder(options).list(20);
      times.push(performance.now() - start);
      assert.deepEqual(page.map((item) => item.callId), expected);
    }
    const perTraceStats = stats.mock.calls.filter((call) => call.arguments[0] !== root);
    assert.equal(perTraceStats.length, 0, "warm polls issued per-trace stat calls");
    assert.equal(stats.mock.callCount(), times.length);
    assert.equal(scans.mock.callCount(), 0, "warm polls enumerated the trace root");
    assert.equal(reads.mock.callCount(), 0, "warm polls reread trace files");
    const median = times.sort((a, b) => a - b)[7]!;
    assert.ok(median < 20, `warm list median was ${median.toFixed(2)} ms`);
    t.diagnostic(`2,560 traces, warm list(20) median ${median.toFixed(2)} ms`);

    const files = (await fs.readdir(root, { withFileTypes: true })).filter((entry) => entry.isFile());
    assert.equal(files.length, 1, "the recorder should keep one durable index");
    const sidecar = join(root, files[0]!.name);
    await rm(join(root, "dir-0000"), { recursive: true });
    await mkdir(join(root, "new"));
    await writeFile(join(root, "new", "meta.json"), JSON.stringify({
      ...template, callId: "new", atMs: 3000,
    }));
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      import { mock } from "node:test";
      const reads = mock.method(fs, "readFile");
      const scans = mock.method(fs, "readdir");
      syncBuiltinESMExports();
      const { createLlmTraceRecorder } = await import(process.argv[1]);
      const page = await createLlmTraceRecorder(JSON.parse(process.argv[2])).list(20);
      process.stdout.write(JSON.stringify({
        ids: page.map((item) => item.callId),
        paths: reads.mock.calls.map((call) => call.arguments[0]),
        scans: scans.mock.callCount(),
      }));
    `, import.meta.resolve("@ludensagent/composition/llm-trace"), JSON.stringify(options)]);
    const restart: { ids: string[]; paths: string[]; scans: number } = JSON.parse(stdout);
    assert.deepEqual(restart.ids, ["new", ...expected.slice(1)]);
    assert.ok(restart.paths.includes(sidecar), "a fresh process should restore the durable index");
    assert.equal(restart.paths.length, 21, "restart should read the index and just the 20 winning summaries");
    assert.equal(restart.scans, 1, "restart should reconcile live directory membership");
  });

  it("writes exact input/output files and lists them on demand", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-llm-trace-"));
    try {
      const recorder = createLlmTraceRecorder({
        dataDir: dir,
        sessionKey: "session-1",
        clock: () => NOW,
      });
      let seen: unknown;
      const wrapped = recorder.wrap(
        provider(async (request) => {
          seen = request;
          return response();
        })
      );
      const request = {
        requestId: "mcall_1",
        model: "fast-model",
        messages: [
          {
            id: "msg-1",
            role: "user" as const,
            content: "look around",
            createdAt: NOW,
          },
        ],
        tools: [
          {
            name: "resource__query",
            description: "query a resource",
            parameters: { type: "object" },
          },
        ],
        maxOutputTokens: 256,
        metadata: { runId: "run-1", turnId: "turn-1" },
      };
      const result = await wrapped.generate(request);
      assert.equal(result.content, response().content);
      assert.deepEqual(seen, request);

      const traceDir = join(
        dir,
        "sessions",
        "session-1",
        "llm-traces",
        "mcall_1"
      );
      assert.equal(existsSync(join(traceDir, "input.json")), true);
      assert.equal(existsSync(join(traceDir, "output.json")), true);
      assert.equal(existsSync(join(traceDir, "meta.json")), true);

      const summaries = await recorder.list(10);
      assert.equal(summaries.length, 1);
      assert.deepEqual(summaries[0], {
        callId: "mcall_1",
        requestId: "mcall_1",
        at: new Date(NOW).toISOString(),
        atMs: NOW,
        model: "fast-model",
        messageCount: 1,
        toolCount: 1,
        maxOutputTokens: 256,
        durationMs: 0,
        status: "success",
        runId: "run-1",
        turnId: "turn-1",
        usage: USAGE,
      });

      const detail = await recorder.read("mcall_1");
      assert.ok(detail);
      assert.deepEqual(
        (detail.input as { messages: unknown[] }).messages,
        request.messages
      );
      assert.equal(
        (detail.output as { reasoningContent?: string }).reasoningContent,
        response().reasoningContent
      );
      assert.equal(await recorder.read("../escape"), null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("omits usage from meta when the provider does not report it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-llm-trace-"));
    try {
      const recorder = createLlmTraceRecorder({
        dataDir: dir,
        sessionKey: "session-1",
        clock: () => NOW,
      });
      const { usage: _usage, ...withoutUsage } = response();
      const wrapped = recorder.wrap(provider(async () => withoutUsage));
      await wrapped.generate({
        requestId: "mcall_no_usage",
        model: "fast",
        messages: [],
        tools: [],
        maxOutputTokens: 8,
      });
      const summary = (await recorder.list(1))[0];
      assert.equal(summary?.requestId, "mcall_no_usage");
      assert.equal(summary?.usage, undefined);
      const meta = JSON.parse(
        await readFile(
          join(
            dir,
            "sessions",
            "session-1",
            "llm-traces",
            "mcall_no_usage",
            "meta.json"
          ),
          "utf8"
        )
      );
      assert.equal(meta.usage, undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("records errors and cancellation without changing the failure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-llm-trace-"));
    try {
      const recorder = createLlmTraceRecorder({
        dataDir: dir,
        sessionKey: "session-1",
        clock: () => NOW,
      });
      const failure = new Error("provider down");
      const wrapped = recorder.wrap(
        provider(async () => {
          throw failure;
        })
      );
      await assert.rejects(
        () =>
          wrapped.generate({
            requestId: "mcall_err",
            model: "fast",
            messages: [],
            tools: [],
            maxOutputTokens: 8,
          }),
        (error: unknown) => error === failure
      );
      const summary = (await recorder.list(1))[0];
      assert.equal(summary?.status, "error");
      assert.equal(summary?.errorMessage, "provider down");
      const meta = JSON.parse(
        await readFile(
          join(
            dir,
            "sessions",
            "session-1",
            "llm-traces",
            "mcall_err",
            "meta.json"
          ),
          "utf8"
        )
      );
      assert.equal(meta.status, "error");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns no list for a session without traces", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-llm-trace-"));
    try {
      const recorder = createLlmTraceRecorder({
        dataDir: dir,
        sessionKey: "never-started",
      });
      assert.deepEqual(await recorder.list(), []);
      assert.equal(await recorder.read("missing"), null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("LLM trace isolation and edge cases", () => {
  it("recovers exact ranks after root replacement or an unreadable, corrupt or torn index", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-trace-rebuild-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const root = join(dir, "sessions", "s", "llm-traces");
    const recorder = createLlmTraceRecorder({ dataDir: dir, sessionKey: "s" });
    await putSummary(root, "old", 100);
    await putSummary(root, "new", 1);
    assert.equal((await recorder.list(1))[0]?.callId, "old");
    const [sidecar] = (await fs.readdir(root, { withFileTypes: true })).filter((entry) => entry.isFile());
    assert.ok(sidecar);
    const path = join(root, sidecar.name);
    const stale = await readFile(path, "utf8");
    for (const [label, damage] of [
      ["invalid row", '"invalid rank"\n'], ["incomplete append", '["torn-record",'], ["unwritable", null],
    ] as const) {
      await fs.rename(root, join(dir, label));
      if (damage === null) assert.deepEqual(await recorder.list(), []);
      await putSummary(root, "old", 10);
      await putSummary(root, "new", 500);
      if (damage === null) await mkdir(path);
      else await writeFile(path, stale + damage);
      assert.deepEqual((await recorder.list(1)).map((item) => [item.callId, item.atMs]), [["new", 500]], label);
      if (damage !== null) assert.ok(!(await readFile(path, "utf8")).includes(damage), label);
    }
  });

  it("reconciles a reused directory ID and refills a page when a restored winner is unavailable", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-trace-reconcile-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const root = join(dir, "sessions", "original", "llm-traces");
    const original = createLlmTraceRecorder({ dataDir: dir, sessionKey: "original" });
    await putSummary(root, "winner", 100);
    await putSummary(root, "reserve", 80);
    await putSummary(root, "reused", 1);
    assert.deepEqual((await original.list(2)).map((item) => item.callId), ["winner", "reserve"]);
    await rm(join(root, "reused"), { recursive: true });
    await original.list(2);

    const restored = join(dir, "sessions", "restored", "llm-traces");
    await mkdir(join(dir, "sessions", "restored"));
    await fs.rename(root, restored);
    await rm(join(restored, "winner", "meta.json"));
    await putSummary(restored, "reused", 200);
    const recorder = createLlmTraceRecorder({ dataDir: dir, sessionKey: "restored" });
    assert.deepEqual((await recorder.list(2)).map((item) => item.callId), ["reused", "reserve"]);

    await rm(join(restored, "winner"), { recursive: true });
    await mkdir(join(restored, "tied"));
    await recorder.list();
    await mkdir(join(restored, "in-flight"));
    await recorder.list();
    await putSummary(restored, "tied", 80);
    const tieOrder = (await fs.readdir(restored)).filter((name) => name === "tied" || name === "reserve");
    assert.deepEqual((await recorder.list()).map((item) => item.callId), ["reused", ...tieOrder]);
  });

  it("retries unreadable and malformed metadata without rereading completed traces", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-trace-retry-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const folder = join(dir, "sessions", "s", "llm-traces", "retry");
    await mkdir(folder, { recursive: true });
    const summary = {
      callId: "retry", at: "t", atMs: 5, model: "fast", messageCount: 0, toolCount: 0,
      maxOutputTokens: 1, durationMs: 1, status: "success",
    };
    const transient = join(folder, "meta.json");
    const incomplete = join(dir, "sessions", "s", "llm-traces", "incomplete");
    await mkdir(incomplete);
    await writeFile(join(incomplete, "meta.json"), "{");
    await writeFile(transient, JSON.stringify(summary));
    const recorder = createLlmTraceRecorder({ dataDir: dir, sessionKey: "s" });
    const original = fs.readFile;
    const read = t.mock.method(fs, "readFile", (...args: Parameters<typeof original>) =>
      args[0] === transient ? Promise.reject(new Error("busy")) : original(...args));
    syncBuiltinESMExports();
    try {
      assert.deepEqual(await recorder.list(1), []);
    } finally {
      read.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal((await recorder.list(1))[0]?.callId, "retry");
    await writeFile(join(incomplete, "meta.json"), JSON.stringify({ ...summary, callId: "complete", atMs: 6 }));
    assert.deepEqual((await recorder.list()).map((item) => item.callId), ["complete", "retry"]);
  });

  it("preserves provider outcomes when recording or background indexing fails", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-trace-failure-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const recorder = createLlmTraceRecorder({ dataDir: dir, sessionKey: "s" });
    const rename = fs.rename;
    const publication = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
      if (String(args[1]).endsWith("input.json")) throw new Error("input unavailable");
      await rename(...args);
    });
    const indexing = t.mock.method(fs, "appendFile", async () => { throw new Error("index unavailable"); });
    syncBuiltinESMExports();
    const request = { requestId: "call", model: "fast", messages: [], tools: [], maxOutputTokens: 8 };
    try {
      assert.deepEqual(await recorder.wrap(provider(async () => response())).generate(request), response());
    } finally {
      publication.mock.restore();
      indexing.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(await recorder.read("call"), null);
    assert.equal((await recorder.list())[0]?.status, "success");

    const root = join(dir, "sessions", "s", "llm-traces");
    await Promise.all(Array.from({ length: 50 }, (_, i) =>
      mkdir(join(root, i === 0 ? "occupied" : `occupied-${i + 1}`))));
    await mkdir(join(root, "occupied", "output.json"));
    const failure = new Error("original provider error");
    const wrapped = recorder.wrap(provider(async () => { throw failure; }));
    await assert.rejects(wrapped.generate({ ...request, requestId: "occupied" }), (error) => error === failure);
  });

  it("does not fail the model call when the trace root cannot be created", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-llm-trace-"));
    const file = join(dir, "not-a-directory");
    await writeFile(file, "x", "utf8");
    try {
      const recorder = createLlmTraceRecorder({
        dataDir: file,
        sessionKey: "session-1",
      });
      const wrapped = recorder.wrap(provider(async () => response()));
      const result = await wrapped.generate({
        requestId: "mcall_write_fail",
        model: "fast",
        messages: [],
        tools: [],
        maxOutputTokens: 8,
      });
      assert.equal(result.content, response().content);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("records cancellation, fallback ids and duplicate ids", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-llm-trace-"));
    try {
      const recorder = createLlmTraceRecorder({
        dataDir: dir,
        sessionKey: "session-1",
      });
      const failure = Object.assign(new Error("aborted"), { code: "ABORT_ERR" });
      const controller = new AbortController();
      const wrapped = recorder.wrap(
        provider(async () => {
          throw failure;
        })
      );
      controller.abort();
      await assert.rejects(() =>
        wrapped.generate(
          {
            requestId: "",
            model: "fast",
            messages: [],
            tools: [],
            maxOutputTokens: 8,
          },
          controller.signal
        )
      );
      const cancelled = (await recorder.list(10))[0];
      assert.equal(cancelled?.status, "cancelled");
      assert.equal(cancelled?.errorCode, "ABORT_ERR");
      assert.match(cancelled?.callId ?? "", /^trace-/);

      const success = recorder.wrap(provider(async () => response()));
      const request = {
        requestId: "mcall_dup",
        model: "fast",
        messages: [],
        tools: [],
        maxOutputTokens: 8,
      };
      await success.generate(request);
      await success.generate(request);
      const summaries = (await recorder.list(10)).filter((entry) =>
        entry.callId.startsWith("mcall_dup")
      );
      assert.deepEqual(
        summaries.map((entry) => entry.callId).sort(),
        ["mcall_dup", "mcall_dup-2"]
      );
      assert.ok(
        summaries.every((entry) => entry.requestId === "mcall_dup"),
        "collision-renamed ids keep the original model call id"
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("skips malformed traces and returns null for incomplete files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-llm-trace-"));
    try {
      const recorder = createLlmTraceRecorder({
        dataDir: dir,
        sessionKey: "session-1",
      });
      const root = join(dir, "sessions", "session-1", "llm-traces");
      await mkdir(join(root, "bad"), { recursive: true });
      await writeFile(join(root, "bad", "meta.json"), "not json");
      await mkdir(join(root, "array"), { recursive: true });
      await writeFile(join(root, "array", "meta.json"), "[]");
      await mkdir(join(root, "half"), { recursive: true });
      await writeFile(
        join(root, "half", "meta.json"),
        JSON.stringify({
          callId: "half",
          at: "2026-11-21T00:00:00.000Z",
          atMs: 1,
          model: "fast",
          messageCount: 0,
          toolCount: 0,
          maxOutputTokens: 1,
          durationMs: 1,
          status: "success",
        })
      );
      for (const [directory, usage] of [
        ["bad-usage", { inputTokens: "many" }],
        ["bad-usage-array", []],
      ] as const) {
        await mkdir(join(root, directory), { recursive: true });
        await writeFile(
          join(root, directory, "meta.json"),
          JSON.stringify({
            callId: directory,
            requestId: `mcall_${directory}`,
            at: "2026-11-21T00:00:00.000Z",
            atMs: 1,
            model: "fast",
            messageCount: 0,
            toolCount: 0,
            maxOutputTokens: 1,
            durationMs: 1,
            status: "success",
            usage,
          })
        );
      }
      await mkdir(join(root, "bad-request"), { recursive: true });
      await writeFile(
        join(root, "bad-request", "meta.json"),
        JSON.stringify({
          callId: "bad-request",
          requestId: 7,
          at: "2026-11-21T00:00:00.000Z",
          atMs: 1,
          model: "fast",
          messageCount: 0,
          toolCount: 0,
          maxOutputTokens: 1,
          durationMs: 1,
          status: "success",
        })
      );
      assert.deepEqual(
        (await recorder.list()).map((entry) => entry.callId),
        ["half"]
      );
      assert.equal(await recorder.read("half"), null);
      assert.equal(await recorder.read(42 as never), null);
      const single = createLlmTraceRecorder({
        dataDir: dir,
        sessionKey: "session-1",
        maxList: 1,
      });
      assert.equal((await single.list(999)).length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps provider capabilities and rejects invalid options", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-llm-trace-"));
    try {
      const recorder = createLlmTraceRecorder({
        dataDir: dir,
        sessionKey: "session-1",
      });
      const wrapped = recorder.wrap({
        id: "fake",
        capabilities: { promptCacheKey: true, user: true },
        async generate() {
          return response();
        },
      });
      assert.deepEqual(wrapped.capabilities, {
        promptCacheKey: true,
        user: true,
      });
      assert.throws(
        () =>
          createLlmTraceRecorder({ dataDir: "", sessionKey: "session-1" }),
        /dataDir and sessionKey/
      );
      assert.throws(
        () =>
          createLlmTraceRecorder({
            dataDir: dir,
            sessionKey: "session-1",
            retentionMs: -1,
          }),
        /retentionMs/
      );
      assert.throws(
        () =>
          createLlmTraceRecorder({
            dataDir: dir,
            sessionKey: "session-1",
            pruneIntervalMs: Number.NaN,
          }),
        /pruneIntervalMs/
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("prunes expired completed traces after retentionMs (default 7d), compacts ranks, preserves in-flight traces, and allows retentionMs=0", async () => {
    assert.equal(DEFAULT_LLM_TRACE_RETENTION_MS, 7 * 24 * 60 * 60 * 1_000);
    const dir = await mkdtemp(join(tmpdir(), "ludens-llm-trace-retain-"));
    try {
      let now = NOW;
      const recorder = createLlmTraceRecorder({
        dataDir: dir,
        sessionKey: "session-1",
        clock: () => now,
        pruneIntervalMs: 0,
      });

      let releaseInFlight!: () => void;
      const inFlightGate = new Promise<void>((resolve) => {
        releaseInFlight = resolve;
      });
      const wrapped = recorder.wrap(
        provider(async (request) => {
          if (request.requestId === "mcall_inflight") {
            await inFlightGate;
          }
          return response();
        })
      );

      // Day 0: one completed trace and one long-running in-flight trace.
      await wrapped.generate({
        requestId: "mcall_old",
        model: "fast",
        messages: [],
        tools: [],
        maxOutputTokens: 8,
      });
      const inFlightPromise = wrapped.generate({
        requestId: "mcall_inflight",
        model: "fast",
        messages: [],
        tools: [],
        maxOutputTokens: 8,
      });
      // Allow claimDirectory + input write to settle.
      await new Promise((resolve) => setTimeout(resolve, 25));

      // Advance past 7 days + 1s and write a fresh trace.
      now += DEFAULT_LLM_TRACE_RETENTION_MS + 1_000;
      await wrapped.generate({
        requestId: "mcall_fresh",
        model: "fast",
        messages: [],
        tools: [],
        maxOutputTokens: 8,
      });

      const listed = await recorder.list(10);
      assert.deepEqual(
        listed.map((entry) => entry.callId),
        ["mcall_fresh"]
      );
      const traceRoot = join(dir, "sessions", "session-1", "llm-traces");
      assert.equal(existsSync(join(traceRoot, "mcall_old")), false, "expired completed trace must be removed");
      assert.equal(existsSync(join(traceRoot, "mcall_inflight")), true, "in-flight trace directory must not be pruned");
      const ranksText = await readFile(join(traceRoot, "@ranks-v1.jsonl"), "utf8");
      assert.ok(!ranksText.includes("mcall_old"), "compacted ranks file must drop pruned callIds");
      assert.ok(ranksText.includes("mcall_fresh"));

      releaseInFlight();
      await inFlightPromise;

      // retentionMs=0 disables pruning completely.
      const keepAll = createLlmTraceRecorder({
        dataDir: dir,
        sessionKey: "session-keep",
        clock: () => now,
        retentionMs: 0,
        pruneIntervalMs: 0,
      });
      const keepWrapped = keepAll.wrap(provider(async () => response()));
      await keepWrapped.generate({
        requestId: "keep_1",
        model: "fast",
        messages: [],
        tools: [],
        maxOutputTokens: 8,
      });
      now += DEFAULT_LLM_TRACE_RETENTION_MS * 2;
      await keepWrapped.generate({
        requestId: "keep_2",
        model: "fast",
        messages: [],
        tools: [],
        maxOutputTokens: 8,
      });
      assert.deepEqual(
        (await keepAll.list(10)).map((entry) => entry.callId),
        ["keep_2", "keep_1"]
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces maxTraces and maxTotalBytes bounds oldest-first while preserving in-flight traces", async (t) => {
    assert.equal(DEFAULT_LLM_TRACE_MAX_TOTAL_BYTES, 512 * 1024 * 1024);
    assert.equal(DEFAULT_LLM_TRACE_MAX_TRACES, 4_000);
    const dir = await mkdtemp(join(tmpdir(), "ludens-llm-trace-caps-"));
    t.after(() => rm(dir, { recursive: true, force: true }));

    for (const [label, invalidOpts] of [
      ["negative maxTotalBytes", { maxTotalBytes: -1 }],
      ["NaN maxTotalBytes", { maxTotalBytes: Number.NaN }],
      ["negative maxTraces", { maxTraces: -1 }],
      ["non-integer maxTraces", { maxTraces: 2.5 }],
    ] as const) {
      assert.throws(
        () =>
          createLlmTraceRecorder({
            dataDir: dir,
            sessionKey: "invalid",
            ...invalidOpts,
          }),
        TypeError,
        `expected TypeError for ${label}`
      );
    }

    // 1. maxTraces cap evicts oldest completed traces and preserves in-flight trace.
    let now = NOW;
    const countRecorder = createLlmTraceRecorder({
      dataDir: dir,
      sessionKey: "count-cap",
      clock: () => now,
      retentionMs: 0,
      maxTotalBytes: 0,
      maxTraces: 2,
      pruneIntervalMs: 0,
    });
    let releaseInFlight!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    const countWrapped = countRecorder.wrap(
      provider(async (request) => {
        if (request.requestId === "c_inflight") await gate;
        return response();
      })
    );
    const inFlight = countWrapped.generate({
      requestId: "c_inflight",
      model: "fast",
      messages: [],
      tools: [],
      maxOutputTokens: 8,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    for (const id of ["c_1", "c_2", "c_3", "c_4"]) {
      now += 1_000;
      await countWrapped.generate({
        requestId: id,
        model: "fast",
        messages: [],
        tools: [],
        maxOutputTokens: 8,
      });
    }
    const countRoot = join(dir, "sessions", "count-cap", "llm-traces");
    assert.deepEqual(
      (await countRecorder.list(10)).map((entry) => entry.callId),
      ["c_4", "c_3"]
    );
    assert.equal(existsSync(join(countRoot, "c_1")), false);
    assert.equal(existsSync(join(countRoot, "c_2")), false);
    assert.equal(existsSync(join(countRoot, "c_inflight")), true);
    const countRanks = await readFile(join(countRoot, "@ranks-v1.jsonl"), "utf8");
    assert.ok(!countRanks.includes("c_1") && !countRanks.includes("c_2"));
    releaseInFlight();
    await inFlight;

    // 2. maxTotalBytes cap evicts oldest completed traces by disk bytes while keeping newest trace.
    const bigPayload = "x".repeat(4_000);
    const byteRecorder = createLlmTraceRecorder({
      dataDir: dir,
      sessionKey: "byte-cap",
      clock: () => now,
      retentionMs: 0,
      maxTraces: 0,
      maxTotalBytes: 6_500,
      pruneIntervalMs: 0,
    });
    const byteWrapped = byteRecorder.wrap(provider(async () => response()));
    for (const id of ["b_1", "b_2", "b_3"]) {
      now += 1_000;
      await byteWrapped.generate({
        requestId: id,
        model: "fast",
        messages: [{ id: "m", role: "user", content: bigPayload, createdAt: now }],
        tools: [],
        maxOutputTokens: 8,
      });
    }
    const byteRoot = join(dir, "sessions", "byte-cap", "llm-traces");
    assert.deepEqual(
      (await byteRecorder.list(10)).map((entry) => entry.callId),
      ["b_3"]
    );
    assert.equal(existsSync(join(byteRoot, "b_1")), false);
    assert.equal(existsSync(join(byteRoot, "b_2")), false);
    assert.equal(existsSync(join(byteRoot, "b_3")), true);
  });
});
