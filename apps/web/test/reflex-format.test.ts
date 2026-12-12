import { afterEach, describe, expect, it } from "vitest";
import type {
  ReflexConditionView,
  ReflexDesignJobView,
  StandingOrderView,
} from "@ludensagent/control-plane/api-types";
import { setLocale } from "@ludensagent/web/i18n";
import {
  describeReflexCondition,
  describeStandingOrderAction,
  summarizeReflexDesignJob,
} from "@ludensagent/web/pages/reflex-format";

afterEach(() => {
  setLocale("zh-CN");
});

describe("reflex-format human-readable descriptions", () => {
  it("translates every reflex trigger condition operator into plain language", () => {
    const cases: readonly {
      readonly label: string;
      readonly condition: ReflexConditionView;
      readonly zh: string;
      readonly en: string;
    }[] = [
      {
        label: "payload lt number",
        condition: { field: "payload.health", op: "lt", value: 16 },
        zh: "事件数据 health 小于 16",
        en: "event payload health < 16",
      },
      {
        label: "payload gt number",
        condition: { field: "payload.distance", op: "gt", value: 3 },
        zh: "事件数据 distance 大于 3",
        en: "event payload distance > 3",
      },
      {
        label: "top-level urgency eq string",
        condition: { field: "urgency", op: "eq", value: "critical" },
        zh: '紧急度 (urgency) 等于 "critical"',
        en: 'urgency == "critical"',
      },
      {
        label: "top-level source ne string",
        condition: { field: "source", op: "ne", value: "ambient" },
        zh: '事件来源 (source) 不等于 "ambient"',
        en: 'event source != "ambient"',
      },
      {
        label: "payload in string list",
        condition: {
          field: "payload.sourceName",
          op: "in",
          value: ["skeleton", "zombie"],
        },
        zh: '事件数据 sourceName 属于 ["skeleton", "zombie"] 之一',
        en: 'event payload sourceName in ["skeleton", "zombie"]',
      },
      {
        label: "payload exists true",
        condition: { field: "payload.sourceEntityId", op: "exists", value: true },
        zh: "事件数据 sourceEntityId 存在",
        en: "event payload sourceEntityId exists",
      },
      {
        label: "payload exists false",
        condition: { field: "payload.barrier", op: "exists", value: false },
        zh: "事件数据 barrier 不存在",
        en: "event payload barrier is absent",
      },
      {
        label: "remaining top-level fields",
        condition: { field: "category", op: "eq", value: "combat" },
        zh: '事件类别 (category) 等于 "combat"',
        en: 'event category == "combat"',
      },
    ];

    for (const row of cases) {
      setLocale("zh-CN");
      expect(describeReflexCondition(row.condition), `${row.label} (zh)`).toBe(row.zh);
      setLocale("en");
      expect(describeReflexCondition(row.condition), `${row.label} (en)`).toBe(row.en);
    }

    for (const [field, expected] of [
      ["type", '事件类型 (type) 等于 "x"'],
      ["timestamp", "事件时间戳 (timestamp) 大于 0"],
      ["coalesceKey", '合并键 (coalesceKey) 等于 "k"'],
      ["summary", '事件摘要 (summary) 等于 "s"'],
      ["customField", 'customField 等于 "c"'],
    ] as const) {
      setLocale("zh-CN");
      const cond: ReflexConditionView =
        field === "timestamp"
          ? { field, op: "gt", value: 0 }
          : { field, op: "eq", value: field === "coalesceKey" ? "k" : field === "summary" ? "s" : field === "type" ? "x" : "c" };
      expect(describeReflexCondition(cond), field).toBe(expected);
    }
    expect(
      describeReflexCondition({ field: "payload.flag", op: "eq", value: true })
    ).toBe("事件数据 flag 等于 true");
    expect(
      describeReflexCondition({ field: "payload.unset", op: "eq" })
    ).toBe("事件数据 unset 等于 null");
    expect(
      describeReflexCondition({
        field: "payload.one",
        op: "in",
        value: "solo",
      })
    ).toBe('事件数据 one 属于 ["solo"] 之一');
  });

  it("translates L6.3 Skill IR sequences, calls, branches, loops, and expressions into human-readable steps", () => {
    const baseOrder: Omit<StandingOrderView, "program" | "skill"> = {
      id: "ord_cf9ac15f",
      eventType: "player.hurt",
      createdAt: 1_000,
      expiresAt: 5_000,
      maxTriggers: 30,
      cooldownSeconds: 8,
      triggerCount: 5,
    };

    const complexIrOrder: StandingOrderView = {
      ...baseOrder,
      program: {
        format: "ludens.skill-ir",
        schemaVersion: 1,
        root: {
          type: "sequence",
          steps: [
            {
              type: "call",
              callId: "equip_weapon",
              target: {
                namespace: "game.ns",
                skillId: "item.equip",
                version: "1.0.1",
              },
              inputs: {
                item: { type: "literal", value: "stone_sword" },
                sprint: { type: "literal", value: true },
                silent: { type: "literal", value: false },
                fallback: { type: "literal", value: null },
                maxDurationMs: { type: "literal", value: 6000 },
                entireEvent: { type: "ref", source: "input", path: [] },
                urgency: { type: "ref", source: "input", path: ["urgency"] },
                opts: {
                  type: "object",
                  fields: {
                    mode: { type: "literal", value: "fast" },
                  },
                },
                emptyOpts: { type: "object", fields: {} },
                tags: {
                  type: "array",
                  items: [
                    { type: "literal", value: "a" },
                    { type: "literal", value: 2 },
                  ],
                },
              },
            },
            {
              type: "if",
              condition: {
                op: "and",
                values: [
                  {
                    op: "compare",
                    cmp: "lt",
                    left: { type: "ref", source: "input", path: ["payload", "health"] },
                    right: { type: "literal", value: 10 },
                  },
                  {
                    op: "or",
                    values: [
                      {
                        op: "exists",
                        value: {
                          type: "ref",
                          source: "input",
                          path: ["payload", "sourceEntityId"],
                        },
                      },
                      {
                        op: "not",
                        value: {
                          op: "exists",
                          value: {
                            type: "ref",
                            source: "input",
                            path: ["payload", "safeZone"],
                          },
                        },
                      },
                    ],
                  },
                ],
              },
              onFalse: "stop",
              onUnknown: "stop",
              then: {
                type: "call",
                callId: "retreat_step",
                target: {
                  namespace: "game.ns",
                  skillId: "move.retreat",
                  version: "1.0.1",
                },
                inputs: {
                  fromEntityId: {
                    type: "ref",
                    source: "input",
                    path: ["payload", "sourceEntityId"],
                  },
                  prevResult: {
                    type: "ref",
                    source: "call",
                    callId: "equip_weapon",
                    path: ["equippedSlot"],
                  },
                  wholePrev: {
                    type: "ref",
                    source: "call",
                    callId: "equip_weapon",
                    path: [],
                  },
                },
              },
              else: {
                type: "foreach",
                over: { type: "ref", source: "input", path: ["payload", "targets"] },
                itemAs: "target",
                maxItems: 4,
                body: {
                  type: "call",
                  callId: "mark_target",
                  target: {
                    namespace: "game.ns",
                    skillId: "target.mark",
                    version: "1.0.0",
                  },
                  inputs: {
                    id: { type: "ref", source: "item", path: ["entityId"] },
                    raw: { type: "ref", source: "item", path: [] },
                  },
                },
              },
              unknown: {
                type: "repeat",
                maxIterations: 3,
                until: {
                  op: "not",
                  value: {
                    op: "compare",
                    cmp: "gte",
                    left: { type: "ref", source: "input", path: ["payload", "threat"] },
                    right: { type: "literal", value: 1 },
                  },
                },
                body: {
                  type: "sequence",
                  steps: [],
                },
              },
            },
            {
              type: "repeat",
              maxIterations: 2,
              body: {
                type: "if",
                condition: {
                  op: "compare",
                  cmp: "eq",
                  left: { type: "literal", value: 1 },
                  right: { type: "literal", value: 1 },
                },
                then: {
                  type: "if",
                  condition: {
                    op: "compare",
                    cmp: "neq",
                    left: { type: "literal", value: 1 },
                    right: { type: "literal", value: 2 },
                  },
                  then: {
                    type: "if",
                    condition: {
                      op: "compare",
                      cmp: "lte",
                      left: { type: "literal", value: 2 },
                      right: { type: "literal", value: 3 },
                    },
                    then: {
                      type: "if",
                      condition: {
                        op: "compare",
                        cmp: "gt",
                        left: { type: "literal", value: 5 },
                        right: { type: "literal", value: 4 },
                      },
                      then: { type: "sequence", steps: [] },
                    },
                  },
                },
              },
            },
          ],
        },
      },
    };

    const steps = describeStandingOrderAction(complexIrOrder);
    expect(steps[0]).toEqual({
      key: "root.s0",
      depth: 0,
      badge: "步骤 1 · 调用技能",
      text: "执行技能 item.equip（步骤标识：equip_weapon）",
      params: [
        { name: "item", value: '"stone_sword"' },
        { name: "sprint", value: "是 (true)" },
        { name: "silent", value: "否 (false)" },
        { name: "fallback", value: "空 (null)" },
        { name: "maxDurationMs", value: "6000（6 秒）" },
        { name: "entireEvent", value: "完整触发事件" },
        { name: "urgency", value: "触发事件的 urgency" },
        { name: "opts", value: '{ mode: "fast" }' },
        { name: "emptyOpts", value: "{}" },
        { name: "tags", value: '["a", 2]' },
      ],
    });
    expect(steps[1]?.badge).toBe("步骤 2 · 条件判断");
    expect(steps[1]?.text).toBe(
      "如果 触发事件的 health 小于 10 且 (触发事件的 sourceEntityId 存在（非空） 或 触发事件的 safeZone 不存在（为空）)（不满足时终止后续流程；条件未知时终止后续流程），则："
    );
    expect(steps[2]).toEqual({
      key: "root.s1.then",
      depth: 1,
      badge: "调用技能",
      text: "执行技能 move.retreat（步骤标识：retreat_step）",
      params: [
        { name: "fromEntityId", value: "触发事件的 sourceEntityId" },
        { name: "prevResult", value: "步骤「equip_weapon」结果的 equippedSlot" },
        { name: "wholePrev", value: "步骤「equip_weapon」的返回结果" },
      ],
    });
    expect(steps[3]?.badge).toBe("否则");
    expect(steps[4]?.text).toBe(
      "逐项处理 触发事件的 targets（当前项记为 target，最多 4 项）："
    );
    expect(steps[5]?.params).toEqual([
      { name: "id", value: "当前遍历项的 entityId" },
      { name: "raw", value: "当前遍历项" },
    ]);
    expect(steps[6]?.badge).toBe("条件未知时");
    expect(steps[7]?.text).toBe(
      "重复执行以下动作（最多 3 次，直到满足：不满足（触发事件的 threat 大于或等于 1））："
    );
    expect(steps[8]?.badge).toBe("空序列");
    expect(steps[9]?.text).toBe("重复执行以下动作（最多 2 次）：");

    // English rendering check
    setLocale("en");
    const enSteps = describeStandingOrderAction(complexIrOrder);
    expect(enSteps[0]?.badge).toBe("Step 1 · Call Skill");
    expect(enSteps[0]?.text).toBe("Call skill item.equip (step id: equip_weapon)");
  });

  it("handles legacy single-skill orders, summarySkills fallbacks, and empty orders", () => {
    const base = {
      id: "ord_legacy",
      eventType: "trap.triggered",
      createdAt: 1,
      expiresAt: 2,
      maxTriggers: 3,
      cooldownSeconds: 5,
      triggerCount: 1,
    };

    const legacySteps = describeStandingOrderAction({
      ...base,
      skill: { namespace: "gw", skillId: "move.step", version: "1.0.0" },
      inputs: {
        direction: "north",
        fromSource: { $event: "payload.trapSide" },
        fromTopLevel: { $event: "urgency" },
        nested: { count: 2 },
      },
    });
    expect(legacySteps).toEqual([
      {
        key: "legacy",
        depth: 0,
        badge: "单步技能",
        text: "执行技能 move.step（gw@1.0.0）",
        params: [
          { name: "direction", value: '"north"' },
          { name: "fromSource", value: "触发事件的 trapSide" },
          { name: "fromTopLevel", value: "触发事件的 urgency" },
          { name: "nested", value: '{"count":2}' },
        ],
      },
    ]);

    const legacyNoInputs = describeStandingOrderAction({
      ...base,
      skill: { namespace: "gw", skillId: "idle.wait", version: "1.0.0" },
    });
    expect(legacyNoInputs[0]?.params).toBeUndefined();

    const irNoInputs = describeStandingOrderAction({
      ...base,
      program: {
        format: "ludens.skill-ir",
        schemaVersion: 1,
        root: {
          type: "call",
          callId: "ping_only",
          target: { namespace: "gw", skillId: "idle.wait", version: "1.0.0" },
          inputs: {},
        },
      },
    });
    expect(irNoInputs[0]?.params).toBeUndefined();

    const summaryOnly = describeStandingOrderAction({
      ...base,
      summarySkills: ["item.equip", "move.retreat"],
    });
    expect(summaryOnly[0]?.text).toBe("依次涉及技能：item.equip → move.retreat");

    const emptyOnly = describeStandingOrderAction(base);
    expect(emptyOnly[0]?.badge).toBe("未附带指令详情");
  });

  it("summarizes all reflex__design job statuses accurately", () => {
    const baseJob = {
      jobId: "rflxdes_1",
      sessionId: "ses_1",
      intent: "Retreat when hurt",
      attempts: 1,
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const cases: readonly {
      readonly job: ReflexDesignJobView;
      readonly statusLabel: string;
      readonly tone: string;
      readonly expectedSummaryPart: string;
    }[] = [
      {
        job: { ...baseJob, status: "running" },
        statusLabel: "编译校验中",
        tone: "info",
        expectedSummaryPart: "后台生成有界 IR 指令",
      },
      {
        job: {
          ...baseJob,
          status: "completed",
          mountedOrderIds: ["ord_1"],
          reusedOrderIds: ["ord_2"],
          summary: "Mounted retreat reflex.",
        },
        statusLabel: "已编译挂载",
        tone: "positive",
        expectedSummaryPart: "Mounted retreat reflex.",
      },
      {
        job: { ...baseJob, status: "completed" },
        statusLabel: "已编译挂载",
        tone: "positive",
        expectedSummaryPart: "已通过静态类型与契约校验",
      },
      {
        job: {
          ...baseJob,
          status: "cannot_fulfill",
          missingFacts: ["no shield in inventory"],
        },
        statusLabel: "前置条件不足",
        tone: "warning",
        expectedSummaryPart: "no shield in inventory",
      },
      {
        job: { ...baseJob, status: "cannot_fulfill" },
        statusLabel: "前置条件不足",
        tone: "warning",
        expectedSummaryPart: "缺少所需事件或能力前置条件",
      },
      {
        job: {
          ...baseJob,
          status: "failed",
          errorMessage: "Contract mismatch on step 1",
        },
        statusLabel: "编译未通过",
        tone: "critical",
        expectedSummaryPart: "Contract mismatch on step 1",
      },
      {
        job: { ...baseJob, status: "failed" },
        statusLabel: "编译未通过",
        tone: "critical",
        expectedSummaryPart: "重试上限内未能通过校验",
      },
      {
        job: { ...baseJob, status: "cancelled" },
        statusLabel: "已取消",
        tone: "neutral",
        expectedSummaryPart: "已被取消",
      },
    ];

    for (const row of cases) {
      const summary = summarizeReflexDesignJob(row.job);
      expect(summary.statusLabel, row.job.status).toBe(row.statusLabel);
      expect(summary.statusTone, row.job.status).toBe(row.tone);
      expect(summary.plainSummary, row.job.status).toContain(
        row.expectedSummaryPart
      );
    }
  });
});
