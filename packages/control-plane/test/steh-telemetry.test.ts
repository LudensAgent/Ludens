import assert from "node:assert/strict";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type {
  SessionObserver,
  SessionObserverEvent,
} from "@ludensagent/composition/session-runtime";
import type {
  AgentProfile,
  AgentProfileDraft,
  SessionSpec,
} from "@ludensagent/composition/profiles";
import type {
  SessionDetailView,
  StehETokBreakdownView,
  StehEpochBalanceZone,
  StehPricingWeightsView,
} from "@ludensagent/control-plane/api-types";
import { createEventHub } from "@ludensagent/control-plane/event-hub";
import { createSessionEventProjector } from "@ludensagent/control-plane/session-events";
import { createSessionRoutes } from "@ludensagent/control-plane/session-routes";
import {
  createSessionStehStore,
  DEFAULT_STEH_PRICING_WEIGHTS,
  resolveStehPacing,
  resolveStehPricingWeights,
  type SessionStehReadInput,
} from "@ludensagent/control-plane/steh-telemetry";
import {
  AUTH,
  postJson,
  profileDraft,
  startApp,
  stopApp,
} from "./app-harness.ts";

function approx(actual: number, expected: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= 1e-6,
    `${label}: expected ${expected}, got ${actual}`
  );
}

function breakdownSum(breakdown: StehETokBreakdownView): number {
  return (
    breakdown.hitBase +
    breakdown.hitGrowth +
    breakdown.missBreak +
    breakdown.missDelta +
    breakdown.missTail +
    breakdown.out
  );
}

describe("session STEH telemetry store", () => {
  it("matches a full-scan window oracle across restarts, gaps and inclusive exclusions", async (test) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-oracle-"));
    test.after(() => rm(dir, { recursive: true, force: true }));
    const sessionDir = join(dir, "sessions", "oracle");
    await mkdir(sessionDir, { recursive: true });
    const time = (offset: number) => 1_740_000_000_000.25 + offset;
    const calls = [
      { sid: "first", times: [0, 52_000, 110_000] },
      {
        sid: "restart",
        times: [
          115_000, 180_000, 220_000, 224_999.5, 225_000, 229_000, 230_000, 240_000,
          245_000, 250_000, 300_000, 355_000, 364_999.75, 365_000,
          410_000, 530_000, 649_999.75, 650_000,
        ],
      },
      { sid: undefined, times: [775_001, 835_001, 895_001] },
      {
        sid: "last",
        times: [
          895_001, 919_999.25, 919_999.5, 970_000, 1_015_001, 1_020_001,
          1_039_999.5, 1_040_000, 1_045_001,
        ],
      },
    ]
      .flatMap(({ sid, times }) => times.map((offset) => ({ at: time(offset), sid })))
      .map((call, i) => ({ ...call, eTok: 100.25 + i, op: `call-${i}` }))
      .reverse();
    const actions = [
      -1, 0, 109_999, 114_999.5, 115_000, 116_000, 224_999.5, 225_000, 230_000,
      240_000, 245_000, 364_999.75, 365_000, 370_000, 410_000, 530_000, 650_000,
      775_001, 895_001, 1_015_001, 1_020_001, 1_039_999.75, 1_040_000, 1_045_001,
    ]
      .map((offset, i) => ({ at: time(offset), count: i + 1, op: `action-${i}` }))
      .reverse();
    const records = [
      ...calls.map(({ at, eTok, sid, op }) => ({ v: 1, kind: "call", at, in: eTok, sid, op })),
      ...actions.map(({ at, count, op }) => ({ v: 1, kind: "action", at, n: count, op })),
    ];
    await writeFile(
      join(sessionDir, "steh-telemetry.jsonl"),
      records.map((record) => JSON.stringify(record)).join("\n")
    );
    const paused = [
      { from: time(1_040_000) },
      { from: time(225_000), to: time(230_000) },
      { from: time(370_000), to: time(372_000) },
    ];
    const offline = [
      { from: time(1_045_001), to: time(1_046_000) },
      { from: time(229_000), to: time(240_000) },
      { from: time(370_000), to: time(370_000) },
    ];
    const exclusions = [...paused, ...offline];
    const visible = ({ at }: { at: number }) =>
      !exclusions.some((iv) => iv.from <= at && (iv.to === undefined || at <= iv.to));
    const visibleCalls = calls.filter(visible).sort((a, b) => a.at - b.at);
    const visibleActions = actions.filter(visible).sort((a, b) => a.at - b.at);

    // Hand-worked segment boundaries. The oracle scans every sample for each window.
    const segments = [
      [0, 110_000], [115_000, 224_999.5], [245_000, 365_000],
      [410_000, 650_000], [775_001, 1_039_999.5],
    ] as const;
    // These calls report only `in`, so every miss term is a single-chunk miss
    // and the epoch-relative hit terms are all zero.
    type OracleCall = (typeof visibleCalls)[number];
    const breakdownByCall = new Map<OracleCall, StehETokBreakdownView>();
    for (const [start, end] of segments) {
      const segmentCalls = visibleCalls.filter(
        (c) => c.at >= time(start) && c.at <= time(end)
      );
      let segmentPrev: OracleCall | undefined;
      for (const call of segmentCalls) {
        const inTok = call.eTok;
        if (segmentPrev === undefined) {
          breakdownByCall.set(call, {
            hitBase: 0, hitGrowth: 0, missBreak: inTok, missDelta: 0, missTail: 0, out: 0,
          });
        } else {
          const delta = Math.min(inTok, Math.max(0, inTok - segmentPrev.eTok));
          breakdownByCall.set(call, {
            hitBase: 0, hitGrowth: 0, missBreak: 0, missDelta: delta,
            missTail: inTok - delta, out: 0,
          });
        }
        segmentPrev = call;
      }
    }
    const meanBreakdownOf = (calls: readonly OracleCall[]): StehETokBreakdownView => ({
      hitBase: calls.reduce((s, c) => s + breakdownByCall.get(c)!.hitBase, 0) / calls.length,
      hitGrowth: calls.reduce((s, c) => s + breakdownByCall.get(c)!.hitGrowth, 0) / calls.length,
      missBreak: calls.reduce((s, c) => s + breakdownByCall.get(c)!.missBreak, 0) / calls.length,
      missDelta: calls.reduce((s, c) => s + breakdownByCall.get(c)!.missDelta, 0) / calls.length,
      missTail: calls.reduce((s, c) => s + breakdownByCall.get(c)!.missTail, 0) / calls.length,
      out: calls.reduce((s, c) => s + breakdownByCall.get(c)!.out, 0) / calls.length,
    });
    const sealedWindows = segments.flatMap(([start, end], index) => {
      const next = segments[index + 1];
      const windows = [];
      for (let t = start; t + 120_000 <= end + (next ? 15_000 : 0); t += 120_000) {
        const slice = visibleCalls.filter(
          (c) => c.at >= time(t) && c.at < time(t + 120_000) && c.at <= time(end)
        );
        if (slice.length === 0) continue;
        const stop = time(Math.min(t + 120_000, next?.[0] ?? Infinity));
        const count = visibleActions.reduce(
          (sum, a) => (a.at >= time(t) && a.at < stop ? sum + a.count : sum),
          0
        );
        const tokens = slice.reduce((sum, c) => sum + c.eTok, 0);
        const scale = 3_600_000 / Math.min(120_000, end - t);
        windows.push({
          endAt: time(Math.min(end, t + 119_999)),
          actionsPerHour: count * scale,
          eTokPerHour: tokens * scale,
          eTokPerCall: tokens / slice.length,
          callsPerHour: slice.length * scale,
          ...(count > 0 ? { eTokPerAction: tokens / count } : {}),
          breakdown: meanBreakdownOf(slice),
          rawTokens: { cacheHit: 0, cacheMiss: tokens, output: 0 },
        });
      }
      return windows;
    });
    const totalVisibleTokens = visibleCalls.reduce((sum, c) => sum + c.eTok, 0);
    const totalVisibleActions = visibleActions.reduce((sum, a) => sum + a.count, 0);
    const totalOnlineMs = segments.reduce((sum, [start, end]) => sum + (end - start), 0);
    const expected = {
      firstAtMs: time(0),
      latestSegmentStartAt: time(775_001),
      tailWindowStartAt: time(1_015_001),
      windowMs: 120_000,
      tailSlackMs: 15_000,
      maxGapMs: 120_000,
      onlineMs: totalOnlineMs,
      sealedWindows,
      tailCalls: visibleCalls
        .filter((c) => c.at >= time(919_999.5))
        .map(({ at, eTok, op }) => ({ at, eTok, operationId: op, inputTokens: eTok })),
      tailActions: visibleActions
        .filter((a) => a.at >= time(1_015_001))
        .map(({ at, count, op }) => ({ at, count, operationId: op })),
      weights: { hit: 0.1, miss: 1.0, out: 1.5 },
      breakdown: meanBreakdownOf(visibleCalls),
      rawTokens: { cacheHit: 0, cacheMiss: totalVisibleTokens, output: 0 },
      actionQuality: {
        dispatches: totalVisibleActions,
        units: totalVisibleActions,
        rejected: 0,
        stepsPerDispatch: 1,
        rejectRate: 0,
      },
    };
    const store = createSessionStehStore({ dataDir: dir });
    for (const [label, pausedIntervals, offlineIntervals] of [
      ["open pause", paused, offline],
      ["open offline interval", offline, paused],
    ] as const) {
      assert.deepEqual(
        await store.readSummary({ sessionKey: "oracle", pausedIntervals, offlineIntervals }),
        expected,
        label
      );
    }
  });

  it("reuses safe snapshots until records, lifecycle or interval bounds change", async (test) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-cache-"));
    test.after(() => rm(dir, { recursive: true, force: true }));
    const sessionKey = "cache";
    const sessionDir = join(dir, "sessions", sessionKey);
    const file = join(sessionDir, "steh-telemetry.jsonl");
    await mkdir(sessionDir, { recursive: true });
    const records = [
      { v: 1, kind: "call", at: 0, in: 100, sid: "a", op: "first" },
      { v: 1, kind: "action", at: 30_000, n: 2, sid: "a", op: "sealed" },
      { v: 1, kind: "call", at: 120_000, in: 200, sid: "a", op: "second" },
      { v: 1, kind: "action", at: 125_000, n: 1, sid: "a", op: "tail" },
    ];
    await writeFile(file, records.map((record) => JSON.stringify(record) + "\n").join(""));
    const store = createSessionStehStore({ dataDir: dir });
    const pausedIntervals = [{ from: -20, to: -10 }];
    const offlineIntervals = [{ from: 200_000, to: 210_000 }];
    const input = { sessionKey, pausedIntervals, offlineIntervals };
    const first = await store.readSummary(input);
    store.recordObserverEvent({
      sessionKey,
      event: { kind: "model:after", at: 125_500, payload: { outcome: { outcome: "success" } } },
    });
    const hit = await store.readSummary(structuredClone(input));
    assert.strictEqual(hit.sealedWindows, first.sealedWindows, "a call without usage preserves the cache");
    const expected = {
      firstAtMs: 0,
      latestSegmentStartAt: 0,
      tailWindowStartAt: 120_000,
      windowMs: 120_000,
      tailSlackMs: 15_000,
      maxGapMs: 120_000,
      onlineMs: 120_000,
      sealedWindows: [
        {
          endAt: 119_999, actionsPerHour: 60, eTokPerHour: 3_000, eTokPerCall: 100,
          callsPerHour: 30, eTokPerAction: 50,
          breakdown: {
            hitBase: 0, hitGrowth: 0, missBreak: 100, missDelta: 0, missTail: 0, out: 0,
          },
          rawTokens: { cacheHit: 0, cacheMiss: 100, output: 0 },
        },
      ],
      tailCalls: [
        { at: 0, eTok: 100, operationId: "first", inputTokens: 100 },
        { at: 120_000, eTok: 200, operationId: "second", inputTokens: 200 },
      ],
      tailActions: [{ at: 125_000, count: 1, operationId: "tail" }],
      weights: { hit: 0.1, miss: 1.0, out: 1.5 },
      breakdown: {
        hitBase: 0, hitGrowth: 0, missBreak: 50, missDelta: 50, missTail: 50, out: 0,
      },
      rawTokens: { cacheHit: 0, cacheMiss: 300, output: 0 },
      actionQuality: {
        dispatches: 3,
        units: 3,
        rejected: 0,
        stepsPerDispatch: 1,
        rejectRate: 0,
      },
    };
    Reflect.set(first, "firstAtMs", -1);
    for (const [list, field] of [
      [first.sealedWindows, "actionsPerHour"],
      [first.tailCalls, "eTok"],
      [first.tailActions, "count"],
    ] as const) {
      Reflect.set(list[0]!, field, -1);
      Reflect.set(list, "length", 0);
    }
    assert.deepEqual(
      await store.readSummary(input), expected, "caller mutations cannot affect later polls"
    );

    store.recordObserverEvent({
      sessionKey,
      coreSessionId: "a",
      event: {
        kind: "tool:batch_after",
        at: 126_000,
        operationId: "new",
        payload: { toolNames: ["skill__execute"] },
      },
    });
    const appended = await store.readSummary(input);
    assert.deepEqual(appended.tailActions, [
      ...expected.tailActions,
      { at: 126_000, count: 1, operationId: "new" },
    ]);
    pausedIntervals[0]!.from = 126_000;
    pausedIntervals[0]!.to = 126_000;
    assert.deepEqual(
      (await store.readSummary(input)).tailActions, expected.tailActions, "pause edited in place"
    );
    offlineIntervals[0]!.from = 125_000;
    offlineIntervals[0]!.to = 125_000;
    assert.deepEqual((await store.readSummary(input)).tailActions, [], "offline bounds edited in place");

    const restartedCall = { v: 1, kind: "call", at: 130_000, in: 300, sid: "b", op: "first" };
    await appendFile(file, JSON.stringify(restartedCall) + "\n");
    const rehydrated = await store.readSummary(input);
    assert.equal(rehydrated.latestSegmentStartAt, 130_000);
    assert.deepEqual(rehydrated.tailCalls, [
      { at: 130_000, eTok: 300, operationId: "first", inputTokens: 300 },
    ]);
    assert.equal((await store.readSummary({ ...input, coreSessionId: "b" })).firstAtMs, 130_000);
    assert.deepEqual(
      (await store.readSummary({ ...input, coreSessionId: "a" })).tailCalls, expected.tailCalls
    );
    const emptyScope = { ...input, coreSessionId: "" };
    const empty = await store.readSummary(emptyScope);
    assert.deepEqual(empty, { sealedWindows: [], tailCalls: [], tailActions: [] });
    assert.strictEqual((await store.readSummary(emptyScope)).sealedWindows, empty.sealedWindows);
    assert.equal((await store.readSummary(input)).firstAtMs, 0, "an unscoped read includes both lifecycles");

    store.recordObserverEvent({
      sessionKey,
      coreSessionId: "a",
      event: {
        kind: "model:after",
        at: 60_000,
        operationId: "late",
        payload: { outcome: { outcome: "success", value: { usage: { inputTokens: 50 } } } },
      },
    });
    assert.deepEqual((await store.readSummary(input)).sealedWindows, [
      {
        endAt: 119_999, actionsPerHour: 60, eTokPerHour: 4_500, eTokPerCall: 75,
        callsPerHour: 60, eTokPerAction: 75,
        breakdown: {
          hitBase: 0, hitGrowth: 0, missBreak: 50, missDelta: 0, missTail: 25, out: 0,
        },
        rawTokens: { cacheHit: 0, cacheMiss: 150, output: 0 },
      },
    ], "a late observer event updates its historical window");
  });

  it("tracks a quiet online window without carrying its actions into the next window", async (test) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-gap-"));
    test.after(() => rm(dir, { recursive: true, force: true }));
    const store = createSessionStehStore({ dataDir: dir });
    const sessionKey = "gap";
    // The inter-call gap rounds to exactly 120,000 ms, but [0, 120,000) has no calls.
    for (const at of [-120_000, -Number.EPSILON, 120_000, 240_000]) {
      store.recordObserverEvent({
        sessionKey,
        event: {
          kind: "model:after", at,
          payload: { outcome: { outcome: "success", value: { usage: { inputTokens: 100 } } } },
        },
      });
    }
    for (const at of [1, 120_000]) {
      store.recordObserverEvent({
        sessionKey,
        event: { kind: "tool:batch_after", at, payload: { toolNames: ["skill__execute"] } },
      });
    }
    await store.flush();
    const summary = await store.readSummary({ sessionKey });
    assert.deepEqual(summary.sealedWindows, [
      {
        endAt: -1, actionsPerHour: 0, eTokPerHour: 6_000, eTokPerCall: 100,
        callsPerHour: 60,
        breakdown: {
          hitBase: 0, hitGrowth: 0, missBreak: 50, missDelta: 0, missTail: 50, out: 0,
        },
        rawTokens: { cacheHit: 0, cacheMiss: 200, output: 0 },
      },
      {
        endAt: 239_999, actionsPerHour: 30, eTokPerHour: 3_000, eTokPerCall: 100,
        callsPerHour: 30, eTokPerAction: 100,
        breakdown: {
          hitBase: 0, hitGrowth: 0, missBreak: 0, missDelta: 0, missTail: 100, out: 0,
        },
        rawTokens: { cacheHit: 0, cacheMiss: 100, output: 0 },
        quietBefore: 1,
      },
    ]);
    assert.equal(summary.quietWindows, 1);
    assert.equal(summary.onlineMs, 360_000);
    assert.equal(summary.tailWindowStartAt, 240_000);
    assert.deepEqual(summary.tailCalls, [
      { at: 120_000, eTok: 100, inputTokens: 100 },
      { at: 240_000, eTok: 100, inputTokens: 100 },
    ]);
  });

  it("projects 4,041 sealed windows within the poll budget", async (test) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-scale-"));
    test.after(() => rm(dir, { recursive: true, force: true }));
    const sessionKey = "scale";
    const sessionDir = join(dir, "sessions", sessionKey);
    await mkdir(sessionDir, { recursive: true });
    const windows = 4_041;
    const samples = [
      [0, "call"], [25_000, "action"], [30_000, "call"], [60_000, "call"],
      [65_000, "action"], [90_000, "call"], [95_000, "action"], [110_000, "call"],
    ] as const;
    const lines: string[] = [];
    for (let i = 0; i < windows; i++) {
      const start = i * 120_000;
      for (const [offset, kind] of samples) {
        const at = start + offset;
        const fact = kind === "call" ? { in: 1_000 } : { n: 2 };
        lines.push(JSON.stringify({ v: 1, kind, ...fact, at, sid: "core", op: `op-${at}` }));
      }
    }
    lines.push(JSON.stringify({ v: 1, kind: "call", at: windows * 120_000, in: 1_000 }));
    await writeFile(join(sessionDir, "steh-telemetry.jsonl"), lines.join("\n"));
    const offlineIntervals = Array.from({ length: 200 }, (_, i) => ({
      from: (i + 1) * 5 * 120_000 - 5,
      to: (i + 1) * 5 * 120_000 - 1,
    }));
    const store = createSessionStehStore({ dataDir: dir });
    const started = performance.now();
    await store.readSummary({ sessionKey });
    const hydrated = performance.now();
    const summary = await store.readSummary({ sessionKey, offlineIntervals });
    const projected = performance.now();
    const coldMs = projected - hydrated;
    const warm: number[] = [];
    for (let i = 0; i < 11; i++) {
      const start = performance.now();
      await store.readSummary({ sessionKey, offlineIntervals });
      warm.push(performance.now() - start);
    }
    warm.sort((a, b) => a - b);
    test.diagnostic(
      `${lines.length} records, ${windows} windows, ${offlineIntervals.length} exclusions: ` +
      `first disk read + projection ${(hydrated - started).toFixed(2)} ms, ` +
      `cold projection ${coldMs.toFixed(2)} ms, warm p50/p90 ${warm[5]!.toFixed(2)}/${warm[9]!.toFixed(2)} ms`
    );
    assert.equal(summary.sealedWindows.length, windows);
    assert.equal(summary.sealedWindows.at(-1)?.actionsPerHour, 180);
    assert.equal(summary.sealedWindows.at(-1)?.eTokPerHour, 150_000);
    assert.ok(coldMs < 100, `cold projection took ${coldMs.toFixed(2)} ms`);
    assert.ok(warm[9]! < 5, `warm p90 took ${warm[9]!.toFixed(2)} ms`);
  });

  it("validates dataDir and ignores unsafe or empty session keys", async () => {
    assert.throws(
      () => createSessionStehStore({ dataDir: "" }),
      /non-empty dataDir/
    );

    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-"));
    try {
      const store = createSessionStehStore({ dataDir: dir });
      for (const badKey of ["", "../escape", "a/b", "bad:key"]) {
        store.recordObserverEvent({
          sessionKey: badKey,
          event: {
            kind: "model:after",
            at: 1_000,
            payload: {
              outcome: {
                outcome: "success",
                value: { finishReason: "stop", usage: { inputTokens: 1_000 } },
              },
            },
          },
        });
        store.clear(badKey);
        const summary = await store.readSummary({ sessionKey: badKey });
        assert.deepEqual(summary, {
          sealedWindows: [],
          tailCalls: [],
          tailActions: [],
        });
      }
      await store.flush();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("persists raw call and action facts, deduplicates replays, survives restart, and computes sealed + tail windows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-persist-"));
    try {
      const writer = createSessionStehStore({ dataDir: dir });

      // Non-recorded events (invalid timestamp, failed/cancelled/zero-token calls, non-action tools)
      const ignoredCases: readonly {
        readonly label: string;
        readonly event: SessionObserverEvent;
      }[] = [
        {
          label: "NaN timestamp",
          event: { kind: "model:after", at: Number.NaN, payload: {} },
        },
        {
          label: "error model outcome",
          event: {
            kind: "model:after",
            at: 100,
            payload: { outcome: { outcome: "error", errorCode: "timeout" } },
          },
        },
        {
          label: "zero inputTokens",
          event: {
            kind: "model:after",
            at: 200,
            payload: {
              outcome: {
                outcome: "success",
                value: { finishReason: "stop", usage: { inputTokens: 0 } },
              },
            },
          },
        },
        {
          label: "non-action tool batch",
          event: {
            kind: "tool:batch_before",
            at: 300,
            operationId: "tb_read",
            payload: { toolNames: ["resource__query", "capability__list"] },
          },
        },
        {
          label: "non-action tool batch after",
          event: {
            kind: "tool:batch_after",
            at: 350,
            operationId: "tb_read",
            payload: { callCount: 2 },
          },
        },
      ];
      for (const item of ignoredCases) {
        writer.recordObserverEvent({
          sessionKey: "alpha",
          coreSessionId: "ses_1",
          event: item.event,
        });
      }

      // Worked example:
      // Each call: hit=20_000 (0.1 -> 2_000), miss=4_000 (1.0 -> 4_000), out=200 (1.5 -> 300) => 6_300 ETok.
      // Segment 1 (closed before >120s gap): t = 0, 30_000, 60_000, 110_000 (span = 110_000ms >= 105_000ms).
      // Window 1: 4 calls => 25_200 ETok * (3_600_000 / 110_000) = 824,727.2727... ETok/h; 4 actions => 130.9090... actions/h.
      for (const [idx, at] of [0, 30_000, 60_000, 110_000].entries()) {
        const opId = `call_s1_${idx}`;
        const callEvent: SessionObserverEvent = {
          kind: "model:after",
          at,
          operationId: opId,
          payload: {
            outcome: {
              outcome: "success",
              value: {
                finishReason: "tool_calls",
                usage: {
                  inputTokens: 24_000,
                  outputTokens: 200,
                  cacheReadTokens: 20_000,
                  cacheMissTokens: 4_000,
                },
              },
            },
          },
        };
        writer.recordObserverEvent({
          sessionKey: "alpha",
          coreSessionId: "ses_1",
          event: callEvent,
        });
        // Duplicate replay with identical operationId must be ignored
        writer.recordObserverEvent({
          sessionKey: "alpha",
          coreSessionId: "ses_1",
          event: callEvent,
        });
      }
      // 4 actions in Segment 1: 2 via paired operationId, 1 via FIFO un-keyed batch, 1 via direct toolNames on batch_after
      writer.recordObserverEvent({
        sessionKey: "alpha",
        coreSessionId: "ses_1",
        event: {
          kind: "tool:batch_before",
          at: 5_000,
          operationId: "tb_1",
          payload: { toolNames: ["skill__execute", "skill__queue_next"] },
        },
      });
      writer.recordObserverEvent({
        sessionKey: "alpha",
        coreSessionId: "ses_1",
        event: {
          kind: "tool:batch_after",
          at: 6_000,
          operationId: "tb_1",
          payload: { callCount: 2 },
        },
      });
      // Duplicate batch_after replay ignored
      writer.recordObserverEvent({
        sessionKey: "alpha",
        coreSessionId: "ses_1",
        event: {
          kind: "tool:batch_after",
          at: 6_000,
          operationId: "tb_1",
          payload: { callCount: 2 },
        },
      });
      // Un-keyed FIFO batch
      writer.recordObserverEvent({
        sessionKey: "alpha",
        coreSessionId: "ses_1",
        event: {
          kind: "tool:batch_before",
          at: 35_000,
          payload: { toolNames: ["skill__sequence"] },
        },
      });
      writer.recordObserverEvent({
        sessionKey: "alpha",
        coreSessionId: "ses_1",
        event: {
          kind: "tool:batch_after",
          at: 36_000,
          payload: { callCount: 1 },
        },
      });
      // Direct toolNames fallback on batch_after
      writer.recordObserverEvent({
        sessionKey: "alpha",
        coreSessionId: "ses_1",
        event: {
          kind: "tool:batch_after",
          at: 65_000,
          eventId: "evt_direct_action",
          payload: { toolNames: ["skill__execute"] },
        },
      });

      // Segment 2 after 190s gap (t = 300_000 .. 450_000):
      // Full 120s window [300_000, 420_000) is sealed (3 calls @ 300k, 340k, 380k; 18,900 ETok * 30 = 567,000 ETok/h; 3 actions -> 90 actions/h).
      // Trailing open call @ 450_000 sits in tail [420_000 .. 450_000]; tailCalls retains [330_000 .. 450_000] -> 340k, 380k, 450k.
      for (const [idx, at] of [300_000, 340_000, 380_000, 450_000].entries()) {
        writer.recordObserverEvent({
          sessionKey: "alpha",
          coreSessionId: "ses_1",
          event: {
            kind: "model:after",
            at,
            operationId: `call_s2_${idx}`,
            payload: {
              outcome: {
                outcome: "success",
                value: {
                  finishReason: "stop",
                  // Exercise fallback miss = inputTokens - cacheReadTokens (24_000 - 20_000 = 4_000) + out 200 => 6_300 ETok
                  usage: {
                    inputTokens: 24_000,
                    outputTokens: 200,
                    cacheReadTokens: 20_000,
                  },
                },
              },
            },
          },
        });
      }
      for (const [idx, at] of [310_000, 350_000, 390_000, 445_000].entries()) {
        writer.recordObserverEvent({
          sessionKey: "alpha",
          coreSessionId: "ses_1",
          event: {
            kind: "tool:batch_after",
            at,
            operationId: `tb_s2_${idx}`,
            payload: { toolNames: ["skill__execute"] },
          },
        });
      }

      await writer.flush("alpha");

      // Append malformed/unknown lines, duplicate op records, and un-keyed records to verify resilient disk hydration
      await appendFile(
        join(dir, "sessions", "alpha", "steh-telemetry.jsonl"),
        [
          "",
          "{\"corrupt_json",
          "{\"v\":2,\"kind\":\"unknown\"}",
          "{\"v\":1,\"at\":10,\"kind\":\"unknown\"}",
          "{\"v\":1,\"kind\":\"call\",\"at\":0,\"in\":24000,\"sid\":\"ses_1\",\"op\":\"call_s1_0\"}",
          "{\"v\":1,\"kind\":\"action\",\"at\":6000,\"n\":2,\"sid\":\"ses_1\",\"op\":\"tb_1\"}",
          "{\"v\":1,\"kind\":\"call\",\"at\":455000,\"in\":6000,\"sid\":\"ses_1\"}",
          "{\"v\":1,\"kind\":\"action\",\"at\":456000,\"n\":1,\"sid\":\"ses_1\"}",
          "{\"v\":1,\"kind\":\"call\",\"at\":457000,\"in\":5000}",
          "",
        ].join("\n"),
        "utf8"
      );

      // Fresh store instance simulates daemon restart
      const reader = createSessionStehStore({ dataDir: dir });
      const summary = await reader.readSummary({
        sessionKey: "alpha",
        coreSessionId: "ses_1",
      });
      // Second read hits unchanged disk-stamp cache without re-reading
      const cachedSummary = await reader.readSummary({
        sessionKey: "alpha",
        coreSessionId: "ses_1",
      });
      assert.deepEqual(cachedSummary, summary);

      // Unscoped read (coreSessionId omitted) includes records without `sid`
      const unscoped = await reader.readSummary({ sessionKey: "alpha" });
      assert.equal(unscoped.tailCalls.at(-1)?.at, 457_000);

      assert.equal(summary.firstAtMs, 0);
      assert.equal(summary.latestSegmentStartAt, 300_000);
      assert.equal(summary.tailWindowStartAt, 420_000);
      assert.equal(summary.sealedWindows.length, 2);

      const w0 = summary.sealedWindows[0]!;
      assert.equal(w0.endAt, 110_000);
      assert.ok(Math.abs(w0.actionsPerHour - (4 * 3_600_000) / 110_000) < 1e-6);
      assert.ok(Math.abs(w0.eTokPerHour - (25_200 * 3_600_000) / 110_000) < 1e-3);
      assert.equal(w0.eTokPerCall, 6_300);

      const w1 = summary.sealedWindows[1]!;
      assert.equal(w1.endAt, 419_999);
      assert.equal(w1.actionsPerHour, 90);
      assert.equal(w1.eTokPerHour, 567_000);
      assert.equal(w1.eTokPerCall, 6_300);

      assert.deepEqual(summary.tailCalls, [
        {
          at: 340_000, eTok: 6_300, operationId: "call_s2_1",
          inputTokens: 24_000, cacheReadTokens: 20_000, outputTokens: 200,
        },
        {
          at: 380_000, eTok: 6_300, operationId: "call_s2_2",
          inputTokens: 24_000, cacheReadTokens: 20_000, outputTokens: 200,
        },
        {
          at: 450_000, eTok: 6_300, operationId: "call_s2_3",
          inputTokens: 24_000, cacheReadTokens: 20_000, outputTokens: 200,
        },
        { at: 455_000, eTok: 6_000, inputTokens: 6_000 },
      ]);
      assert.deepEqual(summary.tailActions, [
        { at: 445_000, count: 1, operationId: "tb_s2_3" },
        { at: 456_000, count: 1 },
      ]);

      // Excluded intervals (closed + open-ended) filter calls and split segments
      const withPaused = await reader.readSummary({
        sessionKey: "alpha",
        coreSessionId: "ses_1",
        pausedIntervals: [
          { from: 360_000, to: 400_000 },
          { from: 452_000 },
        ],
      });
      assert.equal(withPaused.latestSegmentStartAt, 450_000);
      assert.equal(withPaused.tailWindowStartAt, 450_000);

      // Fresh coreSessionId after stop -> start isolates the new lifecycle
      const restartedLifecycle = await reader.readSummary({
        sessionKey: "alpha",
        coreSessionId: "ses_2_fresh",
      });
      assert.deepEqual(restartedLifecycle, {
        sealedWindows: [],
        tailCalls: [],
        tailActions: [],
      });

      // Pending batch queue bounds (>64) and clear()
      for (let i = 0; i < 70; i += 1) {
        reader.recordObserverEvent({
          sessionKey: "alpha",
          event: {
            kind: "tool:batch_before",
            at: 500_000 + i,
            operationId: `overflow_${i}`,
            payload: { toolNames: ["skill__execute"] },
          },
        });
      }
      await rm(join(dir, "sessions", "alpha"), { recursive: true, force: true });
      reader.clear("alpha");
      assert.deepEqual(await reader.readSummary({ sessionKey: "alpha" }), {
        sealedWindows: [],
        tailCalls: [],
        tailActions: [],
      });

      // Disk I/O failure resilience: if telemetry path is obstructed by a directory,
      // writes and reads never throw and in-memory facts remain readable.
      await mkdir(join(dir, "sessions", "io-blocked", "steh-telemetry.jsonl"), {
        recursive: true,
      });
      const resilient = createSessionStehStore({ dataDir: dir });
      resilient.recordObserverEvent({
        sessionKey: "io-blocked",
        event: {
          kind: "model:after",
          at: 5_000,
          payload: {
            outcome: {
              outcome: "success",
              value: { finishReason: "stop", usage: { inputTokens: 4_000 } },
            },
          },
        },
      });
      resilient.recordObserverEvent({
        sessionKey: "io-blocked",
        event: {
          kind: "tool:batch_after",
          at: 6_000,
          payload: { toolNames: "not-an-array" },
        },
      });
      resilient.recordObserverEvent({
        sessionKey: "io-blocked",
        event: {
          kind: "model:after",
          at: 7_000,
          payload: null,
        },
      });
      await resilient.flush("io-blocked");
      const inMemorySummary = await resilient.readSummary({
        sessionKey: "io-blocked",
      });
      assert.equal(inMemorySummary.firstAtMs, 5_000);
      assert.equal(inMemorySummary.tailCalls[0]?.eTok, 4_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("projects observer history + live events with coreSessionId through SessionEventProjector", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-proj-"));
    try {
      await mkdir(dir, { recursive: true });
      const hub = createEventHub();
      const steh = createSessionStehStore({ dataDir: dir });
      let listener: ((event: SessionObserverEvent) => void) | undefined;
      const observer: SessionObserver = {
        subscribe(next) {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
        history: () => [
          {
            kind: "model:after",
            at: 10_000,
            sequence: 1,
            operationId: "hist_call_1",
            payload: {
              outcome: {
                outcome: "success",
                value: {
                  finishReason: "stop",
                  usage: { inputTokens: 10_000, cacheReadTokens: 8_000 },
                },
              },
            },
          },
        ],
      };

      const projector = createSessionEventProjector({ hub, steh });
      projector.observe("s1", observer, { coreSessionId: "core_s1" });
      listener?.({
        kind: "tool:batch_after",
        at: 15_000,
        sequence: 2,
        operationId: "live_tb_1",
        payload: { toolNames: ["skill__execute"] },
      });
      await steh.flush("s1");

      const summary = await steh.readSummary({
        sessionKey: "s1",
        coreSessionId: "core_s1",
      });
      assert.equal(summary.firstAtMs, 10_000);
      assert.equal(summary.tailCalls.length, 1);
      // 0.1 * 8_000 + 1.0 * 2_000 = 2_800 ETok
      assert.equal(summary.tailCalls[0]?.eTok, 2_800);
      assert.equal(summary.tailActions.length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("accumulates Session-lifetime STEH across coreSessionId restarts, splits quick restarts cleanly, and exposes cumulative STEH on GET /sessions/:sessionKey", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-restart-"));
    try {
      const store = createSessionStehStore({ dataDir: dir });

      // First run (ses_1): 110s continuous online segment [0 .. 110_000] with 3 calls and 3 actions.
      // Each call: 4_000 miss ETok => 12_000 ETok over 110s.
      for (const [idx, at] of [0, 50_000, 110_000].entries()) {
        store.recordObserverEvent({
          sessionKey: "beta",
          coreSessionId: "ses_1",
          event: {
            kind: "model:after",
            at,
            operationId: `shared_op_${idx}`,
            payload: {
              outcome: {
                outcome: "success",
                value: { finishReason: "stop", usage: { inputTokens: 4_000 } },
              },
            },
          },
        });
        store.recordObserverEvent({
          sessionKey: "beta",
          coreSessionId: "ses_1",
          event: {
            kind: "tool:batch_after",
            at: at + 1_000,
            operationId: `shared_act_${idx}`,
            payload: { toolNames: ["skill__execute"] },
          },
        });
      }

      // Quick restart 5s later (ses_2): starts at 115_000 (< 120s gap!), reuses the same operationId names.
      // Must split into a new segment without stealing ses_2's action at 116_000 into ses_1's window [0, 120_000),
      // and must not drop ses_2's calls/actions due to cross-lifecycle operationId reuse.
      for (const [idx, at] of [115_000, 175_000, 235_000, 250_000].entries()) {
        store.recordObserverEvent({
          sessionKey: "beta",
          coreSessionId: "ses_2",
          event: {
            kind: "model:after",
            at,
            operationId: `shared_op_${idx}`,
            payload: {
              outcome: {
                outcome: "success",
                value: { finishReason: "stop", usage: { inputTokens: 8_000 } },
              },
            },
          },
        });
      }
      store.recordObserverEvent({
        sessionKey: "beta",
        coreSessionId: "ses_2",
        event: {
          kind: "tool:batch_after",
          at: 116_000,
          operationId: "shared_act_0",
          payload: { toolNames: ["skill__execute", "skill__execute", "skill__execute"] },
        },
      });
      await store.flush("beta");

      // Fresh store instance (simulates daemon restart) reading cumulative Session-lifetime summary
      const reader = createSessionStehStore({ dataDir: dir });
      const cumulative = await reader.readSummary({ sessionKey: "beta" });
      assert.equal(cumulative.firstAtMs, 0);
      assert.equal(cumulative.latestSegmentStartAt, 115_000);
      assert.equal(cumulative.tailWindowStartAt, 235_000);
      assert.equal(cumulative.sealedWindows.length, 2);

      // Window 0 from ses_1: 3 calls (12_000 ETok), 3 actions (NOT 6; ses_2's action at 116_000 excluded)
      const w0 = cumulative.sealedWindows[0]!;
      assert.equal(w0.endAt, 110_000);
      assert.ok(Math.abs(w0.actionsPerHour - (3 * 3_600_000) / 110_000) < 1e-6);
      assert.equal(w0.eTokPerCall, 4_000);

      // Window 1 from ses_2: [115_000, 235_000) -> 2 calls @ 115k, 175k (16_000 ETok), 3 actions @ 116k
      const w1 = cumulative.sealedWindows[1]!;
      assert.equal(w1.endAt, 234_999);
      assert.equal(w1.actionsPerHour, 90);
      assert.equal(w1.eTokPerHour, 480_000);
      assert.equal(w1.eTokPerCall, 8_000);

      // GET /api/v1/sessions/:sessionKey must return cumulative STEH even after coreSessionId changed to ses_3_brand_new
      const routes = createSessionRoutes({
        service: {
          get: async () => ({
            sessionKey: "beta",
            phase: "running",
            coreSessionId: "ses_3_brand_new",
            packageId: "pkg",
            profileId: "prof",
            worldKey: "w1",
            memoryPartition: "shared",
            createdAt: 0,
            updatedAt: 260_000,
            pausedIntervals: [],
            offlineIntervals: [],
          }),
          spec: async () => null,
          driverPort: async () => null,
        } as unknown as Parameters<typeof createSessionRoutes>[0]["service"],
        driver: {
          status: () => null,
        } as unknown as Parameters<typeof createSessionRoutes>[0]["driver"],
        stores: {} as Parameters<typeof createSessionRoutes>[0]["stores"],
        catalog: new Map() as unknown as Parameters<typeof createSessionRoutes>[0]["catalog"],
        dataDir: dir,
        steh: reader,
      });
      const getRoute = routes.find(
        (r) => r.method === "GET" && r.path === "/api/v1/sessions/:sessionKey"
      );
      assert.ok(getRoute);
      const res = await getRoute.handler({
        method: "GET",
        pathname: "/api/v1/sessions/beta",
        params: { sessionKey: "beta" },
        url: new URL("http://localhost/api/v1/sessions/beta"),
        headers: {},
        rawBody: "",
        body: undefined,
        actor: "test",
        requestId: "req_1",
      });
      assert.equal(res.status, 200);
      const body = res.body as { steh?: { firstAtMs?: number; sealedWindows: unknown[] } };
      assert.equal(body.steh?.firstAtMs, 0);
      assert.equal(body.steh?.sealedWindows.length, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("session STEH telemetry v2 pricing and decomposition", () => {
  it("resolves built-in pricing profiles and applies only valid caller overrides", () => {
    assert.deepEqual(DEFAULT_STEH_PRICING_WEIGHTS, { hit: 0.1, miss: 1.0, out: 1.5 });
    const cases: readonly {
      readonly label: string;
      readonly model?: string;
      readonly override?: Parameters<typeof resolveStehPricingWeights>[1];
      readonly expected: ReturnType<typeof resolveStehPricingWeights>;
    }[] = [
      {
        label: "deepseek-flash alias",
        model: "deepseek-flash",
        expected: { hit: 0.02, miss: 1.0, out: 4.0, model: "deepseek-flash" },
      },
      {
        label: "case-insensitive V4.1 Flash",
        model: "DeepSeek-V4.1-Flash-1017",
        expected: {
          hit: 0.02, miss: 1.0, out: 4.0, model: "DeepSeek-V4.1-Flash-1017",
        },
      },
      {
        label: "unknown model keeps legacy weights but preserves the label",
        model: "gpt-5",
        expected: { hit: 0.1, miss: 1.0, out: 1.5, model: "gpt-5" },
      },
      {
        label: "no model",
        expected: { hit: 0.1, miss: 1.0, out: 1.5 },
      },
      {
        label: "override replaces valid fields and drops invalid ones",
        model: "deepseek-flash",
        override: { hit: 0.5, miss: 0, out: Number.NaN },
        expected: { hit: 0.5, miss: 1.0, out: 4.0, model: "deepseek-flash" },
      },
      {
        label: "override without a model",
        override: { out: 2.5 },
        expected: { hit: 0.1, miss: 1.0, out: 2.5 },
      },
    ];
    for (const testCase of cases) {
      assert.deepEqual(
        resolveStehPricingWeights(testCase.model, testCase.override),
        testCase.expected,
        testCase.label
      );
    }
  });

  it("persists runId and model, reloads them, and reads legacy v1 lines", async (test) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-v2-persist-"));
    test.after(() => rm(dir, { recursive: true, force: true }));
    const sessionKey = "v2";
    const file = join(dir, "sessions", sessionKey, "steh-telemetry.jsonl");
    const writer = createSessionStehStore({ dataDir: dir });
    writer.recordObserverEvent({
      sessionKey,
      event: {
        kind: "model:after",
        at: 1_000,
        operationId: "call_1",
        runId: "run_1",
        payload: {
          model: "deepseek-flash",
          outcome: {
            outcome: "success",
            value: {
              finishReason: "tool_calls",
              usage: {
                inputTokens: 1_000,
                outputTokens: 50,
                cacheReadTokens: 800,
                cacheMissTokens: 200,
              },
            },
          },
        },
      },
    });
    await writer.flush(sessionKey);

    const written = (await readFile(file, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(written.length, 1);
    assert.equal(written[0]!["rid"], "run_1");
    assert.equal(written[0]!["model"], "deepseek-flash");

    // Legacy v1 lines without rid/model and invalid labels must still load.
    await appendFile(
      file,
      [
        JSON.stringify({ v: 1, kind: "call", at: 2_000, in: 500, hit: 100, miss: 400, out: 10 }),
        JSON.stringify({ v: 1, kind: "call", at: 3_000, in: 600, rid: "", model: 42 }),
        JSON.stringify({
          v: 1, kind: "call", at: 4_000, in: 700, rid: "run_2",
          model: "DeepSeek-V4.1-Flash-1017",
        }),
      ].join("\n") + "\n",
      "utf8"
    );

    const reader = createSessionStehStore({ dataDir: dir });
    const summary = await reader.readSummary({
      sessionKey,
      model: "DeepSeek-V4.1-Flash-1017",
    });
    assert.deepEqual(summary.weights, {
      hit: 0.02, miss: 1.0, out: 4.0, model: "DeepSeek-V4.1-Flash-1017",
    });
    assert.deepEqual(summary.tailCalls, [
      {
        at: 1_000, eTok: 0.02 * 800 + 200 + 4.0 * 50,
        operationId: "call_1", runId: "run_1",
        inputTokens: 1_000, cacheReadTokens: 800, cacheMissTokens: 200,
        outputTokens: 50,
      },
      { at: 2_000, eTok: 0.02 * 100 + 400 + 4.0 * 10, inputTokens: 500,
        cacheReadTokens: 100, cacheMissTokens: 400, outputTokens: 10 },
      { at: 3_000, eTok: 600, inputTokens: 600 },
      { at: 4_000, eTok: 700, runId: "run_2", inputTokens: 700 },
    ]);
  });

  it("keeps the six-term ETok decomposition exactly additive under every weight profile", async (test) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-v2-breakdown-"));
    test.after(() => rm(dir, { recursive: true, force: true }));
    const sessionKey = "breakdown";
    const sessionDir = join(dir, "sessions", sessionKey);
    await mkdir(sessionDir, { recursive: true });
    const calls: readonly [number, number, number, number, number, string][] = [
      [0, 10_000, 8_000, 2_000, 100, "r1"],
      [10_000, 10_500, 10_000, 500, 100, "r1"],
      [20_000, 11_000, 10_400, 600, 120, "r1"],
      [30_000, 11_600, 11_400, 200, 90, "r1"],
      [40_000, 12_200, 11_800, 400, 110, "r2"],
      [50_000, 3_000, 2_000, 1_000, 80, "r2"],
      [60_000, 3_600, 3_400, 200, 80, "r2"],
      [70_000, 4_200, 3_900, 300, 90, "r2"],
      [80_000, 13_000, 5_000, 8_000, 90, "r3"],
      [90_000, 13_500, 2_000, 11_500, 90, "r3"],
      [100_000, 14_000, 13_800, 200, 100, "r3"],
      [110_000, 14_500, 14_300, 200, 100, "r3"],
      [125_000, 15_000, 14_800, 200, 120, "r3"],
    ];
    await writeFile(
      join(sessionDir, "steh-telemetry.jsonl"),
      calls
        .map(([at, inputTokens, cacheReadTokens, cacheMissTokens, outputTokens, runId]) =>
          JSON.stringify({
            v: 1, kind: "call", at, in: inputTokens,
            hit: cacheReadTokens, miss: cacheMissTokens, out: outputTokens, rid: runId,
          })
        )
        .join("\n")
    );
    const profiles: readonly {
      readonly label: string;
      readonly model?: string;
      readonly pricingWeights?: Partial<StehPricingWeightsView>;
    }[] = [
      { label: "legacy" },
      { label: "deepseek-flash", model: "deepseek-flash" },
      { label: "override", pricingWeights: { hit: 0.3, out: 2.0 } },
    ];
    const store = createSessionStehStore({ dataDir: dir });
    const eTokPerCallByProfile = new Map<string, number>();
    for (const { label, model, pricingWeights } of profiles) {
      const summary = await store.readSummary({
        sessionKey,
        ...(model === undefined ? {} : { model }),
        ...(pricingWeights === undefined ? {} : { pricingWeights }),
      });
      assert.deepEqual(
        summary.weights,
        resolveStehPricingWeights(model, pricingWeights),
        label
      );
      assert.equal(summary.sealedWindows.length, 1, label);
      const window = summary.sealedWindows[0]!;
      assert.ok(window.breakdown !== undefined, label);
      approx(breakdownSum(window.breakdown), window.eTokPerCall, `${label} window identity`);
      eTokPerCallByProfile.set(label, window.eTokPerCall);
    }
    // The cache is keyed by resolved weights: switching back must not reuse the
    // flash-weighted snapshot.
    const legacyAgain = await store.readSummary({ sessionKey });
    approx(
      legacyAgain.sealedWindows[0]!.eTokPerCall,
      eTokPerCallByProfile.get("legacy")!,
      "cache key returns legacy weights"
    );
    assert.notEqual(
      eTokPerCallByProfile.get("deepseek-flash"),
      eTokPerCallByProfile.get("legacy"),
      "profiles price hit/output tokens differently"
    );
  });

  it("reports window calls, runs, ETok per action, and the mean breakdown", async (test) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-v2-window-"));
    test.after(() => rm(dir, { recursive: true, force: true }));
    const sessionKey = "window";
    const sessionDir = join(dir, "sessions", sessionKey);
    await mkdir(sessionDir, { recursive: true });
    const records = [
      { v: 1, kind: "call", at: 0, in: 1_000, hit: 600, miss: 400, out: 50, rid: "r1" },
      { v: 1, kind: "call", at: 10_000, in: 1_500, hit: 1_400, miss: 100, out: 60, rid: "r1" },
      { v: 1, kind: "call", at: 20_000, in: 2_000, hit: 1_900, miss: 100, out: 70, rid: "r2" },
      { v: 1, kind: "call", at: 30_000, in: 2_500, hit: 2_400, miss: 100, out: 80, rid: "r2" },
      { v: 1, kind: "call", at: 130_000, in: 3_000, hit: 2_900, miss: 100, out: 90, rid: "r3" },
      { v: 1, kind: "action", at: 5_000, n: 2 },
      { v: 1, kind: "action", at: 15_000, n: 1 },
      { v: 1, kind: "action", at: 25_000, n: 4 },
      { v: 1, kind: "action", at: 125_000, n: 9 },
    ];
    await writeFile(
      join(sessionDir, "steh-telemetry.jsonl"),
      records.map((record) => JSON.stringify(record)).join("\n")
    );
    const store = createSessionStehStore({ dataDir: dir });
    const summary = await store.readSummary({ sessionKey });
    assert.equal(summary.sealedWindows.length, 1);
    const window = summary.sealedWindows[0]!;
    assert.equal(window.callsPerHour, 120);
    assert.equal(window.runsPerHour, 60);
    approx(window.eTokPerAction ?? Number.NaN, 1_720 / 7, "ETok per action");
    assert.deepEqual(window.breakdown, {
      hitBase: 90,
      hitGrowth: 67.5,
      missBreak: 100,
      missDelta: 75,
      missTail: 0,
      out: 97.5,
    });
  });

  it("classifies the EOQ epoch balance for under-cached, balanced, and over-retained streams", async (test) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-v2-eoq-"));
    test.after(() => rm(dir, { recursive: true, force: true }));
    const buildStream = (mode: "under" | "balanced" | "over"): string => {
      const records: unknown[] = [];
      const step = mode === "over" ? 300 : 100;
      for (let epochIndex = 0; epochIndex < 2; epochIndex += 1) {
        // Epoch A starts high so epoch B's first call drops input by more than
        // the 1,500-token eviction threshold.
        const base = epochIndex === 0 ? 3_000 : 1_000;
        for (let i = 0; i < 10; i += 1) {
          const inputTokens = base + i * step;
          // Under-cached keeps cache reads flat at the epoch base, balanced
          // keeps full hits, and over-retained grows hits with the input.
          const cacheReadTokens = mode === "under" ? base : inputTokens;
          records.push({
            v: 1, kind: "call",
            at: epochIndex * 20_000 + i * 1_000,
            in: inputTokens, hit: cacheReadTokens, out: 0,
          });
        }
      }
      return records.map((record) => JSON.stringify(record)).join("\n");
    };
    const cases: readonly {
      readonly mode: "under" | "balanced" | "over";
      readonly zone: StehEpochBalanceZone;
      readonly balanceIndex: number;
    }[] = [
      { mode: "under", zone: "under_cached", balanceIndex: 0 },
      { mode: "balanced", zone: "balanced", balanceIndex: 1 },
      { mode: "over", zone: "over_retained", balanceIndex: 3 },
    ];
    for (const testCase of cases) {
      const sessionKey = `eoq-${testCase.mode}`;
      const sessionDir = join(dir, "sessions", sessionKey);
      await mkdir(sessionDir, { recursive: true });
      await writeFile(join(sessionDir, "steh-telemetry.jsonl"), buildStream(testCase.mode));
      const store = createSessionStehStore({ dataDir: dir });
      const summary = await store.readSummary({ sessionKey });
      const balance = summary.epochBalance;
      assert.ok(balance !== undefined, testCase.mode);
      assert.equal(balance.epochs, 2, testCase.mode);
      assert.equal(balance.observedLength, 10, testCase.mode);
      approx(balance.balanceIndex, testCase.balanceIndex, `${testCase.mode} balance index`);
      assert.equal(balance.balanceZone, testCase.zone, testCase.mode);
      assert.ok(balance.optimalLength > 0, `${testCase.mode} optimal length`);
      assert.ok(balance.excessETokPerCall >= 0, `${testCase.mode} excess ETok`);
    }
  });

  it("passes the profile fast model into steh.readSummary from GET /sessions/:sessionKey", async (test) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-v2-route-"));
    test.after(() => rm(dir, { recursive: true, force: true }));
    const runRoute = async (
      profile: AgentProfile | null
    ): Promise<readonly SessionStehReadInput[]> => {
      const seen: SessionStehReadInput[] = [];
      const steh = {
        recordObserverEvent: () => undefined,
        flush: async () => undefined,
        clear: () => undefined,
        readSummary: async (input: SessionStehReadInput) => {
          seen.push(input);
          return { firstAtMs: 0, sealedWindows: [], tailCalls: [], tailActions: [] };
        },
      } as unknown as Parameters<typeof createSessionRoutes>[0]["steh"];
      const routes = createSessionRoutes({
        service: {
          get: async () => ({
            sessionKey: "gamma", phase: "running", coreSessionId: "core",
            packageId: "pkg", profileId: "prof", worldKey: "w1",
            memoryPartition: "shared", createdAt: 0, updatedAt: 0,
            pausedIntervals: [], offlineIntervals: [],
          }),
          spec: async () =>
            ({ profileId: "prof", limits: { maxRunsPerHour: 120 } }) as unknown as SessionSpec,
          driverPort: async () => null,
        } as unknown as Parameters<typeof createSessionRoutes>[0]["service"],
        driver: { status: () => null } as unknown as Parameters<typeof createSessionRoutes>[0]["driver"],
        stores: {
          profiles: { get: async () => profile },
        } as unknown as Parameters<typeof createSessionRoutes>[0]["stores"],
        catalog: new Map() as unknown as Parameters<typeof createSessionRoutes>[0]["catalog"],
        dataDir: dir,
        steh,
      });
      const route = routes.find(
        (candidate) => candidate.method === "GET" && candidate.path === "/api/v1/sessions/:sessionKey"
      );
      assert.ok(route);
      await route.handler({
        method: "GET",
        pathname: "/api/v1/sessions/gamma",
        params: { sessionKey: "gamma" },
        url: new URL("http://localhost/api/v1/sessions/gamma"),
        headers: {},
        rawBody: "",
        body: undefined,
        actor: "test",
        requestId: "req_route",
      });
      return seen;
    };

    const profile = { models: { fast: "DeepSeek-V4.1-Flash-1017" } } as unknown as AgentProfile;
    const withProfile = await runRoute(profile);
    assert.equal(withProfile.length, 1);
    assert.equal(withProfile[0]!.model, "DeepSeek-V4.1-Flash-1017");

    const withoutProfile = await runRoute(null);
    assert.equal(withoutProfile.length, 1);
    assert.equal("model" in withoutProfile[0]!, false);
  });

  it("falls back to the latest recorded call model when readSummary omits model", async (test) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-v2-recorded-model-"));
    test.after(() => rm(dir, { recursive: true, force: true }));
    const sessionKey = "fallback";
    const sessionDir = join(dir, "sessions", sessionKey);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      join(sessionDir, "steh-telemetry.jsonl"),
      [
        JSON.stringify({ v: 1, kind: "call", at: 1_000, in: 1_000, hit: 800, miss: 200, out: 50, sid: "s1", model: "gpt-5" }),
        JSON.stringify({ v: 1, kind: "call", at: 2_000, in: 1_000, hit: 800, miss: 200, out: 50, sid: "s2", model: "DeepSeek-V4.1-Flash-1017" }),
      ].join("\n") + "\n",
      "utf8"
    );
    const store = createSessionStehStore({ dataDir: dir });

    const cases = [
      {
        label: "latest recorded call resolves flash weights",
        input: { sessionKey },
        expected: { hit: 0.02, miss: 1.0, out: 4.0, model: "DeepSeek-V4.1-Flash-1017" },
      },
      {
        label: "coreSessionId filters recorded model lookup",
        input: { sessionKey, coreSessionId: "s1" },
        expected: { hit: 0.1, miss: 1.0, out: 1.5, model: "gpt-5" },
      },
      {
        label: "explicit model overrides recorded model",
        input: { sessionKey, model: "gpt-5" },
        expected: { hit: 0.1, miss: 1.0, out: 1.5, model: "gpt-5" },
      },
    ] as const;

    for (const testCase of cases) {
      const summary = await store.readSummary(testCase.input);
      assert.deepEqual(summary.weights, testCase.expected, testCase.label);
    }
  });

  it("wires profile lookup through createControlPlaneApp so GET /sessions/:sessionKey resolves model weights", async (test) => {
    const harness = await startApp();
    test.after(() => stopApp(harness));

    assert.equal(
      (await harness.app.lifecycle.install("ludens.gridworld", { actorId: "test", source: "test" })).ok,
      true
    );
    assert.equal(
      (await harness.app.lifecycle.enable("ludens.gridworld", { actorId: "test", source: "test" })).ok,
      true
    );
    await harness.app.providers.create(
      { providerId: "openai", kind: "openai-compatible", baseUrl: "https://example.test/v1" },
      { apiKey: "sk-test" }
    );
    await harness.app.profiles.create(
      profileDraft({
        profileId: "flash-profile",
        models: {
          provider: { providerId: "openai" },
          fast: "deepseek-flash",
          deliberate: "deepseek-flash",
        },
      }) as AgentProfileDraft
    );
    const created = await postJson(harness.url, "/api/v1/sessions", {
      session: {
        sessionKey: "s-flash",
        profileId: "flash-profile",
        profileRevision: 1,
        packageId: "ludens.gridworld",
        connection: { seed: 1 },
        worldKey: "world-flash",
        limits: {},
        grants: { allowedNamespaces: ["gridworld"] },
        driver: { idleHeartbeatSeconds: 0 },
      },
    });
    assert.equal(created.status, 201);

    // Omit `model` from the JSONL call so resolution must come from app.ts -> stores.profiles.
    const sessionDir = join(harness.dataDir, "sessions", "s-flash");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      join(sessionDir, "steh-telemetry.jsonl"),
      JSON.stringify({ v: 1, kind: "call", at: 1_000, in: 1_000, hit: 800, miss: 200, out: 50 }) + "\n",
      "utf8"
    );

    const response = await fetch(`${harness.url}/api/v1/sessions/s-flash`, { headers: AUTH });
    assert.equal(response.status, 200);
    const detail = (await response.json()) as SessionDetailView;
    assert.deepEqual(detail.steh?.weights, {
      hit: 0.02,
      miss: 1.0,
      out: 4.0,
      model: "deepseek-flash",
    });
    approx(detail.steh?.tailCalls[0]?.eTok ?? -1, 0.02 * 800 + 200 + 4.0 * 50, "flash weighted eTok");
  });
});

describe("session STEH telemetry v2.1 pace adaptation, peak/off-peak invariance, and isolation", () => {
  it("normalizes peak/off-peak pricing overrides strictly to miss=1.0 and matches built-in model profiles", () => {
    const cases: readonly {
      readonly label: string;
      readonly model?: string;
      readonly override?: Partial<StehPricingWeightsView>;
      readonly expected: StehPricingWeightsView;
    }[] = [
      {
        label: "peak tariff override normalizes to identical relative ratios as off-peak",
        model: "deepseek-flash",
        override: { hit: 0.04, miss: 2.0, out: 8.0 },
        expected: { hit: 0.02, miss: 1.0, out: 4.0, model: "deepseek-flash" },
      },
      {
        label: "off-peak tariff override yields the exact same normalized weights",
        model: "deepseek-flash",
        override: { hit: 0.02, miss: 1.0, out: 4.0 },
        expected: { hit: 0.02, miss: 1.0, out: 4.0, model: "deepseek-flash" },
      },
      {
        label: "miss-only tariff scaling preserves normalized profile ratios",
        model: "deepseek-flash",
        override: { miss: 2.0 },
        expected: { hit: 0.02, miss: 1.0, out: 4.0, model: "deepseek-flash" },
      },
      {
        label: "deepseek-v4-pro profile",
        model: "deepseek-v4-pro",
        expected: { hit: 0.16 / 4.8, miss: 1.0, out: 3.0, model: "deepseek-v4-pro" },
      },
      {
        label: "gpt-6 profile",
        model: "gpt-6.2-sol",
        expected: { hit: 0.1, miss: 1.0, out: 4.0, model: "gpt-6.2-sol" },
      },
      {
        label: "claude-sonnet profile",
        model: "claude-sonnet-5.5",
        expected: { hit: 0.1, miss: 1.0, out: 5.0, model: "claude-sonnet-5.5" },
      },
      {
        label: "gemini-4 profile",
        model: "gemini-4-neon",
        expected: { hit: 0.12, miss: 1.0, out: 4.0, model: "gemini-4-neon" },
      },
    ];
    for (const testCase of cases) {
      assert.deepEqual(
        resolveStehPricingWeights(testCase.model, testCase.override),
        testCase.expected,
        testCase.label
      );
    }
  });

  it("derives windowMs, tailSlackMs, and maxGapMs cleanly from effective driver pacing", () => {
    const cases: readonly {
      readonly label: string;
      readonly hint?: Parameters<typeof resolveStehPacing>[0];
      readonly expected: ReturnType<typeof resolveStehPacing>;
    }[] = [
      {
        label: "omitted pacing keeps legacy 120s/15s/120s defaults",
        hint: undefined,
        expected: { windowMs: 120_000, tailSlackMs: 15_000, maxGapMs: 120_000 },
      },
      {
        label: "fast real-time game (Minecraft defaults)",
        hint: {
          idleHeartbeatSeconds: 30,
          maxIdleHeartbeatSeconds: 120,
          activeWorkspaceFollowupSeconds: 20,
          maxScheduleWakeupSeconds: 180,
        },
        expected: { windowMs: 120_000, tailSlackMs: 15_000, maxGapMs: 270_000 },
      },
      {
        label: "slow grand-strategy game (Stellaris defaults)",
        hint: {
          idleHeartbeatSeconds: 90,
          maxIdleHeartbeatSeconds: 600,
          activeWorkspaceFollowupSeconds: 0,
          maxScheduleWakeupSeconds: 600,
        },
        expected: { windowMs: 300_000, tailSlackMs: 30_000, maxGapMs: 900_000 },
      },
      {
        label: "pure event-driven / turn-based game (zero heartbeat)",
        hint: {
          idleHeartbeatSeconds: 0,
          maxIdleHeartbeatSeconds: 0,
        },
        expected: { windowMs: 300_000, tailSlackMs: 30_000, maxGapMs: 600_000 },
      },
      {
        label: "extreme maxIdleHeartbeatSeconds clamps maxGapMs at 30 minutes",
        hint: {
          idleHeartbeatSeconds: 120,
          maxIdleHeartbeatSeconds: 3_600,
        },
        expected: { windowMs: 300_000, tailSlackMs: 30_000, maxGapMs: 1_800_000 },
      },
    ];
    for (const testCase of cases) {
      assert.deepEqual(resolveStehPacing(testCase.hint), testCase.expected, testCase.label);
    }
  });

  it("keeps slow-paced sessions intact across 4-minute inter-run waits and tracks quiet windows", async (test) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-v21-paced-"));
    test.after(() => rm(dir, { recursive: true, force: true }));
    const store = createSessionStehStore({ dataDir: dir });
    const sessionKey = "stellaris-pace";
    const stellarisPacing = {
      idleHeartbeatSeconds: 90,
      maxIdleHeartbeatSeconds: 600,
      activeWorkspaceFollowupSeconds: 0,
      maxScheduleWakeupSeconds: 600,
    };

    // Calls at 0s, 240s (4m gap), 840s (10m gap -> 1 quiet 5m window [300s..600s]), 900s
    const callTimes = [0, 240_000, 840_000, 900_000];
    for (let i = 0; i < callTimes.length; i += 1) {
      store.recordObserverEvent({
        sessionKey,
        event: {
          kind: "model:after",
          at: callTimes[i]!,
          operationId: `mc-${i}`,
          runId: `run-${i}`,
          scope: "main",
          payload: {
            model: "deepseek-flash",
            outcome: {
              outcome: "success",
              value: {
                usage: {
                  inputTokens: 10_000 + i * 500,
                  cacheReadTokens: i === 0 ? 0 : 9_500 + (i - 1) * 500,
                  outputTokens: 200,
                },
              },
            },
          },
        },
      });
    }
    // One 6-step skill__sequence at 10s, one rejected batch at 250s, one 4-step sequence at 850s.
    store.recordObserverEvent({
      sessionKey,
      event: {
        kind: "tool:batch_after",
        at: 10_000,
        operationId: "tb-1",
        scope: "main",
        payload: {
          callCount: 1,
          durationMs: 15,
          statusCounts: { running: 1 },
          actionSummary: { dispatches: 1, units: 6, rejected: 0 },
        },
      },
    });
    store.recordObserverEvent({
      sessionKey,
      event: {
        kind: "tool:batch_after",
        at: 250_000,
        operationId: "tb-2",
        scope: "main",
        payload: {
          callCount: 1,
          durationMs: 5,
          statusCounts: { failed: 1 },
          actionSummary: { dispatches: 1, units: 0, rejected: 1 },
        },
      },
    });
    store.recordObserverEvent({
      sessionKey,
      event: {
        kind: "tool:batch_after",
        at: 850_000,
        operationId: "tb-3",
        scope: "main",
        payload: {
          callCount: 1,
          durationMs: 20,
          statusCounts: { running: 1 },
          actionSummary: { dispatches: 1, units: 4, rejected: 0 },
        },
      },
    });
    await store.flush();

    const summary = await store.readSummary({
      sessionKey,
      model: "deepseek-flash",
      driverPacing: stellarisPacing,
    });
    // Under legacy 120s gap, every single call would be split into an orphan segment with 0 windows!
    // Under v2.1 paced mode (windowMs=300s, maxGapMs=900s), all 4 calls stay one contiguous segment.
    assert.equal(summary.windowMs, 300_000);
    assert.equal(summary.maxGapMs, 900_000);
    assert.equal(summary.onlineMs, 900_000);
    assert.equal(summary.quietWindows, 1);
    assert.equal(summary.sealedWindows.length, 2);
    // Window 1 [0..300s): 2 calls, 6 accepted units (rejected batch contributes 0) -> 6 * 12 = 72 actions/h.
    assert.equal(summary.sealedWindows[0]!.actionsPerHour, 72);
    assert.equal(summary.sealedWindows[0]!.callsPerHour, 24);
    // Window 2 [600s..900s): 1 call (840s), 4 accepted units -> 4 * 12 = 48 actions/h, preceded by 1 quiet window.
    assert.equal(summary.sealedWindows[1]!.actionsPerHour, 48);
    assert.equal(summary.sealedWindows[1]!.quietBefore, 1);
    assert.deepEqual(summary.actionQuality, {
      dispatches: 3,
      units: 10,
      rejected: 1,
      stepsPerDispatch: 5,
      rejectRate: 0.3333,
    });

    // Reload from disk with fresh store to verify JSONL persistence of d/r/sc fields.
    const reloaded = await createSessionStehStore({ dataDir: dir }).readSummary({
      sessionKey,
      model: "deepseek-flash",
      driverPacing: stellarisPacing,
    });
    assert.deepEqual(reloaded, summary);

    // Changing driverPacing invalidates summaryCache cleanly.
    const fastView = await store.readSummary({
      sessionKey,
      model: "deepseek-flash",
    });
    assert.equal(fastView.windowMs, 120_000);
    assert.equal(fastView.sealedWindows.length, 0);
  });

  it("isolates subagent calls from main-loop epochs and reports subagent eTokShare", async (test) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-v21-subagent-"));
    test.after(() => rm(dir, { recursive: true, force: true }));
    const store = createSessionStehStore({ dataDir: dir });
    const sessionKey = "subagent-iso";

    // Two steady main-loop calls (10,000 -> 10,500) interrupted by a small subagent call (2,000).
    // Without isolation, the 2,000-token subagent call would trigger a fake eviction (din = -8,000)!
    store.recordObserverEvent({
      sessionKey,
      event: {
        kind: "model:after",
        at: 0,
        operationId: "m1",
        scope: "main",
        payload: {
          outcome: {
            outcome: "success",
            value: { usage: { inputTokens: 10_000, cacheReadTokens: 8_000, outputTokens: 100 } },
          },
        },
      },
    });
    store.recordObserverEvent({
      sessionKey,
      event: {
        kind: "model:after",
        at: 30_000,
        operationId: "s1",
        scope: "subagent",
        payload: {
          outcome: {
            outcome: "success",
            value: { usage: { inputTokens: 2_000, cacheReadTokens: 0, outputTokens: 500 } },
          },
        },
      },
    });
    store.recordObserverEvent({
      sessionKey,
      event: {
        kind: "tool:batch_after",
        at: 35_000,
        operationId: "tb-sub",
        scope: "subagent",
        payload: {
          actionSummary: { dispatches: 1, units: 1, rejected: 0 },
        },
      },
    });
    store.recordObserverEvent({
      sessionKey,
      event: {
        kind: "model:after",
        at: 60_000,
        operationId: "m2",
        scope: "main",
        payload: {
          outcome: {
            outcome: "success",
            value: { usage: { inputTokens: 10_500, cacheReadTokens: 10_000, outputTokens: 100 } },
          },
        },
      },
    });
    await store.flush();

    const summary = await store.readSummary({ sessionKey, model: "deepseek-flash" });
    // Main loop has 2 calls and NO eviction epoch!
    assert.equal(summary.tailCalls.length, 2);
    assert.equal(summary.epochBalance, undefined);
    assert.equal(summary.actionQuality, undefined, "subagent action batches are ignored");
    assert.deepEqual(summary.rawTokens, {
      cacheHit: 18_000,
      cacheMiss: 2_500,
      output: 200,
    });
    // Main eTok = (0.02*8000 + 2000 + 4*100) + (0.02*10000 + 500 + 4*100) = 2560 + 1100 = 3660
    // Subagent eTok = 0.02*0 + 2000 + 4*500 = 4000
    assert.ok(summary.subagent !== undefined);
    assert.equal(summary.subagent.calls, 1);
    approx(summary.subagent.totalETok, 4_000, "subagent totalETok");
    approx(summary.subagent.eTokShare, 4_000 / 7_660, "subagent eTokShare");
    assert.deepEqual(summary.subagent.rawTokens, {
      cacheHit: 0,
      cacheMiss: 2_000,
      output: 500,
    });
    assert.equal(summary.subagent.latestAt, 30_000);
  });

  it("handles subagent-only sessions, empty/malformed action summaries, and zero-count persisted actions cleanly", async (test) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-v21-edges-"));
    test.after(() => rm(dir, { recursive: true, force: true }));
    const sessionKey = "edges";
    const sessionDir = join(dir, "sessions", sessionKey);
    await mkdir(sessionDir, { recursive: true });
    // Seed one subagent call (to exercise subagent-only model fallback & empty latestSeg),
    // one persisted zero-count action line (must be ignored), and one explicit sc="m" line ignored by sid filter.
    await writeFile(
      join(sessionDir, "steh-telemetry.jsonl"),
      [
        JSON.stringify({ v: 1, kind: "action", at: 1_000, n: 0 }),
        JSON.stringify({ v: 1, kind: "call", at: 2_000, in: 1_000, hit: 500, out: 100, sc: "s", model: "deepseek-flash", op: "sub-only" }),
      ].join("\n") + "\n",
      "utf8"
    );
    const store = createSessionStehStore({ dataDir: dir });

    // Subagent tool:batch_before must be ignored without queuing pendingBatches.
    store.recordObserverEvent({
      sessionKey,
      event: {
        kind: "tool:batch_before",
        at: 2_500,
        operationId: "tb-sub-before",
        scope: "subagent",
        payload: { toolNames: ["skill__execute"] },
      },
    });
    // Zero-count actionSummary must be ignored without writing an action record.
    store.recordObserverEvent({
      sessionKey,
      event: {
        kind: "tool:batch_after",
        at: 3_000,
        operationId: "tb-zero",
        scope: "main",
        payload: { actionSummary: { dispatches: 0, units: 0, rejected: 0 } },
      },
    });
    // Malformed actionSummary falls back cleanly to legacy toolNames counting.
    store.recordObserverEvent({
      sessionKey,
      event: {
        kind: "tool:batch_after",
        at: 3_500,
        operationId: "tb-malformed-summary",
        scope: "main",
        payload: {
          actionSummary: { dispatches: -1, units: 1, rejected: 0 },
          toolNames: ["resource__read"],
        },
      },
    });
    await store.flush();

    const summary = await store.readSummary({ sessionKey });
    assert.equal(summary.firstAtMs, undefined);
    assert.deepEqual(summary.sealedWindows, []);
    assert.deepEqual(summary.tailActions, []);
    assert.deepEqual(summary.weights, {
      hit: 0.02,
      miss: 1.0,
      out: 4.0,
      model: "deepseek-flash",
    });
    assert.equal(summary.subagent?.calls, 1);
    assert.equal(summary.subagent?.eTokShare, 1);
  });

  it("forwards effectiveDriver into steh.readSummary from GET /sessions/:sessionKey", async (test) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-steh-v21-route-pacing-"));
    test.after(() => rm(dir, { recursive: true, force: true }));
    const seen: SessionStehReadInput[] = [];
    const steh = {
      recordObserverEvent: () => undefined,
      flush: async () => undefined,
      clear: () => undefined,
      readSummary: async (input: SessionStehReadInput) => {
        seen.push(input);
        return { firstAtMs: 0, sealedWindows: [], tailCalls: [], tailActions: [] };
      },
    } as unknown as Parameters<typeof createSessionRoutes>[0]["steh"];
    const effective = {
      idleHeartbeatSeconds: 90,
      maxIdleHeartbeatSeconds: 600,
      activeWorkspaceFollowupSeconds: 0,
      maxScheduleWakeupSeconds: 600,
    };
    const routes = createSessionRoutes({
      service: {
        get: async () => ({
          sessionKey: "stellaris", phase: "running", coreSessionId: "core",
          packageId: "pkg", profileId: "prof", worldKey: "w1",
          memoryPartition: "shared", createdAt: 0, updatedAt: 0,
          pausedIntervals: [], offlineIntervals: [],
        }),
        spec: async () =>
          ({ profileId: "prof", limits: { maxRunsPerHour: 120 } }) as unknown as SessionSpec,
        effectiveDriver: async () => effective,
        driverPort: async () => null,
      } as unknown as Parameters<typeof createSessionRoutes>[0]["service"],
      driver: { status: () => null } as unknown as Parameters<typeof createSessionRoutes>[0]["driver"],
      stores: {
        profiles: { get: async () => null },
      } as unknown as Parameters<typeof createSessionRoutes>[0]["stores"],
      catalog: new Map() as unknown as Parameters<typeof createSessionRoutes>[0]["catalog"],
      dataDir: dir,
      steh,
    });
    const route = routes.find(
      (candidate) => candidate.method === "GET" && candidate.path === "/api/v1/sessions/:sessionKey"
    );
    assert.ok(route);
    await route.handler({
      method: "GET",
      pathname: "/api/v1/sessions/stellaris",
      params: { sessionKey: "stellaris" },
      url: new URL("http://localhost/api/v1/sessions/stellaris"),
      headers: {},
      rawBody: "",
      body: undefined,
      actor: "test",
      requestId: "req_pacing",
    });
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]!.driverPacing, effective);
  });
});
