/**
 * Pure Session draft validation and spec construction for the new-Session
 * wizard. The wizard only chooses configuration; the Agent still decides the
 * goals and strategy once the Session runs.
 */

import type {
  AgentProfileView,
  SessionActionThoughtConfigView,
  SessionSpecView,
} from "@ludens/control-plane/api-types";

export const MIN_ACTION_THOUGHT_MAX_CHARS = 10;
export const MAX_ACTION_THOUGHT_MAX_CHARS = 200;
export const DEFAULT_UI_ACTION_THOUGHT_MAX_CHARS = 100;
export const MAX_ACTION_THOUGHT_PROMPT_CHARS = 500;
export const DEFAULT_ACTION_THOUGHT_GUIDANCE =
  "用第一人称中文写一句完整、自然的100字以内内心独白给观众看，贴合当前动作与处境，不要出现工具名、ID或原始坐标。";

const RESERVED_NAME =
  /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu;

function pathSegmentError(value: string, label: string): string | undefined {
  if (value.trim().length === 0) {
    return `请填写「${label}」。`;
  }
  if (value.length > 128) {
    return `「${label}」最多 128 字符。`;
  }
  if (/[/\\:\u0000-\u001f]/u.test(value) || /[. ]$/u.test(value)) {
    return `「${label}」不能包含路径分隔符、控制字符，或末尾的句点 / 空格。`;
  }
  if (RESERVED_NAME.test(value)) {
    return `「${label}」不能使用系统保留名称。`;
  }
  return undefined;
}

export function sessionKeyError(value: string): string | undefined {
  return pathSegmentError(value, "Session 标识");
}

export function worldKeyError(value: string): string | undefined {
  return pathSegmentError(value, "世界标识");
}

export interface IntegerInput {
  readonly value?: number;
  readonly error?: string;
}

export function parseIntegerInput(
  raw: string,
  options: {
    readonly label: string;
    readonly minimum: number;
    readonly maximum?: number;
  }
): IntegerInput {
  if (raw.trim().length === 0) {
    return { error: `请填写「${options.label}」。` };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    return { error: `「${options.label}」必须是整数。` };
  }
  if (value < options.minimum) {
    return { error: `「${options.label}」不得小于 ${options.minimum}。` };
  }
  if (options.maximum !== undefined && value > options.maximum) {
    return { error: `「${options.label}」不得大于 ${options.maximum}。` };
  }
  return { value };
}

export interface ActionThoughtDraftInput {
  readonly enabled: boolean;
  readonly maxChars: string;
  readonly promptGuidance: string;
  readonly emitOnTextOnlyStep: boolean;
}

export interface ActionThoughtDraftResult {
  readonly value?: SessionActionThoughtConfigView;
  readonly errors: {
    readonly maxChars?: string;
    readonly promptGuidance?: string;
  };
}

export function validateActionThoughtDraft(
  draft: ActionThoughtDraftInput
): ActionThoughtDraftResult {
  if (!draft.enabled) {
    return {
      value: { enabled: false },
      errors: {},
    };
  }
  const errors: { maxChars?: string; promptGuidance?: string } = {};
  const maxCharsParsed = parseIntegerInput(draft.maxChars, {
    label: "内心想法最大字符数",
    minimum: MIN_ACTION_THOUGHT_MAX_CHARS,
    maximum: MAX_ACTION_THOUGHT_MAX_CHARS,
  });
  if (maxCharsParsed.error !== undefined) {
    errors.maxChars = maxCharsParsed.error;
  }
  const guidance = draft.promptGuidance.trim();
  if (guidance.length > MAX_ACTION_THOUGHT_PROMPT_CHARS) {
    errors.promptGuidance = `「内心想法引导词」最多 ${MAX_ACTION_THOUGHT_PROMPT_CHARS} 字符。`;
  }
  if (errors.maxChars !== undefined || errors.promptGuidance !== undefined) {
    return { errors };
  }
  return {
    value: {
      enabled: true,
      maxChars: maxCharsParsed.value!,
      ...(guidance.length === 0 ? {} : { promptGuidance: guidance }),
      emitOnTextOnlyStep: draft.emitOnTextOnlyStep,
    },
    errors: {},
  };
}

export interface SessionDraftInput {
  readonly sessionKey: string;
  readonly profile: AgentProfileView;
  readonly packageId: string;
  readonly connection: Readonly<Record<string, unknown>>;
  readonly worldKey: string;
  readonly objective: string;
  readonly notes: string;
  readonly maxRunsPerHour: number;
  readonly maxTokensPerHour?: number;
  readonly maxConsecutiveFailedRuns?: number;
  readonly idleHeartbeatSeconds: number;
  readonly reflexEnabled: boolean;
  /** Operator-only LLM input/output tracing; off by default. */
  readonly llmTrace?: boolean;
  /** Optional pre-execution Action Thought observability configuration. */
  readonly actionThought?: SessionActionThoughtConfigView;
  readonly allowedNamespaces: readonly string[];
}

export function buildSessionSpec(input: SessionDraftInput): SessionSpecView {
  const objective = input.objective.trim();
  const note = input.notes.trim();
  const namespaces = [...new Set(
    input.allowedNamespaces
      .map((namespace) => namespace.trim())
      .filter((namespace) => namespace.length > 0)
  )];
  const actionThought =
    input.actionThought?.enabled === true
      ? {
          enabled: true,
          ...(input.actionThought.maxChars === undefined
            ? {}
            : { maxChars: input.actionThought.maxChars }),
          ...(input.actionThought.promptGuidance !== undefined &&
          input.actionThought.promptGuidance.trim().length > 0
            ? { promptGuidance: input.actionThought.promptGuidance.trim() }
            : {}),
          ...(input.actionThought.emitOnTextOnlyStep === undefined
            ? {}
            : { emitOnTextOnlyStep: input.actionThought.emitOnTextOnlyStep }),
        }
      : undefined;
  return {
    sessionKey: input.sessionKey.trim(),
    profileId: input.profile.profileId,
    profileRevision: input.profile.revision,
    packageId: input.packageId,
    connection: input.connection,
    worldKey: input.worldKey.trim(),
    ...(objective.length === 0 && note.length === 0
      ? {}
      : {
          brief: {
            ...(objective.length === 0
              ? {}
              : { goal: { description: objective } }),
            ...(note.length === 0 ? {} : { note }),
          },
        }),
    limits: {
      maxRunsPerHour: input.maxRunsPerHour,
      ...(input.maxTokensPerHour === undefined
        ? {}
        : { maxTokensPerHour: input.maxTokensPerHour }),
      ...(input.maxConsecutiveFailedRuns === undefined
        ? {}
        : { maxConsecutiveFailedRuns: input.maxConsecutiveFailedRuns }),
    },
    grants: { allowedNamespaces: namespaces },
    driver: {
      idleHeartbeatSeconds: input.idleHeartbeatSeconds,
      reflexEnabled: input.reflexEnabled,
    },
    ...(input.llmTrace === true ? { debug: { llmTrace: true } } : {}),
    ...(actionThought === undefined ? {} : { actionThought }),
  };
}

export function splitNamespaces(value: string): readonly string[] {
  return [
    ...new Set(
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
    ),
  ];
}
