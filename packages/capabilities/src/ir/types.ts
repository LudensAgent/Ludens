/**
 * L6.3 versioned Skill IR.
 *
 * Schema 1 is a static, bounded composition language: sequence, call, if,
 * foreach, repeat, typed value expressions, and root outputs. It is not a
 * script engine: no eval, arbitrary expressions, dynamic targets, recursion,
 * unbounded loops, or loop result collection. L4 interprets this document.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type { SkillDataSchema } from "@ludensagent/capabilities/validation/contracts";
import type { SkillValidationDiagnostic } from "@ludensagent/capabilities/validation/diagnostics";

export const SKILL_IR_FORMAT = "ludens.skill-ir" as const;
export const SKILL_IR_SCHEMA_VERSION = 1 as const;

export type SkillValuePath = readonly string[];

export type SkillValueExpression =
  | {
      readonly type: "literal";
      readonly value: string | number | boolean | null;
    }
  | {
      readonly type: "ref";
      readonly source: "input";
      readonly path: SkillValuePath;
    }
  | {
      readonly type: "ref";
      readonly source: "item";
      readonly path: SkillValuePath;
    }
  | {
      readonly type: "ref";
      readonly source: "call";
      readonly callId: string;
      readonly path: SkillValuePath;
    }
  | {
      readonly type: "object";
      readonly fields: Readonly<Record<string, SkillValueExpression>>;
    }
  | {
      readonly type: "array";
      readonly items: readonly SkillValueExpression[];
    };

export type SkillComparisonOperator =
  | "eq"
  | "neq"
  | "lt"
  | "lte"
  | "gt"
  | "gte";

export type SkillCondition =
  | {
      readonly op: "compare";
      readonly cmp: SkillComparisonOperator;
      readonly left: SkillValueExpression;
      readonly right: SkillValueExpression;
    }
  | {
      readonly op: "exists";
      readonly value: SkillValueExpression;
    }
  | {
      readonly op: "not";
      readonly value: SkillCondition;
    }
  | {
      readonly op: "and" | "or";
      readonly values: readonly SkillCondition[];
    };

export interface SkillSequenceNode {
  readonly type: "sequence";
  readonly steps: readonly SkillIrNode[];
  /**
   * How this sequence reacts when a step fails or returns unknown.
   * Defaults to `"stop"` for persisted derived-skill IR; `"continue"` runs
   * remaining independent steps optimistically and reports all failures together.
   */
  readonly onError?: "continue" | "stop";
}

export interface SkillCallNode {
  readonly type: "call";
  readonly callId: string;
  readonly target: SkillRef;
  readonly inputs: Readonly<Record<string, SkillValueExpression>>;
}

export interface SkillIfNode {
  readonly type: "if";
  readonly condition: SkillCondition;
  readonly then: SkillIrNode;
  readonly else?: SkillIrNode;
  readonly unknown?: SkillIrNode;
  /**
   * Stop the enclosing sequence when the condition is false. Defaults to
   * continuing with the next sequence step.
   */
  readonly onFalse?: "continue" | "stop";
  /** Stop the enclosing sequence when the condition is unknown. */
  readonly onUnknown?: "continue" | "stop";
}

export interface SkillForeachNode {
  readonly type: "foreach";
  readonly over: SkillValueExpression;

  /**
   * Descriptive label for L4 diagnostics. Schema-1 item references always
   * denote the innermost foreach item; nested loops shadow outer items.
   */
  readonly itemAs: string;
  readonly maxItems: number;
  readonly body: SkillIrNode;
}

export interface SkillRepeatNode {
  readonly type: "repeat";
  readonly maxIterations: number;
  readonly body: SkillIrNode;
  readonly until?: SkillCondition;
}

export type SkillIrNode =
  | SkillSequenceNode
  | SkillCallNode
  | SkillIfNode
  | SkillForeachNode
  | SkillRepeatNode;

export interface SkillIrDocument {
  readonly format: typeof SKILL_IR_FORMAT;
  readonly schemaVersion: typeof SKILL_IR_SCHEMA_VERSION;
  /**
   * Optional bounded object schema declaring caller input fields for a derived
   * Skill. When present, static validation, resolution, and discovery use this
   * schema as the derived Skill's effective input schema.
   */
  readonly inputSchema?: Extract<SkillDataSchema, { readonly type: "object" }>;
  readonly root: SkillIrNode;
  /**
   * Root output mapping. Each value is a typed expression (including
   * structured object/array mappings) and is checked against the root output
   * contract. Literals are constants, not evidence of execution.
   */
  readonly outputs: Readonly<Record<string, SkillValueExpression>>;
}

export interface SkillIrLimits {
  readonly maxNodes?: number;
  readonly maxDepth?: number;
  readonly maxBytes?: number;
  readonly maxCallSites?: number;
  readonly maxForeachItems?: number;
  readonly maxRepeatIterations?: number;
  readonly maxValueDepth?: number;
  readonly maxOutputs?: number;
}

export interface ResolvedSkillIrLimits {
  readonly maxNodes: number;
  readonly maxDepth: number;
  readonly maxBytes: number;
  readonly maxCallSites: number;
  readonly maxForeachItems: number;
  readonly maxRepeatIterations: number;
  readonly maxValueDepth: number;
  readonly maxOutputs: number;
}

export const SKILL_IR_LIMIT_KEYS = [
  "maxNodes",
  "maxDepth",
  "maxBytes",
  "maxCallSites",
  "maxForeachItems",
  "maxRepeatIterations",
  "maxValueDepth",
  "maxOutputs",
] as const satisfies readonly (keyof SkillIrLimits)[];

export const DEFAULT_SKILL_IR_LIMITS: ResolvedSkillIrLimits = Object.freeze({
  maxNodes: 256,
  maxDepth: 16,
  maxBytes: 64_000,
  maxCallSites: 128,
  maxForeachItems: 100,
  maxRepeatIterations: 100,
  maxValueDepth: 8,
  maxOutputs: 64,
});

export interface SkillIrParseSuccess {
  readonly ok: true;
  readonly document: SkillIrDocument;
  readonly nodeCount: number;
  readonly maxDepth: number;
  readonly callSites: number;
}

export interface SkillIrParseFailure {
  readonly ok: false;
  readonly diagnostics: readonly SkillValidationDiagnostic[];
}

export type SkillIrParseResult = SkillIrParseSuccess | SkillIrParseFailure;
