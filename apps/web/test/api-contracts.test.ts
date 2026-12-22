import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "@ludensagent/web/api/client";
import { jsonResponse, recorder } from "./api-helpers";
import { healthSample, sampleBodyFor } from "./api-samples";

describe("api client endpoint contracts", () => {
  it("covers every read endpoint's method and path", async () => {
    const { calls, fetchImpl } = recorder((call) =>
      jsonResponse(sampleBodyFor(call.url, call.init.method ?? "GET"))
    );
    const api = createApiClient({ fetch: fetchImpl });
    const reads: readonly {
      readonly name: string;
      readonly call: () => Promise<unknown>;
      readonly method: string;
      readonly url: string;
    }[] = [
      { name: "adapters", call: () => api.listAdapters({ limit: 5, cursor: "c" }), method: "GET", url: "/api/v1/adapters?limit=5&cursor=c" },
      { name: "adapter detail", call: () => api.getAdapter("pkg"), method: "GET", url: "/api/v1/adapters/pkg" },
      { name: "connection schema", call: () => api.connectionSchema("pkg"), method: "GET", url: "/api/v1/adapters/pkg/connection-schema" },
      { name: "providers", call: () => api.listProviders(), method: "GET", url: "/api/v1/providers" },
      { name: "provider detail", call: () => api.getProvider("local"), method: "GET", url: "/api/v1/providers/local" },
      { name: "profiles", call: () => api.listProfiles(), method: "GET", url: "/api/v1/profiles" },
      { name: "profile detail", call: () => api.getProfile("alpha"), method: "GET", url: "/api/v1/profiles/alpha" },
      { name: "sessions", call: () => api.listSessions(), method: "GET", url: "/api/v1/sessions" },
      { name: "session detail", call: () => api.getSession("alpha"), method: "GET", url: "/api/v1/sessions/alpha" },
      { name: "runs", call: () => api.listRuns("alpha"), method: "GET", url: "/api/v1/sessions/alpha/runs" },
      { name: "runs with an empty cursor", call: () => api.listRuns("alpha", { cursor: "" }), method: "GET", url: "/api/v1/sessions/alpha/runs" },
      { name: "run detail", call: () => api.getRun("alpha", "run-1"), method: "GET", url: "/api/v1/sessions/alpha/runs/run-1" },
      { name: "executions", call: () => api.listExecutions("alpha"), method: "GET", url: "/api/v1/sessions/alpha/executions" },
      { name: "world", call: () => api.getWorld("alpha"), method: "GET", url: "/api/v1/sessions/alpha/world" },
      { name: "skills", call: () => api.listSkills("alpha"), method: "GET", url: "/api/v1/sessions/alpha/skills" },
      { name: "skill activity", call: () => api.getSkillActivity("alpha"), method: "GET", url: "/api/v1/sessions/alpha/skill-activity" },
      { name: "skill metrics default", call: () => api.getSkillMetrics("alpha"), method: "GET", url: "/api/v1/sessions/alpha/skill-metrics" },
      { name: "skill metrics filtered", call: () => api.getSkillMetrics("alpha", { scope: "current", runId: "run-1", failureLimit: 50 }), method: "GET", url: "/api/v1/sessions/alpha/skill-metrics?scope=current&runId=run-1&failureLimit=50" },
      { name: "workspace", call: () => api.getWorkspace("alpha"), method: "GET", url: "/api/v1/sessions/alpha/workspace" },
      { name: "agenda default", call: () => api.getAgenda("alpha"), method: "GET", url: "/api/v1/sessions/alpha/agenda" },
      { name: "agenda filtered", call: () => api.getAgenda("alpha", { status: "open", limit: 10 }), method: "GET", url: "/api/v1/sessions/alpha/agenda?status=open&limit=10" },
      { name: "affect", call: () => api.getAffect("alpha"), method: "GET", url: "/api/v1/sessions/alpha/affect" },
      { name: "reflexes", call: () => api.listReflexes("alpha"), method: "GET", url: "/api/v1/sessions/alpha/reflexes" },
      { name: "reflex activity", call: () => api.getReflexActivity("alpha"), method: "GET", url: "/api/v1/sessions/alpha/reflex-activity" },
      { name: "session evaluation", call: () => api.getSessionEvaluation("alpha"), method: "GET", url: "/api/v1/sessions/alpha/evaluation" },
      { name: "audit", call: () => api.listAudit(), method: "GET", url: "/api/v1/audit" },
    ];

    const results: { name: string; method: string; url: string }[] = [];
    for (const read of reads) {
      await read.call();
      const call = calls.at(-1)!;
      results.push({
        name: read.name,
        method: String(call.init.method),
        url: call.url,
      });
    }
    expect(results).toEqual(
      reads.map(({ name, method, url }) => ({ name, method, url }))
    );
  });

  it("covers every write endpoint's body, query and idempotency", async () => {
    const { calls, fetchImpl } = recorder((call) =>
      jsonResponse(sampleBodyFor(call.url, call.init.method ?? "POST"))
    );
    const api = createApiClient({ fetch: fetchImpl });
    const provider = {
      providerId: "local",
      kind: "openai-compatible" as const,
      baseUrl: "http://127.0.0.1:8011/v1",
    };
    const profile = {
      profileId: "alpha",
      displayName: "Alpha",
      persona: "",
      models: {
        provider: { providerId: "local" },
        fast: "fast",
        deliberate: "deep",
      },
      memoryScope: "per_world" as const,
    };
    const session = {
      sessionKey: "alpha",
      profileId: "alpha",
      profileRevision: 1,
      packageId: "ludens.gridworld",
      connection: { seed: 1 },
      worldKey: "world",
      limits: {},
      grants: { allowedNamespaces: ["gridworld"] },
      driver: { idleHeartbeatSeconds: 0 },
    };

    await api.disableAdapter("pkg");
    await api.uninstallAdapter("pkg");
    await api.createProvider(provider, { apiKey: "sk" });
    await api.updateProvider("local", 1, provider, { apiKey: "sk" });
    await api.deleteProvider("local");
    await api.deleteProvider("local", 2);
    await api.checkProvider("local", "fast");
    await api.createProfile(profile, { apiKey: "sk" });
    await api.deleteProfile("alpha");
    await api.createSession(session);
    await api.startSession("alpha");
    await api.pauseSession("alpha");
    await api.pauseSession("alpha", true);
    await api.resumeSession("alpha");
    await api.stopSession("alpha");
    await api.sendSessionMessage("alpha", "hello");
    const interruptAccepted = await api.sendSessionMessage("alpha", "urgent", {
      interrupt: true,
    });
    expect(interruptAccepted.accepted).toBe(true);
    await api.setNextMode("alpha", "fast");
    await api.setNextMode("alpha", "deliberate", "operator");
    await api.interruptSession("alpha");
    await api.interruptSession("alpha", "operator");
    await api.updateAffect("alpha", { frustration: 0.75, curiosity: 0.5 });
    await api.runSessionEvaluation("alpha", { mode: "live_memory" });

    const summary = calls.map((call) => ({
      method: call.init.method,
      url: call.url,
      key: (call.init.headers as Record<string, string>)["idempotency-key"],
      body:
        typeof call.init.body === "string"
          ? (JSON.parse(call.init.body) as unknown)
          : undefined,
    }));

    expect(summary.map(({ method, url }) => ({ method, url }))).toEqual([
      { method: "POST", url: "/api/v1/adapters/pkg/disable" },
      { method: "POST", url: "/api/v1/adapters/pkg/uninstall" },
      { method: "POST", url: "/api/v1/providers" },
      { method: "PUT", url: "/api/v1/providers/local" },
      { method: "DELETE", url: "/api/v1/providers/local" },
      { method: "DELETE", url: "/api/v1/providers/local?revision=2" },
      { method: "POST", url: "/api/v1/providers/local/check" },
      { method: "POST", url: "/api/v1/profiles" },
      { method: "DELETE", url: "/api/v1/profiles/alpha" },
      { method: "POST", url: "/api/v1/sessions" },
      { method: "POST", url: "/api/v1/sessions/alpha/start" },
      { method: "POST", url: "/api/v1/sessions/alpha/pause" },
      { method: "POST", url: "/api/v1/sessions/alpha/pause" },
      { method: "POST", url: "/api/v1/sessions/alpha/resume" },
      { method: "POST", url: "/api/v1/sessions/alpha/stop" },
      { method: "POST", url: "/api/v1/sessions/alpha/messages" },
      { method: "POST", url: "/api/v1/sessions/alpha/messages" },
      { method: "POST", url: "/api/v1/sessions/alpha/next-mode" },
      { method: "POST", url: "/api/v1/sessions/alpha/next-mode" },
      { method: "POST", url: "/api/v1/sessions/alpha/interrupt" },
      { method: "POST", url: "/api/v1/sessions/alpha/interrupt" },
      { method: "PUT", url: "/api/v1/sessions/alpha/affect" },
      { method: "POST", url: "/api/v1/sessions/alpha/evaluation/run" },
    ]);
    expect(summary.every((entry) => typeof entry.key === "string")).toBe(true);
    expect(summary[0]!.body).toBeUndefined();
    expect(summary[2]!.body).toEqual({
      provider,
      secret: { apiKey: "sk" },
    });
    expect(summary[3]!.body).toMatchObject({ revision: 1, provider });
    expect(summary[6]!.body).toEqual({ model: "fast" });
    expect(summary[9]!.body).toEqual({ session });
    expect(summary[11]!.body).toEqual({});
    expect(summary[12]!.body).toEqual({ interrupt: true });
    expect(summary[15]!.body).toEqual({ content: "hello" });
    expect(summary[16]!.body).toEqual({ content: "urgent", interrupt: true });
    expect(summary[17]!.body).toEqual({ mode: "fast" });
    expect(summary[18]!.body).toEqual({
      mode: "deliberate",
      reason: "operator",
    });
    expect(summary[19]!.body).toEqual({});
    expect(summary[20]!.body).toEqual({ reason: "operator" });
    expect(summary[21]!.body).toEqual({
      vector: { frustration: 0.75, curiosity: 0.5 },
    });
    expect(summary[22]!.body).toEqual({ mode: "live_memory" });
  });

  it("rejects empty success bodies and malformed error bodies", async () => {
    let mode: "empty" | "odd" | "blank" = "empty";
    const { fetchImpl } = recorder(() => {
      if (mode === "empty") {
        return new Response(null, { status: 204 });
      }
      if (mode === "blank") {
        return new Response("", { status: 500 });
      }
      return jsonResponse({ error: { code: 42, message: "bad" } }, 400);
    });
    const api = createApiClient({ fetch: fetchImpl });

    await expect(api.stopSession("alpha")).rejects.toMatchObject({
      status: 204,
      code: "invalid_response",
    });

    mode = "odd";
    await expect(api.health()).rejects.toMatchObject({
      status: 400,
      code: "invalid_response",
    });

    mode = "blank";
    await expect(api.health()).rejects.toMatchObject({
      status: 500,
      code: "invalid_response",
    });
  });

  it("omits secret fields when no secret is supplied", async () => {
    const { calls, fetchImpl } = recorder((call) =>
      jsonResponse(sampleBodyFor(call.url, call.init.method ?? "POST"))
    );
    const api = createApiClient({ fetch: fetchImpl });
    const provider = {
      providerId: "local",
      kind: "openai-compatible" as const,
      baseUrl: "http://127.0.0.1:8011/v1",
    };
    const profile = {
      profileId: "alpha",
      displayName: "Alpha",
      persona: "",
      models: {
        provider: { providerId: "local" },
        fast: "fast",
        deliberate: "deep",
      },
      memoryScope: "per_world" as const,
    };

    await api.createProvider(provider);
    await api.updateProvider("local", 1, provider);
    await api.createProfile(profile);
    await api.updateProfile("alpha", 1, profile);

    const bodies = calls.map(
      (call) => JSON.parse(String(call.init.body)) as Record<string, unknown>
    );
    expect(bodies).toHaveLength(4);
    expect(bodies.every((body) => !("secret" in body))).toBe(true);
  });

  it("maps a non-Error transport rejection", async () => {
    const fetchImpl = (async () => {
      throw "offline";
    }) as unknown as typeof fetch;
    const api = createApiClient({ fetch: fetchImpl });
    await expect(api.health()).rejects.toMatchObject({
      status: 0,
      code: "network_error",
      message: "offline",
    });
  });

  it("rejects an error body whose error field is not an object", async () => {
    const { fetchImpl } = recorder(() => jsonResponse({ error: "bad" }, 400));
    const api = createApiClient({ fetch: fetchImpl });
    await expect(api.health()).rejects.toMatchObject({
      status: 400,
      code: "invalid_response",
    });
  });

  it("uses the global fetch when no implementation is supplied", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      calls.push(String(input));
      return jsonResponse(healthSample);
    });
    try {
      const api = createApiClient();
      await expect(api.health()).resolves.toMatchObject({ status: "ok" });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls).toEqual(["/api/v1/health"]);
  });

  it("uses the error code as the message when the server omits one", async () => {
    const { fetchImpl } = recorder(() =>
      jsonResponse({ error: { code: "gate_timeout" } }, 409)
    );
    const api = createApiClient({ fetch: fetchImpl });
    await expect(api.health()).rejects.toMatchObject({
      code: "gate_timeout",
      message: "gate_timeout",
    });
  });
});
