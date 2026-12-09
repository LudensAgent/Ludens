import type { SkillDataSchema } from "@ludensagent/capabilities/validation/contracts";
import type { SkillRef } from "@ludensagent/capabilities/contracts";

export const SKILL_JS_FORMAT = "ludens.skill-js" as const;
export const SKILL_JS_SCHEMA_VERSION = 1 as const;
export const DEFAULT_SKILL_JS_LIMITS = {
  maxSourceBytes: 12_288,
  maxVerifyBytes: 4_096,
  maxDependencies: 16,
  maxCallSites: 32,
  maxAstDepth: 24,
  maxSleepMsPerCall: 5_000,
  maxTotalSleepMs: 30_000,
  maxExecutionMs: 60_000,
} as const;
export type SkillJsLimits = Readonly<
  Partial<Record<keyof typeof DEFAULT_SKILL_JS_LIMITS, number>>
>;
export const SKILL_JS_LIMIT_KEYS = Object.keys(
  DEFAULT_SKILL_JS_LIMITS,
) as (keyof SkillJsLimits)[];

export interface SkillJsRuntimeLimits {
  readonly maxCalls?: number;
  readonly maxDurationMs?: number;
  readonly maxSleepMsPerCall?: number;
  readonly maxTotalSleepMs?: number;
}
export interface SkillJsDocument {
  readonly format: typeof SKILL_JS_FORMAT;
  readonly schemaVersion: typeof SKILL_JS_SCHEMA_VERSION;
  readonly inputSchema?: SkillDataSchema;
  readonly outputSchema?: SkillDataSchema;
  readonly dependencies: Readonly<Record<string, SkillRef>>;
  readonly code: string;
  readonly verify?: string;
  readonly limits?: SkillJsRuntimeLimits;
}
