/**
 * Pure Session draft validation and spec construction for the new-Session
 * wizard. The wizard only chooses configuration; the Agent still decides the
 * goals and strategy once the Session runs.
 */

import type {
  AgentProfileView,
  SessionActionThoughtConfigView,
  SessionAffectConfigView,
  SessionSpecView,
  SessionSupervisionConfigView,
} from "@ludensagent/control-plane/api-types";
import { tr } from "@ludensagent/web/i18n";

export const DEFAULT_SUPERVISION_HEALTH_CHECK_SECONDS = 5;
export const DEFAULT_SUPERVISION_INITIAL_BACKOFF_SECONDS = 5;
export const DEFAULT_SUPERVISION_MAX_BACKOFF_SECONDS = 120;
export const DEFAULT_SUPERVISION_MAX_ATTEMPTS = 10;
export const DEFAULT_SUPERVISION_STABLE_RESET_SECONDS = 60;

export const MIN_ACTION_THOUGHT_MAX_CHARS = 10;
export const MAX_ACTION_THOUGHT_MAX_CHARS = 200;
export const DEFAULT_UI_ACTION_THOUGHT_MAX_CHARS = 100;
export const MAX_ACTION_THOUGHT_PROMPT_CHARS = 500;
export function getDefaultActionThoughtGuidance(): string {
  return tr(
    "用第一人称中文写一句完整、自然的100字以内内心独白给观众看，贴合当前动作与处境，不要出现工具名、ID或原始坐标。",
    "Write a natural, first-person inner thought under 100 characters for viewers, matching the current action and situation without mentioning tool names, IDs, or raw coordinates."
  );
}

export const DEFAULT_ACTION_THOUGHT_GUIDANCE = getDefaultActionThoughtGuidance();

const RESERVED_NAME =
  /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu;

function pathSegmentError(value: string, label: string): string | undefined {
  if (value.trim().length === 0) {
    return tr(`请填写「${label}」。`, `Please enter ${label}.`);
  }
  if (value.length > 128) {
    return tr(`「${label}」最多 128 字符。`, `${label} must be at most 128 characters.`);
  }
  if (/[/\\:\u0000-\u001f]/u.test(value) || /[. ]$/u.test(value)) {
    return tr(
      `「${label}」不能包含路径分隔符、控制字符，或末尾的句点 / 空格。`,
      `${label} cannot contain path separators, control characters, or trailing dots/spaces.`
    );
  }
  if (RESERVED_NAME.test(value)) {
    return tr(
      `「${label}」不能使用系统保留名称。`,
      `${label} cannot use a system-reserved name.`
    );
  }
  return undefined;
}

export function sessionKeyError(value: string): string | undefined {
  return pathSegmentError(value, tr("Session 标识", "Session ID"));
}

export function worldKeyError(value: string): string | undefined {
  return pathSegmentError(value, tr("世界标识", "World ID"));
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
    return { error: tr(`请填写「${options.label}」。`, `Please enter ${options.label}.`) };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    return { error: tr(`「${options.label}」必须是整数。`, `${options.label} must be an integer.`) };
  }
  if (value < options.minimum) {
    return {
      error: tr(
        `「${options.label}」不得小于 ${options.minimum}。`,
        `${options.label} must be at least ${options.minimum}.`
      ),
    };
  }
  if (options.maximum !== undefined && value > options.maximum) {
    return {
      error: tr(
        `「${options.label}」不得大于 ${options.maximum}。`,
        `${options.label} must be at most ${options.maximum}.`
      ),
    };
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
    label: tr("内心想法最大字符数", "Max Action Thought Characters"),
    minimum: MIN_ACTION_THOUGHT_MAX_CHARS,
    maximum: MAX_ACTION_THOUGHT_MAX_CHARS,
  });
  if (maxCharsParsed.error !== undefined) {
    errors.maxChars = maxCharsParsed.error;
  }
  const guidance = draft.promptGuidance.trim();
  if (guidance.length > MAX_ACTION_THOUGHT_PROMPT_CHARS) {
    errors.promptGuidance = tr(
      `「内心想法引导词」最多 ${MAX_ACTION_THOUGHT_PROMPT_CHARS} 字符。`,
      `Action thought guidance must be at most ${MAX_ACTION_THOUGHT_PROMPT_CHARS} characters.`
    );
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

export interface SupervisionDraftInput {
  readonly enabled: boolean;
  readonly healthCheckIntervalSeconds: string;
  readonly initialBackoffSeconds: string;
  readonly maxBackoffSeconds: string;
  readonly maxAttempts: string;
  readonly stableResetSeconds: string;
  readonly restartOnDriverLimit: boolean;
}

export interface SupervisionDraftResult {
  readonly value?: SessionSupervisionConfigView;
  readonly errors: {
    readonly healthCheckIntervalSeconds?: string;
    readonly initialBackoffSeconds?: string;
    readonly maxBackoffSeconds?: string;
    readonly maxAttempts?: string;
    readonly stableResetSeconds?: string;
  };
}

export function validateSupervisionDraft(
  draft: SupervisionDraftInput
): SupervisionDraftResult {
  if (!draft.enabled) {
    return { value: { enabled: false }, errors: {} };
  }
  const errors: {
    healthCheckIntervalSeconds?: string;
    initialBackoffSeconds?: string;
    maxBackoffSeconds?: string;
    maxAttempts?: string;
    stableResetSeconds?: string;
  } = {};
  const health = parseIntegerInput(draft.healthCheckIntervalSeconds, {
    label: tr("健康巡检间隔", "Health Check Interval"),
    minimum: 2,
    maximum: 300,
  });
  if (health.error !== undefined) {
    errors.healthCheckIntervalSeconds = health.error;
  }
  const initialBackoff = parseIntegerInput(draft.initialBackoffSeconds, {
    label: tr("初始退避时长", "Initial Backoff"),
    minimum: 1,
    maximum: 300,
  });
  if (initialBackoff.error !== undefined) {
    errors.initialBackoffSeconds = initialBackoff.error;
  }
  const maxBackoff = parseIntegerInput(draft.maxBackoffSeconds, {
    label: tr("最大退避时长", "Max Backoff"),
    minimum: 5,
    maximum: 3_600,
  });
  if (maxBackoff.error !== undefined) {
    errors.maxBackoffSeconds = maxBackoff.error;
  }
  if (
    initialBackoff.value !== undefined &&
    maxBackoff.value !== undefined &&
    initialBackoff.value > maxBackoff.value
  ) {
    errors.initialBackoffSeconds = tr(
      "「初始退避时长」不得大于「最大退避时长」。",
      "Initial Backoff cannot exceed Max Backoff."
    );
  }
  const maxAttempts = parseIntegerInput(draft.maxAttempts, {
    label: tr("最大连续重试次数", "Max Consecutive Retries"),
    minimum: 0,
    maximum: 100,
  });
  if (maxAttempts.error !== undefined) {
    errors.maxAttempts = maxAttempts.error;
  }
  const stableReset = parseIntegerInput(draft.stableResetSeconds, {
    label: tr("稳定运行重置时长", "Stable Reset Duration"),
    minimum: 10,
    maximum: 3_600,
  });
  if (stableReset.error !== undefined) {
    errors.stableResetSeconds = stableReset.error;
  }
  if (Object.keys(errors).length > 0) {
    return { errors };
  }
  return {
    value: {
      enabled: true,
      healthCheckIntervalSeconds: health.value!,
      initialBackoffSeconds: initialBackoff.value!,
      maxBackoffSeconds: maxBackoff.value!,
      maxAttempts: maxAttempts.value!,
      stableResetSeconds: stableReset.value!,
      restartOnDriverLimit: draft.restartOnDriverLimit,
    },
    errors: {},
  };
}

export interface SessionDraftInput {
  readonly sessionKey: string;
  readonly profile: AgentProfileView;
  readonly packageId: string;
  /** Optional explicit adapter version slot to pin at creation time. */
  readonly adapterVersion?: string;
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
  /** Operator-only Skill invocation and failure-rate metrics; off by default. */
  readonly skillMetrics?: boolean;
  /** Optional pre-execution Action Thought observability configuration. */
  readonly actionThought?: SessionActionThoughtConfigView;
  /** Optional opt-in Affect cognition configuration. */
  readonly affect?: SessionAffectConfigView;
  /** Optional Session availability supervision (auto-reconnect/restart). */
  readonly supervision?: SessionSupervisionConfigView;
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
    ...(input.adapterVersion !== undefined && input.adapterVersion.trim().length > 0
      ? { adapterVersion: input.adapterVersion.trim() }
      : {}),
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
    ...(input.llmTrace === true || input.skillMetrics === true
      ? {
          debug: {
            ...(input.llmTrace === true ? { llmTrace: true } : {}),
            ...(input.skillMetrics === true ? { skillMetrics: true } : {}),
          },
        }
      : {}),
    ...(actionThought === undefined ? {} : { actionThought }),
    ...(input.affect?.enabled === true ? { affect: input.affect } : {}),
    ...(input.supervision?.enabled === true
      ? { supervision: input.supervision }
      : {}),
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
