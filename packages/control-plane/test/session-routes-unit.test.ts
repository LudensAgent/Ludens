import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { AdapterCatalog } from "@ludensagent/composition/packages";
import type { SessionDriver } from "@ludensagent/composition/driver";
import type { SessionService } from "@ludensagent/composition/session-service";
import type { SessionStateRecord } from "@ludensagent/composition/session-state";
import type { DeploymentStores } from "@ludensagent/composition/stores";
import {
  createRouteTable,
  HttpError,
  type RequestContext,
} from "@ludensagent/control-plane/http";
import {
  createSessionRoutes,
  sanitizeOperatorError,
} from "@ludensagent/control-plane/session-routes";

const STATE: SessionStateRecord = {
  sessionKey: "s1",
  phase: "running",
  coreSessionId: "ses_1",
  profileId: "alpha",
  profileRevision: 1,
  packageId: "pkg",
  worldKey: "w",
  memoryPartition: { kind: "world", profileId: "alpha", worldKey: "w" },
  world: { worldKey: "w", worldId: "w", generation: "g" },
  createdAt: 1,
  updatedAt: 1,
  pausedIntervals: [],
  offlineIntervals: [],
  briefDelivered: false,
};

function context(
  params: Record<string, string>,
  body: unknown,
  method = "POST",
  search = ""
): RequestContext {
  return {
    method: method as RequestContext["method"],
    pathname: "/api/v1/sessions/s1",
    url: new URL(`http://localhost/api/v1/sessions/s1${search}`),
    params,
    body,
    rawBody: body === undefined ? "" : JSON.stringify(body),
    headers: {},
    requestId: "req",
    actor: "operator",
  };
}

function build(options: {
  readonly driverStart?: (
    sessionKey: string,
    options?: { readonly waitForFirstRun?: boolean }
  ) => Promise<void>;
  readonly activeRun?: { runId: string; turnId: string };
  readonly getActiveRun?: () => { runId: string; turnId: string } | undefined;
  readonly interruptRunImpl?: (runId: string, reason: string) => Promise<void>;
  readonly messageInterruptTimeoutMs?: number;
  readonly runError?: unknown;
  readonly runImpl?: (input: Record<string, unknown>) => Promise<unknown>;
  readonly runs?: readonly unknown[];
  readonly turns?: readonly unknown[];
  readonly catalogEntry?: boolean;
  readonly namespaces?: readonly string[];
  readonly specMissing?: boolean;
  readonly skillSummaries?: readonly Record<string, unknown>[];
  readonly skillLookupFails?: boolean;
  readonly transcript?: readonly unknown[];
  readonly mode?: string;
  readonly driverStatus?: Record<string, unknown> | null;
  readonly effectiveDriver?: Record<string, unknown> | null;
  readonly workspaceValue?: unknown;
  readonly skillAuthorJobs?: readonly Record<string, unknown>[];
  readonly reflexDesignJobs?: readonly Record<string, unknown>[];
  readonly debugConfig?: { readonly llmTrace?: boolean; readonly skillMetrics?: boolean };
  readonly flushSkillMetrics?: () => Promise<void>;
  readonly stateOverride?: Partial<SessionStateRecord> | null;
  readonly stateLastError?: string;
  readonly limits?: Record<string, unknown>;
  readonly onSessionLive?: () => Promise<void>;
  readonly onSessionStopped?: () => Promise<void>;
  readonly updateSession?: (spec: unknown) => unknown;
  readonly dataDir?: string;
  readonly updateResult?: SessionStateRecord;
  readonly deleteSession?: () => Promise<void>;
  readonly deleteFails?: boolean;
  readonly specRevision?: number;
  readonly onSessionState?: (
    state: SessionStateRecord,
    change: string
  ) => void | Promise<void>;
  readonly skillReleasesByVersion?: Readonly<Record<string, readonly { readonly releaseId: string; readonly status: string; readonly publishedAt: string }[]>>;
}) {
  const interruptCalls: string[] = [];
  const modeCalls: Array<{ mode: string; reason: string | undefined }> = [];
  const pauseCalls: Array<{ interrupt: boolean }> = [];
  const runCalls: Array<Record<string, unknown>> = [];
  let serviceStopCalls = 0;
  let serviceDeleteCalls = 0;
  const port = {
    sessionId: "ses_1",
    runtime: {
      async getSessionStatus() {
        return {
          activeRun:
            options.getActiveRun !== undefined
              ? options.getActiveRun()
              : options.activeRun,
          openExecutionIds: [],
          ...(options.mode === undefined
            ? {}
            : { currentReasoningMode: options.mode }),
        };
      },
      async setNextRunMode(
        _id: string,
        mode: string,
        reason: string
      ) {
        modeCalls.push({ mode, reason });
      },
      async interruptRun(_id: string, runId: string, reason: string) {
        interruptCalls.push(runId);
        if (options.interruptRunImpl !== undefined) {
          await options.interruptRunImpl(runId, reason);
        }
      },
      async run(input: Record<string, unknown>) {
        runCalls.push(input);
        if (options.runImpl !== undefined) {
          return options.runImpl(input);
        }
        if (options.runError !== undefined) {
          throw options.runError;
        }
        return { status: "completed" };
      },
    },
  };
  const executions = [
    {
      externalExecutionId: "exec-1",
      sessionId: "ses_1",
      turnId: "turn-1",
      runId: "run-1",
      toolCallId: "call-1",
      capability: "skill",
      status: "completed",
      startedAt: 1,
      updatedAt: 2,
    },
    {
      externalExecutionId: "exec-2",
      sessionId: "ses_1",
      turnId: "turn-2",
      runId: "run-2",
      toolCallId: "call-2",
      capability: "skill",
      status: "completed",
      startedAt: 3,
      updatedAt: 4,
    },
  ];
  const service = {
    async get() {
      if (options.stateOverride === null) {
        return null;
      }
      const base =
        options.stateOverride === undefined
          ? STATE
          : { ...STATE, ...options.stateOverride };
      return options.stateLastError === undefined
        ? base
        : { ...base, lastError: options.stateLastError };
    },
    async list() {
      return [STATE];
    },
    async spec() {
      return options.specMissing === true
        ? null
        : {
            grants: { allowedNamespaces: options.namespaces ?? [] },
            limits: options.limits ?? {},
            ...(options.debugConfig === undefined
              ? {}
              : { debug: options.debugConfig }),
            revision: options.specRevision ?? 1,
          };
    },
    ...(options.effectiveDriver === undefined
      ? {}
      : {
          async effectiveDriver() {
            return options.effectiveDriver ?? null;
          },
        }),
    async driverPort() {
      return port;
    },
    async start() {
      return STATE;
    },
    async pause(_key: string, pauseOptions: { interrupt: boolean }) {
      pauseCalls.push({ interrupt: pauseOptions.interrupt });
      return STATE;
    },
    async resume() {
      return STATE;
    },
    async stop() {
      serviceStopCalls += 1;
      return STATE;
    },
    async createSession() {
      return STATE;
    },
    async updateSession(_key: string, next: unknown) {
      await Promise.resolve(options.updateSession?.(next));
      return options.updateResult ?? STATE;
    },
    async deleteSession() {
      if (options.deleteFails === true) {
        throw new Error("invalid_phase");
      }
      serviceDeleteCalls += 1;
      await options.deleteSession?.();
    },
    async workspace() {
      return options.workspaceValue ?? null;
    },
    async skillAuthorJobs() {
      return options.skillAuthorJobs ?? [];
    },
    ...(options.reflexDesignJobs === undefined
      ? {}
      : {
          async reflexDesignJobs() {
            return options.reflexDesignJobs ?? [];
          },
        }),
    ...(options.flushSkillMetrics === undefined
      ? {}
      : { flushSkillMetrics: options.flushSkillMetrics }),
  } as unknown as SessionService;
  let driverStartCalls = 0;
  let driverStopCalls = 0;
  const driverStartOptions: Array<{ readonly waitForFirstRun?: boolean } | undefined> = [];
  let detachCalls = 0;
  const driver = {
    start:
      options.driverStart ??
      (async (
        _key: string,
        startOptions?: { readonly waitForFirstRun?: boolean }
      ) => {
        driverStartCalls += 1;
        driverStartOptions.push(startOptions);
      }),
    async stop() {
      driverStopCalls += 1;
      return undefined;
    },
    status() {
      return options.driverStatus ?? null;
    },
  } as unknown as SessionDriver;
  const stores = {
    sessionStorage: {
      async read(work: (value: unknown) => Promise<unknown>) {
        return work({
          sessions: {
            async listRuns() {
              return options.runs ?? [];
            },
            async listTurns() {
              return options.turns ?? [];
            },
            async listExecutions() {
              return executions;
            },
          },
          transcript: {
            async read() {
              return options.transcript ?? [];
            },
          },
          activeContext: { async load() { return null; } },
        });
      },
    },
    journal: {
      async get(executionId: string) {
        return { executionId };
      },
    },
    openWorldProvider() {
      return { async getCurrent() { return { worldId: "w" }; } };
    },
    registry: {
      async listAuthorized() {
        return options.skillSummaries ?? [];
      },
      async getExact(ref: { readonly version: string }) {
        if (options.skillLookupFails === true) {
          throw new Error("registry read failed");
        }
        if (options.skillReleasesByVersion !== undefined) {
          return { releases: options.skillReleasesByVersion[ref.version] ?? [] };
        }
        return {
          releases: [
            {
              releaseId: "rel-1",
              status: "active",
              publishedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        };
      },
    },
    async getSessionRegistry() {
      return stores.registry;
    },
  } as unknown as DeploymentStores;
  const catalog = {
    get() {
      return options.catalogEntry === false ? undefined : { adapterId: "a", gameId: "g" };
    },
  } as unknown as AdapterCatalog;
  const routes = createSessionRoutes({
    service,
    driver,
    stores,
    catalog,
    dataDir: options.dataDir ?? ".",
    ...(options.messageInterruptTimeoutMs === undefined
      ? {}
      : { messageInterruptTimeoutMs: options.messageInterruptTimeoutMs }),
    ...(options.onSessionLive === undefined
      ? {}
      : { onSessionLive: options.onSessionLive }),
    ...(options.onSessionState === undefined
      ? {}
      : { onSessionState: options.onSessionState }),
    onSessionStopped: async () => {
      detachCalls += 1;
      await options.onSessionStopped?.();
    },
  });
  const table = createRouteTable(routes);
  const handler = (method: string, path: string) => {
    const match = table.match(method as never, path);
    assert.equal(match.kind, "matched", `${method} ${path}`);
    if (match.kind !== "matched") {
      throw new Error("route missing");
    }
    return { handler: match.route.handler, params: match.params };
  };
  return {
    handler,
    interruptCalls,
    modeCalls,
    pauseCalls,
    runCalls,
    stopCalls: () => serviceStopCalls,
    deleteCalls: () => serviceDeleteCalls,
    driverStartCalls: () => driverStartCalls,
    driverStopCalls: () => driverStopCalls,
    driverStartOptions,
    detachCalls: () => detachCalls,
  };
}

describe("session route edge cases", () => {
  it("updates a Session spec through PUT", async () => {
    let received: unknown;
    const harness = build({
      updateSession: (spec) => {
        received = spec;
      },
    });
    const route = harness.handler("PUT", "/api/v1/sessions/:sessionKey");
    const result = await route.handler(
      context(
        route.params,
        {
          session: {
            limits: { maxRunsPerHour: 5 },
            debug: { llmTrace: true },
          },
        },
        "PUT"
      )
    );
    assert.equal(result.status, 200);
    assert.deepEqual(received, {
      limits: { maxRunsPerHour: 5 },
      debug: { llmTrace: true },
    });
  });

  it("sanitizes a preserved Session error on PUT", async () => {
    const harness = build({
      updateResult: {
        ...STATE,
        phase: "failed",
        lastError: "start failed at C:\\Users\\operator\\state.json\nretry",
      },
    });
    const route = harness.handler("PUT", "/api/v1/sessions/:sessionKey");
    const result = await route.handler(
      context(
        route.params,
        { session: { limits: { maxRunsPerHour: 5 } } },
        "PUT"
      )
    );
    const lastError = (result.body as { lastError?: string }).lastError ?? "";
    assert.equal(lastError.includes("\n"), false);
    assert.equal(lastError.includes("[path]"), true);
  });

  it("rejects unknown Session fields and malformed revisions", async () => {
    const harness = build({});
    const route = harness.handler("PUT", "/api/v1/sessions/:sessionKey");
    const invalid = (error: unknown): boolean =>
      (error as { status?: number }).status === 400 &&
      (error as { code?: string }).code === "invalid_input";
    await assert.rejects(
      async () =>
        route.handler(
          context(
            route.params,
            { session: { profileRevision: 2 } },
            "PUT"
          )
        ),
      invalid
    );
    await assert.rejects(
      async () =>
        route.handler(
          context(
            route.params,
            { revision: Number.NaN, session: { limits: {} } },
            "PUT"
          )
        ),
      invalid
    );
  });

  it("deletes a Session through DELETE", async () => {
    const harness = build({ deleteSession: async () => undefined });
    const route = harness.handler("DELETE", "/api/v1/sessions/:sessionKey");
    const result = await route.handler(
      context(route.params, undefined, "DELETE")
    );
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { removed: true });
    assert.equal(harness.deleteCalls(), 1);
  });

  it("rejects a stale Session spec revision before updating", async () => {
    const harness = build({ specRevision: 2 });
    const route = harness.handler("PUT", "/api/v1/sessions/:sessionKey");
    await assert.rejects(
      async () =>
        route.handler(
          context(
            route.params,
            { revision: 1, session: { limits: { maxRunsPerHour: 5 } } },
            "PUT"
          )
        ),
      (error: unknown) =>
        (error as { status?: number }).status === 409 &&
        (error as { code?: string }).code === "revision_conflict"
    );
  });

  it("does not stop the Driver when a delete is refused", async () => {
    const harness = build({ deleteFails: true });
    const route = harness.handler("DELETE", "/api/v1/sessions/:sessionKey");
    await assert.rejects(
      async () => route.handler(context(route.params, undefined, "DELETE")),
      /invalid_phase/
    );
    assert.equal(harness.driverStopCalls(), 0);
    assert.equal(harness.deleteCalls(), 0);
  });

  it("publishes readiness before starting the Driver without awaiting the first Run", async () => {
    const order: string[] = [];
    const harness = build({
      onSessionLive: async () => {
        order.push("live");
      },
      onSessionState: async () => {
        order.push("state");
      },
      driverStart: async (_key, startOptions) => {
        order.push(`driver:${startOptions?.waitForFirstRun}`);
      },
    });
    const route = harness.handler(
      "POST",
      "/api/v1/sessions/:sessionKey/start"
    );
    const result = await route.handler(context(route.params, {}));
    assert.equal(result.status, 200);
    assert.deepEqual(order, ["live", "state", "driver:false"]);
  });

  it("rolls back a start when the observer cannot be attached", async () => {
    const harness = build({
      onSessionLive: async () => {
        throw new Error("no runtime observer");
      },
    });
    const route = harness.handler(
      "POST",
      "/api/v1/sessions/:sessionKey/start"
    );
    await assert.rejects(
      async () => {
        await route.handler(context(route.params, {}));
      },
      /no runtime observer/
    );
    assert.equal(harness.driverStartCalls(), 0);
    assert.equal(harness.stopCalls(), 1);
    assert.equal(harness.detachCalls(), 1);
  });

  it("rolls back a resume when the observer cannot be attached", async () => {
    const harness = build({
      onSessionLive: async () => {
        throw new Error("no runtime observer");
      },
    });
    const route = harness.handler(
      "POST",
      "/api/v1/sessions/:sessionKey/resume"
    );
    await assert.rejects(
      async () => {
        await route.handler(context(route.params, {}));
      },
      /no runtime observer/
    );
    assert.equal(harness.driverStartCalls(), 0);
    assert.deepEqual(harness.pauseCalls, [{ interrupt: true }]);
    assert.equal(harness.detachCalls(), 1);
  });

  it("paginates execution refs with journal records", async () => {
    const { handler } = build({});
    const route = handler("GET", "/api/v1/sessions/:sessionKey/executions");
    const first = await route.handler(
      context(route.params, undefined, "GET", "?limit=1")
    );
    const firstBody = first.body as {
      items: Array<Record<string, unknown>>;
      nextCursor?: string;
    };
    assert.equal(firstBody.items.length, 1);
    assert.equal(typeof firstBody.nextCursor, "string");
    const second = await route.handler(
      context(
        route.params,
        undefined,
        "GET",
        `?limit=1&cursor=${firstBody.nextCursor}`
      )
    );
    const secondBody = second.body as {
      items: Array<Record<string, unknown>>;
    };
    assert.equal(secondBody.items.length, 1);
    assert.notDeepEqual(
      firstBody.items[0]!["journal"],
      secondBody.items[0]!["journal"]
    );
  });

  it("returns releases or null when Registry detail is unavailable", async () => {
    const summary = {
      kind: "base",
      namespace: "gridworld",
      skillId: "grid.move_step",
      version: "1.0.0",
      contentHash: "sha256:" + "a".repeat(64),
    };
    const available = build({
      namespaces: ["gridworld"],
      skillSummaries: [summary],
    });
    const route = available.handler(
      "GET",
      "/api/v1/sessions/:sessionKey/skills"
    );
    const withReleases = await route.handler(
      context(route.params, undefined, "GET")
    );
    const first = (withReleases.body as {
      items: Array<Record<string, unknown>>;
    }).items[0]!;
    assert.deepEqual(first["releases"], [
      {
        releaseId: "rel-1",
        status: "active",
        publishedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);

    const failing = build({
      namespaces: ["gridworld"],
      skillSummaries: [summary],
      skillLookupFails: true,
    });
    const failingRoute = failing.handler(
      "GET",
      "/api/v1/sessions/:sessionKey/skills"
    );
    const withoutReleases = await failingRoute.handler(
      context(failingRoute.params, undefined, "GET")
    );
    assert.equal(
      (withoutReleases.body as {
        items: Array<Record<string, unknown>>;
      }).items[0]!["releases"],
      null
    );
  });

  it("hides unreleased superseded candidate revisions while retaining head candidates and published releases", async () => {
    const hash = (ch: string) => `sha256:${ch.repeat(64)}`;
    const summaries = [
      { kind: "base", namespace: "minecraft.java", skillId: "move.step", version: "1.0.0", contentHash: hash("1") },
      { kind: "derived", namespace: "minecraft.java", skillId: "move.water_escape", version: "1.0.0", contentHash: hash("a"), candidateRevision: 1 },
      { kind: "derived", namespace: "minecraft.java", skillId: "move.water_escape", version: "1.0.1", contentHash: hash("b"), candidateRevision: 2 },
      { kind: "derived", namespace: "minecraft.java", skillId: "move.water_escape", version: "1.0.2", contentHash: hash("c"), candidateRevision: 3 },
    ];
    const { handler } = build({
      namespaces: ["minecraft.java"],
      skillSummaries: summaries,
      skillReleasesByVersion: {
        "1.0.0": [],
        "1.0.1": [{ releaseId: "rel-published", status: "active", publishedAt: "2026-01-02T00:00:00.000Z" }],
        "1.0.2": [],
      },
    });
    const route = handler("GET", "/api/v1/sessions/:sessionKey/skills");
    const response = await route.handler(context(route.params, undefined, "GET"));
    const items = (response.body as { items: Array<{ skillId: string; version: string }> }).items;
    assert.deepEqual(items.map((item) => `${item.skillId}@${item.version}`), ["move.step@1.0.0", "move.water_escape@1.0.1", "move.water_escape@1.0.2"]);

    // Unknown release status (failed getExact) must fail safe and retain the entry with releases: null.
    const failing = build({
      namespaces: ["minecraft.java"],
      skillSummaries: summaries,
      skillLookupFails: true,
    });
    const failRoute = failing.handler("GET", "/api/v1/sessions/:sessionKey/skills");
    const failRes = await failRoute.handler(context(failRoute.params, undefined, "GET"));
    const failItems = (failRes.body as { items: Array<{ skillId: string; version: string; releases: unknown }> }).items;
    assert.equal(failItems.length, 4);
    assert.equal(failItems.find((i) => i.version === "1.0.0" && i.skillId === "move.water_escape")?.releases, null);
  });

  it("enriches Session detail with mode, counters, limits and redaction", async () => {
    const { handler } = build({
      mode: "fast",
      stateLastError: String.raw`failed at C:\secret\state.json`,
      limits: {
        maxRunsPerHour: 5,
        maxTokensPerHour: 100,
        maxCostPerDay: 2,
      },
      driverStatus: {
        active: true,
        limited: false,
        lastRunEndedAt: null,
        pendingMissedWakeups: 1,
        runsThisWindow: 2,
        lastError: "failed at /var/lib/ludens/run.json",
      },
    });
    const route = handler("GET", "/api/v1/sessions/:sessionKey");
    const result = await route.handler(
      context(route.params, undefined, "GET")
    );
    const body = result.body as Record<string, unknown>;
    assert.equal(body.mode, "fast");
    assert.deepEqual(body.counters, {
      runsThisWindow: 2,
      activeRun: null,
      openExecutions: 0,
    });
    assert.deepEqual(body.limits, {
      maxRunsPerHour: 5,
      maxTokensPerHour: 100,
      maxCostPerDay: 2,
    });
    assert.equal(
      (body.state as Record<string, unknown>).lastError,
      "failed at [path]"
    );
    assert.equal(
      (body.driver as Record<string, unknown>).lastError,
      "failed at [path]"
    );
  });

  it("preserves the active workspace from services without a listing method", async () => {
    const active = { workspaceId: "w", revision: 1 };
    for (const [workspace, workspaces] of [[active, [active]], [null, []]] as const) {
      const { handler } = build({ workspaceValue: workspace });
      const route = handler("GET", "/api/v1/sessions/:sessionKey/workspace");
      const result = await route.handler(context(route.params, undefined, "GET"));
      assert.deepEqual(result.body, { workspace, workspaces });
    }
  });

  it("paginates Skill summaries", async () => {
    const summary = (skillId: string) => ({
      kind: "base",
      namespace: "gridworld",
      skillId,
      version: "1.0.0",
      contentHash: "sha256:" + "a".repeat(64),
    });
    const { handler } = build({
      namespaces: ["gridworld"],
      skillSummaries: [summary("a"), summary("b")],
    });
    const route = handler("GET", "/api/v1/sessions/:sessionKey/skills");
    const result = await route.handler(
      context(route.params, undefined, "GET", "?limit=1")
    );
    const body = result.body as {
      items: unknown[];
      nextCursor?: string;
    };
    assert.equal(body.items.length, 1);
    assert.equal(typeof body.nextCursor, "string");
  });

  it("returns null limits when the Session spec is unavailable", async () => {
    const { handler } = build({ specMissing: true });
    const route = handler("GET", "/api/v1/sessions/:sessionKey");
    const result = await route.handler(
      context(route.params, undefined, "GET")
    );
    const body = result.body as Record<string, unknown>;
    assert.equal(body.limits, null);
    assert.equal(body.mode, null);
    assert.equal("effectiveDriver" in body, false);
  });

  it("includes effectiveDriver on Session detail when available and omits it when null", async () => {
    const expected = {
      idleHeartbeatSeconds: 10,
      reflexEnabled: false,
      sequenceDefaultOnError: "continue",
    };
    const withEffective = build({ effectiveDriver: expected });
    const routeWith = withEffective.handler("GET", "/api/v1/sessions/:sessionKey");
    const resWith = await routeWith.handler(
      context(routeWith.params, undefined, "GET")
    );
    assert.deepEqual(
      (resWith.body as Record<string, unknown>).effectiveDriver,
      expected
    );

    const withNull = build({ effectiveDriver: null });
    const routeNull = withNull.handler("GET", "/api/v1/sessions/:sessionKey");
    const resNull = await routeNull.handler(
      context(routeNull.params, undefined, "GET")
    );
    assert.equal("effectiveDriver" in (resNull.body as Record<string, unknown>), false);
  });

  it("correlates transcript entries by turn id", async () => {
    const { handler } = build({
      runs: [
        {
          id: "run-1",
          sessionId: "ses_1",
          turnId: "turn-1",
          reasoningMode: "fast",
          status: "completed",
          modelCallCount: 1,
          toolCallCount: 0,
          createdAt: 1,
        },
      ],
      turns: [
        {
          id: "turn-1",
          trigger: { type: "scheduled", reason: "session_start" },
        },
      ],
      transcript: [
        {
          sequence: 1,
          message: {
            id: "msg-1",
            role: "user",
            content: "hi",
            createdAt: 1,
            metadata: { turnId: "turn-1" },
          },
          appendedAt: 1,
        },
      ],
    });
    const route = handler(
      "GET",
      "/api/v1/sessions/:sessionKey/runs/:runId"
    );
    const result = await route.handler(
      context({ ...route.params, runId: "run-1" }, undefined, "GET")
    );
    const body = result.body as Record<string, unknown>;
    assert.equal(body.transcriptScope, "run");
    assert.equal((body.transcript as unknown[]).length, 1);
    assert.deepEqual((body.run as Record<string, unknown>).trigger, {
      type: "scheduled",
      reason: "session_start",
    });
    assert.equal(
      ((body.run as Record<string, unknown>).usage as { available: boolean })
        .available,
      false
    );
  });

  it("reports a missing package for the world view", async () => {
    const { handler } = build({ catalogEntry: false });
    const route = handler("GET", "/api/v1/sessions/:sessionKey/world");
    await assert.rejects(
      async () => route.handler(context(route.params, undefined, "GET")),
      (error: unknown) =>
        error instanceof HttpError && error.code === "package_not_found"
    );
  });

  it("returns 404 for a run that does not exist", async () => {
    const { handler } = build({ runs: [] });
    const route = handler(
      "GET",
      "/api/v1/sessions/:sessionKey/runs/:runId"
    );
    await assert.rejects(
      async () =>
        route.handler(
          context(
            { ...route.params, runId: "missing" },
            undefined,
            "GET"
          )
        ),
      (error: unknown) =>
        error instanceof HttpError && error.code === "not_found"
    );
  });

  it("stops the Session when driver startup fails", async () => {
    const built = build({
      driverStart: async () => {
        throw new Error("driver failed");
      },
    });
    const route = built.handler(
      "POST",
      "/api/v1/sessions/:sessionKey/start"
    );
    await assert.rejects(
      async () => route.handler(context(route.params, undefined)),
      /driver failed/
    );
    assert.equal(built.stopCalls(), 1);
  });

  it("interrupts an active Run with the default reason", async () => {
    const { handler, interruptCalls } = build({
      activeRun: { runId: "run-1", turnId: "turn-1" },
    });
    const route = handler("POST", "/api/v1/sessions/:sessionKey/interrupt");
    const result = await route.handler(context(route.params, undefined));
    assert.deepEqual(interruptCalls, ["run-1"]);
    assert.deepEqual(result.body, { interrupted: true, runId: "run-1" });
  });

  it("rejects a message while another Run is active", async () => {
    const { handler } = build({
      activeRun: { runId: "run-1", turnId: "turn-1" },
    });
    const route = handler("POST", "/api/v1/sessions/:sessionKey/messages");
    await assert.rejects(
      async () => route.handler(context(route.params, { content: "hi" })),
      (error: unknown) =>
        error instanceof HttpError && error.code === "run_active"
    );
  });

  it("handles message run startup outcomes and sanitizes early errors", async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly runError: unknown;
      readonly expectedStatus: number;
      readonly expectedCode: string;
      readonly expectedMessage?: string;
    }> = [
      {
        label: "concurrent session_busy maps to 409 run_active",
        runError: Object.assign(new Error("session is busy"), {
          code: "session_busy",
        }),
        expectedStatus: 409,
        expectedCode: "run_active",
      },
      {
        label: "early startup error maps to 500 run_start_failed with sanitized path",
        runError: new Error("failed reading /var/lib/ludens/secret.json"),
        expectedStatus: 500,
        expectedCode: "run_start_failed",
        expectedMessage: "failed reading [path]",
      },
    ];
    for (const entry of cases) {
      const { handler } = build({ runError: entry.runError });
      const route = handler("POST", "/api/v1/sessions/:sessionKey/messages");
      await assert.rejects(
        async () => route.handler(context(route.params, { content: "hi" })),
        (error: unknown) =>
          error instanceof HttpError &&
          error.status === entry.expectedStatus &&
          error.code === entry.expectedCode &&
          (entry.expectedMessage === undefined ||
            error.message === entry.expectedMessage),
        entry.label
      );
    }

    let releaseRun!: () => void;
    const { handler } = build({
      runImpl: async (input) => {
        const onAccepted = input["onAccepted"] as
          | ((info: { turnId: string; runId: string }) => void)
          | undefined;
        onAccepted?.({ turnId: "t1", runId: "r1" });
        await new Promise<void>((resolve) => {
          releaseRun = resolve;
        });
        return { status: "completed" };
      },
    });
    const route = handler("POST", "/api/v1/sessions/:sessionKey/messages");
    const response = await route.handler(
      context(route.params, { content: "hi" })
    );
    assert.equal(response.status, 202);
    releaseRun();
  });

  it("delivers operator messages as user_input Runs", async () => {
    const { handler, runCalls } = build({});
    const route = handler("POST", "/api/v1/sessions/:sessionKey/messages");
    const result = await route.handler(
      context(route.params, { content: "hello" })
    );
    assert.equal(runCalls.length, 1);
    const trigger = runCalls[0]!["trigger"] as Record<string, unknown>;
    assert.equal(trigger["type"], "user_input");
    assert.match(String(trigger["content"]), /^\[operator_message\] hello/);
    assert.deepEqual(result.body, {
      accepted: true,
      trigger: "user_input",
      annotation: "operator_message",
      note: "the Run result is observable via runs and SSE",
    });
  });

  it("interrupts an active Run and delivers operator messages atomically when interrupt is true", async () => {
    const reasons: string[] = [];
    let currentRun: { runId: string; turnId: string } | undefined = {
      runId: "run-active-1",
      turnId: "turn-1",
    };
    const { handler, interruptCalls, runCalls } = build({
      getActiveRun: () => currentRun,
      interruptRunImpl: async (_runId, reason) => {
        reasons.push(reason);
        currentRun = undefined;
      },
    });
    const route = handler("POST", "/api/v1/sessions/:sessionKey/messages");
    const result = await route.handler(
      context(route.params, { content: "switch to mining", interrupt: true })
    );
    assert.equal(result.status, 202);
    assert.deepEqual(interruptCalls, ["run-active-1"]);
    assert.deepEqual(reasons, ["operator_message"]);
    assert.equal(runCalls.length, 1);
    const trigger = runCalls[0]!["trigger"] as Record<string, unknown>;
    assert.equal(trigger["type"], "user_input");
    assert.equal(trigger["content"], "[operator_message] switch to mining");
    assert.deepEqual(result.body, {
      accepted: true,
      trigger: "user_input",
      annotation: "operator_message",
      interruptedRunId: "run-active-1",
      note: "the Run result is observable via runs and SSE",
    });
  });

  it("handles interrupt-message edge cases (idle session, racing run, timeout, invalid input, interrupt error)", async () => {
    // 1. No active Run: delivers without interrupting and omits interruptedRunId.
    {
      const { handler, interruptCalls } = build({});
      const route = handler("POST", "/api/v1/sessions/:sessionKey/messages");
      const result = await route.handler(
        context(route.params, { content: "hello idle", interrupt: true })
      );
      assert.equal(result.status, 202);
      assert.deepEqual(interruptCalls, []);
      assert.deepEqual(result.body, {
        accepted: true,
        trigger: "user_input",
        annotation: "operator_message",
        note: "the Run result is observable via runs and SSE",
      });
    }

    // 2. A racing Run slips in after the first interrupt (session_busy): interrupts the usurper and succeeds.
    {
      let currentRun: { runId: string; turnId: string } | undefined = {
        runId: "run-1",
        turnId: "turn-1",
      };
      let runAttempt = 0;
      const { handler, interruptCalls } = build({
        getActiveRun: () => currentRun,
        interruptRunImpl: async () => {
          currentRun = undefined;
        },
        runImpl: async () => {
          runAttempt += 1;
          if (runAttempt === 1) {
            currentRun = { runId: "run-racer-2", turnId: "turn-2" };
            throw Object.assign(new Error("busy"), { code: "session_busy" });
          }
          return { status: "completed" };
        },
      });
      const route = handler("POST", "/api/v1/sessions/:sessionKey/messages");
      const result = await route.handler(
        context(route.params, { content: "beat the racer", interrupt: true })
      );
      assert.equal(result.status, 202);
      assert.deepEqual(interruptCalls, ["run-1", "run-racer-2"]);
      assert.equal(
        (result.body as Record<string, unknown>)["interruptedRunId"],
        "run-racer-2"
      );
    }

    // 3. Stale run on interruptRun (session_busy): re-checks and delivers.
    {
      let currentRun: { runId: string; turnId: string } | undefined = {
        runId: "run-stale",
        turnId: "turn-1",
      };
      const { handler } = build({
        getActiveRun: () => currentRun,
        interruptRunImpl: async () => {
          currentRun = undefined;
          throw Object.assign(new Error("stale run"), { code: "session_busy" });
        },
      });
      const route = handler("POST", "/api/v1/sessions/:sessionKey/messages");
      const result = await route.handler(
        context(route.params, { content: "stale handled", interrupt: true })
      );
      assert.equal(result.status, 202);
      assert.equal(
        (result.body as Record<string, unknown>)["interruptedRunId"],
        undefined
      );
    }

    // 4. Non-boolean interrupt rejected with 400 invalid_input.
    {
      const { handler } = build({});
      const route = handler("POST", "/api/v1/sessions/:sessionKey/messages");
      await assert.rejects(
        async () =>
          route.handler(
            context(route.params, { content: "bad", interrupt: "yes" })
          ),
        (error: unknown) =>
          error instanceof HttpError &&
          error.status === 400 &&
          error.code === "invalid_input"
      );
    }

    // 5. Interrupt timeout returns 409 run_active without hanging.
    {
      const { handler } = build({
        activeRun: { runId: "run-stuck", turnId: "turn-1" },
        messageInterruptTimeoutMs: 25,
        interruptRunImpl: async () => new Promise<void>(() => undefined),
      });
      const route = handler("POST", "/api/v1/sessions/:sessionKey/messages");
      await assert.rejects(
        async () =>
          route.handler(
            context(route.params, { content: "timeout", interrupt: true })
          ),
        (error: unknown) =>
          error instanceof HttpError &&
          error.status === 409 &&
          error.code === "run_active"
      );
    }

    // 6. Unexpected interrupt error returns 500 run_interrupt_failed with sanitized path.
    {
      const { handler } = build({
        activeRun: { runId: "run-err", turnId: "turn-1" },
        interruptRunImpl: async () => {
          throw new Error("cannot open /var/lib/ludens/secret.json");
        },
      });
      const route = handler("POST", "/api/v1/sessions/:sessionKey/messages");
      await assert.rejects(
        async () =>
          route.handler(
            context(route.params, { content: "err", interrupt: true })
          ),
        (error: unknown) =>
          error instanceof HttpError &&
          error.status === 500 &&
          error.code === "run_interrupt_failed" &&
          error.message === "cannot open [path]"
      );
    }
  });

  it("pauses a resumed Session when the Driver cannot restart", async () => {
    const { handler, pauseCalls } = build({
      driverStart: async () => {
        throw new Error("driver failed");
      },
    });
    const route = handler("POST", "/api/v1/sessions/:sessionKey/resume");
    await assert.rejects(
      async () => route.handler(context(route.params, undefined)),
      /driver failed/
    );
    assert.deepEqual(pauseCalls, [{ interrupt: true }]);
  });

  it("sanitizes filesystem paths and newlines in operator errors", () => {
    assert.equal(
      sanitizeOperatorError("ENOENT C:\\secret\\file.txt"),
      "ENOENT [path]"
    );
    assert.equal(
      sanitizeOperatorError("failed at /var/lib/ludens/session.json"),
      "failed at [path]"
    );
    assert.equal(
      sanitizeOperatorError("line one\nline two"),
      "line one line two"
    );
    assert.equal(sanitizeOperatorError(undefined), undefined);
    assert.equal(sanitizeOperatorError("x".repeat(400))?.length, 300);
  });

  it("uses default reasons and pause options", async () => {
    const { handler, modeCalls, pauseCalls } = build({});
    const mode = handler("POST", "/api/v1/sessions/:sessionKey/next-mode");
    await mode.handler(
      context(mode.params, { mode: "fast", reason: "" })
    );
    assert.deepEqual(modeCalls, [{ mode: "fast", reason: "operator_override" }]);
    const pause = handler("POST", "/api/v1/sessions/:sessionKey/pause");
    await pause.handler(context(pause.params, undefined));
    assert.deepEqual(pauseCalls, [{ interrupt: false }]);
  });
});

describe("LLM trace routes", () => {
  it("lists and reads recorded traces on demand", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-trace-route-"));
    try {
      const callDir = join(dir, "sessions", "s1", "llm-traces", "mcall_1");
      await mkdir(callDir, { recursive: true });
      await writeFile(
        join(callDir, "input.json"),
        JSON.stringify({ messages: [{ role: "user", content: "hi" }], tools: [] })
      );
      await writeFile(
        join(callDir, "output.json"),
        JSON.stringify({ content: "hello", finishReason: "stop" })
      );
      await writeFile(
        join(callDir, "meta.json"),
        JSON.stringify({
          callId: "mcall_1",
          at: "2026-11-21T00:00:00.000Z",
          atMs: 1,
          model: "fast",
          messageCount: 1,
          toolCount: 0,
          maxOutputTokens: 8,
          durationMs: 2,
          status: "success",
        })
      );
      const harness = build({ dataDir: dir });
      const listRoute = harness.handler(
        "GET",
        "/api/v1/sessions/s1/llm-traces"
      );
      const list = await listRoute.handler(
        context(listRoute.params, undefined, "GET")
      );
      assert.equal(list.status, 200);
      assert.equal(
        (list.body as { items: readonly unknown[] }).items.length,
        1
      );
      const detailRoute = harness.handler(
        "GET",
        "/api/v1/sessions/s1/llm-traces/mcall_1"
      );
      const detail = await detailRoute.handler(
        context(detailRoute.params, undefined, "GET")
      );
      assert.equal(detail.status, 200);
      assert.deepEqual(
        (detail.body as { output: { content: string } }).output,
        { content: "hello", finishReason: "stop" }
      );
      const missing = harness.handler(
        "GET",
        "/api/v1/sessions/s1/llm-traces/missing"
      );
      await assert.rejects(
        async () => missing.handler(context(missing.params, undefined, "GET")),
        (error: unknown) =>
          (error as { status?: number }).status === 404
      );
      const badLimit = harness.handler(
        "GET",
        "/api/v1/sessions/s1/llm-traces"
      );
      await assert.rejects(
        async () =>
          badLimit.handler(
            context(badLimit.params, undefined, "GET", "?limit=0")
          ),
        (error: unknown) =>
          (error as { status?: number }).status === 400
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("triggers an initial Run on start and freezes the Driver before stopping the Session", async () => {
    const events: string[] = [];
    const harness = build({
      driverStart: async (_key, startOptions) => {
        events.push(
          `driver.start:${startOptions?.waitForFirstRun}:${
            (startOptions as { triggerInitialRun?: boolean } | undefined)
              ?.triggerInitialRun
          }`
        );
      },
    });
    const startRoute = harness.handler(
      "POST",
      "/api/v1/sessions/:sessionKey/start"
    );
    const startRes = await startRoute.handler(context(startRoute.params, {}));
    assert.equal(startRes.status, 200);
    assert.deepEqual(events, ["driver.start:false:true"]);

    const stopRoute = harness.handler(
      "POST",
      "/api/v1/sessions/:sessionKey/stop"
    );
    const stopRes = await stopRoute.handler(context(stopRoute.params, {}));
    assert.equal(stopRes.status, 200);
    assert.equal(harness.stopCalls(), 1);
    assert.equal(harness.driverStopCalls(), 2);
  });

  it("projects persisted skill author jobs, manage/author calls, and learning triggers", async () => {
    const { handler } = build({
      skillAuthorJobs: [
        {
          jobId: "skauth_1",
          sessionId: "ses_1",
          mode: "derive",
          intent: "Batch drop items",
          targetSkills: ["inventory.drop"],
          desiredSkillId: "batch_drop",
          status: "failed",
          stage: "authoring",
          createdAt: 1005,
          updatedAt: 1020,
          completedAt: 1020,
          modelCalls: 2,
          toolCalls: 3,
          errorCode: "subagent_error",
          errorMessage: "ENOENT reading E:\\LudensAgent\\secret\\file.json",
        },
      ],
      runs: [
        {
          id: "run-learn-1",
          turnId: "turn-learn-1",
          reasoningMode: "deliberate",
          status: "completed",
          createdAt: 1000,
          modelCallCount: 2,
          toolCallCount: 1,
        },
        {
          id: "run-plain-1",
          turnId: "turn-plain-1",
          reasoningMode: "fast",
          status: "completed",
          createdAt: 900,
          modelCallCount: 1,
          toolCallCount: 0,
        },
      ],
      turns: [
        {
          id: "turn-learn-1",
          trigger: {
            type: "game_event",
            event: "ludens.learning.opportunity",
            payload: { summary: "{\"kind\":\"setback\",\"severity\":\"severe\"}" },
          },
        },
        {
          id: "turn-plain-1",
          trigger: { type: "scheduled" },
        },
      ],
      transcript: [
        {
          sequence: 1,
          message: {
            id: "m1",
            role: "assistant",
            createdAt: 1010,
            content: "",
            metadata: { runId: "run-learn-1", turnId: "turn-learn-1" },
            toolCalls: [
              {
                id: "tc-author",
                name: "skill__author",
                arguments: {
                  mode: "derive",
                  intent: "Batch drop items",
                  desiredSkillId: "batch_drop",
                },
              },
              {
                id: "tc-manage-fail",
                name: "skill__manage",
                arguments: {
                  op: "publish",
                  payload: { ref: "batch_drop" },
                },
              },
            ],
          },
        },
        {
          sequence: 2,
          message: {
            id: "m2",
            role: "tool",
            toolCallId: "tc-author",
            createdAt: 1011,
            metadata: { toolResultStatus: "completed" },
            content: JSON.stringify({ status: "running", jobId: "skauth_1" }),
          },
        },
        {
          sequence: 3,
          message: {
            id: "m3",
            role: "tool",
            toolCallId: "tc-manage-fail",
            createdAt: 1012,
            metadata: { toolResultStatus: "failed" },
            content: "unexpected revision for candidate batch_drop",
          },
        },
      ],
    });
    const route = handler("GET", "/api/v1/sessions/:sessionKey/skill-activity");
    const response = await route.handler(context(route.params, undefined));
    assert.equal(response.status, 200);
    const body = response.body as {
      authorJobs: { jobId: string; errorMessage?: string }[];
      manageCalls: { toolName: string; operation: string; targetSkill?: string; status: string }[];
      learningTriggers: { runId: string; event: string; reasoningMode: string }[];
    };
    assert.equal(body.authorJobs.length, 1);
    assert.equal(body.authorJobs[0]?.jobId, "skauth_1");
    assert.ok(!body.authorJobs[0]?.errorMessage?.includes("E:\\LudensAgent"));
    assert.equal(body.manageCalls.length, 2);
    const authorCall = body.manageCalls.find((item) => item.toolName === "skill__author");
    const manageCall = body.manageCalls.find((item) => item.toolName === "skill__manage");
    assert.equal(authorCall?.operation, "derive");
    assert.equal(authorCall?.targetSkill, "batch_drop");
    assert.equal(authorCall?.status, "running");
    assert.equal(manageCall?.operation, "publish");
    assert.equal(manageCall?.targetSkill, "batch_drop");
    assert.equal(manageCall?.status, "failed");
    assert.equal(body.learningTriggers.length, 1);
    assert.equal(body.learningTriggers[0]?.runId, "run-learn-1");
    assert.equal(body.learningTriggers[0]?.event, "ludens.learning.opportunity");
    assert.equal(body.learningTriggers[0]?.reasoningMode, "deliberate");
  });

  it("serves GET /sessions/:sessionKey/skill-metrics with scope, runId, failureLimit, error sanitization, and input validation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-cp-skill-metrics-"));
    try {
      const metricsDir = join(dir, "sessions", "s1", "skill-metrics");
      await mkdir(metricsDir, { recursive: true });
      await writeFile(
        join(metricsDir, "invocations.jsonl"),
        [
          JSON.stringify({
            id: "rec_old",
            atMs: 1_000,
            coreSessionId: "ses_old",
            runId: "run_old",
            namespace: "gw",
            skillId: "move.step",
            version: "1.0.0",
            kind: "base",
            source: "execute",
            status: "completed",
          }),
          JSON.stringify({
            id: "rec_cur_1",
            atMs: 2_000,
            coreSessionId: "ses_1",
            runId: "run_1",
            namespace: "gw",
            skillId: "move.step",
            version: "1.0.0",
            kind: "base",
            source: "execute",
            status: "failed",
            errorCode: "blocked",
            errorMessage: "ENOENT at E:\\LudensAgent\\secret\\map.sqlite",
            summary: "failed at /opt/ludens/secret.json\nsecond line",
          }),
          JSON.stringify({
            id: "rec_cur_2",
            atMs: 3_000,
            coreSessionId: "ses_1",
            runId: "run_2",
            namespace: "gw",
            skillId: "craft.make",
            version: "1.0.0",
            kind: "base",
            source: "sequence",
            stepCallId: "s2",
            status: "rejected",
            errorCode: "invalid_input",
            errorMessage: "missing recipe",
          }),
        ].join("\n") + "\n",
        "utf8"
      );

      let flushed = 0;
      const { handler } = build({
        dataDir: dir,
        debugConfig: { skillMetrics: true },
        flushSkillMetrics: async () => {
          flushed += 1;
        },
      });
      const route = handler("GET", "/api/v1/sessions/s1/skill-metrics");

      // Default scope=all
      const resAll = await route.handler(
        context(route.params, undefined, "GET", "")
      );
      assert.equal(resAll.status, 200);
      assert.equal(flushed, 1);
      const bodyAll = resAll.body as {
        enabled: boolean;
        scope: string;
        totalRecorded: number;
        summary: { failureCount: number; decided: number; failureRate: number | null };
        runs: { runId: string }[];
        failures: { id: string; errorMessage?: string; summary?: string }[];
      };
      assert.equal(bodyAll.enabled, true);
      assert.equal(bodyAll.scope, "all");
      assert.equal(bodyAll.totalRecorded, 3);
      assert.equal(bodyAll.summary.failureCount, 2);
      assert.equal(bodyAll.summary.decided, 3);
      assert.equal(bodyAll.runs.length, 3);
      // Sanitization check
      const sanitizedRec = bodyAll.failures.find((f) => f.id === "rec_cur_1");
      assert.ok(sanitizedRec);
      assert.equal(
        sanitizedRec.errorMessage?.includes("E:\\LudensAgent"),
        false,
        "filesystem paths must be sanitized"
      );
      assert.equal(
        sanitizedRec.summary?.includes("/opt/ludens/secret.json"),
        false,
        "unix paths must be sanitized"
      );
      assert.equal(
        sanitizedRec.summary?.includes("\n"),
        false,
        "newlines must be normalized"
      );

      // scope=current + runId=run_1 + failureLimit=1
      const resFiltered = await route.handler(
        context(
          route.params,
          undefined,
          "GET",
          "?scope=current&runId=run_1&failureLimit=1"
        )
      );
      assert.equal(resFiltered.status, 200);
      const bodyFiltered = resFiltered.body as {
        scope: string;
        runId: string | null;
        totalRecorded: number;
        runs: { runId: string }[];
        summary: { total: number; failed: number };
        failures: { id: string }[];
      };
      assert.equal(bodyFiltered.scope, "current");
      assert.equal(bodyFiltered.runId, "run_1");
      assert.equal(bodyFiltered.totalRecorded, 2);
      assert.equal(bodyFiltered.runs.length, 2);
      assert.equal(bodyFiltered.summary.total, 1);
      assert.equal(bodyFiltered.summary.failed, 1);
      assert.equal(bodyFiltered.failures.length, 1);

      // Validation error table
      const badQueries: readonly {
        readonly label: string;
        readonly search: string;
        readonly code: string;
      }[] = [
        { label: "invalid scope", search: "?scope=invalid", code: "invalid_input" },
        { label: "blank runId", search: "?runId=%20%20", code: "invalid_input" },
        { label: "failureLimit 0", search: "?failureLimit=0", code: "invalid_limit" },
        { label: "failureLimit 501", search: "?failureLimit=501", code: "invalid_limit" },
        { label: "failureLimit NaN", search: "?failureLimit=abc", code: "invalid_limit" },
      ];
      for (const bad of badQueries) {
        await assert.rejects(
          async () => route.handler(context(route.params, undefined, "GET", bad.search)),
          (err: unknown) => {
            assert.ok(err instanceof HttpError, bad.label);
            assert.equal(err.status, 400, bad.label);
            assert.equal(err.code, bad.code, bad.label);
            return true;
          },
          bad.label
        );
      }

      // 404 when session missing
      const missing = build({ dataDir: dir, stateOverride: null });
      const missingRoute = missing.handler(
        "GET",
        "/api/v1/sessions/s1/skill-metrics"
      );
      await assert.rejects(
        async () => missingRoute.handler(context(missingRoute.params, undefined, "GET")),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 404 &&
          err.code === "session_not_found"
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serves GET /sessions/:sessionKey/reflex-activity sorted newest-first with error sanitization and file-store fallback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-cp-reflex-activity-"));
    try {
      const sessionDir = join(dir, "sessions", "s1");
      await mkdir(sessionDir, { recursive: true });
      await writeFile(
        join(sessionDir, "reflex-design-jobs.json"),
        JSON.stringify([
          {
            jobId: "rflxdes_older",
            sessionId: "ses_1",
            intent: "Seal exposed lava",
            status: "cannot_fulfill",
            attempts: 1,
            createdAt: 1_000,
            updatedAt: 1_500,
            completedAt: 1_500,
            missingFacts: ["no solid blocks in inventory"],
          },
          {
            jobId: "rflxdes_newer",
            sessionId: "ses_1",
            intent: "Retreat on low health",
            status: "completed",
            attempts: 2,
            createdAt: 2_000,
            updatedAt: 2_800,
            completedAt: 2_800,
            summary: "Mounted player.hurt reflex",
            mountedOrderIds: ["ord_1"],
            reusedOrderIds: ["ord_0"],
            replacedOrderIds: ["ord_old"],
          },
        ]),
        "utf8"
      );

      // Fallback to persisted reflex-design-jobs.json when service.reflexDesignJobs is omitted
      const fileBacked = build({ dataDir: dir });
      const fileRoute = fileBacked.handler(
        "GET",
        "/api/v1/sessions/s1/reflex-activity"
      );
      const fileResp = await fileRoute.handler(
        context(fileRoute.params, undefined, "GET")
      );
      assert.equal(fileResp.status, 200);
      assert.deepEqual(fileResp.body, {
        designJobs: [
          {
            jobId: "rflxdes_newer",
            sessionId: "ses_1",
            intent: "Retreat on low health",
            status: "completed",
            attempts: 2,
            createdAt: 2_000,
            updatedAt: 2_800,
            completedAt: 2_800,
            summary: "Mounted player.hurt reflex",
            mountedOrderIds: ["ord_1"],
            reusedOrderIds: ["ord_0"],
            replacedOrderIds: ["ord_old"],
          },
          {
            jobId: "rflxdes_older",
            sessionId: "ses_1",
            intent: "Seal exposed lava",
            status: "cannot_fulfill",
            attempts: 1,
            createdAt: 1_000,
            updatedAt: 1_500,
            completedAt: 1_500,
            missingFacts: ["no solid blocks in inventory"],
          },
        ],
      });

      // Uses service.reflexDesignJobs when present and sanitizes local filesystem paths & newlines
      const serviceBacked = build({
        dataDir: dir,
        reflexDesignJobs: [
          {
            jobId: "rflxdes_fail",
            sessionId: "ses_1",
            intent: "Broken compile",
            status: "failed",
            attempts: 3,
            createdAt: 3_000,
            updatedAt: 3_500,
            errorMessage:
              "ENOENT reading E:\\LudensAgent\\secret\\contract.json\nextra line",
          },
        ],
      });
      const svcRoute = serviceBacked.handler(
        "GET",
        "/api/v1/sessions/s1/reflex-activity"
      );
      const svcResp = await svcRoute.handler(
        context(svcRoute.params, undefined, "GET")
      );
      assert.equal(svcResp.status, 200);
      const svcBody = svcResp.body as {
        designJobs: { jobId: string; errorMessage?: string }[];
      };
      assert.equal(svcBody.designJobs.length, 1);
      assert.equal(svcBody.designJobs[0]?.jobId, "rflxdes_fail");
      assert.equal(
        svcBody.designJobs[0]?.errorMessage,
        "ENOENT reading [path] extra line"
      );

      // 404 when session does not exist
      const missing = build({ dataDir: dir, stateOverride: null });
      const missingRoute = missing.handler(
        "GET",
        "/api/v1/sessions/s1/reflex-activity"
      );
      await assert.rejects(
        async () => missingRoute.handler(context(missingRoute.params, undefined, "GET")),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 404 &&
          err.code === "session_not_found"
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("accepts retrospective and extended driver fields on PUT /api/v1/sessions/:sessionKey", async () => {
    const receivedPatches: unknown[] = [];
    const harness = build({
      updateSession: (spec) => {
        receivedPatches.push(spec);
      },
    });
    const putRoute = harness.handler("PUT", "/api/v1/sessions/:sessionKey");
    const payload = {
      driver: {
        idleHeartbeatSeconds: 30,
        activeWorkspaceFollowupSeconds: 0,
        sequenceDefaultOnError: "continue",
      },
      retrospective: {
        enabled: true,
        items: { "builtin.stage_stalled": false },
        minIntervalMs: 60_000,
      },
    };
    const resp = await putRoute.handler(
      context(putRoute.params, { session: payload }, "PUT")
    );
    assert.equal(resp.status, 200);
    assert.deepEqual(receivedPatches, [payload]);
  });
});
