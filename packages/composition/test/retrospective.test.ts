import assert from "node:assert/strict";
import test from "node:test";

import {
  BUILTIN_RETROSPECTIVE_ITEMS,
  createRetrospectiveCoordinator,
  mergeRetrospectiveConfig,
  parseRetrospectiveCoordinatorState,
  type RetrospectiveItemDescriptor,
} from "@ludens/composition/retrospective";
import { createSessionDriver } from "@ludens/composition/driver";
import {
  createGoalProgressTracker,
  parseExplorationLedgerFile,
} from "@ludens/composition/goal-progress";
import { validateSessionSpec } from "@ludens/composition/profiles";
import {
  createLearningAwareModePolicy,
  createSessionHazardTracker,
} from "@ludens/composition/session-service";
import type { WakeupStore } from "@ludens/composition/wakeups";

function createStubWakeupStore(): WakeupStore {
  return {
    read: async () => null,
    schedule: async () => {
      throw new Error("not implemented");
    },
    clear: async () => undefined,
    subscribe: () => () => undefined,
  };
}

const STELLARIS_TEST_ITEMS: readonly RetrospectiveItemDescriptor[] = [
  {
    id: "stellaris.periodic_era_review",
    label: "Periodic Era Review",
    description: "Fires every 5 in-game years.",
    defaultEnabled: true,
    defaultCooldownMs: 60_000,
  },
  {
    id: "stellaris.first_contact_milestone",
    label: "First Contact Milestone",
    description: "Fires on completing first contact with a new empire.",
    defaultEnabled: false,
    preferredMode: "deliberate",
  },
  {
    id: "stellaris.crisis_setback_review",
    label: "Crisis Setback Review",
    description: "Fires on severe economic deficit or fleet loss.",
    defaultEnabled: true,
    defaultCooldownMs: 300_000,
  },
];

test("RetrospectiveCoordinator: optional item switches, precedence, master off, and phase dedup across restart", () => {
  let now = 1_000_000;
  const merged = mergeRetrospectiveConfig(
    {
      items: {
        "builtin.high_commute_ratio": false,
        "builtin.low_verified_runway": false,
        "stellaris.periodic_era_review": true,
      },
      minIntervalMs: 10_000,
    },
    {
      items: {
        "stellaris.first_contact_milestone": true,
      },
    }
  );
  assert.equal(merged?.items?.["builtin.high_commute_ratio"], false);
  assert.equal(merged?.items?.["stellaris.first_contact_milestone"], true);
  assert.equal(merged?.minIntervalMs, 10_000);

  let dirtyCalls = 0;
  const coordinator = createRetrospectiveCoordinator({
    adapterItems: STELLARIS_TEST_ITEMS,
    config: merged,
    clock: () => now,
    onDirty: () => {
      dirtyCalls += 1;
    },
  });

  // Built-in catalog exposes all 7 MC/generic items.
  assert.equal(BUILTIN_RETROSPECTIVE_ITEMS.length, 7);
  assert.equal(coordinator.isBuiltInReasonEnabled("repeated_setbacks"), true);
  assert.equal(coordinator.isBuiltInReasonEnabled("high_commute_ratio"), false);
  assert.equal(coordinator.isBuiltInReasonEnabled("low_verified_runway"), false);
  assert.equal(coordinator.isItemEnabled("stellaris.first_contact_milestone"), true);
  assert.equal(coordinator.isItemEnabled("undeclared.item"), false);

  const handle = coordinator.handle();
  // Undeclared item is rejected fail-closed.
  assert.equal(
    handle.trigger({ itemId: "undeclared.item", reason: "noop" }),
    false
  );
  // Valid adapter phase proposal is accepted and deduplicated while pending.
  assert.equal(
    handle.trigger({
      itemId: "stellaris.periodic_era_review",
      reason: "periodic_era_review",
      phase: "year_2205",
      facts: { gameDate: "2205.01.01", colonies: 2 },
    }),
    true
  );
  assert.equal(
    handle.trigger({
      itemId: "stellaris.periodic_era_review",
      reason: "periodic_era_review",
      phase: "year_2205",
    }),
    false
  );
  assert.ok(dirtyCalls >= 1);

  const peeked = coordinator.peek(now);
  assert.deepEqual(peeked?.triggerReasons, ["periodic_era_review"]);
  assert.equal(peeked?.approachLedger, undefined);
  assert.equal(peeked?.triggerProposals?.length, 1);
  assert.equal(peeked?.triggerProposals?.[0]?.phase, "year_2205");
  assert.equal(peeked?.preferredMode, "retrospective");

  // Consume and rollback via restore().
  const consumed = coordinator.consume(now);
  assert.ok(consumed !== undefined);
  assert.equal(coordinator.peek(now), undefined);
  consumed.restore();
  assert.equal(coordinator.peek(now)?.triggerProposals?.length, 1);

  // Consume for real.
  const committed = coordinator.consume(now);
  assert.ok(committed !== undefined);
  assert.equal(coordinator.peek(now), undefined);

  // Persist & reload into a fresh coordinator (simulating process restart).
  const exported = coordinator.exportState();
  const parsed = parseRetrospectiveCoordinatorState(
    JSON.parse(JSON.stringify(exported))
  );
  assert.ok(parsed !== undefined);

  const reloaded = createRetrospectiveCoordinator({
    adapterItems: STELLARIS_TEST_ITEMS,
    config: merged,
    clock: () => now,
    initialState: parsed,
  });

  // Same phase after restart is deduplicated even past cooldown.
  now += 120_000;
  assert.equal(
    reloaded.handle().trigger({
      itemId: "stellaris.periodic_era_review",
      reason: "periodic_era_review",
      phase: "year_2205",
    }),
    false
  );
  // Next phase succeeds once cooldown elapsed.
  assert.equal(
    reloaded.handle().trigger({
      itemId: "stellaris.periodic_era_review",
      reason: "periodic_era_review",
      phase: "year_2210",
    }),
    true
  );
  // clear() removes pending proposal.
  reloaded.handle().clear("stellaris.periodic_era_review");
  assert.equal(reloaded.peek(now), undefined);

  // Master switch enabled: false disables all triggers.
  const disabled = createRetrospectiveCoordinator({
    adapterItems: STELLARIS_TEST_ITEMS,
    config: { enabled: false },
    clock: () => now,
  });
  assert.equal(
    disabled.handle().trigger({
      itemId: "stellaris.periodic_era_review",
      reason: "periodic_era_review",
      phase: "year_2215",
    }),
    false
  );
});

test("RetrospectiveCoordinator: preferredMode resolves deliberate when all active items prefer deliberate", () => {
  const now = 2_000_000;
  const coordinator = createRetrospectiveCoordinator({
    adapterItems: STELLARIS_TEST_ITEMS,
    config: {
      items: { "stellaris.first_contact_milestone": true },
    },
    clock: () => now,
  });
  assert.equal(
    coordinator.handle().trigger({
      itemId: "stellaris.first_contact_milestone",
      reason: "first_contact_milestone",
      phase: "contact_7",
    }),
    true
  );
  assert.equal(coordinator.peek(now)?.preferredMode, "deliberate");
});

test("GoalProgressTracker respects isMacroRetrospectiveReasonEnabled and ExplorationLedgerFile persists retrospectiveState", () => {
  const tracker = createGoalProgressTracker({
    sessionKey: "retro-filter",
    isMacroRetrospectiveReasonEnabled: (reason) => reason !== "milestone_stalled",
  });
  // Without an active project, noteAffectMilestoneStalled returns false.
  assert.equal(tracker.noteAffectMilestoneStalled(), false);

  const ledgerFile = {
    formatVersion: 1 as const,
    updatedAt: 1000,
    spaces: {},
    retrospectiveState: {
      pendingProposals: [
        {
          itemId: "stellaris.periodic_era_review",
          reason: "periodic_era_review",
          phase: "year_2205",
          proposedAt: 900,
        },
      ],
      lastFiredByItemId: {
        "stellaris.periodic_era_review": { at: 500, phase: "year_2200" },
      },
      lastFiredAt: 500,
    },
  };
  const parsed = parseExplorationLedgerFile(ledgerFile);
  assert.equal(parsed?.initialRetrospectiveState?.pendingProposals.length, 1);
  assert.equal(
    parsed?.initialRetrospectiveState?.lastFiredByItemId[
      "stellaris.periodic_era_review"
    ]?.phase,
    "year_2200"
  );
});

test("Driver executes adapter-only macro_retrospective without approachLedger and forwards preferredMode", async () => {
  const now = 5_000_000;
  const coordinator = createRetrospectiveCoordinator({
    adapterItems: STELLARIS_TEST_ITEMS,
    config: {
      items: { "stellaris.first_contact_milestone": true },
    },
    clock: () => now,
  });
  coordinator.handle().trigger({
    itemId: "stellaris.first_contact_milestone",
    reason: "first_contact_milestone",
    phase: "contact_2",
    facts: { gameDate: "2208.04.01", knownEmpires: 1 },
  });

  const runInputs: unknown[] = [];
  const gateModes: Array<string | undefined> = [];
  const driver = createSessionDriver({
    clock: () => now,
    wakeups: createStubWakeupStore(),
    service: {
      get: async () => ({
        sessionKey: "s1",
        phase: "running",
        profileId: "p1",
        profileRevision: 1,
        packageId: "pkg",
        worldKey: "w1",
        memoryPartition: { kind: "shared", profileId: "p1" },
        world: { worldKey: "w1", worldId: "w1", generation: "g1" },
        createdAt: now - 10_000,
        updatedAt: now - 10_000,
        pausedIntervals: [],
        offlineIntervals: [],
        briefDelivered: true,
      }),
      spec: async () => ({
        sessionKey: "s1",
        profileId: "p1",
        profileRevision: 1,
        packageId: "pkg",
        connection: {},
        worldKey: "w1",
        memoryPartition: { kind: "shared", profileId: "p1" },
        createdAt: new Date(now).toISOString(),
        revision: 1,
        limits: {},
        grants: { allowedNamespaces: [] },
        driver: { idleHeartbeatSeconds: 90 },
      }),
      driverPort: async () => ({
        sessionId: "ses_1" as never,
        runtime: {
          getSessionStatus: async () => ({
            sessionId: "ses_1" as never,
            status: "active",
            openExecutionIds: [],
            runningExecutionIds: [],
          }),
          getPendingEventCount: async () => 0,
          hasUrgentPendingEvents: async () => false,
          run: async (input: unknown) => {
            runInputs.push(input);
            return { runId: "run_1", status: "completed" } as never;
          },
        } as never,
        observer: {
          subscribe: () => () => undefined,
          history: () => [],
        },
        drainSignals: () => [],
      }),
      openingRunInput: async () => null,
      markOpeningDelivered: async () => undefined,
      recordRunFinished: async () => undefined,
      subscribeReflexTriggers: () => () => undefined,
      adapterHealth: () => ({ state: "ready", since: now - 10_000 }),
      flushLearning: async () => undefined,
      withMacroRetrospectiveGate: async (_key, fn, preferredMode) => {
        gateModes.push(preferredMode);
        return fn();
      },
      peekMacroRetrospective: () => coordinator.peek(now),
      consumeMacroRetrospective: () => coordinator.consume(now),
      isRetrospectiveSafeToRun: () => true,
    },
  });

  await driver.start("s1");
  await driver.stop("s1");

  assert.equal(runInputs.length, 1);
  assert.deepEqual(gateModes, ["deliberate"]);
  const firstRun = runInputs[0] as {
    trigger: { type: string; reason?: string };
    signals?: Array<{ summary: string }>;
  };
  assert.equal(firstRun.trigger.reason, "macro_retrospective");
  const payload = JSON.parse(firstRun.signals?.[0]?.summary ?? "{}") as {
    fact?: string;
    triggerReasons?: string[];
    approachLedger?: unknown;
    triggerProposals?: Array<{ itemId: string; phase?: string; facts?: Record<string, unknown> }>;
  };
  assert.equal(payload.fact, "macro_retrospective");
  assert.deepEqual(payload.triggerReasons, ["first_contact_milestone"]);
  assert.equal(payload.approachLedger, undefined);
  assert.equal(payload.triggerProposals?.[0]?.itemId, "stellaris.first_contact_milestone");
  assert.equal(payload.triggerProposals?.[0]?.phase, "contact_2");
  assert.equal(payload.triggerProposals?.[0]?.facts?.knownEmpires, 1);
});

test("SessionHazardTracker and LearningAwareModePolicy support grand-strategy zero-lock and emergencyFastRouting=false", () => {
  const now = 10_000;
  const severeSignal = {
    id: "sig_1",
    sessionId: "ses_1" as never,
    gameId: "stellaris",
    source: "stellaris",
    category: "economy",
    type: "economy.deficit_critical",
    urgency: "high" as const,
    summary: "Energy deficit critical",
    timestamp: now,
    payload: { severity: "severe" },
    handlingHint: "deliberate_wakeup" as const,
  };

  // MC default: severe setback locks review for 120s awaiting respawn.
  const mcTracker = createSessionHazardTracker();
  mcTracker.observeSignal(
    { ...severeSignal, type: "player.death", category: "combat", urgency: "critical" },
    now
  );
  assert.equal(mcTracker.isSafeForReview(now + 1_000), false);

  // Stellaris mode (hazardQuietMs=0, recoveryFallbackMs=0): never locks awaiting respawn.
  const stellarisTracker = createSessionHazardTracker({
    hazardQuietMs: 0,
    recoveryFallbackMs: 0,
  });
  stellarisTracker.observeSignal(
    { ...severeSignal, type: "player.death", category: "combat", urgency: "critical" },
    now
  );
  assert.equal(stellarisTracker.isSafeForReview(now + 1), true);

  // When emergencyFastRouting=true (MC), acute emergency keeps game_event in fast.
  const mcPolicy = createLearningAwareModePolicy(new Set(), {
    isEmergencyActive: () => true,
  });
  const mcDecision = mcPolicy.evaluate({
    currentMode: "fast",
    suggestedMode: "deliberate",
    suggestionSource: "event",
    progressStatus: "stalled",
    trigger: { type: "game_event", event: "economy.deficit_critical", payload: {} },
    recentFailures: 0,
  });
  assert.equal(mcDecision.mode, "fast");

  // When emergencyFastRouting=false (Stellaris), isEmergencyActive returns false so strategic crises reach deliberate.
  const policy = createLearningAwareModePolicy(new Set(), {
    isEmergencyActive: () => false,
  });
  const decision = policy.evaluate({
    currentMode: "fast",
    suggestedMode: "deliberate",
    suggestionSource: "event",
    progressStatus: "stalled",
    trigger: { type: "game_event", event: "economy.deficit_critical", payload: {} },
    recentFailures: 0,
  });
  assert.equal(decision.mode, "deliberate");
});

test("validateSessionSpec validates new DriverConfig pacing/hazard fields and retrospective config", () => {
  const baseSpec = {
    sessionKey: "stellaris-test",
    profileId: "p1",
    profileRevision: 1,
    packageId: "ludens-stellaris",
    worldKey: "galaxy-1",
    connection: { transport: "mock" },
    limits: {},
    grants: { allowedNamespaces: ["stellaris"] },
    driver: {
      idleHeartbeatSeconds: 90,
      idleWakeupEscalateConsecutive: 0,
      idleWakeupEscalateWindowSeconds: 0,
      emergencyFastRouting: false,
      hazardQuietMs: 0,
      hazardRecoveryFallbackMs: 0,
    },
    retrospective: {
      enabled: true,
      items: {
        "builtin.high_commute_ratio": false,
        "stellaris.periodic_era_review": true,
      },
      minIntervalMs: 300_000,
      builtInThresholds: {
        stageStalledMs: 2_700_000,
      },
    },
  };
  const validated = validateSessionSpec(baseSpec);
  assert.equal(validated.driver.idleWakeupEscalateConsecutive, 0);
  assert.equal(validated.driver.emergencyFastRouting, false);
  assert.equal(validated.driver.hazardRecoveryFallbackMs, 0);
  assert.equal(validated.retrospective?.items?.["builtin.high_commute_ratio"], false);
  assert.equal(validated.retrospective?.minIntervalMs, 300_000);
  assert.equal(validated.retrospective?.builtInThresholds?.stageStalledMs, 2_700_000);

  assert.throws(
    () =>
      validateSessionSpec({
        ...baseSpec,
        driver: { ...baseSpec.driver, emergencyFastRouting: "no" },
      }),
    /driver\.emergencyFastRouting must be a boolean/
  );
  assert.throws(
    () =>
      validateSessionSpec({
        ...baseSpec,
        retrospective: { items: { bad: "yes" } },
      }),
    /retrospective\.items\.bad must be a boolean/
  );
});
