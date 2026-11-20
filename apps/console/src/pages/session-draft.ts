/**
 * Pure Session draft validation and spec construction for the new-Session
 * wizard. The wizard only chooses configuration; the Agent still decides the
 * goals and strategy once the Session runs.
 */

import type {
  AgentProfileView,
  SessionSpecView,
} from "@ludens/control-plane/api-types";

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
  options: { readonly label: string; readonly minimum: number }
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
  return { value };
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
