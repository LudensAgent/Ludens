import assert from "node:assert/strict";
import test from "node:test";

import { createFocusAlignmentTracker } from "@ludensagent/core/skill-execution";

test("focus signals report recent annotations only for a trailing streak or an unaligned majority", () => {
  const item = "chk_1";
  const cases = [
    ["no samples", item, [], undefined],
    ["below minimum", item, ["detour", "survival", undefined], undefined],
    ["no active item", undefined, ["detour", "detour", "detour", "detour"], undefined],
    ["empty active item", "", [undefined, undefined, undefined, undefined], undefined],
    ["blank active item", " \t", [undefined, undefined, undefined, undefined], undefined],
    ["aligned", item, [item, item, item, item], undefined],
    ["tie below streak threshold", item, [undefined, item, item, "survival"], undefined],
    ["streak despite aligned majority", item, [item, item, item, item, "detour", "survival", "chk_2"],
      ["4/7 aligned", "3/7 other", "detour=1", "survival=1", "other ref=1", "omitted=0", "trailing unaligned streak=3"]],
    ["majority despite aligned tail", item, [undefined, "detour", "survival", "chk_2", item],
      ["1/5 aligned", "4/5 other", "detour=1", "survival=1", "other ref=1", "omitted=1", "trailing unaligned streak=0"]],
    ["all omitted", item, [undefined, undefined, undefined, undefined],
      ["0/4 aligned", "4/4 other", "detour=0", "survival=0", "other ref=0", "omitted=4", "trailing unaligned streak=4"]],
  ] as const;

  for (const [label, active, refs, expected] of cases) {
    const tracker = createFocusAlignmentTracker();
    refs.forEach((focusRef, at) => tracker.record("session", { focusRef, skillLabel: "observe", at }));
    const signal = tracker.signal("session", active, 75);
    if (expected === undefined) {
      assert.equal(signal, undefined, label);
      continue;
    }
    assert.ok(signal, label);
    const { summary, ...metadata } = signal;
    assert.deepEqual(metadata, {
      id: "session.focus-alignment-facts", kind: "observation", source: "runtime", createdAt: 75,
    }, label);
    for (const fact of [`active item ${item}`, ...expected]) {
      assert.ok(summary.includes(fact), `${label}: missing "${fact}" in "${summary}"`);
    }
  }
});

test("focus signals treat focusRef='detour' as aligned only while detourActive is true", () => {
  const item = "chk_1";
  const cases = [
    ["all detour with active detour suppresses signal", true, ["detour", "detour", "detour", "detour"], undefined],
    ["mixed active item and detour with active detour suppresses signal", true, [item, "detour", item, "detour"], undefined],
    ["active detour still flags omitted streak", true, ["detour", undefined, undefined, undefined],
      ["active item chk_1 (active detour)", "1/4 aligned", "3/4 other", "detour=0", "omitted=3", "trailing unaligned streak=3"],
      ["No active workspace detour is declared"]],
    ["active detour still flags survival + other-ref majority", true, ["detour", "survival", "chk_2", "chk_2", "detour"],
      ["active item chk_1 (active detour)", "2/5 aligned", "3/5 other", "detour=0", "survival=1", "other ref=2", "trailing unaligned streak=0"],
      ["No active workspace detour is declared"]],
    ["inactive detour with non-detour unaligned omits undeclared detour note", false, [undefined, "survival", "chk_2", undefined],
      ["active item chk_1 over", "0/4 aligned", "4/4 other", "detour=0", "survival=1", "other ref=1", "omitted=2"],
      ["No active workspace detour is declared"]],
    ["inactive detour still flags detour streak with setDetour factual note", false, ["detour", "detour", "detour", "detour"],
      ["active item chk_1 over", "0/4 aligned", "4/4 other", "detour=4", "trailing unaligned streak=4",
        "No active workspace detour is declared (setDetour marks intentional bounded side-trips as aligned)."],
      []],
  ] as const;

  for (const [label, detourActive, refs, expected, absent] of cases) {
    const tracker = createFocusAlignmentTracker();
    refs.forEach((focusRef, at) => tracker.record("session", { focusRef, skillLabel: "act", at }));
    const signal = tracker.signal("session", item, 90, { detourActive });
    if (expected === undefined) {
      assert.equal(signal, undefined, label);
      continue;
    }
    assert.ok(signal, label);
    for (const fact of expected) {
      assert.ok(signal.summary.includes(fact), `${label}: missing "${fact}" in "${signal.summary}"`);
    }
    for (const unwanted of absent ?? []) {
      assert.ok(!signal.summary.includes(unwanted), `${label}: unexpected "${unwanted}" in "${signal.summary}"`);
    }
  }
});

test("the sliding window is compared to the current item on every read", () => {
  const tracker = createFocusAlignmentTracker({ windowSize: 4, minSamples: 2, streakThreshold: 2 });
  const record = (focusRef?: string) => tracker.record("s", { focusRef, at: 1, skillLabel: "inspect" });
  record();
  assert.equal(tracker.signal("s", "chk_1", 2), undefined);
  record("survival");
  assert.match(tracker.signal("s", "chk_1", 3)?.summary ?? "", /0\/2 aligned, 2\/2 other/);
  ["chk_1", "chk_1", "chk_2", "chk_2"].forEach(record);

  const signal = tracker.signal("s", "chk_1", 4);
  assert.ok(signal);
  assert.match(signal.summary, /2\/4 aligned, 2\/4 other/);
  assert.match(signal.summary, /other ref=2, omitted=0, trailing unaligned streak=2/);
  assert.equal(tracker.signal("s", "chk_2", 4), undefined);
  assert.deepEqual(tracker.signal("s", "chk_1", 4), signal);
});

test("session eviction follows the last recorded request and clear affects only its session", () => {
  const tracker = createFocusAlignmentTracker({ maxSessions: 2, minSamples: 1 });
  const record = (id: string) => tracker.record(id, { focusRef: "detour", skillLabel: "observe", at: 1 });
  ["a", "b", "a"].forEach(record);
  assert.match(tracker.signal("b", "chk_1", 2)?.summary ?? "", /0\/1 aligned/);
  record("c");
  assert.equal(tracker.signal("b", "chk_1", 2), undefined);
  assert.match(tracker.signal("a", "chk_1", 2)?.summary ?? "", /0\/2 aligned/);
  tracker.clear("a");
  assert.equal(tracker.signal("a", "chk_1", 2), undefined);
  assert.match(tracker.signal("c", "chk_1", 2)?.summary ?? "", /0\/1 aligned/);
});

test("default bounds retain 12 requests per session and the 64 most recently recorded sessions", () => {
  for (const [label, options] of [
    ["defaults", {}],
    ["invalid limits", { windowSize: Infinity, minSamples: 0, maxSessions: NaN, streakThreshold: -1 }],
  ] as const) {
    const tracker = createFocusAlignmentTracker(options);
    const entry = { skillLabel: "observe", at: 1 };
    Array.from({ length: 13 }, () => tracker.record("first", entry));
    assert.match(tracker.signal("first", "chk_1", 2)?.summary ?? "", /0\/12 aligned/, label);
    for (let i = 1; i < 64; i++) tracker.record(String(i), entry);
    assert.ok(tracker.signal("first", "chk_1", 3), label);
    tracker.record("last", entry);
    assert.equal(tracker.signal("first", "chk_1", 4), undefined, label);
  }
});
