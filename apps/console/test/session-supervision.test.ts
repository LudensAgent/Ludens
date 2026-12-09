import { describe, expect, it } from "vitest";
import { parseHealth, parseSessionDetail, parseSessionSpec } from "@ludensagent/console/api/validate";
import {
  buildSessionSpec,
  validateSupervisionDraft,
} from "@ludensagent/console/pages/session-draft";
import { applySessionEvent, emptySessionModel } from "@ludensagent/console/stream/session-model";

describe("console Session supervision contract and reducer", () => {
  it("validates supervision draft defaults, bounds, and cross-field rules", () => {
    expect(
      validateSupervisionDraft({
        enabled: false,
        healthCheckIntervalSeconds: "invalid",
        initialBackoffSeconds: "invalid",
        maxBackoffSeconds: "invalid",
        maxAttempts: "invalid",
        stableResetSeconds: "invalid",
        restartOnDriverLimit: true,
      })
    ).toEqual({ value: { enabled: false }, errors: {} });

    const valid = validateSupervisionDraft({
      enabled: true,
      healthCheckIntervalSeconds: "10",
      initialBackoffSeconds: "5",
      maxBackoffSeconds: "60",
      maxAttempts: "8",
      stableResetSeconds: "45",
      restartOnDriverLimit: false,
    });
    expect(valid.errors).toEqual({});
    expect(valid.value).toEqual({
      enabled: true,
      healthCheckIntervalSeconds: 10,
      initialBackoffSeconds: 5,
      maxBackoffSeconds: 60,
      maxAttempts: 8,
      stableResetSeconds: 45,
      restartOnDriverLimit: false,
    });

    const badBackoff = validateSupervisionDraft({
      enabled: true,
      healthCheckIntervalSeconds: "5",
      initialBackoffSeconds: "120",
      maxBackoffSeconds: "30",
      maxAttempts: "5",
      stableResetSeconds: "60",
      restartOnDriverLimit: false,
    });
    expect(badBackoff.errors.initialBackoffSeconds).toBeTruthy();

    const spec = buildSessionSpec({
      sessionKey: "s1",
      profile: {
        profileId: "alpha",
        displayName: "Alpha",
        persona: "Curious",
        models: {
          provider: { providerId: "openai" },
          fast: "fast",
          deliberate: "deliberate",
        },
        memoryScope: "per_world",
        createdAt: "2026-11-24T00:00:00.000Z",
        revision: 1,
        hasApiKey: true,
      },
      packageId: "ludens.gridworld",
      connection: { seed: 1 },
      worldKey: "world-1",
      objective: "",
      notes: "",
      maxRunsPerHour: 120,
      idleHeartbeatSeconds: 30,
      reflexEnabled: false,
      supervision: valid.value,
      allowedNamespaces: ["gridworld"],
    });
    expect(spec.supervision).toEqual(valid.value);
  });

  it("parses health.supervision, session spec/detail supervision, and reduces session.supervision SSE", () => {
    const health = parseHealth({
      status: "ok",
      version: "0.1.0",
      uptimeMs: 1_000,
      sessions: [],
      supervision: {
        supervised: true,
        supervisorPid: 4321,
        restartCount: 2,
        lastCrashAt: 123_456,
        lastCrashKind: "uncaughtException",
      },
    });
    expect(health.supervision?.supervised).toBe(true);
    expect(health.supervision?.restartCount).toBe(2);

    const parsedSpec = parseSessionSpec({
      sessionKey: "s1",
      profileId: "alpha",
      profileRevision: 1,
      packageId: "ludens.gridworld",
      connection: { seed: 1 },
      worldKey: "world-1",
      limits: {},
      grants: { allowedNamespaces: ["gridworld"] },
      driver: {},
      supervision: { enabled: true, maxAttempts: 5 },
    });
    expect(parsedSpec.supervision).toEqual({ enabled: true, maxAttempts: 5 });

    const detail = parseSessionDetail({
      state: {
        sessionKey: "s1",
        phase: "running",
        profileId: "alpha",
        profileRevision: 1,
        packageId: "ludens.gridworld",
        worldKey: "world-1",
        memoryPartition: { kind: "world", profileId: "alpha", worldKey: "world-1" },
        world: { worldKey: "world-1", worldId: "world-1", generation: "default" },
        createdAt: 1,
        updatedAt: 2,
        pausedIntervals: [],
        offlineIntervals: [],
        briefDelivered: false,
      },
      spec: null,
      driver: null,
      mode: null,
      counters: { runsThisWindow: 0, activeRun: null, openExecutions: 0 },
      limits: null,
      supervision: {
        enabled: true,
        state: "backoff",
        attempt: 2,
        maxAttempts: 10,
        nextRetryAt: 50_000,
        lastFailure: "socket closed",
        lastRecoveryAt: null,
        totalRecoveries: 0,
      },
    });
    expect(detail.supervision?.state).toBe("backoff");
    expect(detail.supervision?.attempt).toBe(2);

    const next = applySessionEvent(emptySessionModel(), {
      id: 1,
      at: 50_000,
      type: "session.supervision",
      data: {
        sessionKey: "s1",
        event: "reconnected",
        status: {
          enabled: true,
          state: "monitoring",
          attempt: 1,
          maxAttempts: 10,
          nextRetryAt: null,
          lastFailure: null,
          lastRecoveryAt: 50_000,
          totalRecoveries: 1,
        },
      },
    });
    expect(next.malformedEvents).toBe(0);
    expect(next.supervision?.state).toBe("monitoring");
    expect(next.supervision?.totalRecoveries).toBe(1);
  });
});
