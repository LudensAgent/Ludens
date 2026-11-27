import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type {
  SessionObserver,
  SessionObserverEvent,
} from "@ludens/composition/session-runtime";
import { createEventHub } from "@ludens/control-plane/event-hub";
import { createSessionEventProjector } from "@ludens/control-plane/session-events";
import { createSessionStehStore } from "@ludens/control-plane/steh-telemetry";

describe("session STEH telemetry store", () => {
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
});
