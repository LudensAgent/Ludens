import { describe, expect, it } from "vitest";
import type { AgentProfileView } from "@ludens/control-plane/api-types";
import {
  buildSessionSpec,
  parseIntegerInput,
  sessionKeyError,
  splitNamespaces,
  worldKeyError,
} from "@ludens/console/pages/session-draft";

const profile: AgentProfileView = {
  profileId: "alpha",
  displayName: "Alpha",
  persona: "Calm.",
  models: {
    provider: { providerId: "local" },
    fast: "fast",
    deliberate: "deep",
  },
  memoryScope: "per_world",
  createdAt: "t",
  revision: 3,
  hasApiKey: false,
};

describe("session draft", () => {

  it("emits debug tracing only when explicitly enabled", () => {
    const base = {
      sessionKey: "session-1",
      profile,
      packageId: "pkg",
      connection: { seed: 1 },
      worldKey: "world-1",
      objective: "",
      notes: "",
      maxRunsPerHour: 10,
      idleHeartbeatSeconds: 120,
      reflexEnabled: false,
      allowedNamespaces: ["gridworld"],
    };
    expect(buildSessionSpec(base).debug).toBeUndefined();
    expect(buildSessionSpec({ ...base, llmTrace: true }).debug).toEqual({
      llmTrace: true,
    });
  });

  it("validates path-like identities", () => {
    const cases: readonly [string, string | undefined][] = [
      ["alpha", undefined],
      ["", "请填写「Session 标识」。"],
      ["a/b", "「Session 标识」不能包含路径分隔符、控制字符，或末尾的句点 / 空格。"],
      ["a\\b", "「Session 标识」不能包含路径分隔符、控制字符，或末尾的句点 / 空格。"],
      ["a.", "「Session 标识」不能包含路径分隔符、控制字符，或末尾的句点 / 空格。"],
      ["CON", "「Session 标识」不能使用系统保留名称。"],
      ["x".repeat(129), "「Session 标识」最多 128 字符。"],
    ];
    for (const [value, expected] of cases) {
      expect(sessionKeyError(value), value).toBe(expected);
    }
    expect(worldKeyError("world-1")).toBeUndefined();
    expect(worldKeyError("")).toBe("请填写「世界标识」。");
    expect(worldKeyError("a:b")).toContain("「世界标识」不能包含");
  });

  it("parses bounded integers", () => {
    const cases: readonly [string, number, number | undefined, string | undefined][] = [
      ["1", 1, 1, undefined],
      ["120", 1, 120, undefined],
      ["0", 0, 0, undefined],
      ["0", 1, undefined, "「X」不得小于 1。"],
      ["", 0, undefined, "请填写「X」。"],
      ["1.5", 0, undefined, "「X」必须是整数。"],
      ["abc", 0, undefined, "「X」必须是整数。"],
    ];
    for (const [raw, minimum, expected, error] of cases) {
      const result = parseIntegerInput(raw, { label: "X", minimum });
      expect(result.value, `${raw}/${minimum}`).toBe(expected);
      expect(result.error, `${raw}/${minimum}`).toBe(error);
    }
  });

  it("builds a spec with a brief, limits, grants and driver", () => {
    const spec = buildSessionSpec({
      sessionKey: " alpha ",
      profile,
      packageId: "ludens.gridworld",
      connection: { seed: 1 },
      worldKey: " world ",
      objective: " Explore. ",
      notes: " note ",
      maxRunsPerHour: 120,
      maxTokensPerHour: 30_000,
      maxConsecutiveFailedRuns: 5,
      idleHeartbeatSeconds: 0,
      reflexEnabled: true,
      allowedNamespaces: ["gridworld", " gridworld ", "", "extra"],
    });
    expect(spec).toEqual({
      sessionKey: "alpha",
      profileId: "alpha",
      profileRevision: 3,
      packageId: "ludens.gridworld",
      connection: { seed: 1 },
      worldKey: "world",
      brief: {
        goal: { description: "Explore." },
        note: "note",
      },
      limits: {
        maxRunsPerHour: 120,
        maxTokensPerHour: 30_000,
        maxConsecutiveFailedRuns: 5,
      },
      grants: { allowedNamespaces: ["gridworld", "extra"] },
      driver: { idleHeartbeatSeconds: 0, reflexEnabled: true },
    });
  });

  it("omits empty brief and optional limits", () => {
    const spec = buildSessionSpec({
      sessionKey: "alpha",
      profile,
      packageId: "pkg",
      connection: {},
      worldKey: "world",
      objective: "  ",
      notes: "",
      maxRunsPerHour: 120,
      idleHeartbeatSeconds: 120,
      reflexEnabled: false,
      allowedNamespaces: ["ns"],
    });
    expect(spec).not.toHaveProperty("brief");
    expect(spec.limits).toEqual({ maxRunsPerHour: 120 });
    expect(spec.driver).toEqual({ idleHeartbeatSeconds: 120, reflexEnabled: false });
  });

  it("keeps a note without a goal and a goal without a note", () => {
    const withNote = buildSessionSpec({
      sessionKey: "a",
      profile,
      packageId: "pkg",
      connection: {},
      worldKey: "w",
      objective: "",
      notes: "only a note",
      maxRunsPerHour: 120,
      idleHeartbeatSeconds: 120,
      reflexEnabled: false,
      allowedNamespaces: ["ns"],
    });
    expect(withNote.brief).toEqual({ note: "only a note" });

    const withGoal = buildSessionSpec({
      sessionKey: "a",
      profile,
      packageId: "pkg",
      connection: {},
      worldKey: "w",
      objective: "goal",
      notes: "",
      maxRunsPerHour: 120,
      idleHeartbeatSeconds: 120,
      reflexEnabled: false,
      allowedNamespaces: ["ns"],
    });
    expect(withGoal.brief).toEqual({ goal: { description: "goal" } });
  });

  it("splits namespace lists", () => {
    expect(splitNamespaces(" a, b ,,a ")).toEqual(["a", "b"]);
    expect(splitNamespaces("")).toEqual([]);
  });
});
