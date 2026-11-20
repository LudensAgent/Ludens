import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { ModelProvider } from "@ludens/core/providers";
import type { ModelResponse } from "@ludens/core/protocol";

import { createLlmTraceRecorder } from "@ludens/composition/llm-trace";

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

describe("LLM trace recorder", () => {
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
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
