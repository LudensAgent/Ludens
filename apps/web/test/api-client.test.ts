import { describe, expect, it, vi } from "vitest";
import {
  ApiError,
  createApiClient,
  isApiError,
} from "@ludensagent/web/api/client";
import { jsonResponse, recorder } from "./api-helpers";
import {
  healthSample,
  operationSample,
  profileSample,
  sampleBodyFor,
} from "./api-samples";

describe("api client", () => {
  it("reads the health endpoint without a credential or idempotency key", async () => {
    const { calls, fetchImpl } = recorder(() => jsonResponse(healthSample));
    const api = createApiClient({ fetch: fetchImpl });
    const health = await api.health();

    expect(health.status).toBe("ok");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/v1/health");
    expect(calls[0]!.init.method).toBe("GET");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
    expect(headers["idempotency-key"]).toBeUndefined();
  });

  it("uses the stored token and a per-request override", async () => {
    const { calls, fetchImpl } = recorder(() => jsonResponse(healthSample));
    const api = createApiClient({
      fetch: fetchImpl,
      getToken: () => "stored-token",
    });
    await api.health();
    await api.health({ token: "override-token" });

    const first = calls[0]!.init.headers as Record<string, string>;
    const second = calls[1]!.init.headers as Record<string, string>;
    expect(first.authorization).toBe("Bearer stored-token");
    expect(second.authorization).toBe("Bearer override-token");
    expect(calls.every((call) => !call.url.includes("token"))).toBe(true);
  });

  it("adds an idempotency key to every write and reuses an explicit key", async () => {
    let next = 0;
    const { calls, fetchImpl } = recorder((call) =>
      jsonResponse(sampleBodyFor(call.url, call.init.method ?? "POST"))
    );
    const api = createApiClient({
      fetch: fetchImpl,
      generateIdempotencyKey: () => `key-${++next}`,
    });

    await api.installAdapter("ludens.gridworld");
    await api.enableAdapter("ludens.gridworld", { idempotencyKey: "same-key" });
    await api.upgradeAdapter("ludens.gridworld", { idempotencyKey: "upgrade-key" });
    await api.retryAdapter("ludens.gridworld", { idempotencyKey: "same-key" });
    await api.planAdapter("ludens.gridworld");

    const headers = calls.map(
      (call) => call.init.headers as Record<string, string>
    );
    expect(calls.map((call) => call.init.method)).toEqual([
      "POST",
      "POST",
      "POST",
      "POST",
      "POST",
    ]);
    expect(headers.map((header) => header["idempotency-key"])).toEqual([
      "key-1",
      "same-key",
      "upgrade-key",
      "same-key",
      "key-2",
    ]);
    expect(calls.map((call) => call.url)).toEqual([
      "/api/v1/adapters/ludens.gridworld/install",
      "/api/v1/adapters/ludens.gridworld/enable",
      "/api/v1/adapters/ludens.gridworld/upgrade",
      "/api/v1/adapters/ludens.gridworld/retry",
      "/api/v1/adapters/ludens.gridworld/plan",
    ]);
  });

  it("encodes pagination and path parameters", async () => {
    const { calls, fetchImpl } = recorder(() =>
      jsonResponse({ items: [], nextCursor: "next" })
    );
    const api = createApiClient({ fetch: fetchImpl });
    const page = await api.listRuns("session one", { limit: 20, cursor: "a/b" });

    expect(page.nextCursor).toBe("next");
    expect(calls[0]!.url).toBe(
      "/api/v1/sessions/session%20one/runs?limit=20&cursor=a%2Fb"
    );
  });

  it("sends profile revisions, secrets and the delete revision guard", async () => {
    const { calls, fetchImpl } = recorder((call) =>
      call.init.method === "DELETE"
        ? jsonResponse({ removed: true })
        : jsonResponse(profileSample)
    );
    const api = createApiClient({ fetch: fetchImpl });
    const draft = {
      profileId: "alpha",
      displayName: "Alpha",
      persona: "Calm.",
      models: {
        provider: { providerId: "local" },
        fast: "fast-model",
        deliberate: "deep-model",
        fastTemplate: { maxModelCalls: 3, maxToolCalls: 9 },
      },
      memoryScope: "per_world" as const,
    };

    await api.updateProfile("alpha", 1, draft, { apiKey: "sk-test" });
    await api.deleteProfile("alpha", 1);

    const update = JSON.parse(String(calls[0]!.init.body)) as Record<
      string,
      unknown
    >;
    expect(update).toMatchObject({
      revision: 1,
      profile: { profileId: "alpha" },
      secret: { apiKey: "sk-test" },
    });
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/json");
    expect(calls[1]!.url).toBe("/api/v1/profiles/alpha?revision=1");
  });

  it("updates a Session spec with PUT and deletes the Session with DELETE", async () => {
    const { calls, fetchImpl } = recorder((call) =>
      jsonResponse(
        call.init.method === "DELETE"
          ? { removed: true }
          : sampleBodyFor(call.url, call.init.method ?? "PUT")
      )
    );
    const api = createApiClient({
      fetch: fetchImpl,
      generateIdempotencyKey: () => "session-edit-key",
    });
    const session = {
      connection: { seed: 1 },
      limits: { maxRunsPerHour: 10 },
      grants: { allowedNamespaces: ["gridworld"] },
      driver: { idleHeartbeatSeconds: 120 },
    };
    const state = await api.updateSession("alpha", 3, session);
    const removed = await api.deleteSession("alpha");

    expect(state.sessionKey).toBe("alpha");
    expect(removed.removed).toBe(true);
    expect(calls[0]!.init.method).toBe("PUT");
    expect(calls[0]!.url).toBe("/api/v1/sessions/alpha");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      revision: 3,
      session,
    });
    expect(calls[1]!.init.method).toBe("DELETE");
    expect(calls[1]!.url).toBe("/api/v1/sessions/alpha");
    const headers = calls[1]!.init.headers as Record<string, string>;
    expect(headers["idempotency-key"]).toBe("session-edit-key");
  });

  it("omits an absent Session revision from the PUT body", async () => {
    const { calls, fetchImpl } = recorder((call) =>
      jsonResponse(sampleBodyFor(call.url, call.init.method ?? "PUT"))
    );
    const api = createApiClient({
      fetch: fetchImpl,
      generateIdempotencyKey: () => "session-edit-key",
    });
    await api.updateSession("alpha", undefined, {
      limits: { maxRunsPerHour: 4 },
    });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      session: { limits: { maxRunsPerHour: 4 } },
    });
  });


  it("lists and reads LLM traces on demand", async () => {
    const { calls, fetchImpl } = recorder((call) =>
      jsonResponse(sampleBodyFor(call.url, call.init.method ?? "GET"))
    );
    const api = createApiClient({ fetch: fetchImpl });
    const traces = await api.listLlmTraces("alpha", 20);
    const detail = await api.getLlmTrace("alpha", "mcall_1");
    expect(traces.items).toHaveLength(1);
    expect(traces.items[0]!.callId).toBe("mcall_1");
    expect(detail.summary.callId).toBe("mcall_1");
    expect(calls[0]!.url).toBe(
      "/api/v1/sessions/alpha/llm-traces?limit=20"
    );
    expect(calls[1]!.url).toBe(
      "/api/v1/sessions/alpha/llm-traces/mcall_1"
    );
  });

  it("maps domain errors to ApiError with status, code and details", async () => {
    const { fetchImpl } = recorder(() =>
      jsonResponse(
        {
          error: {
            code: "revision_conflict",
            message: "profile alpha is at revision 3",
            details: { revision: 3 },
          },
        },
        409
      )
    );
    const api = createApiClient({ fetch: fetchImpl });

    await expect(
      api.updateProfile("alpha", 1, {
        profileId: "alpha",
        displayName: "Alpha",
        persona: "",
        models: {
          provider: { providerId: "local" },
          fast: "fast",
          deliberate: "deep",
        },
        memoryScope: "per_world",
      })
    ).rejects.toMatchObject({
      name: "ApiError",
      status: 409,
      code: "revision_conflict",
      details: { revision: 3 },
    });
  });

  it("reports malformed success bodies as invalid_response", async () => {
    const { fetchImpl } = recorder(() =>
      new Response("{not json", {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    const api = createApiClient({ fetch: fetchImpl });

    await expect(api.health()).rejects.toMatchObject({
      status: 200,
      code: "invalid_response",
    });
  });

  it("maps transport failures to network_error", async () => {
    const fetchImpl = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const api = createApiClient({ fetch: fetchImpl });

    const failure: unknown = await api.health().catch((error: unknown) => error);
    expect(isApiError(failure)).toBe(true);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ status: 0, code: "network_error" });
  });

  it("preserves an abort instead of converting it to a control plane error", async () => {
    const fetchImpl = (async () => {
      throw new DOMException("aborted", "AbortError");
    }) as typeof fetch;
    const api = createApiClient({ fetch: fetchImpl });
    const controller = new AbortController();

    await expect(
      api.health({ signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("reports a 401 to the shell and still throws", async () => {
    const onUnauthorized = vi.fn();
    const { fetchImpl } = recorder(() =>
      jsonResponse({ error: { code: "unauthorized", message: "bad token" } }, 401)
    );
    const api = createApiClient({ fetch: fetchImpl, onUnauthorized });

    await expect(api.health()).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("does not report a successful request as unauthorized", async () => {
    const onUnauthorized = vi.fn();
    const { fetchImpl } = recorder(() => jsonResponse(healthSample));
    const api = createApiClient({ fetch: fetchImpl, onUnauthorized });
    await api.health();
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("falls back to a generated key when crypto.randomUUID is unavailable", async () => {
    const { calls, fetchImpl } = recorder(() =>
      jsonResponse({ operationId: "op", status: "running" }, 202)
    );
    const api = createApiClient({ fetch: fetchImpl });
    vi.stubGlobal("crypto", undefined);
    try {
      await api.installAdapter("pkg");
    } finally {
      vi.unstubAllGlobals();
    }
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["idempotency-key"]).toMatch(/^console-\d+-[0-9a-f]+$/);
  });

  it("requests an SSE ticket with the ticket scope", async () => {
    const { calls, fetchImpl } = recorder(() =>
      jsonResponse({ ticket: "t", expiresAt: 1, sessions: ["alpha"] })
    );
    const api = createApiClient({ fetch: fetchImpl });
    const ticket = await api.issueStreamTicket(["alpha"]);

    expect(ticket.ticket).toBe("t");
    expect(calls[0]!.url).toBe("/api/v1/stream-ticket");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      sessions: ["alpha"],
    });
  });

  it("fetches Session voxel map summary and region with encoded query parameters", async () => {
    const { calls, fetchImpl } = recorder((call) =>
      jsonResponse(sampleBodyFor(call.url, call.init.method ?? "GET"))
    );
    const api = createApiClient({ fetch: fetchImpl });

    const summary = await api.getSessionVoxelSummary("session one");
    expect(summary.schemaVersion).toBe(2);
    expect(summary.scopes).toHaveLength(1);

    const region = await api.getSessionVoxelRegion("session one", {
      worldId: "world",
      dimension: "overworld",
      bounds: { minX: -16, maxX: 32, minY: 64, maxY: 79, minZ: -16, maxZ: 32 },
      limitPreset: "standard",
    });
    expect(region.stats.observedCells).toBe(1);
    expect(calls[0]!.url).toBe("/api/v1/sessions/session%20one/voxel-map/summary");
    expect(calls[1]!.url).toBe(
      "/api/v1/sessions/session%20one/voxel-map/region?worldId=world&dimension=overworld&minX=-16&maxX=32&minY=64&maxY=79&minZ=-16&maxZ=32&limitPreset=standard"
    );
  });
});
