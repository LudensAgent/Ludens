/**
 * Pure, game-agnostic human-language formatter for Agent-authored standing
 * orders (`StandingOrderView`), bounded L6.3 Skill IR programs
 * (`SkillIrDocumentView`), and `reflex__design` compiler job records.
 *
 * Translates structural IR expressions, predicates, and control-flow nodes into
 * readable operator prose without fabricating strategy claims or hardcoding
 * game-specific domain names.
 */

import type {
  ReflexConditionView,
  ReflexDesignJobView,
  SkillIrComparisonOperatorView,
  SkillIrConditionView,
  SkillIrNodeView,
  SkillIrValueExpressionView,
  StandingOrderView,
} from "@ludensagent/control-plane/api-types";
import { tr } from "@ludensagent/web/i18n";

export interface HumanIrParam {
  readonly name: string;
  readonly value: string;
}

export interface HumanIrStep {
  readonly key: string;
  readonly depth: number;
  readonly badge: string;
  readonly text: string;
  readonly params?: readonly HumanIrParam[];
}

export interface ReflexDesignJobSummary {
  readonly statusLabel: string;
  readonly statusTone: "info" | "positive" | "warning" | "critical" | "neutral";
  readonly headline: string;
  readonly plainSummary: string;
}

function describeSignalField(field: string): string {
  switch (field) {
    case "type":
      return tr("事件类型 (type)", "event type");
    case "source":
      return tr("事件来源 (source)", "event source");
    case "category":
      return tr("事件类别 (category)", "event category");
    case "urgency":
      return tr("紧急度 (urgency)", "urgency");
    case "timestamp":
      return tr("事件时间戳 (timestamp)", "event timestamp");
    case "coalesceKey":
      return tr("合并键 (coalesceKey)", "coalesceKey");
    case "summary":
      return tr("事件摘要 (summary)", "event summary");
    default:
      if (field.startsWith("payload.")) {
        const sub = field.slice("payload.".length);
        return tr(`事件数据 ${sub}`, `event payload ${sub}`);
      }
      return field;
  }
}

function formatScalar(
  value: string | number | boolean | readonly string[] | undefined
): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value ?? null);
}

/** Formats one event-level reflex guard condition into plain language. */
export function describeReflexCondition(condition: ReflexConditionView): string {
  const target = describeSignalField(condition.field);
  switch (condition.op) {
    case "exists":
      return condition.value === false
        ? tr(`${target} 不存在`, `${target} is absent`)
        : tr(`${target} 存在`, `${target} exists`);
    case "in": {
      const list = Array.isArray(condition.value)
        ? condition.value.map((item) => JSON.stringify(item)).join(", ")
        : formatScalar(condition.value);
      return tr(`${target} 属于 [${list}] 之一`, `${target} in [${list}]`);
    }
    case "eq":
      return tr(
        `${target} 等于 ${formatScalar(condition.value)}`,
        `${target} == ${formatScalar(condition.value)}`
      );
    case "ne":
      return tr(
        `${target} 不等于 ${formatScalar(condition.value)}`,
        `${target} != ${formatScalar(condition.value)}`
      );
    case "lt":
      return tr(
        `${target} 小于 ${formatScalar(condition.value)}`,
        `${target} < ${formatScalar(condition.value)}`
      );
    case "gt":
      return tr(
        `${target} 大于 ${formatScalar(condition.value)}`,
        `${target} > ${formatScalar(condition.value)}`
      );
  }
}

function describeIrValue(
  expr: SkillIrValueExpressionView,
  paramKey?: string
): string {
  switch (expr.type) {
    case "literal": {
      if (expr.value === null) return tr("空 (null)", "null");
      if (typeof expr.value === "boolean") {
        return expr.value ? tr("是 (true)", "true") : tr("否 (false)", "false");
      }
      if (typeof expr.value === "number") {
        if (paramKey !== undefined && /Ms$/u.test(paramKey) && expr.value >= 100) {
          const seconds = Number((expr.value / 1000).toFixed(2));
          return tr(
            `${expr.value}（${seconds} 秒）`,
            `${expr.value} (${seconds}s)`
          );
        }
        return String(expr.value);
      }
      return JSON.stringify(expr.value);
    }
    case "ref": {
      if (expr.source === "call") {
        if (expr.path.length === 0) {
          return tr(
            `步骤「${expr.callId}」的返回结果`,
            `output of step "${expr.callId}"`
          );
        }
        const joined = expr.path.join(".");
        return tr(
          `步骤「${expr.callId}」结果的 ${joined}`,
          `output ${joined} of step "${expr.callId}"`
        );
      }
      if (expr.source === "input") {
        if (expr.path.length === 0) {
          return tr("完整触发事件", "entire trigger event");
        }
        const sub =
          expr.path[0] === "payload" && expr.path.length > 1
            ? expr.path.slice(1).join(".")
            : expr.path.join(".");
        const enPath = expr.path.join(".");
        return tr(`触发事件的 ${sub}`, `event ${enPath}`);
      }
      if (expr.path.length === 0) {
        return tr("当前遍历项", "current loop item");
      }
      const joined = expr.path.join(".");
      return tr(`当前遍历项的 ${joined}`, `current item.${joined}`);
    }
    case "object": {
      const entries = Object.entries(expr.fields);
      if (entries.length === 0) return "{}";
      const body = entries
        .map(([key, val]) => `${key}: ${describeIrValue(val, key)}`)
        .join(", ");
      return `{ ${body} }`;
    }
    case "array":
      return `[${expr.items.map((item) => describeIrValue(item)).join(", ")}]`;
  }
}

function compareLabel(cmp: SkillIrComparisonOperatorView): string {
  switch (cmp) {
    case "eq":
      return tr("等于", "==");
    case "neq":
      return tr("不等于", "!=");
    case "lt":
      return tr("小于", "<");
    case "lte":
      return tr("小于或等于", "<=");
    case "gt":
      return tr("大于", ">");
    case "gte":
      return tr("大于或等于", ">=");
  }
}

function describeIrCondition(
  cond: SkillIrConditionView,
  parentCompound = false
): string {
  switch (cond.op) {
    case "compare":
      return `${describeIrValue(cond.left)} ${compareLabel(cond.cmp)} ${describeIrValue(cond.right)}`;
    case "exists":
      return tr(
        `${describeIrValue(cond.value)} 存在（非空）`,
        `${describeIrValue(cond.value)} exists`
      );
    case "not":
      if (cond.value.op === "exists") {
        return tr(
          `${describeIrValue(cond.value.value)} 不存在（为空）`,
          `${describeIrValue(cond.value.value)} does not exist`
        );
      }
      return tr(
        `不满足（${describeIrCondition(cond.value)}）`,
        `not (${describeIrCondition(cond.value)})`
      );
    case "and":
    case "or": {
      const joiner =
        cond.op === "and" ? tr(" 且 ", " AND ") : tr(" 或 ", " OR ");
      const joined = cond.values
        .map((child) =>
          describeIrCondition(
            child,
            (child.op === "and" || child.op === "or") && child.op !== cond.op
          )
        )
        .join(joiner);
      return parentCompound ? `(${joined})` : joined;
    }
  }
}

function walkIrNode(
  node: SkillIrNodeView,
  depth: number,
  keyPrefix: string,
  out: HumanIrStep[],
  stepNumber?: number
): void {
  const stepPrefix =
    stepNumber !== undefined
      ? tr(`步骤 ${stepNumber} · `, `Step ${stepNumber} · `)
      : "";

  switch (node.type) {
    case "sequence": {
      if (node.steps.length === 0) {
        out.push({
          key: keyPrefix,
          depth,
          badge: tr("空序列", "Empty Sequence"),
          text: tr("无执行动作", "No execution steps"),
        });
        return;
      }
      node.steps.forEach((child, index) => {
        walkIrNode(
          child,
          depth,
          `${keyPrefix}.s${index}`,
          out,
          depth === 0 ? index + 1 : undefined
        );
      });
      return;
    }
    case "call": {
      const params = Object.entries(node.inputs).map(([name, val]) => ({
        name,
        value: describeIrValue(val, name),
      }));
      out.push({
        key: keyPrefix,
        depth,
        badge: `${stepPrefix}${tr("调用技能", "Call Skill")}`,
        text: tr(
          `执行技能 ${node.target.skillId}（步骤标识：${node.callId}）`,
          `Call skill ${node.target.skillId} (step id: ${node.callId})`
        ),
        ...(params.length > 0 ? { params } : {}),
      });
      return;
    }
    case "if": {
      const policyNotes: string[] = [];
      if (node.onFalse === "stop") {
        policyNotes.push(
          tr("不满足时终止后续流程", "stops sequence if false")
        );
      }
      if (node.onUnknown === "stop") {
        policyNotes.push(
          tr("条件未知时终止后续流程", "stops sequence if unknown")
        );
      }
      const suffix =
        policyNotes.length > 0
          ? tr(`（${policyNotes.join("；")}）`, ` (${policyNotes.join("; ")})`)
          : "";
      const condText = describeIrCondition(node.condition);
      out.push({
        key: keyPrefix,
        depth,
        badge: `${stepPrefix}${tr("条件判断", "If")}`,
        text: tr(
          `如果 ${condText}${suffix}，则：`,
          `If ${condText}${suffix}, then:`
        ),
      });
      walkIrNode(node.then, depth + 1, `${keyPrefix}.then`, out);
      if (node.else !== undefined) {
        out.push({
          key: `${keyPrefix}.elseHead`,
          depth,
          badge: tr("否则", "Else"),
          text: tr("当上述条件不满足时：", "Otherwise, when false:"),
        });
        walkIrNode(node.else, depth + 1, `${keyPrefix}.else`, out);
      }
      if (node.unknown !== undefined) {
        out.push({
          key: `${keyPrefix}.unknownHead`,
          depth,
          badge: tr("条件未知时", "When Unknown"),
          text: tr(
            "当条件字段缺失或未知时：",
            "When condition inputs are unknown:"
          ),
        });
        walkIrNode(node.unknown, depth + 1, `${keyPrefix}.unknown`, out);
      }
      return;
    }
    case "foreach": {
      const overText = describeIrValue(node.over);
      out.push({
        key: keyPrefix,
        depth,
        badge: `${stepPrefix}${tr("逐项遍历", "For Each")}`,
        text: tr(
          `逐项处理 ${overText}（当前项记为 ${node.itemAs}，最多 ${node.maxItems} 项）：`,
          `For each item (${node.itemAs}, max ${node.maxItems}) in ${overText}:`
        ),
      });
      walkIrNode(node.body, depth + 1, `${keyPrefix}.body`, out);
      return;
    }
    case "repeat": {
      const text =
        node.until !== undefined
          ? tr(
              `重复执行以下动作（最多 ${node.maxIterations} 次，直到满足：${describeIrCondition(node.until)}）：`,
              `Repeat up to ${node.maxIterations} times until ${describeIrCondition(node.until)}:`
            )
          : tr(
              `重复执行以下动作（最多 ${node.maxIterations} 次）：`,
              `Repeat up to ${node.maxIterations} times:`
            );
      out.push({
        key: keyPrefix,
        depth,
        badge: `${stepPrefix}${tr("重复执行", "Repeat")}`,
        text,
      });
      walkIrNode(node.body, depth + 1, `${keyPrefix}.body`, out);
      return;
    }
  }
}

function formatLegacyInputValue(value: unknown): string {
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "$event" in value &&
    typeof (value as Record<string, unknown>)["$event"] === "string"
  ) {
    const field = (value as Record<string, string>)["$event"]!;
    const sub = field.startsWith("payload.")
      ? field.slice("payload.".length)
      : field;
    return tr(`触发事件的 ${sub}`, `event ${field}`);
  }
  return JSON.stringify(value);
}

/** Translates a standing order's compiled IR program (or legacy target) into human-readable steps. */
export function describeStandingOrderAction(
  order: StandingOrderView
): readonly HumanIrStep[] {
  if (order.program !== undefined) {
    const steps: HumanIrStep[] = [];
    walkIrNode(order.program.root, 0, "root", steps);
    return steps;
  }
  if (order.skill !== undefined) {
    const params =
      order.inputs === undefined
        ? []
        : Object.entries(order.inputs).map(([name, val]) => ({
            name,
            value: formatLegacyInputValue(val),
          }));
    return [
      {
        key: "legacy",
        depth: 0,
        badge: tr("单步技能", "Single Skill"),
        text: tr(
          `执行技能 ${order.skill.skillId}（${order.skill.namespace}@${order.skill.version}）`,
          `Call skill ${order.skill.skillId} (${order.skill.namespace}@${order.skill.version})`
        ),
        ...(params.length > 0 ? { params } : {}),
      },
    ];
  }
  if (order.summarySkills !== undefined && order.summarySkills.length > 0) {
    return [
      {
        key: "summary",
        depth: 0,
        badge: tr("技能序列", "Skill Chain"),
        text: tr(
          `依次涉及技能：${order.summarySkills.join(" → ")}`,
          `Skills invoked: ${order.summarySkills.join(" → ")}`
        ),
      },
    ];
  }
  return [
    {
      key: "empty",
      depth: 0,
      badge: tr("未附带指令详情", "No Program Details"),
      text: tr(
        "该常备响应未返回具体执行步骤。",
        "No execution step details were returned for this standing order."
      ),
    },
  ];
}

/** Summarizes a `reflex__design` compiler subagent job record into operator-facing status and prose. */
export function summarizeReflexDesignJob(
  job: ReflexDesignJobView
): ReflexDesignJobSummary {
  const mountedCount =
    (job.mountedOrderIds?.length ?? 0) + (job.reusedOrderIds?.length ?? 0);
  switch (job.status) {
    case "running":
      return {
        statusLabel: tr("编译校验中", "Compiling"),
        statusTone: "info",
        headline: tr(
          "正在后台编译并校验常备响应 IR",
          "Compiling and validating Reflex IR in background"
        ),
        plainSummary:
          job.summary ??
          tr(
            "子 Agent 正在核对当前状态、能力与事件契约，后台生成有界 IR 指令。",
            "Compiler subagent is checking state, capabilities, and event schemas to build bounded IR."
          ),
      };
    case "completed":
      return {
        statusLabel: tr("已编译挂载", "Compiled & Mounted"),
        statusTone: "positive",
        headline:
          mountedCount > 0
            ? tr(
                `已编译并挂载 ${mountedCount} 条常备响应`,
                `Compiled and mounted ${mountedCount} standing order(s)`
              )
            : tr(
                "已完成常备响应编译",
                "Completed standing order compilation"
              ),
        plainSummary:
          job.summary ??
          tr(
            "已通过静态类型与契约校验，并写入常备响应列表。",
            "Passed static type and contract validation and mounted into standing orders."
          ),
      };
    case "cannot_fulfill": {
      const missing =
        job.missingFacts !== undefined && job.missingFacts.length > 0
          ? job.missingFacts.join("；")
          : undefined;
      return {
        statusLabel: tr("前置条件不足", "Cannot Fulfill"),
        statusTone: "warning",
        headline: tr(
          "因当前状态、能力或事件前置条件不足，未挂载反射",
          "Prerequisites not met; no reflex mounted"
        ),
        plainSummary:
          job.summary ??
          (missing !== undefined
            ? tr(`缺少前置条件：${missing}`, `Missing prerequisites: ${missing}`)
            : tr(
                "当前状态缺少所需事件或能力前置条件，编译器按自治约束拒绝强行编造替代动作。",
                "Required events or capability prerequisites are absent; compiler declined to fabricate a substitute reaction."
              )),
      };
    }
    case "failed":
      return {
        statusLabel: tr("编译未通过", "Compilation Failed"),
        statusTone: "critical",
        headline: tr(
          "IR 编译或契约静态校验未通过",
          "IR compilation or contract validation failed"
        ),
        plainSummary:
          job.errorMessage ??
          job.summary ??
          tr(
            "后台反射编译在重试上限内未能通过校验。",
            "Reflex IR compilation failed validation within retry limit."
          ),
      };
    case "cancelled":
      return {
        statusLabel: tr("已取消", "Cancelled"),
        statusTone: "neutral",
        headline: tr("反射编译任务已取消", "Reflex design job was cancelled"),
        plainSummary:
          job.summary ??
          tr(
            "该后台反射编译任务在完成前已被取消。",
            "This background reflex compilation job was cancelled before completion."
          ),
      };
  }
}
