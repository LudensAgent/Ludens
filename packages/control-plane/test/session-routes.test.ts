import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  createAgendaStore,
  createFileAgendaPersistence,
  createFileWorkingContextPersistence,
  createWorkingContextStore,
} from "@ludensagent/core/context-state";
import type { AgendaListResponse, SessionDetailView, WorkingContextView } from "@ludensagent/control-plane/api-types";
import type { AgentProfileDraft } from "@ludensagent/composition/profiles";
import {
  AUTH,
  errorCodeOf,
  postJson,
  putJson,
  profileDraft,
  startApp,
  stopApp,
  type AppHarness,
} from "./app-harness.ts";

const PACKAGE_ID = "ludens.gridworld";

const MODEL_FETCH: typeof fetch = async () =>
  new Response(
    JSON.stringify({
      id: "resp-1",
      model: "fast",
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );

const SESSION = {
  sessionKey: "s1",
  profileId: "alpha",
  profileRevision: 1,
  packageId: PACKAGE_ID,
  connection: { seed: 1 },
  worldKey: "world-1",
  limits: {},
  grants: { allowedNamespaces: ["gridworld"] },
  driver: { idleHeartbeatSeconds: 0 },
};

async function prepare(harness: AppHarness): Promise<void> {
  const installed = await harness.app.lifecycle.install(PACKAGE_ID, {
    actorId: "test",
    source: "test",
  });
  assert.equal(installed.ok, true);
  const enabled = await harness.app.lifecycle.enable(PACKAGE_ID, {
    actorId: "test",
    source: "test",
  });
  assert.equal(enabled.ok, true);
  await harness.app.providers.create(
    {
      providerId: "openai",
      kind: "openai-compatible",
      baseUrl: "https://example.test/v1",
    },
    { apiKey: "sk-test" }
  );
  await harness.app.profiles.create(profileDraft() as AgentProfileDraft);
  await harness.app.profiles.setSecret("alpha", { apiKey: "sk-test" });
}

async function createSession(harness: AppHarness): Promise<void> {
  const response = await postJson(harness.url, "/api/v1/sessions", {
    session: SESSION,
  });
  assert.equal(response.status, 201);
}

/** Waits until the opening Run has settled; start itself is now early. */
async function waitForIdle(harness: AppHarness): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const response = await fetch(`${harness.url}/api/v1/sessions/s1`, {
      headers: AUTH,
    });
    const body = (await response.json()) as {
      state: { briefDelivered: boolean };
      counters: { activeRun: unknown };
    };
    if (
      body.counters.activeRun === null &&
      body.state.briefDelivered === true
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("the opening Run did not settle");
}

describe("session routes", { timeout: 30_000 }, () => {
  it("reads the selected workspace and ordered goal records for the current core session", async (t) => {
    const harness = await startApp({ providerFetch: MODEL_FETCH });
    t.after(() => stopApp(harness));
    await prepare(harness);
    await createSession(harness);
    const { coreSessionId: sessionId } = await harness.app.sessions.start("s1");
    assert.ok(sessionId);
    let now = 100;
    const store = createWorkingContextStore({
      persistence: createFileWorkingContextPersistence({ dataDir: join(harness.dataDir, "sessions", "s1", "workspace") }),
      clock: () => ++now,
    });
    await store.create({ sessionId: "older_core_session", goal: "Previous session" });
    const project = await store.create({
      sessionId, horizon: "project", goal: "Survey the valley", milestones: ["Map the crossing"],
      constraints: [{ text: "Use the marked crossing", appliesWhen: "The water is high", revisitWhen: "The water recedes" }],
    });
    const stage = await store.create({
      sessionId, horizon: "stage", goal: "Inspect the bridge", parentWorkspaceId: project.workspaceId,
      parentMilestoneId: "ms_1", checklist: ["Inspect the decking"], anchors: [{ label: "Bridge", location: "East bank" }],
    });
    const surveyed = await store.update({
      sessionId, workspaceId: stage.workspaceId, expectedRevision: stage.revision, operationId: "inspect",
      addFindings: [{ kind: "extracted", statement: "Two boards are missing" }],
    });
    await store.setLifecycle({
      sessionId, workspaceId: stage.workspaceId, expectedRevision: surveyed.revision, operationId: "pause",
      lifecycle: "suspended", switchKind: "blocked", switchReason: "Waiting for boards",
    });
    const active = await store.create({ sessionId, horizon: "stage", goal: "Locate boards" });
    for (const goal of ["Old survey", "Recent survey"]) {
      const done = await store.create({ sessionId, horizon: "stage", goal, select: false });
      await store.setLifecycle({ sessionId, workspaceId: done.workspaceId, expectedRevision: done.revision, operationId: "close", lifecycle: "closed" });
    }
    await harness.app.sessions.stop("s1");
    const response = await fetch(harness.url + "/api/v1/sessions/s1/workspace", { headers: AUTH });
    assert.equal(response.status, 200);
    const body = await response.json() as { workspace: WorkingContextView; workspaces: WorkingContextView[] };
    assert.equal(body.workspace.workspaceId, active.workspaceId);
    assert.deepEqual(body.workspaces.map(({ goal, lifecycle }) => [goal, lifecycle]), [
      ["Survey the valley", "open"], ["Locate boards", "open"], ["Inspect the bridge", "suspended"],
      ["Recent survey", "closed"], ["Old survey", "closed"],
    ]);
    const [longTerm, , suspended] = body.workspaces;
    assert.equal(longTerm?.milestones?.[0]?.title, "Map the crossing");
    assert.equal(longTerm?.constraints?.[0]?.revisitWhen, "The water recedes");
    assert.equal(suspended?.checklist?.[0]?.text, "Inspect the decking");
    assert.equal(suspended?.anchors?.[0]?.location, "East bank");
    assert.equal(suspended?.findings?.[0]?.statement, "Two boards are missing");
    assert.equal(suspended?.switchReason, "Waiting for boards");
    await store.setLifecycle({
      sessionId, workspaceId: active.workspaceId, expectedRevision: active.revision, operationId: "pause-search", lifecycle: "suspended",
    });
    const unselected = await fetch(harness.url + "/api/v1/sessions/s1/workspace", { headers: AUTH });
    assert.equal(unselected.status, 200);
    const history = await unselected.json() as { workspace: WorkingContextView | null; workspaces: WorkingContextView[] };
    assert.equal(history.workspace, null);
    assert.deepEqual(
      history.workspaces.filter(record => record.lifecycle === "suspended").map(record => record.goal),
      ["Locate boards", "Inspect the bridge"],
    );
  });

  it("reads and adjusts affect while stopped and live, rejects invalid edits, and replays idempotently", async (t) => {
    const harness = await startApp({ providerFetch: MODEL_FETCH, clock: () => 1_000 });
    t.after(() => stopApp(harness));
    await prepare(harness);
    await createSession(harness);
    const path = "/api/v1/sessions/s1";
    const get = async () => {
      const response = await fetch(harness.url + path + "/affect", { headers: AUTH });
      assert.equal(response.status, 200);
      return (await response.json() as { affect: SessionDetailView["affectStatus"] | null }).affect;
    };
    const put = (vector: unknown, key?: string) => putJson(harness.url, path + "/affect", { vector }, key);
    assert.equal(await get(), null);
    const disabled = await put({ energy: 0.1 });
    assert.equal(disabled.status, 409);
    assert.equal(errorCodeOf(await disabled.json()), "invalid_state");
    assert.equal(existsSync(join(harness.dataDir, "sessions/s1/affect-state.json")), false);
    assert.equal((await putJson(harness.url, path, { session: { affect: { enabled: true } } })).status, 200);
    assert.equal((await get())?.vector.energy, 0.9);
    for (const vector of [{}, null, [], { energy: 2 }, { boredom: -0.1 }, { curiosity: "0" }, { extra: 0.5 }]) {
      assert.equal((await put(vector)).status, 400, JSON.stringify(vector));
    }
    const updated = await put({ energy: 1, boredom: 0 }, "operator-edit");
    assert.equal(updated.status, 200);
    const first = await updated.json();
    assert.deepEqual((await get())?.vector, { energy: 1, boredom: 0, curiosity: 0.6, frustration: 0, satisfaction: 0.4 });
    assert.equal((await put({ frustration: 0.4 })).status, 200);
    assert.deepEqual(await (await put({ energy: 1, boredom: 0 }, "operator-edit")).json(), first);
    assert.equal((await get())?.vector.frustration, 0.4);
    assert.equal((await postJson(harness.url, path + "/start", {})).status, 200);
    await waitForIdle(harness);
    assert.equal((await put({ frustration: 1 })).status, 200);
    assert.equal((await get())?.vector.frustration, 1);
    assert.equal((await postJson(harness.url, path + "/stop", {})).status, 200);
    assert.equal((await get())?.vector.frustration, 1);
    assert.match((await get())!.summary, /operator adjusted affect values/);
    const writes = (await harness.audit.read()).entries.filter(entry =>
      entry.action === "PUT /api/v1/sessions/:sessionKey/affect" && entry.target === "s1");
    assert.ok(writes.some(entry => entry.result.ok), "successful operator edits are audited");
    assert.equal((await putJson(harness.url, path, { session: { affect: { enabled: false } } })).status, 200);
    assert.equal(await get(), null);
    assert.equal((await put({ frustration: 0 })).status, 409);
    assert.equal((await putJson(harness.url, path, { session: { affect: { enabled: true } } })).status, 200);
    assert.equal((await get())?.vector.frustration, 1);
  });

  it("reads filtered agenda history while stopped and projects affect only for enabled live sessions", async (t) => {
    const harness = await startApp({ providerFetch: MODEL_FETCH });
    t.after(() => stopApp(harness));
    await prepare(harness);
    const path = "/api/v1/sessions/s1";
    const get = (suffix: string) => fetch(harness.url + path + suffix, { headers: AUTH });
    const create = (affect: unknown) => postJson(harness.url, "/api/v1/sessions", { session: { ...SESSION, affect } });
    assert.equal((await create({ enabled: "true" })).status, 400);
    assert.equal((await create({ enabled: false })).status, 201);
    assert.deepEqual(await (await get("/agenda")).json(), { items: [] });
    assert.equal(Object.hasOwn(await (await get("")).json() as SessionDetailView, "affectStatus"), false);
    const store = createAgendaStore({ persistence: createFileAgendaPersistence({
      filePath: join(harness.dataDir, "sessions", "s1", "agenda.json"),
    }) });
    const [item] = await store.add([{ text: "Check the map" }, { text: "Study the sign" }]);
    await store.setStatus(item!.id, "done");
    for (const [query, count] of [["", 2], ["?status=all&limit=1", 1], ["?status=done", 1], ["?status=open", 1],
      ["?status=active", 0], ["?status=dropped", 0]] as const) {
      const response = await get("/agenda" + query);
      assert.equal(response.status, 200, query);
      assert.equal((await response.json() as AgendaListResponse).items.length, count, query);
    }
    for (const query of ["?status=closed", "?limit=0", "?limit=-1", "?limit=1.5", "?limit=9007199254740992"]) {
      assert.equal((await get("/agenda" + query)).status, 400, query);
    }
    const invalidUpdate = await fetch(harness.url + path, { method: "PUT",
      headers: { ...AUTH, "content-type": "application/json", "Idempotency-Key": "invalid-affect" },
      body: JSON.stringify({ session: { affect: false } }) });
    assert.equal(invalidUpdate.status, 400);
    const update = await fetch(harness.url + path, { method: "PUT", headers: { ...AUTH, "content-type": "application/json", "Idempotency-Key": "enable-affect" },
      body: JSON.stringify({ session: { affect: { enabled: true } } }) });
    assert.equal(update.status, 200, await update.text());
    assert.equal((await postJson(harness.url, path + "/start", {})).status, 200);
    await waitForIdle(harness);
    const detail = await (await get("")).json() as SessionDetailView;
    assert.ok(detail.affectStatus);
    assert.equal(detail.affectStatus.enabled, true);
    assert.deepEqual(detail.affectStatus.labels, ["steady"]);
  });

  it("creates, starts, pauses, resumes and stops a Session", async () => {
    const harness = await startApp({ providerFetch: MODEL_FETCH });
    try {
      await prepare(harness);
      assert.equal((await harness.app.specs.list()).length, 0);
      assert.equal((await harness.app.states.list()).length, 0);
      await createSession(harness);
      const list = await fetch(`${harness.url}/api/v1/sessions`, {
        headers: AUTH,
      });
      assert.equal(list.status, 200);
      const listBody = (await list.json()) as {
        items: Array<Record<string, unknown>>;
      };
      assert.equal(listBody.items[0]?.["sessionKey"], "s1");

      const started = await postJson(
        harness.url,
        "/api/v1/sessions/s1/start",
        {}
      );
      assert.equal(started.status, 200);
      assert.equal(
        ((await started.json()) as Record<string, unknown>).phase,
        "running"
      );

      const detailed = await fetch(`${harness.url}/api/v1/sessions/s1`, {
        headers: AUTH,
      });
      assert.equal(detailed.status, 200);
      const detail = (await detailed.json()) as Record<string, unknown>;
      assert.equal(
        (detail.state as Record<string, unknown>).phase,
        "running"
      );
      assert.equal(
        (detail.spec as Record<string, unknown>).sessionKey,
        "s1"
      );

      const nextMode = await postJson(
        harness.url,
        "/api/v1/sessions/s1/next-mode",
        { mode: "fast", reason: "operator check" }
      );
      assert.equal(nextMode.status, 200);
      const nextModeDefault = await postJson(
        harness.url,
        "/api/v1/sessions/s1/next-mode",
        { mode: "deliberate" }
      );
      assert.equal(nextModeDefault.status, 200);

      const paused = await postJson(
        harness.url,
        "/api/v1/sessions/s1/pause",
        { interrupt: true }
      );
      const pausedBody = (await paused.json()) as Record<string, unknown>;
      assert.equal(paused.status, 200, JSON.stringify(pausedBody));
      assert.equal(pausedBody.phase, "paused");
      const resumed = await postJson(
        harness.url,
        "/api/v1/sessions/s1/resume",
        {}
      );
      assert.equal(resumed.status, 200);
      assert.equal(
        ((await resumed.json()) as Record<string, unknown>).phase,
        "running"
      );
      const stopped = await postJson(
        harness.url,
        "/api/v1/sessions/s1/stop",
        {}
      );
      assert.equal(stopped.status, 200);
      assert.equal(
        ((await stopped.json()) as Record<string, unknown>).phase,
        "stopped"
      );

      const restarted = await postJson(
        harness.url,
        "/api/v1/sessions/s1/start",
        {}
      );
      assert.equal(restarted.status, 200);
      assert.equal(
        ((await restarted.json()) as Record<string, unknown>).phase,
        "running"
      );
    } finally {
      await stopApp(harness);
    }
  });

  it("uses the operator-declared world generation for new Sessions", async () => {
    const harness = await startApp({
      providerFetch: MODEL_FETCH,
      worldGeneration: "declared-generation-1",
    });
    try {
      await prepare(harness);
      await createSession(harness);
      const records = await harness.app.states.list();
      assert.equal(records.length, 1);
      assert.equal(records[0]?.world.generation, "declared-generation-1");
    } finally {
      await stopApp(harness);
    }
  });

  it("delivers operator messages and exposes read-only views", async () => {
    const harness = await startApp({ providerFetch: MODEL_FETCH });
    try {
      await prepare(harness);
      await createSession(harness);
      await postJson(harness.url, "/api/v1/sessions/s1/start", {});
      await waitForIdle(harness);

      const interrupted = await postJson(
        harness.url,
        "/api/v1/sessions/s1/interrupt",
        {}
      );
      assert.equal(interrupted.status, 409);
      assert.equal(errorCodeOf(await interrupted.json()), "no_active_run");

      const message = await postJson(
        harness.url,
        "/api/v1/sessions/s1/messages",
        { content: "please look around" }
      );
      assert.equal(message.status, 202);
      assert.equal(
        ((await message.json()) as Record<string, unknown>).accepted,
        true
      );

      let runs: Array<Record<string, unknown>> = [];
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const response = await fetch(
          `${harness.url}/api/v1/sessions/s1/runs`,
          { headers: AUTH }
        );
        const body = (await response.json()) as {
          items: Array<Record<string, unknown>>;
        };
        runs = body.items;
        if (
          runs.length > 0 &&
          ["completed", "failed", "interrupted"].includes(
            String(runs[0]!["status"])
          )
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(runs.length > 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const runId = String(runs[0]!["id"]);
      const runDetail = await fetch(
        `${harness.url}/api/v1/sessions/s1/runs/${runId}`,
        { headers: AUTH }
      );
      assert.equal(runDetail.status, 200);
      const runBody = (await runDetail.json()) as {
        run: Record<string, unknown>;
        transcript: unknown[];
        contextTrace: { available: boolean };
      };
      assert.equal(runBody.run.id, runId);
      assert.ok(runBody.transcript.length > 0);
      assert.equal(runBody.contextTrace.available, false);
      assert.equal(
        (runBody.run.usage as { available: boolean }).available,
        false
      );
      assert.ok(runBody.run.trigger !== undefined);

      const executions = await fetch(
        `${harness.url}/api/v1/sessions/s1/executions`,
        { headers: AUTH }
      );
      assert.equal(executions.status, 200);
      assert.deepEqual(
        ((await executions.json()) as { items: unknown[] }).items,
        []
      );

      const world = await fetch(`${harness.url}/api/v1/sessions/s1/world`, {
        headers: AUTH,
      });
      assert.equal(world.status, 200);
      const worldBody = (await world.json()) as Record<string, unknown>;
      assert.equal(worldBody.worldId, "world-1");

      const skills = await fetch(
        `${harness.url}/api/v1/sessions/s1/skills`,
        { headers: AUTH }
      );
      assert.equal(skills.status, 200);
      const skillsBody = (await skills.json()) as {
        items: Array<Record<string, unknown>>;
      };
      assert.ok(
        skillsBody.items.some((item) => item["skillId"] === "grid.move_step")
      );

      const workspace = await fetch(
        `${harness.url}/api/v1/sessions/s1/workspace`,
        { headers: AUTH }
      );
      assert.equal(workspace.status, 200);
      assert.deepEqual(await workspace.json(), { workspace: null, workspaces: [] });

      const reflexes = await fetch(
        `${harness.url}/api/v1/sessions/s1/reflexes`,
        { headers: AUTH }
      );
      assert.equal(reflexes.status, 200);
      assert.deepEqual(await reflexes.json(), { items: [] });
    } finally {
      await stopApp(harness);
    }
  });

  it("exposes empty views for a Session that has not started", async () => {
    const harness = await startApp({ providerFetch: MODEL_FETCH });
    try {
      await prepare(harness);
      const created = await postJson(harness.url, "/api/v1/sessions", {
        session: {
          ...SESSION,
          sessionKey: "s2",
          grants: { allowedNamespaces: [] },
        },
      });
      assert.equal(created.status, 201);

      for (const path of [
        "/api/v1/sessions/s2/runs",
        "/api/v1/sessions/s2/executions",
      ]) {
        const response = await fetch(`${harness.url}${path}`, {
          headers: AUTH,
        });
        assert.equal(response.status, 200);
        assert.deepEqual(
          ((await response.json()) as { items: unknown[] }).items,
          []
        );
      }
      const detail = await fetch(`${harness.url}/api/v1/sessions/s2`, {
        headers: AUTH,
      });
      assert.equal(detail.status, 200);
      const detailBody = (await detail.json()) as Record<string, unknown>;
      assert.equal(detailBody.driver, null);
      assert.equal(detailBody.mode, null);
      assert.deepEqual(detailBody.counters, {
        runsThisWindow: 0,
        activeRun: null,
        openExecutions: 0,
      });
      assert.equal(
        (detailBody.limits as Record<string, unknown>).maxRunsPerHour,
        120
      );
      const workspace = await fetch(
        `${harness.url}/api/v1/sessions/s2/workspace`,
        { headers: AUTH }
      );
      assert.deepEqual(await workspace.json(), { workspace: null, workspaces: [] });
      const skills = await fetch(
        `${harness.url}/api/v1/sessions/s2/skills`,
        { headers: AUTH }
      );
      assert.deepEqual(await skills.json(), { items: [] });
      const world = await fetch(`${harness.url}/api/v1/sessions/s2/world`, {
        headers: AUTH,
      });
      assert.equal(world.status, 200);

      const message = await postJson(
        harness.url,
        "/api/v1/sessions/s2/messages",
        { content: "hello" }
      );
      assert.equal(message.status, 409);
      assert.equal(errorCodeOf(await message.json()), "invalid_phase");
      const nextMode = await postJson(
        harness.url,
        "/api/v1/sessions/s2/next-mode",
        { mode: "fast" }
      );
      assert.equal(nextMode.status, 409);
      assert.equal(errorCodeOf(await nextMode.json()), "session_not_live");
      const runDetail = await fetch(
        `${harness.url}/api/v1/sessions/s2/runs/run-1`,
        { headers: AUTH }
      );
      assert.equal(runDetail.status, 409);
      assert.equal(errorCodeOf(await runDetail.json()), "session_not_live");
    } finally {
      await stopApp(harness);
    }
  });

  it("fails start when the Profile provider is missing or unkeyed", async () => {
    const harness = await startApp({ providerFetch: MODEL_FETCH });
    try {
      await prepare(harness);
      await harness.app.profiles.create({
        ...(profileDraft() as AgentProfileDraft),
        profileId: "missing-provider",
        models: {
          provider: { providerId: "absent" },
          fast: "fast",
          deliberate: "deliberate",
        },
      });
      await harness.app.profiles.create({
        ...(profileDraft() as AgentProfileDraft),
        profileId: "deep-profile",
        models: {
          provider: { providerId: "deepseek" },
          fast: "fast",
          deliberate: "deliberate",
        },
      });
      await harness.app.providers.create({
        providerId: "deepseek",
        kind: "deepseek",
        baseUrl: "https://example.test/v1",
      });
      for (const [key, profileId, status] of [
        ["s3", "missing-provider", 404],
        ["s4", "deep-profile", 400],
      ] as const) {
        const created = await postJson(harness.url, "/api/v1/sessions", {
          session: { ...SESSION, sessionKey: key, profileId },
        });
        assert.equal(created.status, 201);
        const started = await postJson(
          harness.url,
          `/api/v1/sessions/${key}/start`,
          {}
        );
        assert.equal(started.status, status, key);
      }
    } finally {
      await stopApp(harness);
    }
  });

  it("starts Sessions with keyless, overridden or header-bearing providers", async () => {
    const harness = await startApp({ providerFetch: MODEL_FETCH });
    try {
      await prepare(harness);
      await harness.app.providers.create(
        {
          providerId: "with-headers",
          kind: "openai-compatible",
          baseUrl: "https://example.test/v1",
          extraHeaders: { "x-team": "alpha" },
        },
        { apiKey: "sk-headers" }
      );
      await harness.app.profiles.create({
        ...(profileDraft() as AgentProfileDraft),
        profileId: "no-key",
      });
      await harness.app.profiles.create({
        ...(profileDraft() as AgentProfileDraft),
        profileId: "base-url",
        models: {
          provider: {
            providerId: "with-headers",
            baseUrl: "https://override.test/v1",
          },
          fast: "fast",
          deliberate: "deliberate",
        },
      });
      await harness.app.profiles.setSecret("base-url", {
        apiKey: "sk-headers",
      });
      for (const [key, profileId] of [
        ["s5", "no-key"],
        ["s6", "base-url"],
      ] as const) {
        const created = await postJson(harness.url, "/api/v1/sessions", {
          session: { ...SESSION, sessionKey: key, profileId },
        });
        assert.equal(created.status, 201);
        const started = await postJson(
          harness.url,
          `/api/v1/sessions/${key}/start`,
          {}
        );
        assert.equal(started.status, 200, key);
      }
    } finally {
      await stopApp(harness);
    }
  });

  it("serializes concurrent start requests", async () => {
    const harness = await startApp({ providerFetch: MODEL_FETCH });
    try {
      await prepare(harness);
      await createSession(harness);
      const [first, second] = await Promise.all([
        postJson(harness.url, "/api/v1/sessions/s1/start", {}, "start-a"),
        postJson(harness.url, "/api/v1/sessions/s1/start", {}, "start-b"),
      ]);
      const statuses = [first.status, second.status].sort();
      assert.deepEqual(statuses, [200, 409]);
      const detail = await fetch(`${harness.url}/api/v1/sessions/s1`, {
        headers: AUTH,
      });
      const body = (await detail.json()) as Record<string, unknown>;
      assert.equal(
        (body.state as Record<string, unknown>).phase,
        "running"
      );
    } finally {
      await stopApp(harness);
    }
  });

  it("rejects an invalid Session create body with 400", async () => {
    const harness = await startApp({ providerFetch: MODEL_FETCH });
    try {
      for (const body of [{}, { session: "bad" }]) {
        const response = await postJson(
          harness.url,
          "/api/v1/sessions",
          body
        );
        assert.equal(response.status, 400);
        assert.equal(errorCodeOf(await response.json()), "invalid_body");
      }
    } finally {
      await stopApp(harness);
    }
  });

  it("rejects unknown sessions and invalid message input", async () => {
    const harness = await startApp({ providerFetch: MODEL_FETCH });
    try {
      const missing = await fetch(`${harness.url}/api/v1/sessions/missing`, {
        headers: AUTH,
      });
      assert.equal(missing.status, 404);
      assert.equal(errorCodeOf(await missing.json()), "session_not_found");

      await prepare(harness);
      await createSession(harness);
      await postJson(harness.url, "/api/v1/sessions/s1/start", {});
      const empty = await postJson(
        harness.url,
        "/api/v1/sessions/s1/messages",
        { content: "" }
      );
      assert.equal(empty.status, 400);
      assert.equal(errorCodeOf(await empty.json()), "invalid_input");
      const invalidMode = await postJson(
        harness.url,
        "/api/v1/sessions/s1/next-mode",
        { mode: "turbo" }
      );
      assert.equal(invalidMode.status, 400);
    } finally {
      await stopApp(harness);
    }
  });

  it("stops a Session promptly while an active Run is waiting on the model", async () => {
    let modelStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      modelStarted = resolve;
    });
    let aborted = false;
    const slowFetch: typeof fetch = (_input, init) => {
      modelStarted();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          },
          { once: true }
        );
      });
    };
    const harness = await startApp({ providerFetch: slowFetch });
    try {
      await prepare(harness);
      await createSession(harness);
      const startRes = await postJson(harness.url, "/api/v1/sessions/s1/start", {});
      assert.equal(startRes.status, 200);
      await started;
      const stopRes = await postJson(harness.url, "/api/v1/sessions/s1/stop", {});
      assert.equal(stopRes.status, 200);
      const stopBody = (await stopRes.json()) as Record<string, unknown>;
      assert.equal(stopBody.phase, "stopped");
      assert.equal(aborted, true);
      const detailRes = await fetch(`${harness.url}/api/v1/sessions/s1`, {
        headers: AUTH,
      });
      const detailBody = (await detailRes.json()) as {
        state?: { phase?: string; briefDelivered?: boolean };
      };
      assert.equal(detailBody.state?.phase, "stopped");
      assert.equal(detailBody.state?.briefDelivered, false);
    } finally {
      await stopApp(harness);
    }
  });

  it("preserves the active Driver when a non-interrupting pause fails with run_active", async () => {
    const now = { value: 1_000 };
    let modelStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      modelStarted = resolve;
    });
    const slowFetch: typeof fetch = (_input, init) => {
      modelStarted();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new Error("aborted")),
          { once: true }
        );
      });
    };
    const harness = await startApp({
      providerFetch: slowFetch,
      clock: () => now.value,
    });
    try {
      await prepare(harness);
      await createSession(harness);
      const startRes = await postJson(
        harness.url,
        "/api/v1/sessions/s1/start",
        {}
      );
      assert.equal(startRes.status, 200);
      await started;
      setTimeout(() => {
        now.value += 35_000;
      }, 20);
      const pauseRes = await postJson(
        harness.url,
        "/api/v1/sessions/s1/pause",
        { interrupt: false }
      );
      assert.equal(pauseRes.status, 409);
      assert.equal(errorCodeOf(await pauseRes.json()), "run_active");
      const detailRes = await fetch(`${harness.url}/api/v1/sessions/s1`, {
        headers: AUTH,
      });
      const detailBody = (await detailRes.json()) as {
        state?: { phase?: string };
        driver?: { active?: boolean } | null;
      };
      assert.equal(detailBody.state?.phase, "running");
      assert.equal(detailBody.driver?.active, true);
      const stopRes = await postJson(
        harness.url,
        "/api/v1/sessions/s1/stop",
        {}
      );
      assert.equal(stopRes.status, 200);
    } finally {
      await stopApp(harness);
    }
  });

  it("interrupts an in-flight Run and delivers an operator message atomically when interrupt is true", async () => {
    let callIndex = 0;
    let firstAborted = false;
    let notifyFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      notifyFirstStarted = resolve;
    });
    let secondRequestText = "";
    let notifySecondCompleted!: () => void;
    const secondCompleted = new Promise<void>((resolve) => {
      notifySecondCompleted = resolve;
    });

    const scriptedFetch: typeof fetch = (_input, init) => {
      callIndex += 1;
      if (callIndex === 1) {
        notifyFirstStarted();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              firstAborted = true;
              reject(init.signal?.reason ?? new Error("aborted"));
            },
            { once: true }
          );
        });
      }
      secondRequestText = typeof init?.body === "string" ? init.body : "";
      notifySecondCompleted();
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: "cmpl-2",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "received suggestion" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );
    };

    const harness = await startApp({ providerFetch: scriptedFetch });
    try {
      await prepare(harness);
      await createSession(harness);
      const startRes = await postJson(
        harness.url,
        "/api/v1/sessions/s1/start",
        {}
      );
      assert.equal(startRes.status, 200);
      await firstStarted;

      const msgRes = await postJson(
        harness.url,
        "/api/v1/sessions/s1/messages",
        { content: "check the north cave", interrupt: true }
      );
      assert.equal(msgRes.status, 202);
      const msgBody = (await msgRes.json()) as {
        accepted?: boolean;
        trigger?: string;
        annotation?: string;
        interruptedRunId?: string;
      };
      assert.equal(msgBody.accepted, true);
      assert.equal(msgBody.trigger, "user_input");
      assert.equal(msgBody.annotation, "operator_message");
      assert.equal(typeof msgBody.interruptedRunId, "string");
      assert.equal(firstAborted, true);

      await secondCompleted;
      assert.match(secondRequestText, /check the north cave/);

      const stopRes = await postJson(
        harness.url,
        "/api/v1/sessions/s1/stop",
        {}
      );
      assert.equal(stopRes.status, 200);
    } finally {
      await stopApp(harness);
    }
  });

  it("defaults deliberate reasoning effort to low for deepseek providers when unset", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    let notifyFirstCall!: () => void;
    const firstCallSeen = new Promise<void>((resolve) => {
      notifyFirstCall = resolve;
    });
    const capturingFetch: typeof fetch = async (_input, init) => {
      if (typeof init?.body === "string") {
        seenBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        notifyFirstCall();
      }
      return MODEL_FETCH(_input, init);
    };
    const harness = await startApp({ providerFetch: capturingFetch });
    try {
      await prepare(harness);
      // Register a deepseek provider with no explicit reasoningEffort
      await harness.app.providers.create(
        {
          providerId: "ds-default-low",
          kind: "deepseek",
          baseUrl: "https://api.deepseek.com",
        },
        { apiKey: "sk-test-key" }
      );
      await harness.app.profiles.create({
        ...(profileDraft() as AgentProfileDraft),
        profileId: "p-ds-low",
        displayName: "DS Low",
        models: {
          provider: { providerId: "ds-default-low" },
          fast: "deepseek-chat",
          deliberate: "deepseek-chat",
        },
      });
      const sessRes = await postJson(harness.url, "/api/v1/sessions", {
        session: {
          ...SESSION,
          sessionKey: "s-ds-low",
          profileId: "p-ds-low",
          worldKey: "w-ds-low",
        },
      });
      assert.equal(sessRes.status, 201);
      const startRes = await postJson(
        harness.url,
        "/api/v1/sessions/s-ds-low/start",
        {}
      );
      assert.equal(startRes.status, 200);
      await firstCallSeen;
      const firstBody = seenBodies[0]!;
      assert.deepEqual(firstBody.thinking, { type: "enabled" });
      assert.equal(firstBody.reasoning_effort, "low");
      await postJson(harness.url, "/api/v1/sessions/s-ds-low/stop", {});
    } finally {
      await stopApp(harness);
    }
  });
});
