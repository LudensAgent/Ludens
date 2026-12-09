#!/usr/bin/env node
/**
 * End-to-end control-plane + console-host smoke run.
 *
 * Starts a scripted OpenAI-compatible endpoint, a temporary `ludens serve`
 * process on the gridworld adapter, then drives the operator HTTP flow and
 * observes Session SSE frames. It also verifies that `apps/console/dist` is
 * hosted from the same origin as the API.
 *
 * This is an operator verification script, not a test harness: it never
 * chooses a goal or performs gameplay actions on the Agent's behalf. The
 * scripted model asks for one adapter Skill, then reads its status on the
 * execution-triggered Run and returns a final answer. The skill, direction and
 * goal are scripted operator verification inputs, not Agent decisions.
 *
 * Usage:
 *   npm run build --workspace @ludensagent/console
 *   node scripts/console-smoke.mjs
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_ID = "ludens.gridworld";
const SESSION_KEY = "smoke-session";
const PROFILE_ID = "smoke-profile";
const PROVIDER_ID = "smoke-provider";
const START_TIMEOUT_MS = 60_000;
const STEP_TIMEOUT_MS = 30_000;

const startedAt = performance.now();
const timeline = [];
const mark = (label, detail = "") => {
  timeline.push({
    label,
    at: Math.round(performance.now() - startedAt),
    detail,
  });
};

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitFor(label, probe, timeoutMs = STEP_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined && value !== null && value !== false) {
      return value;
    }
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function readJson(response) {
  const text = await response.text();
  if (text.length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`response is not JSON: ${text.slice(0, 200)}`);
  }
}

function createScriptedProvider() {
  const calls = [];
  let firstToolCall = null;
  let statusRequested = false;
  let statusRequestCall = null;
  const server = createServer((request, response) => {
    if (
      request.method !== "POST" ||
      !request.url?.endsWith("/chat/completions")
    ) {
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      calls.push({
        at: performance.now(),
        body: raw.length === 0 ? {} : JSON.parse(raw),
      });
      const executionId = /exec_[0-9a-f-]{36}/.exec(raw)?.[0];
      const terminal =
        /execution_completed|execution:completed|is completed|completed\./i.test(
          raw
        );
      const useExecute = firstToolCall !== null && calls.length === 1;
      const useStatus =
        !useExecute &&
        !statusRequested &&
        executionId !== undefined &&
        terminal;
      let message;
      let finishReason = "stop";
      if (useExecute) {
        finishReason = "tool_calls";
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "scripted-move",
              type: "function",
              function: {
                name: "skill__execute",
                arguments: JSON.stringify({
                  skill: firstToolCall,
                  inputs: { target: "east" },
                }),
              },
            },
          ],
        };
      } else if (useStatus) {
        finishReason = "tool_calls";
        statusRequested = true;
        statusRequestCall = calls.length;
        message = {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "scripted-status",
              type: "function",
              function: {
                name: "skill__status",
                arguments: JSON.stringify({ executionId }),
              },
            },
          ],
        };
      } else {
        message = { role: "assistant", content: "smoke run complete" };
      }
      const body = {
        id: `scripted-${calls.length}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "scripted-fast",
        choices: [
          {
            index: 0,
            message,
            finish_reason: finishReason,
          },
        ],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 3,
          total_tokens: 15,
        },
      };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
  });
  return {
    calls,
    get statusRequestCall() {
      return statusRequestCall;
    },
    setFirstToolCall(skill) {
      firstToolCall = skill;
    },
    async start() {
      await new Promise((resolveListen) => {
        server.listen(0, "127.0.0.1", resolveListen);
      });
      const address = server.address();
      assert.ok(address !== null && typeof address === "object");
      return `http://127.0.0.1:${address.port}/v1`;
    },
    async close() {
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

function createApi(baseUrl) {
  let keyCounter = 0;
  const request = async (
    path,
    { method = "GET", body, key, idempotent = method !== "GET", signal } = {}
  ) => {
    const headers = { accept: "application/json" };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (idempotent) {
      keyCounter += 1;
      headers["idempotency-key"] = key ?? `smoke-${keyCounter}`;
    }
    const response = await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
    const parsed = await readJson(response);
    if (!response.ok) {
      throw new Error(
        `${method} ${path} -> ${response.status}: ${JSON.stringify(parsed)}`
      );
    }
    return parsed;
  };
  return request;
}

function parseFrame(block) {
  const frame = { id: null, type: null, data: null, receivedAt: performance.now() };
  for (const line of block.split("\n")) {
    if (line.startsWith(":")) {
      continue;
    }
    const colon = line.indexOf(":");
    if (colon < 0) {
      continue;
    }
    const field = line.slice(0, colon);
    const value = line.slice(colon + 1).trimStart();
    if (field === "id") {
      frame.id = value;
    } else if (field === "event") {
      frame.type = value;
    } else if (field === "data") {
      try {
        frame.data = JSON.parse(value);
      } catch {
        frame.data = value;
      }
    }
  }
  return frame.type === null ? null : frame;
}

async function openStream(api, baseUrl, sessionKey) {
  const ticket = await api("/stream-ticket", {
    method: "POST",
    body: { sessions: [sessionKey] },
    key: "smoke-stream-ticket",
  });
  const controller = new AbortController();
  const response = await fetch(
    `${baseUrl}/api/v1/stream?ticket=${encodeURIComponent(ticket.ticket)}&sessions=${encodeURIComponent(sessionKey)}`,
    { signal: controller.signal, headers: { accept: "text/event-stream" } }
  );
  assert.equal(response.status, 200, "stream did not open");
  const frames = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const frame = parseFrame(block);
          if (frame !== null) {
            frames.push(frame);
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // Abort after the observed Run terminates is expected.
    }
  })();
  return {
    frames,
    close() {
      controller.abort();
      return pump;
    },
  };
}

async function startControlPlane(catalogPath, dataDir, staticDir) {
  const cliPath = join(
    REPO_ROOT,
    "packages",
    "control-plane",
    "src",
    "cli.ts"
  );
  const child = spawn(
    process.execPath,
    [
      cliPath,
      "serve",
      "--data",
      dataDir,
      "--catalog",
      catalogPath,
      "--port",
      "0",
      "--no-auth",
      "--no-recover",
      "--static",
      staticDir,
    ],
    { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] }
  );
  let stdout = "";
  let stderr = "";
  const url = await new Promise((resolveUrl, rejectUrl) => {
    const timer = setTimeout(() => {
      rejectUrl(
        new Error(`control plane did not start:\n${stdout}\n${stderr}`)
      );
    }, START_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const match = /listening on (http:\/\/[^\s]+)/.exec(stdout);
      if (match !== null) {
        clearTimeout(timer);
        resolveUrl(match[1]);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectUrl(
        new Error(
          `control plane exited early (${code}):\n${stdout}\n${stderr}`
        )
      );
    });
  });
  return {
    url,
    log: () => `${stdout}\n${stderr}`,
    async close() {
      child.kill();
      await new Promise((resolveExit) => {
        if (child.exitCode !== null) {
          resolveExit();
          return;
        }
        child.once("exit", resolveExit);
        setTimeout(resolveExit, 5_000).unref?.();
      });
    },
  };
}

async function lifecycle(api, action, expectedState) {
  const accepted = await api(`/adapters/${PACKAGE_ID}/${action}`, {
    method: "POST",
    body: {},
    key: `smoke-lifecycle-${action}`,
  });
  assert.equal(typeof accepted.operationId, "string");
  mark(`lifecycle ${action} accepted`, accepted.operationId);
  const detail = await waitFor(
    `${action} to reach ${expectedState}`,
    async () => {
      const body = await api(`/adapters/${PACKAGE_ID}`);
      const state = body.record?.state ?? "available";
      if (state === expectedState) {
        return body;
      }
      if (state.endsWith("_failed")) {
        throw new Error(
          `${action} failed: ${JSON.stringify(body.record?.lastError)}`
        );
      }
      return null;
    }
  );
  mark(`lifecycle ${action} ${expectedState}`);
  return detail;
}

async function main() {
  const staticDir = join(REPO_ROOT, "apps", "console", "dist");
  const staticInfo = await stat(staticDir).catch(() => null);
  assert.ok(
    staticInfo?.isDirectory(),
    "apps/console/dist is missing; run `npm run build --workspace @ludensagent/console`"
  );

  const tempRoot = await mkdtemp(join(REPO_ROOT, ".console-smoke-"));
  const dataDir = join(tempRoot, "data");
  const catalogPath = join(tempRoot, "catalog.mjs");
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    catalogPath,
    [
      'import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";',
      "export default [createGridworldAdapterModule()];",
      "",
    ].join("\n"),
    "utf8"
  );

  const provider = createScriptedProvider();
  let controlPlane;
  let stream;
  try {
    const providerBaseUrl = await provider.start();
    mark("scripted provider listening", providerBaseUrl);
    controlPlane = await startControlPlane(catalogPath, dataDir, staticDir);
    mark("control plane listening", controlPlane.url);
    const api = createApi(controlPlane.url);

    await waitFor("health", async () => (await api("/health")).status === "ok");
    mark("health ok");

    await lifecycle(api, "install", "installed");
    await lifecycle(api, "enable", "enabled");

    const providerView = await api("/providers", {
      method: "POST",
      body: {
        provider: {
          providerId: PROVIDER_ID,
          kind: "openai-compatible",
          baseUrl: providerBaseUrl,
        },
      },
      key: "smoke-provider",
    });
    mark("provider created", providerView.providerId);

    const profile = await api("/profiles", {
      method: "POST",
      body: {
        profile: {
          profileId: PROFILE_ID,
          displayName: "Smoke profile",
          persona: "Verification operator.",
          models: {
            provider: { providerId: PROVIDER_ID },
            fast: "scripted-fast",
            deliberate: "scripted-fast",
          },
          memoryScope: "per_world",
        },
      },
      key: "smoke-profile",
    });
    mark("profile created", String(profile.revision));

    const created = await api("/sessions", {
      method: "POST",
      body: {
        session: {
          sessionKey: SESSION_KEY,
          profileId: PROFILE_ID,
          profileRevision: profile.revision,
          packageId: PACKAGE_ID,
          connection: { seed: 1 },
          worldKey: "smoke-world",
          limits: {
            maxRunsPerHour: 4,
            maxConsecutiveFailedRuns: 2,
            maxPendingEvents: 16,
          },
          grants: { allowedNamespaces: ["gridworld"] },
          driver: { idleHeartbeatSeconds: 0 },
        },
      },
      key: "smoke-session",
    });
    assert.equal(created.phase, "created");
    mark("session created");

    const skills = await api(`/sessions/${SESSION_KEY}/skills?limit=100`);
    const moveSkill = skills.items.find(
      (skill) =>
        skill.namespace === "gridworld" && skill.skillId === "grid.move_step"
    );
    assert.ok(moveSkill !== undefined, "gridworld move Skill is not visible");
    provider.setFirstToolCall({
      namespace: moveSkill.namespace,
      skillId: moveSkill.skillId,
      version: moveSkill.version,
      contentHash: moveSkill.contentHash,
    });
    mark("skill ref selected", `${moveSkill.namespace}.${moveSkill.skillId}`);

    stream = await openStream(api, controlPlane.url, SESSION_KEY);
    mark("stream open");
    const startedRequestAt = performance.now();
    const startedState = await api(`/sessions/${SESSION_KEY}/start`, {
      method: "POST",
      body: {},
      key: "smoke-start",
    });
    mark("start response", startedState.phase);
    const startResponseMs = Math.round(performance.now() - startedRequestAt);

    const runStarted = await waitFor(
      "run.started",
      () =>
        stream.frames.find((frame) => frame.type === "run.started") ?? null,
      START_TIMEOUT_MS
    );
    const finished = await waitFor(
      "run.finished",
      () =>
        stream.frames.find((frame) => frame.type === "run.finished") ?? null,
      START_TIMEOUT_MS
    );
    mark("run.finished", JSON.stringify(finished.data));
    const execution = await waitFor(
      "execution.result",
      () =>
        stream.frames.find((frame) => frame.type === "execution.result") ?? null,
      START_TIMEOUT_MS
    );
    mark("execution result", JSON.stringify(execution.data));
    const firstFinishedAt = finished.receivedAt;
    const triggered = await waitFor(
      "execution-triggered run.finished",
      () =>
        stream.frames.find(
          (frame) =>
            frame.type === "run.finished" &&
            frame.receivedAt > firstFinishedAt
        ) ?? null,
      START_TIMEOUT_MS
    );
    mark("triggered run finished", JSON.stringify(triggered.data));

    const byType = new Map();
    for (const frame of stream.frames) {
      byType.set(frame.type, (byType.get(frame.type) ?? 0) + 1);
    }
    mark("stream frames", JSON.stringify(Object.fromEntries(byType)));

    const ingest = stream.frames.filter(
      (frame) => frame.type === "world.ingest"
    );
    const accepted = ingest.reduce(
      (total, frame) => total + (frame.data?.accepted ?? 0),
      0
    );
    const rejected = ingest.reduce(
      (total, frame) => total + (frame.data?.rejected ?? 0),
      0
    );
    mark(
      "world.ingest",
      `frames=${ingest.length} accepted=${accepted} rejected=${rejected}`
    );

    const modelBefore = stream.frames.filter(
      (frame) => frame.type === "model.call" && frame.data?.phase === "before"
    );
    const modelAfter = stream.frames.filter(
      (frame) => frame.type === "model.call" && frame.data?.phase === "after"
    );
    const contextBuilt = stream.frames.filter(
      (frame) => frame.type === "context.built"
    );
    mark(
      "projection",
      `model.before=${modelBefore.length} model.after=${modelAfter.length} context=${contextBuilt.length} providerCalls=${provider.calls.length}`
    );

    assert.ok(ingest.length > 0, "world.ingest was never projected");
    assert.ok(accepted > 0, "world.ingest counted no accepted observation");
    assert.ok(modelBefore.length > 0, "model.call before was never projected");
    assert.equal(
      modelBefore.length,
      modelAfter.length,
      "model.call before/after counts differ"
    );
    assert.ok(contextBuilt.length > 0, "context.built was never projected");
    assert.equal(
      modelBefore[0]?.data?.runId,
      runStarted.data?.runId,
      "model.call is not associated with the Run"
    );
    assert.equal(
      typeof modelBefore[0]?.data?.operationId,
      "string",
      "model.call has no operation id"
    );
    assert.equal(
      modelBefore[0]?.data?.operationId,
      modelAfter[0]?.data?.operationId,
      "model.call before/after operation ids differ"
    );
    mark(
      "correlation",
      `run.started.runId=${runStarted.data?.runId} model.before.runId=${modelBefore[0]?.data?.runId} model.before.callId=${modelBefore[0]?.data?.operationId}`
    );

    const firstIngest = ingest[0];
    const firstModelCall = provider.calls[0];
    const timing = {
      startReceiptMs: startResponseMs,
      firstObservationMs:
        firstIngest === undefined
          ? null
          : Math.round(firstIngest.receivedAt - startedRequestAt),
      firstModelRequestMs:
        firstModelCall === undefined
          ? null
          : Math.round(firstModelCall.at - startedRequestAt),
      firstExecutionMs: Math.round(
        execution.receivedAt - startedRequestAt
      ),
      runFinishedMs: Math.round(finished.receivedAt - startedRequestAt),
      modelCallsAtTiming: provider.calls.length,
    };
    assert.notEqual(timing.firstObservationMs, null, "no first observation segment");
    assert.notEqual(timing.firstModelRequestMs, null, "no first model request segment");
    assert.ok(
      timing.startReceiptMs < timing.runFinishedMs,
      "start did not return before the opening Run finished"
    );
    assert.ok(
      provider.statusRequestCall !== null && provider.statusRequestCall > 1,
      "the execution-triggered Run did not reconcile the execution"
    );
    mark(
      "start before run finished",
      timing.startReceiptMs < timing.runFinishedMs ? "yes" : "no"
    );
    mark(
      "status reconciliation",
      `call=${provider.statusRequestCall ?? "missing"}`
    );
    mark("timing", JSON.stringify(timing));

    const runDetail = await api(
      `/sessions/${SESSION_KEY}/runs/${runStarted.data.runId}`
    );
    mark(
      "run detail",
      JSON.stringify({
        status: runDetail.run?.status,
        reasoningMode: runDetail.run?.reasoningMode,
        modelCallCount: runDetail.run?.modelCallCount,
        toolCallCount: runDetail.run?.toolCallCount,
        transcriptRoles: runDetail.transcript?.map(
          (entry) => entry.message.role
        ),
      })
    );

    await waitFor(
      "session idle before pause",
      async () => {
        const detail = await api(`/sessions/${SESSION_KEY}`);
        return detail.counters?.activeRun === null ? true : null;
      },
      START_TIMEOUT_MS
    );
    let pauseAttempt = 0;
    await waitFor(
      "pause to settle",
      async () => {
        pauseAttempt += 1;
        try {
          await api(`/sessions/${SESSION_KEY}/pause`, {
            method: "POST",
            // Interrupt is explicit: a fact-driven Run can start between the
            // idle check and this request. The operator still chooses pause.
            body: { interrupt: true },
            // A 409 is a rejected attempt, not the same logical operation;
            // a fresh key avoids replaying the cached rejection.
            key: `smoke-pause-${pauseAttempt}`,
          });
          return true;
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.includes("session_busy")
          ) {
            return null;
          }
          throw error;
        }
      },
      START_TIMEOUT_MS
    );
    mark("paused");
    await api(`/sessions/${SESSION_KEY}/resume`, {
      method: "POST",
      body: {},
      key: "smoke-resume",
    });
    mark("resumed");

    await api(`/sessions/${SESSION_KEY}/stop`, {
      method: "POST",
      body: {},
      key: "smoke-stop",
    });
    mark("stopped");

    await stream.close();
    stream = undefined;

    await lifecycle(api, "disable", "installed");
    await lifecycle(api, "uninstall", "available");

    const index = await fetch(`${controlPlane.url}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-type") ?? "", /text\/html/);
    const html = await index.text();
    assert.match(html, /<div id="root"><\/div>/);
    mark("static index served");
    const assetPath = /src="([^"]+\.js)"/.exec(html)?.[1];
    assert.ok(assetPath !== undefined, "built index has no script asset");
    const asset = await fetch(`${controlPlane.url}${assetPath}`);
    assert.equal(asset.status, 200);
    mark("static asset served", assetPath);

    const spa = await fetch(`${controlPlane.url}/sessions/${SESSION_KEY}`);
    assert.equal(spa.status, 200);
    assert.match(spa.headers.get("content-type") ?? "", /text\/html/);
    mark("spa fallback served");

    const audit = await api("/audit?limit=200");
    assert.ok(audit.items.length > 0, "audit log is empty");
    mark("audit readable", `items=${audit.items.length}`);

    console.log(
      JSON.stringify(
        {
          startResponseMs,
          timing,
          providerCalls: provider.calls.length,
          frames: Object.fromEntries(byType),
          timeline,
        },
        null,
        2
      )
    );
  } finally {
    if (stream !== undefined) {
      await stream.close();
    }
    await controlPlane?.close();
    await provider.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : error);
  console.error(JSON.stringify(timeline, null, 2));
  process.exitCode = 1;
});
