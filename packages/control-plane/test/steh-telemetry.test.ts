import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type {
  SessionObserver,
  SessionObserverEvent,
} from "@ludensagent/composition/session-runtime";
import { createEventHub } from "@ludensagent/control-plane/event-hub";
import { createSessionEventProjector } from "@ludensagent/control-plane/session-events";
import { createSessionRoutes } from "@ludensagent/control-plane/session-routes";
import { createSessionStehStore } from "@ludensagent/control-plane/steh-telemetry";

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
        });
      }
      return windows;
    });
    const expected = {
      firstAtMs: time(0),
      latestSegmentStartAt: time(775_001),
      tailWindowStartAt: time(1_015_001),
      sealedWindows,
      tailCalls: visibleCalls
        .filter((c) => c.at >= time(919_999.5))
        .map(({ at, eTok, op }) => ({ at, eTok, operationId: op })),
      tailActions: visibleActions
        .filter((a) => a.at >= time(1_015_001))
        .map(({ at, count, op }) => ({ at, count, operationId: op })),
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
      sealedWindows: [
        { endAt: 119_999, actionsPerHour: 60, eTokPerHour: 3_000, eTokPerCall: 100 },
      ],
      tailCalls: [
        { at: 0, eTok: 100, operationId: "first" },
        { at: 120_000, eTok: 200, operationId: "second" },
      ],
      tailActions: [{ at: 125_000, count: 1, operationId: "tail" }],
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
    assert.deepEqual(rehydrated.tailCalls, [{ at: 130_000, eTok: 300, operationId: "first" }]);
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
      { endAt: 119_999, actionsPerHour: 60, eTokPerHour: 4_500, eTokPerCall: 75 },
    ], "a late observer event updates its historical window");
  });

  it("skips an empty window without carrying its actions into the next window", async (test) => {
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
      { endAt: -1, actionsPerHour: 0, eTokPerHour: 6_000, eTokPerCall: 100 },
      { endAt: 239_999, actionsPerHour: 30, eTokPerHour: 3_000, eTokPerCall: 100 },
    ]);
    assert.equal(summary.tailWindowStartAt, 240_000);
    assert.deepEqual(summary.tailCalls, [{ at: 120_000, eTok: 100 }, { at: 240_000, eTok: 100 }]);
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

      assert.deepEqual(
        summary.tailCalls.map((c) => ({ at: c.at, eTok: c.eTok, op: c.operationId })),
        [
          { at: 340_000, eTok: 6_300, op: "call_s2_1" },
          { at: 380_000, eTok: 6_300, op: "call_s2_2" },
          { at: 450_000, eTok: 6_300, op: "call_s2_3" },
          { at: 455_000, eTok: 6_000, op: undefined },
        ]
      );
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
