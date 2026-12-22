import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BUILTIN_RETROSPECTIVE_ITEMS,
  BUILTIN_RETROSPECTIVE_REASON_TO_ITEM_ID,
  createRetrospectiveCoordinator,
  mergeRetrospectiveConfig,
  parseRetrospectiveCoordinatorState,
  type RetrospectiveCheckpointContext,
  type RetrospectiveItemDescriptor,
  type RetrospectiveLedgerSource,
} from "@ludensagent/composition/retrospective";
import {
  createGoalProgressTracker,
  parseExplorationLedgerFile,
} from "@ludensagent/composition/goal-progress";
import type { WorkingContext } from "@ludensagent/core/context-state";

function makeWorkspace(overrides: Partial<WorkingContext> = {}): WorkingContext {
  return {
    workspaceId: "ws_stage",
    sessionId: "ses_test",
    horizon: "stage",
    summary: "Test stage",
    summaryRevision: 1,
    summaryUpdatedAt: 0,
    goal: "Test stage",
    lifecycle: "open",
    checklist: [],
    findings: [],
    constraints: [],
    uncertainties: [],
    conflicts: [],
    pendingQueries: [],
    decisionRefs: [],
    evidenceRefs: [],
    artifactRefs: [],
    createdAt: 0,
    updatedAt: 0,
    revision: 1,
    ...overrides,
  };
}

const CUSTOM_ITEM: RetrospectiveItemDescriptor = {
  id: "adapter.economic_deficit",
  label: "Economic deficit",
  description: "Sustained negative net balance.",
  defaultEnabled: true,
  defaultCooldownMs: 10_000,
};

const OPT_IN_ITEM: RetrospectiveItemDescriptor = {
  id: "adapter.opt_in_check",
  label: "Opt-in check",
  description: "Disabled unless explicitly enabled.",
  defaultEnabled: false,
};

const CHECKPOINT_ITEM: RetrospectiveItemDescriptor = {
  id: "adapter.high_rework_ratio",
  label: "High rework ratio",
  description: "Domain checkpoint rule.",
  defaultEnabled: true,
};

function makeLedgerSource(
  reasons: readonly string[] = []
): {
  readonly source: RetrospectiveLedgerSource;
  readonly state: {
    pending: boolean;
    markConsumedCount: number;
    markRestoredCount: number;
    consumeCount: number;
    restoreCount: number;
  };
} {
  const state = {
    pending: reasons.length > 0,
    markConsumedCount: 0,
    markRestoredCount: 0,
    consumeCount: 0,
    restoreCount: 0,
  };
  const ledger = {
    projectWorkspaceId: "ws_proj",
    closedStagesWithoutMilestone: 3,
    stagesSinceLastRetrospective: 3,
    totalOnlineMs: 3_000_000,
    reworkAndUpkeepOnlineMs: 1_500_000,
    totalMovementOnlineMs: 0,
    totalKnownCommuteM: 0,
    detourCount: 0,
    setbackCount: 0,
    byGoalKind: {},
    topLosses: [],
  };
  const source: RetrospectiveLedgerSource = {
    peek: () =>
      state.pending
        ? { triggerReasons: [...reasons], approachLedger: ledger }
        : undefined,
    consume: () => {
      if (!state.pending) return undefined;
      state.pending = false;
      state.consumeCount += 1;
      return {
        triggerReasons: [...reasons],
        approachLedger: ledger,
        restore: () => {
          state.pending = true;
          state.restoreCount += 1;
        },
      };
    },
    markCheckpointConsumed: () => {
      state.markConsumedCount += 1;
      let restored = false;
      return {
        restore: () => {
          if (restored) return;
          restored = true;
          state.markRestoredCount += 1;
        },
      };
    },
    readApproachLedger: () => ledger,
  };
  return { source, state };
}

describe("RetrospectiveCoordinator", () => {
  it("exposes only the 4 strictly game-agnostic cognitive built-in items", () => {
    assert.deepEqual(
      BUILTIN_RETROSPECTIVE_ITEMS.map((item) => item.id),
      [
        "builtin.expected_stages_exceeded",
        "builtin.repeated_setbacks",
        "builtin.milestone_stalled",
        "builtin.stage_stalled",
      ]
    );
    assert.deepEqual(Object.keys(BUILTIN_RETROSPECTIVE_REASON_TO_ITEM_ID), [
      "expected_stages_exceeded",
      "repeated_setbacks",
      "milestone_stalled",
      "stage_stalled",
    ]);
  });

  it("merges adapter defaultRetrospective and session retrospective overrides cleanly", () => {
    assert.equal(mergeRetrospectiveConfig(undefined, undefined), undefined);
    const merged = mergeRetrospectiveConfig(
      {
        enabled: true,
        minIntervalMs: 60_000,
        items: {
          "builtin.stage_stalled": false,
          "adapter.opt_in_check": true,
        },
        builtInThresholds: { minOnlineMs: 1_800_000, stageStalledMs: 900_000 },
      },
      {
        items: { "builtin.stage_stalled": true },
        builtInThresholds: { stageStalledMs: 1_200_000 },
      }
    );
    assert.deepEqual(merged, {
      enabled: true,
      minIntervalMs: 60_000,
      items: {
        "builtin.stage_stalled": true,
        "adapter.opt_in_check": true,
      },
      builtInThresholds: {
        minOnlineMs: 1_800_000,
        stageStalledMs: 1_200_000,
      },
    });
  });

  it("prevents adapter items from overriding built-in item ids", () => {
    const coord = createRetrospectiveCoordinator({
      adapterItems: [
        {
          id: "builtin.repeated_setbacks",
          label: "Forged",
          description: "Must be ignored",
          defaultEnabled: false,
        },
        CUSTOM_ITEM,
      ],
    });
    assert.equal(coord.isBuiltInReasonEnabled("repeated_setbacks"), true);
    const ids = coord.descriptors.map((item) => item.id);
    assert.equal(
      ids.filter((id) => id === "builtin.repeated_setbacks").length,
      1
    );
    assert.ok(ids.includes(CUSTOM_ITEM.id));
  });

  it("handles async adapter hook proposals, phase dedup, cooldowns, minIntervalMs, clear, and atomic restore", () => {
    let now = 1_000;
    let dirtyCount = 0;
    const { source } = makeLedgerSource();
    const coord = createRetrospectiveCoordinator({
      adapterItems: [CUSTOM_ITEM, OPT_IN_ITEM],
      config: { minIntervalMs: 5_000 },
      clock: () => now,
      ledgerSource: source,
      onDirty: () => {
        dirtyCount += 1;
      },
    });
    const handle = coord.handle();

    // Unknown and disabled items are rejected.
    assert.equal(
      handle.trigger({ itemId: "adapter.unknown", reason: "nope" }),
      false
    );
    assert.equal(
      handle.trigger({ itemId: OPT_IN_ITEM.id, reason: "opt_in" }),
      false
    );
    assert.equal(
      handle.trigger({ itemId: CUSTOM_ITEM.id, reason: "   " }),
      false
    );

    // Valid proposal accepted, facts sanitized (drops undefined, keeps plain data).
    assert.equal(
      handle.trigger({
        itemId: CUSTOM_ITEM.id,
        reason: "deficit",
        phase: "year_2205",
        facts: { net: -12, extra: undefined },
        preferredMode: "deliberate",
      }),
      true
    );
    assert.ok(dirtyCount >= 1);

    // Duplicate while already pending is rejected.
    assert.equal(
      handle.trigger({
        itemId: CUSTOM_ITEM.id,
        reason: "deficit",
        phase: "year_2205",
      }),
      false
    );

    const peeked = coord.peek(now);
    assert.deepEqual(peeked?.triggerReasons, ["deficit"]);
    assert.equal(peeked?.preferredMode, "deliberate");
    assert.deepEqual(peeked?.triggerProposals?.[0]?.facts, { net: -12 });

    // Consume and rollback restores pending proposal and clears lastFired timestamps.
    const consumed = coord.consume(now)!;
    assert.equal(coord.peek(now), undefined);
    assert.equal(
      handle.trigger({
        itemId: CUSTOM_ITEM.id,
        reason: "deficit",
        phase: "year_2205",
      }),
      false,
      "same phase blocked after consume"
    );
    consumed.restore();
    assert.deepEqual(coord.peek(now)?.triggerReasons, ["deficit"]);
    // Calling restore twice is a no-op.
    consumed.restore();

    // Re-consume cleanly.
    const consumed2 = coord.consume(now)!;
    assert.ok(consumed2);

    // Cooldown (10_000 ms) blocks before expiry even for a new phase.
    now = 9_999;
    assert.equal(
      handle.trigger({
        itemId: CUSTOM_ITEM.id,
        reason: "deficit",
        phase: "year_2206",
      }),
      false
    );

    // Same phase still blocked even after cooldown.
    now = 12_000;
    assert.equal(
      handle.trigger({
        itemId: CUSTOM_ITEM.id,
        reason: "deficit",
        phase: "year_2205",
      }),
      false
    );

    // New phase accepted after cooldown, and clear() removes it cleanly.
    assert.equal(
      handle.trigger({
        itemId: CUSTOM_ITEM.id,
        reason: "deficit",
        phase: "year_2206",
      }),
      true
    );
    handle.clear(CUSTOM_ITEM.id);
    assert.equal(coord.peek(now), undefined);

    // Global minIntervalMs (5_000 ms) blocks peek/consume until elapsed.
    now = 2_000;
    const coordMin = createRetrospectiveCoordinator({
      adapterItems: [
        { ...CUSTOM_ITEM, defaultCooldownMs: 0 },
      ],
      config: { minIntervalMs: 5_000 },
      clock: () => now,
    });
    assert.equal(
      coordMin.handle().trigger({ itemId: CUSTOM_ITEM.id, reason: "r1" }),
      true
    );
    assert.ok(coordMin.consume(now));
    now = 4_000;
    assert.equal(
      coordMin.handle().trigger({ itemId: CUSTOM_ITEM.id, reason: "r2" }),
      true
    );
    assert.equal(coordMin.peek(now), undefined, "gated by minIntervalMs");
    assert.equal(coordMin.consume(now), undefined, "gated by minIntervalMs");
    assert.equal(
      coordMin.hasPendingProposals(),
      true,
      "hasPendingProposals still reports queued proposal while minIntervalMs defers delivery"
    );
    now = 7_000;
    assert.deepEqual(coordMin.peek(now)?.triggerReasons, ["r2"]);
  });

  it("evaluates adapter checkpoints, refreshes deferred checkpoint facts in place, isolates evaluator throws, advances ledger baseline on consume, and clears on approach reset", () => {
    let now = 5_000;
    let dirtyCount = 0;
    let reportedRatio = 0.5;
    const { source, state } = makeLedgerSource();
    const coord = createRetrospectiveCoordinator({
      adapterItems: [CHECKPOINT_ITEM],
      evaluateCheckpoint: (ctx) => {
        if (ctx.approachLedger.reworkAndUpkeepOnlineMs >= 1_000_000) {
          return [
            {
              itemId: CHECKPOINT_ITEM.id,
              reason: "high_rework_ratio",
              facts: { ratio: reportedRatio, spatialEnabled: ctx.spatialEnabled },
            },
          ];
        }
        return [];
      },
      clock: () => now,
      ledgerSource: source,
      onDirty: () => {
        dirtyCount += 1;
      },
    });

    const ctx: RetrospectiveCheckpointContext = {
      at: now,
      stageCountGate: true,
      durationGate: false,
      spatialEnabled: true,
      approachLedger: source.readApproachLedger!(now)!,
    };
    assert.equal(coord.hasPendingProposals(), false);
    assert.equal(coord.evaluateCheckpoint(ctx), 1);
    assert.equal(coord.hasPendingProposals(), true);
    const dirtyAfterEnqueue = dirtyCount;
    const pending = coord.peek(now);
    assert.deepEqual(pending?.triggerReasons, ["high_rework_ratio"]);
    assert.equal(pending?.triggerProposals?.[0]?.checkpointScoped, true);
    assert.deepEqual(pending?.triggerProposals?.[0]?.facts, {
      ratio: 0.5,
      spatialEnabled: true,
    });

    // Re-evaluating with identical facts is a clean no-op (no duplicate, no dirty mark).
    assert.equal(coord.evaluateCheckpoint({ ...ctx, at: now + 1_000 }), 0);
    assert.equal(dirtyCount, dirtyAfterEnqueue);
    assert.equal(coord.peek(now + 1_000)?.triggerProposals?.length, 1);

    // Re-evaluating with fresher checkpoint facts updates the pending entry in place.
    reportedRatio = 0.68;
    now = 9_000;
    assert.equal(coord.evaluateCheckpoint({ ...ctx, at: now }), 0);
    assert.equal(dirtyCount, dirtyAfterEnqueue + 1);
    const refreshed = coord.peek(now);
    assert.equal(refreshed?.triggerProposals?.length, 1);
    assert.deepEqual(refreshed?.triggerProposals?.[0]?.facts, {
      ratio: 0.68,
      spatialEnabled: true,
    });
    assert.equal(refreshed?.triggerProposals?.[0]?.proposedAt, 9_000);

    // Approach reset clears checkpoint-scoped proposals while keeping async hook proposals.
    const asyncItem: RetrospectiveItemDescriptor = {
      id: "adapter.async_alert",
      label: "Async alert",
      description: "Event driven.",
      defaultEnabled: true,
    };
    const coordMixed = createRetrospectiveCoordinator({
      adapterItems: [CHECKPOINT_ITEM, asyncItem],
      evaluateCheckpoint: () => [
        { itemId: CHECKPOINT_ITEM.id, reason: "high_rework_ratio" },
      ],
      clock: () => now,
      ledgerSource: source,
    });
    coordMixed.evaluateCheckpoint(ctx);
    coordMixed
      .handle()
      .trigger({ itemId: asyncItem.id, reason: "async_reason" });
    coordMixed.clearCheckpointProposals();
    assert.deepEqual(coordMixed.peek(now)?.triggerReasons, ["async_reason"]);

    // Consuming a checkpoint-scoped proposal marks ledger baseline consumed and rolls back on restore().
    const consumed = coord.consume(now)!;
    assert.equal(state.markConsumedCount, 1);
    assert.equal(state.markRestoredCount, 0);
    consumed.restore();
    assert.equal(state.markRestoredCount, 1);
    assert.deepEqual(coord.peek(now)?.triggerReasons, ["high_rework_ratio"]);

    // Evaluator exception is isolated and never crashes composition.
    const throwingCoord = createRetrospectiveCoordinator({
      adapterItems: [CHECKPOINT_ITEM],
      evaluateCheckpoint: () => {
        throw new Error("adapter bug");
      },
      clock: () => now,
    });
    assert.equal(throwingCoord.evaluateCheckpoint(ctx), 0);
    assert.equal(throwingCoord.peek(now), undefined);
  });

  it("integrates end-to-end with createGoalProgressTracker and persists state across reload", () => {
    const MINUTE = 60_000;
    const project = makeWorkspace({
      workspaceId: "ws_proj",
      horizon: "project",
      milestones: [{ id: "m1", title: "Goal", status: "active", updatedAt: 0 }],
    });
    const stage = makeWorkspace({
      workspaceId: "ws_s1",
      horizon: "stage",
      parentWorkspaceId: "ws_proj",
      goalKind: "gathering",
    });

    let now = 0;
    let coordinator!: ReturnType<typeof createRetrospectiveCoordinator>;
    const tracker = createGoalProgressTracker({
      sessionKey: "retro-e2e",
      isMacroRetrospectiveReasonEnabled: (reason) =>
        coordinator.isBuiltInReasonEnabled(reason),
      hasPendingExternalMacroRetrospective: () =>
        coordinator.hasPendingProposals(),
      onMacroRetrospectiveCheckpoint: (checkpoint) => {
        coordinator.evaluateCheckpoint({ ...checkpoint, spatialEnabled: true });
      },
      onMacroRetrospectiveApproachReset: () => {
        coordinator.clearCheckpointProposals();
      },
    });
    coordinator = createRetrospectiveCoordinator({
      adapterItems: [CHECKPOINT_ITEM],
      evaluateCheckpoint: (ctx) =>
        ctx.approachLedger.reworkAndUpkeepOnlineMs /
          Math.max(1, ctx.approachLedger.totalOnlineMs) >=
        0.45
          ? [{ itemId: CHECKPOINT_ITEM.id, reason: "high_rework_ratio" }]
          : [],
      clock: () => now,
      ledgerSource: {
        peek: (at, off, paused) =>
          tracker.peekMacroRetrospective(at, off, paused),
        consume: (at, off, paused) =>
          tracker.consumeMacroRetrospective(at, off, paused),
        markCheckpointConsumed: (at, off, paused) =>
          tracker.markMacroRetrospectiveConsumed(at, off, paused),
        readApproachLedger: (at, off, paused) =>
          tracker.readApproachLedger(at, off, paused),
      },
    });

    const storageLedger = {
      storageComplete: true,
      verifiedContainers: new Map([
        ["chest@0,64,0", { counts: new Map([["minecraft:coal", 16]]) }],
      ]),
      rememberedContainerKeys: new Set<string>(),
      verifiedStorageCounts: new Map([["minecraft:coal", 16]]),
      carriedCounts: new Map<string, number>(),
    };
    tracker.observeWorld({
      workspace: stage,
      parentProject: project,
      at: 0,
      worldLedger: storageLedger,
    });
    assert.equal(
      tracker.runtimeFacts(0)?.storageSummaryFact,
      undefined,
      "active stage stays quiet without any pending retrospective"
    );
    now = 45 * MINUTE;
    tracker.recordRun({
      workspace: stage,
      parentProject: project,
      at: now,
      hasToolCalls: true,
      worldLedger: storageLedger,
    });

    // Core built-in stays silent; adapter checkpoint proposal fires via coordinator.
    assert.equal(tracker.peekMacroRetrospective(now), undefined);
    assert.deepEqual(coordinator.peek(now)?.triggerReasons, [
      "high_rework_ratio",
    ]);
    // Pending adapter checkpoint proposal still surfaces storageSummaryFact on an active stage.
    assert.equal(
      tracker.runtimeFacts(now)?.storageSummaryFact,
      "Storage distribution fact: 1 verified container(s), 0 unverified remembered container(s)"
    );

    // Export and reload both exploration ledger and retrospective state.
    const saved = JSON.parse(
      JSON.stringify({
        ...tracker.exportExplorationLedger(now),
        retrospectiveState: coordinator.exportState(),
      })
    );
    const parsed = parseExplorationLedgerFile(saved);
    assert.ok(parsed?.initialRetrospectiveState);
    const reloadedCoord = createRetrospectiveCoordinator({
      adapterItems: [CHECKPOINT_ITEM],
      initialState: parsed?.initialRetrospectiveState,
      clock: () => now,
    });
    assert.deepEqual(reloadedCoord.peek(now)?.triggerReasons, [
      "high_rework_ratio",
    ]);

    // Consuming advances the ledger duration cooldown so immediate next run stays silent.
    const consumed = coordinator.consume(now)!;
    assert.ok(consumed);
    now = 46 * MINUTE;
    tracker.recordRun({
      workspace: stage,
      parentProject: project,
      at: now,
      hasToolCalls: true,
    });
    assert.equal(coordinator.peek(now), undefined);

    // Right after consuming (observedRuns === affectCoveredThroughRun), a pending external
    // proposal still lets noteAffectMilestoneStalled() merge milestone_stalled into the review.
    const externalPendingTracker = createGoalProgressTracker({
      sessionKey: "retro-affect-merge",
      hasPendingExternalMacroRetrospective: () => true,
    });
    externalPendingTracker.observeWorld({
      workspace: stage,
      parentProject: project,
      at: 0,
    });
    externalPendingTracker.markMacroRetrospectiveConsumed(100);
    externalPendingTracker.recordRun({
      workspace: stage,
      parentProject: project,
      at: 200,
      hasToolCalls: true,
    });
    assert.equal(externalPendingTracker.noteAffectMilestoneStalled(), true);
    assert.deepEqual(
      externalPendingTracker.peekMacroRetrospective(200)?.triggerReasons,
      ["milestone_stalled"]
    );

    // When builtin.milestone_stalled is disabled, noteAffectMilestoneStalled() returns false
    // so SessionService does not swallow the affect stage_review escalation.
    const disabledMilestoneTracker = createGoalProgressTracker({
      sessionKey: "retro-affect-disabled",
      isMacroRetrospectiveReasonEnabled: (reason) =>
        reason !== "milestone_stalled",
    });
    disabledMilestoneTracker.observeWorld({
      workspace: stage,
      parentProject: project,
      at: 0,
    });
    assert.equal(disabledMilestoneTracker.noteAffectMilestoneStalled(), false);
    assert.equal(disabledMilestoneTracker.peekMacroRetrospective(0), undefined);
  });

  it("disables all triggers when retrospective.enabled is false", () => {
    const { source } = makeLedgerSource(["repeated_setbacks"]);
    const coord = createRetrospectiveCoordinator({
      adapterItems: [CUSTOM_ITEM, CHECKPOINT_ITEM],
      evaluateCheckpoint: () => [
        { itemId: CHECKPOINT_ITEM.id, reason: "high_rework_ratio" },
      ],
      config: { enabled: false },
      ledgerSource: source,
    });
    assert.equal(coord.isBuiltInReasonEnabled("repeated_setbacks"), false);
    assert.equal(
      coord.handle().trigger({ itemId: CUSTOM_ITEM.id, reason: "deficit" }),
      false
    );
    assert.equal(
      coord.evaluateCheckpoint({
        at: 100,
        stageCountGate: true,
        durationGate: true,
        approachLedger: source.readApproachLedger!(100)!,
      }),
      0
    );
    assert.equal(coord.peek(100), undefined);
    assert.equal(coord.consume(100), undefined);
  });

  it("handles fact sanitization limits, malformed persisted states, built-in/adapter merging, eviction, and preferredMode precedence", () => {
    // 1. mergeRetrospectiveConfig edge cases (one-sided inputs).
    assert.deepEqual(mergeRetrospectiveConfig({ enabled: false }, undefined), {
      enabled: false,
    });
    assert.deepEqual(mergeRetrospectiveConfig(undefined, { minIntervalMs: 1_000 }), {
      minIntervalMs: 1_000,
    });

    // 2. parseRetrospectiveCoordinatorState rejects malformed inputs and keeps valid bounded entries.
    assert.equal(parseRetrospectiveCoordinatorState(null), undefined);
    assert.equal(parseRetrospectiveCoordinatorState({}), undefined);
    const parsedState = parseRetrospectiveCoordinatorState({
      pendingProposals: [
        "bad",
        { itemId: "", reason: "x", proposedAt: 1 },
        { itemId: "a", reason: "ok", proposedAt: -1 },
        {
          itemId: "adapter.economic_deficit",
          reason: "deficit",
          phase: "p1",
          facts: { x: 1 },
          proposedAt: 100,
          preferredMode: "deliberate",
          checkpointScoped: true,
        },
      ],
      lastFiredByItemId: {
        "": { at: 1 },
        bad: { at: -5 },
        "adapter.economic_deficit": { at: 90, phase: "p0" },
      },
      lastFiredAt: 90,
    });
    assert.equal(parsedState?.pendingProposals.length, 1);
    assert.deepEqual(parsedState?.lastFiredByItemId, {
      "adapter.economic_deficit": { at: 90, phase: "p0" },
    });
    assert.equal(parsedState?.lastFiredAt, 90);

    // 3. Oversized (>4KB) and circular facts are safely stripped without rejecting the proposal.
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const coord = createRetrospectiveCoordinator({
      adapterItems: [
        { ...CUSTOM_ITEM, defaultCooldownMs: 0, preferredMode: "deliberate" },
        ...Array.from({ length: 18 }, (_, i) => ({
          id: `adapter.item_${i}`,
          label: `Item ${i}`,
          description: "Test item",
          defaultEnabled: true,
        })),
      ],
      clock: () => 5_000,
    });
    assert.equal(
      coord.handle().trigger({
        itemId: CUSTOM_ITEM.id,
        reason: "oversized_facts",
        facts: { blob: "x".repeat(5_000) },
      }),
      true
    );
    assert.equal(coord.peek(5_000)?.triggerProposals?.[0]?.facts, undefined);
    assert.equal(coord.peek(5_000)?.preferredMode, "deliberate");
    coord.handle().clear(CUSTOM_ITEM.id);
    // Clearing non-existent item is a safe no-op.
    coord.handle().clear("adapter.missing");

    assert.equal(
      coord.handle().trigger({
        itemId: CUSTOM_ITEM.id,
        reason: "cyclic_facts",
        facts: cyclic,
      }),
      true
    );
    assert.equal(coord.peek(5_000)?.triggerProposals?.[0]?.facts, undefined);

    // Enqueuing more than 16 pending proposals evicts the oldest to stay bounded.
    for (let i = 0; i < 18; i += 1) {
      assert.equal(
        coord.handle().trigger({
          itemId: `adapter.item_${i}`,
          reason: `r_${i}`,
        }),
        true
      );
    }
    assert.equal(coord.peek(5_000)?.triggerProposals?.length, 16);

    // 4. Combining built-in ledger review + adapter proposal merges reasons and restores both atomically.
    const { source, state } = makeLedgerSource(["repeated_setbacks"]);
    const mergedCoord = createRetrospectiveCoordinator({
      adapterItems: [{ ...CUSTOM_ITEM, preferredMode: "deliberate" }],
      clock: () => 20_000,
      ledgerSource: source,
    });
    mergedCoord.handle().trigger({
      itemId: CUSTOM_ITEM.id,
      reason: "deficit",
      preferredMode: "deliberate",
    });
    const peekMerged = mergedCoord.peek(20_000)!;
    assert.deepEqual(peekMerged.triggerReasons, ["repeated_setbacks", "deficit"]);
    assert.equal(peekMerged.preferredMode, "retrospective", "built-in ledger takes retrospective precedence over deliberate-only adapter proposal");
    const consumedMerged = mergedCoord.consume(20_000)!;
    assert.equal(state.consumeCount, 1);
    // An async proposal arriving between consume() and restore() must survive rollback.
    const lateItem: RetrospectiveItemDescriptor = {
      id: "adapter.late_signal",
      label: "Late signal",
      description: "Arrives during async runOnce race.",
      defaultEnabled: true,
    };
    const raceCoord = createRetrospectiveCoordinator({
      adapterItems: [CUSTOM_ITEM, lateItem],
      clock: () => 20_000,
    });
    raceCoord.handle().trigger({ itemId: CUSTOM_ITEM.id, reason: "first_reason" });
    const raceConsumed = raceCoord.consume(20_000)!;
    raceCoord.handle().trigger({ itemId: lateItem.id, reason: "late_reason" });
    raceConsumed.restore();
    assert.deepEqual(raceCoord.peek(20_000)?.triggerReasons, [
      "first_reason",
      "late_reason",
    ]);
    consumedMerged.restore();
    assert.equal(state.restoreCount, 1);
    assert.deepEqual(mergedCoord.peek(20_000)?.triggerReasons, ["repeated_setbacks", "deficit"]);
  });

  it("supersedes older pending phases on the same itemId while preserving distinct items and notifies onProposalEnqueued only for accepted entries", () => {
    const enqueuedEvents: Array<{ readonly itemId: string; readonly phase?: string; readonly reason: string; readonly checkpointScoped?: boolean }> = [];
    const coord = createRetrospectiveCoordinator({
      adapterItems: [
        { ...CUSTOM_ITEM, defaultCooldownMs: 0 },
        { ...CHECKPOINT_ITEM, defaultCooldownMs: 0 },
      ],
      evaluateCheckpoint: (ctx) => [
        {
          itemId: CHECKPOINT_ITEM.id,
          reason: "high_rework_ratio",
          phase: "stage-1",
          facts: { at: ctx.at },
        },
      ],
      clock: () => 20_000,
      onProposalEnqueued: (proposal) => {
        enqueuedEvents.push({
          itemId: proposal.itemId,
          phase: proposal.phase,
          reason: proposal.reason,
          checkpointScoped: proposal.checkpointScoped,
        });
      },
    });

    // 1. Newer phase on the same itemId supersedes an undelivered older phase instead of stacking.
    assert.equal(
      coord.handle().trigger({
        itemId: CUSTOM_ITEM.id,
        phase: "year_2205",
        reason: "periodic_review",
        facts: { year: 2205 },
      }),
      true
    );
    // Distinct itemId remains side-by-side when CUSTOM_ITEM advances phase.
    assert.equal(
      coord.handle().trigger({
        itemId: CHECKPOINT_ITEM.id,
        phase: "chk_1",
        reason: "other_item_reason",
      }),
      true
    );
    // Duplicate (itemId, phase) is rejected and does NOT fire onProposalEnqueued again.
    assert.equal(
      coord.handle().trigger({
        itemId: CUSTOM_ITEM.id,
        phase: "year_2205",
        reason: "periodic_review_dup",
      }),
      false
    );
    assert.equal(enqueuedEvents.length, 2);

    // Newer phase for CUSTOM_ITEM supersedes year_2205 in-place and updates facts.
    assert.equal(
      coord.handle().trigger({
        itemId: CUSTOM_ITEM.id,
        phase: "year_2210",
        reason: "periodic_review",
        facts: { year: 2210 },
      }),
      true
    );
    assert.equal(enqueuedEvents.length, 3);
    assert.deepEqual(
      (coord.peek(20_000)?.triggerProposals ?? []).map((p) => [p.itemId, p.phase, p.facts]),
      [
        [CHECKPOINT_ITEM.id, "chk_1", undefined],
        [CUSTOM_ITEM.id, "year_2210", { year: 2210 }],
      ],
      "newer phase must supersede older pending phase on same itemId while preserving distinct itemIds"
    );
    coord.handle().clear(CHECKPOINT_ITEM.id);

    // 2. When a newer phase arrives while an earlier phase is consumed, restore keeps only the newer phase for that itemId.
    const consumed = coord.consume(20_000)!;
    assert.equal(
      coord.handle().trigger({
        itemId: CUSTOM_ITEM.id,
        phase: "year_2210",
        reason: "periodic_review_deduped",
      }),
      false
    );
    assert.equal(
      coord.handle().trigger({
        itemId: CUSTOM_ITEM.id,
        phase: "year_2215",
        reason: "periodic_review_newer",
        facts: { year: 2215 },
      }),
      true
    );
    assert.equal(enqueuedEvents.length, 4);

    consumed.restore();
    assert.deepEqual(
      (coord.peek(20_000)?.triggerProposals ?? []).map((p) => [p.itemId, p.phase, p.reason, p.facts]),
      [
        [CUSTOM_ITEM.id, "year_2215", "periodic_review_newer", { year: 2215 }],
      ],
      "restore must keep the newer phase-2215 without duplicating superseded phase-2210 on the same itemId"
    );

    // Re-submitting an already-fired phase cannot clobber a newer pending phase.
    coord.handle().clear(CUSTOM_ITEM.id);
    assert.equal(
      coord.handle().trigger({
        itemId: CUSTOM_ITEM.id,
        phase: "year_2205",
        reason: "first",
      }),
      true
    );
    assert.ok(coord.consume(20_000));
    assert.equal(
      coord.handle().trigger({
        itemId: CUSTOM_ITEM.id,
        phase: "year_2210",
        reason: "second",
      }),
      true
    );
    assert.equal(
      coord.handle().trigger({
        itemId: CUSTOM_ITEM.id,
        phase: "year_2205",
        reason: "stale_repeat",
      }),
      false
    );
    assert.deepEqual(
      (coord.peek(20_000)?.triggerProposals ?? []).map((p) => [p.phase, p.reason]),
      [["year_2210", "second"]]
    );

    // When a matching (itemId, undefined) replacement arrives while consumed, restore keeps the newer entry without duplicating.
    coord.handle().clear(CUSTOM_ITEM.id);
    assert.equal(
      coord.handle().trigger({
        itemId: CUSTOM_ITEM.id,
        reason: "unphased_old",
      }),
      true
    );
    const consumedUnphased = coord.consume(20_000)!;
    assert.equal(
      coord.handle().trigger({
        itemId: CUSTOM_ITEM.id,
        reason: "unphased_new",
      }),
      true
    );
    consumedUnphased.restore();
    assert.deepEqual(
      (coord.peek(20_000)?.triggerProposals ?? []).map((p) => [p.phase, p.reason]),
      [[undefined, "unphased_new"]]
    );
    coord.handle().clear(CUSTOM_ITEM.id);

    // 3. Checkpoint evaluation fires onProposalEnqueued on first enqueue, NOT on in-place refresh.
    const { source } = makeLedgerSource();
    const beforeCpCount = enqueuedEvents.length;
    assert.equal(
      coord.evaluateCheckpoint({
        at: 21_000,
        stageCountGate: true,
        durationGate: false,
        approachLedger: source.readApproachLedger!(21_000)!,
      }),
      1
    );
    assert.equal(enqueuedEvents.length, beforeCpCount + 1);
    assert.equal(enqueuedEvents.at(-1)?.checkpointScoped, true);
    // Second checkpoint refreshes facts in-place without re-firing onProposalEnqueued.
    assert.equal(
      coord.evaluateCheckpoint({
        at: 22_000,
        stageCountGate: true,
        durationGate: false,
        approachLedger: source.readApproachLedger!(22_000)!,
      }),
      0
    );
    assert.equal(enqueuedEvents.length, beforeCpCount + 1);
  });
});
