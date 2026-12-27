/**
 * L4 schema-1 derived Skill interpreter.
 *
 * It walks only the fixed L6.3 IR: sequence, call, if, foreach, repeat, typed
 * value references, and root outputs. It does not resolve versions, inspect
 * the Registry, execute scripts, collect loop results, or choose goals.
 * Base calls and budget/checkpoint persistence are delegated to hooks so the
 * runtime stays the sole owner of run state and evidence.
 */

import type {
  SkillCondition,
  SkillIrDocument,
  SkillIrNode,
  SkillValueExpression,
} from "@ludensagent/capabilities/ir/types";
import type { FixedExecutionNode } from "@ludensagent/capabilities/resolution/fixed-description";
import type { CallOutput } from "@ludensagent/execution/contracts";
import { skillRefKey } from "@ludensagent/execution/description";

export type NodeOutcome =
  | {
      readonly status: "completed";
      readonly output?: unknown;
      readonly stopReason?: string;
      /**
       * A precondition stopped the enclosing sequence or loop body; later
       * steps or iterations must not run.
       */
      readonly stop?: boolean;
    }
  | {
      readonly status: "failed" | "unknown" | "cancelled";
      readonly output?: unknown;
      readonly code: string;
      readonly message: string;
    };

export interface CallRequest {
  readonly path: string;
  readonly callId: string;
  readonly ref: FixedExecutionNode["ref"];
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly depth: number;
}

export interface InterpreterHooks {
  /** Account one actual call dispatch and observe its nesting depth. */
  accountCall(depth: number): Promise<void>;
  accountLoopIteration(): Promise<void>;
  /** Whether this loop iteration was already fully traced before resume. */
  loopIterationCompleted(path: string): boolean;
  recordLoopIteration(path: string): Promise<void>;
  checkpoint(path: string): Promise<void>;
  nodeEntered(path: string, nodeType: SkillIrNode["type"]): Promise<void>;
  checkCancelled(): void;
  /** Completed or terminal call evidence already persisted at this path. */
  memoized(path: string): CallOutput | undefined;
  callBase(
    request: CallRequest,
    node: Extract<FixedExecutionNode, { kind: "base" }>,
    signal?: AbortSignal,
    readOnly?: boolean,
  ): Promise<NodeOutcome>;
  callJsDerived?(
    request: CallRequest,
    node: Extract<FixedExecutionNode, { kind: "derived" }>,
  ): Promise<NodeOutcome>;
  recordDerivedCall(request: CallRequest, outcome: NodeOutcome): Promise<void>;
}

export interface InterpreterInput {
  /** Mixed JS execution grants count the first child at depth one. */
  readonly countChildDepth?: boolean;
  readonly nodes: ReadonlyMap<string, FixedExecutionNode>;
  readonly hooks: InterpreterHooks;
}

export interface InterpretResult {
  readonly outcome: NodeOutcome;
  readonly untriedPaths: readonly string[];
}

interface EvalScope {
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly calls: Map<string, unknown>;
  readonly item: { readonly value: unknown } | undefined;
}

type Evaluated =
  | { readonly kind: "value"; readonly value: unknown }
  | { readonly kind: "missing" };

type Tri = boolean | "unknown";

const MISSING: Evaluated = { kind: "missing" };

function childPath(base: string, segment: string): string {
  return `${base}/${segment}`;
}

function remainingChildPaths(
  path: string,
  start: number,
  total: number,
  segment: (index: number) => string,
): string[] {
  return Array.from(
    { length: total - start },
    (_, offset) => childPath(path, segment(start + offset)),
  );
}

function iterationSegment(index: number): string {
  return `body[i=${index}]`;
}

function readPath(value: unknown, path: readonly string[]): Evaluated {
  let current = value;
  for (const segment of path) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= current.length
      ) {
        return MISSING;
      }
      current = current[index];
      continue;
    }
    if (
      typeof current !== "object" ||
      current === null ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return MISSING;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return { kind: "value", value: current };
}

function evaluateExpression(
  expression: SkillValueExpression,
  scope: EvalScope,
): Evaluated {
  switch (expression.type) {
    case "literal":
      return { kind: "value", value: expression.value };
    case "ref": {
      if (expression.source === "input") {
        return readPath(scope.inputs, expression.path);
      }
      if (expression.source === "item") {
        return scope.item === undefined
          ? MISSING
          : readPath(scope.item.value, expression.path);
      }
      if (!scope.calls.has(expression.callId)) {
        return MISSING;
      }
      return readPath(scope.calls.get(expression.callId), expression.path);
    }
    case "object": {
      const output: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(expression.fields)) {
        const evaluated = evaluateExpression(field, scope);
        if (evaluated.kind !== "value") {
          return evaluated;
        }
        output[key] = evaluated.value;
      }
      return { kind: "value", value: output };
    }
    case "array": {
      const output: unknown[] = [];
      for (const item of expression.items) {
        const evaluated = evaluateExpression(item, scope);
        if (evaluated.kind !== "value") {
          return evaluated;
        }
        output.push(evaluated.value);
      }
      return { kind: "value", value: output };
    }
  }
}

function evaluateCondition(
  condition: SkillCondition,
  scope: EvalScope,
): Tri {
  switch (condition.op) {
    case "exists": {
      const evaluated = evaluateExpression(condition.value, scope);
      if (evaluated.kind === "missing") {
        return false;
      }
      return evaluated.value !== null && evaluated.value !== undefined;
    }
    case "not": {
      const value = evaluateCondition(condition.value, scope);
      return value === "unknown" ? "unknown" : !value;
    }
    case "and": {
      let unknown = false;
      for (const value of condition.values) {
        const result = evaluateCondition(value, scope);
        if (result === false) {
          return false;
        }
        if (result === "unknown") {
          unknown = true;
        }
      }
      return unknown ? "unknown" : true;
    }
    case "or": {
      let unknown = false;
      for (const value of condition.values) {
        const result = evaluateCondition(value, scope);
        if (result === true) {
          return true;
        }
        if (result === "unknown") {
          unknown = true;
        }
      }
      return unknown ? "unknown" : false;
    }
    case "compare": {
      const left = evaluateExpression(condition.left, scope);
      const right = evaluateExpression(condition.right, scope);
      if (left.kind !== "value" || right.kind !== "value") {
        return "unknown";
      }
      switch (condition.cmp) {
        case "eq":
          return Object.is(left.value, right.value);
        case "neq":
          return !Object.is(left.value, right.value);
        case "lt":
        case "lte":
        case "gt":
        case "gte": {
          if (
            typeof left.value !== "number" ||
            typeof right.value !== "number"
          ) {
            return "unknown";
          }
          if (condition.cmp === "lt") {
            return left.value < right.value;
          }
          if (condition.cmp === "lte") {
            return left.value <= right.value;
          }
          if (condition.cmp === "gt") {
            return left.value > right.value;
          }
          return left.value >= right.value;
        }
      }
    }
  }
}

interface NodeResult {
  readonly outcome: NodeOutcome;
  readonly scope: EvalScope;
  readonly untriedPaths: readonly string[];
}

function completed(
  scope: EvalScope,
  output?: unknown,
  stopReason?: string,
  stop = false,
  untriedPaths: readonly string[] = [],
): NodeResult {
  return {
    outcome: {
      status: "completed",
      ...(output === undefined ? {} : { output }),
      ...(stopReason === undefined ? {} : { stopReason }),
      ...(stop ? { stop: true } : {}),
    },
    scope,
    untriedPaths,
  };
}

function declaredBranchPaths(
  path: string,
  node: Extract<SkillIrNode, { type: "if" }>,
): readonly string[] {
  return [
    childPath(path, "then"),
    ...(node.else === undefined ? [] : [childPath(path, "else")]),
    ...(node.unknown === undefined ? [] : [childPath(path, "unknown")]),
  ];
}

function blocked(
  status: "failed" | "unknown" | "cancelled",
  code: string,
  message: string,
  untriedPaths: readonly string[] = [],
): NodeResult {
  return {
    outcome: { status, code, message },
    scope: { inputs: {}, calls: new Map(), item: undefined },
    untriedPaths,
  };
}

async function evaluateCallInputs(
  node: Extract<SkillIrNode, { type: "call" }>,
  scope: EvalScope,
): Promise<{ kind: "ok"; inputs: Record<string, unknown> } | { kind: "unknown"; reason: string }> {
  const inputs: Record<string, unknown> = {};
  for (const [key, expression] of Object.entries(node.inputs)) {
    const evaluated = evaluateExpression(expression, scope);
    if (evaluated.kind === "missing") {
      return {
        kind: "unknown",
        reason: `call input ${node.callId}.${key} is unavailable`,
      };
    }
    inputs[key] = evaluated.value;
  }
  return { kind: "ok", inputs };
}

function copyScope(scope: EvalScope, item: EvalScope["item"]): EvalScope {
  return {
    inputs: scope.inputs,
    calls: new Map(scope.calls),
    item,
  };
}

/** Interpret one root IR document. The caller owns ledger persistence. */
export async function interpretSkillIr(
  input: InterpreterInput,
  document: SkillIrDocument,
  inputs: Readonly<Record<string, unknown>>,
  rootPath: string,
  depth: number,
): Promise<InterpretResult> {
  const rootScope: EvalScope = {
    inputs,
    calls: new Map(),
    item: undefined,
  };
  const result = await interpretNode(
    input,
    document.root,
    rootScope,
    rootPath,
    depth,
  );
  if (result.outcome.status !== "completed") {
    return { outcome: result.outcome, untriedPaths: result.untriedPaths };
  }
  const outputs: Record<string, unknown> = {};
  for (const [key, expression] of Object.entries(document.outputs)) {
    const evaluated = evaluateExpression(expression, result.scope);
    if (evaluated.kind !== "value") {
      return {
        outcome: {
          status: "failed",
          code: "unresolved_value",
          message: `root output ${key} is unresolved`,
        },
        untriedPaths: result.untriedPaths,
      };
    }
    outputs[key] = evaluated.value;
  }
  return {
    outcome: {
      status: "completed",
      output: outputs,
      ...(result.outcome.stopReason === undefined
        ? {}
        : { stopReason: result.outcome.stopReason }),
    },
    untriedPaths: result.untriedPaths,
  };
}

function stepLabel(node: SkillIrNode, index: number): string {
  if (node.type === "call") return node.callId;
  if (node.type === "if" && node.then.type === "call") return node.then.callId;
  return `steps[${index}]`;
}

async function interpretNode(
  input: InterpreterInput,
  node: SkillIrNode,
  scope: EvalScope,
  path: string,
  depth: number,
): Promise<NodeResult> {
  const { hooks } = input;
  hooks.checkCancelled();
  await hooks.checkpoint(path);
  await hooks.nodeEntered(path, node.type);

  switch (node.type) {
    case "sequence": {
      let current = scope;
      let lastStopReason: string | undefined;
      const continueOnError = node.onError === "continue";
      const failures: Array<{
        readonly label: string;
        readonly status: "failed" | "unknown";
        readonly code: string;
        readonly message: string;
      }> = [];
      const collectedUntried: string[] = [];
      for (let index = 0; index < node.steps.length; index += 1) {
        const stepNode = node.steps[index]!;
        const stepPath = childPath(path, `steps[${index}]`);
        const step = await interpretNode(
          input,
          stepNode,
          current,
          stepPath,
          depth,
        );
        const stopped =
          step.outcome.status === "completed" &&
          step.outcome.stop === true;
        if (
          step.outcome.status === "cancelled" ||
          stopped ||
          (!continueOnError && step.outcome.status !== "completed")
        ) {
          collectedUntried.push(
            ...step.untriedPaths,
            ...remainingChildPaths(
              path,
              index + 1,
              node.steps.length,
              (stepIndex) => `steps[${stepIndex}]`,
            ),
          );
          if (step.outcome.status === "completed" && failures.length > 0) {
            // A later guard can stop the chain, but cannot erase earlier failures.
            lastStopReason = step.outcome.stopReason;
            break;
          }
          return {
            outcome: step.outcome,
            scope: stopped ? step.scope : current,
            untriedPaths: collectedUntried,
          };
        }
        if (step.outcome.status !== "completed") {
          failures.push({
            label: stepLabel(stepNode, index),
            status: step.outcome.status,
            code: step.outcome.code,
            message: step.outcome.message,
          });
          collectedUntried.push(...step.untriedPaths);
          continue;
        }
        lastStopReason = step.outcome.stopReason ?? lastStopReason;
        collectedUntried.push(...step.untriedPaths);
        current = step.scope;
      }
      if (failures.length > 0) {
        const first = failures[0]!;
        const allUnknown = failures.every((entry) => entry.status === "unknown");
        const message =
          failures.length === 1
            ? `${first.label}: ${first.message}`
            : failures
                .map((entry) => `${entry.label} (${entry.code}): ${entry.message}`)
                .join("; ");
        return {
          outcome: {
            status: allUnknown ? "unknown" : "failed",
            code: first.code,
            message: lastStopReason ? `stopped: ${lastStopReason}. ${message}` : message,
          },
          scope: current,
          untriedPaths: collectedUntried,
        };
      }
      return completed(current, undefined, lastStopReason, false, collectedUntried);
    }
    case "call": {
      const evaluated = await evaluateCallInputs(node, scope);
      if (evaluated.kind === "unknown") {
        return blocked("failed", "unresolved_value", evaluated.reason);
      }
      const target = input.nodes.get(skillRefKey(node.target));
      if (target === undefined) {
        return blocked(
          "failed",
          "invalid_description",
          `call target ${node.target.skillId} is not in the fixed closure`,
        );
      }
      const memo = hooks.memoized(path);
      if (memo !== undefined) {
        if (memo.status === "completed" || memo.status === "derived") {
          scope.calls.set(node.callId, memo.output);
          return {
            outcome: {
              status: "completed",
              ...(memo.output === undefined
                ? {}
                : { output: memo.output }),
            },
            scope,
            untriedPaths: [],
          };
        }
        return {
          outcome: {
            status:
              memo.status === "cancelled"
                ? "cancelled"
                : memo.status === "unknown"
                  ? "unknown"
                  : "failed",
            code: memo.error?.code ?? "operation_recovered",
            message: memo.error?.message ?? memo.summary,
          },
          scope,
          untriedPaths: [],
        };
      }
      hooks.checkCancelled();
      const callDepth =
        input.countChildDepth || (target.kind === "derived" && target.derived.kind === "js")
          ? depth + 1
          : depth;
      const request: CallRequest = {
        path,
        callId: node.callId,
        ref: node.target,
        inputs: evaluated.inputs,
        depth: callDepth,
      };
      if (target.kind === "base") {
        const outcome = await hooks.callBase(request, target);
        if (outcome.status === "completed") {
          scope.calls.set(node.callId, outcome.output);
        }
        return { outcome, scope, untriedPaths: [] };
      }
      await hooks.accountCall(callDepth);
      const nested =
        target.derived.kind === "js"
          ? {
              outcome: (await hooks.callJsDerived?.(request, target)) ?? {
                status: "failed" as const,
                code: "js_runtime_error",
                message: "JS interpreter unavailable",
              },
              untriedPaths: [],
            }
          : await interpretSkillIr(
              input,
              target.derived.ir,
              evaluated.inputs,
              childPath(path, "call"),
              depth + 1,
            );
      await hooks.recordDerivedCall(request, nested.outcome);
      if (nested.outcome.status === "completed") {
        scope.calls.set(node.callId, nested.outcome.output);
      }
      return {
        outcome: nested.outcome,
        scope,
        untriedPaths: nested.untriedPaths,
      };
    }
    case "if": {
      const condition = evaluateCondition(node.condition, scope);
      if (condition === true) {
        return interpretNode(
          input,
          node.then,
          copyScope(scope, scope.item),
          childPath(path, "then"),
          depth,
        );
      }
      if (condition === false) {
        if (node.onFalse === "stop") {
          return completed(
            scope,
            undefined,
            "precondition_false",
            true,
            declaredBranchPaths(path, node)
          );
        }
        if (node.else === undefined) {
          return completed(scope);
        }
        return interpretNode(
          input,
          node.else,
          copyScope(scope, scope.item),
          childPath(path, "else"),
          depth,
        );
      }
      if (node.onUnknown === "stop") {
        return completed(
          scope,
          undefined,
          "precondition_unknown",
          true,
          declaredBranchPaths(path, node)
        );
      }
      if (node.unknown === undefined) {
        return blocked(
          "failed",
          "unresolved_condition",
          "the condition is unknown and no unknown branch is declared",
          [childPath(path, "then"), childPath(path, "else")],
        );
      }
      return interpretNode(
        input,
        node.unknown,
        copyScope(scope, scope.item),
        childPath(path, "unknown"),
        depth,
      );
    }
    case "foreach": {
      const over = evaluateExpression(node.over, scope);
      if (over.kind !== "value" || !Array.isArray(over.value)) {
        return blocked(
          "failed",
          "unresolved_value",
          "foreach collection is not a resolved array",
        );
      }
      if (over.value.length > node.maxItems) {
        return blocked(
          "failed",
          "limit_exceeded",
          `foreach has ${over.value.length} items but maxItems is ${node.maxItems}`,
        );
      }
      let lastStopReason: string | undefined;
      for (let index = 0; index < over.value.length; index += 1) {
        const iterationPath = childPath(path, `body[i=${index}]`);
        if (!hooks.loopIterationCompleted(iterationPath)) {
          await hooks.accountLoopIteration();
        }
        const body = await interpretNode(
          input,
          node.body,
          copyScope(scope, { value: over.value[index] }),
          iterationPath,
          depth,
        );
        const stopped =
          body.outcome.status === "completed" &&
          body.outcome.stop === true;
        if (body.outcome.status !== "completed" || stopped) {
          return {
            ...body,
            scope: stopped ? body.scope : scope,
            untriedPaths: [
              ...body.untriedPaths,
              ...remainingChildPaths(
                path,
                index + 1,
                over.value.length,
                iterationSegment,
              ),
            ],
          };
        }
        lastStopReason = body.outcome.stopReason ?? lastStopReason;
        await hooks.recordLoopIteration(iterationPath);
      }
      return completed(scope, undefined, lastStopReason);
    }
    case "repeat": {
      for (let index = 0; index < node.maxIterations; index += 1) {
        const iterationPath = childPath(path, `body[i=${index}]`);
        if (!hooks.loopIterationCompleted(iterationPath)) {
          await hooks.accountLoopIteration();
        }
        const body = await interpretNode(
          input,
          node.body,
          copyScope(scope, scope.item),
          iterationPath,
          depth,
        );
        const stopped =
          body.outcome.status === "completed" &&
          body.outcome.stop === true;
        if (body.outcome.status !== "completed" || stopped) {
          return {
            ...body,
            scope: stopped ? body.scope : scope,
            untriedPaths: [
              ...body.untriedPaths,
              ...remainingChildPaths(
                path,
                index + 1,
                node.maxIterations,
                iterationSegment,
              ),
            ],
          };
        }
        await hooks.recordLoopIteration(iterationPath);
        if (node.until !== undefined) {
          const until = evaluateCondition(node.until, body.scope);
          if (until === true) {
            return completed(scope, undefined, "until_satisfied");
          }
          if (until === "unknown") {
            return blocked(
              "failed",
              "unresolved_condition",
              "repeat until condition is unknown",
              remainingChildPaths(
                path,
                index + 1,
                node.maxIterations,
                iterationSegment,
              ),
            );
          }
        }
      }
      return completed(scope, undefined, "max_iterations_reached");
    }
    default: {
      const forged = node as unknown as { readonly type?: unknown };
      return blocked(
        "failed",
        "unsupported_schema",
        `unsupported IR node ${String(forged.type)}`,
      );
    }
  }
}


/**
 * Remaining IR paths after a failed or pending call path. It walks the same
 * fixed IR used by the interpreter and reports sibling paths that were not
 * attempted. Runtime-dependent foreach item counts are not listed; nested
 * derived calls are resolved through `resolveDerived` when supplied.
 */
export function remainingUntriedPaths(
  document: SkillIrDocument,
  failedPath: string,
  resolveDerived?: (
    node: Extract<SkillIrNode, { type: "call" }>,
  ) => SkillIrDocument | null,
): string[] {
  const segments = failedPath.split("/");
  if (segments[0] !== "root") {
    return [];
  }
  return collectRemaining(
    document.root,
    segments.slice(1),
    "root",
    resolveDerived,
  );
}

function collectRemaining(
  node: SkillIrNode,
  rest: readonly string[],
  base: string,
  resolveDerived?: (
    node: Extract<SkillIrNode, { type: "call" }>,
  ) => SkillIrDocument | null,
): string[] {
  const head = rest[0];
  if (head === undefined) {
    return [];
  }
  switch (node.type) {
    case "sequence": {
      const match = /^steps\[(\d+)\]$/.exec(head);
      if (match === null) {
        return [];
      }
      const index = Number(match[1]);
      const child = node.steps[index];
      if (child === undefined) {
        return [];
      }
      return [
        ...remainingChildPaths(
          base,
          index + 1,
          node.steps.length,
          (stepIndex) => `steps[${stepIndex}]`,
        ),
        ...collectRemaining(
          child,
          rest.slice(1),
          childPath(base, head),
          resolveDerived,
        ),
      ];
    }
    case "if": {
      if (head !== "then" && head !== "else" && head !== "unknown") {
        return [];
      }
      const child = node[head];
      if (child === undefined) {
        return [];
      }
      return collectRemaining(
        child,
        rest.slice(1),
        childPath(base, head),
        resolveDerived,
      );
    }
    case "foreach":
    case "repeat": {
      const match = /^body(?:\[i=(\d+)\])?$/.exec(head);
      if (match === null) {
        return [];
      }
      const index = match[1] === undefined ? 0 : Number(match[1]);
      const remaining =
        node.type === "repeat"
          ? remainingChildPaths(
              base,
              index + 1,
              node.maxIterations,
              iterationSegment,
            )
          : [];
      return [
        ...remaining,
        ...collectRemaining(
          node.body,
          rest.slice(1),
          childPath(base, head),
          resolveDerived,
        ),
      ];
    }
    case "call": {
      if (head !== "call" || resolveDerived === undefined) {
        return [];
      }
      const nested = resolveDerived(node);
      if (nested === null) {
        return [];
      }
      return collectRemaining(
        nested.root,
        rest.slice(1),
        childPath(base, "call"),
        resolveDerived,
      );
    }
    default:
      return [];
  }
}
