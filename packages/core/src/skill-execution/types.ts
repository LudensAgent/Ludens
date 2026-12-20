import type {
  ResolveResult,
  SequencePlan,
} from "@ludensagent/capabilities/resolution";
import type {
  TrustedResolveEnvironment,
} from "@ludensagent/capabilities/resolution";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type {
  AdapterEffectDeclaration,
  ExecutionMaterialStore,
  SkillAdapterPort,
  SkillExecutionRuntime,
  SkillGrantAuthority,
} from "@ludensagent/execution";
import type {
  ExecutionActor,
  ExecutionRuntime,
} from "@ludensagent/core/execution/types.ts";
import type { ToolHandleStore } from "@ludensagent/core/extensions/tool-projection.ts";
import type { SessionId } from "@ludensagent/core/session/types.ts";

/** Stable Skill bridge tool names. They are P6 capabilities and P1 refs. */
export const SKILL_EXECUTE_TOOL_NAME = "skill__execute";
export const SKILL_SEQUENCE_TOOL_NAME = "skill__sequence";
export const SKILL_STATUS_TOOL_NAME = "skill__status";
export const SKILL_CANCEL_TOOL_NAME = "skill__cancel";
export const SKILL_RESULT_TOOL_NAME = "skill__result";

export interface SkillEnvironmentRequest {
  readonly sessionId: string;
  readonly turnId: string;
  readonly runId: string;
  readonly toolCallId: string;
  readonly ref: SkillRef;
}

export interface SkillExecutionResolver {
  resolve(
    ref: SkillRef,
    inputs: unknown,
    env: TrustedResolveEnvironment,
  ): Promise<ResolveResult>;

  resolveSequence(
    plan: SequencePlan,
    env: TrustedResolveEnvironment,
  ): Promise<ResolveResult>;
}

/** Agent-supplied annotation on a skill request as it enters preparation. */
export interface SkillFocusRefObservation {
  readonly toolName:
    | typeof SKILL_EXECUTE_TOOL_NAME
    | typeof SKILL_SEQUENCE_TOOL_NAME;
  readonly skillLabel: string;
  readonly focusRef?: string;
  readonly sessionId: string;
  readonly runId?: string;
  readonly turnId?: string;
  readonly at: number;
}

export interface SkillExecutionToolOptions {
  /** Existing Core P6 runtime; it remains the handoff/Journal authority. */
  readonly execution: ExecutionRuntime;
  /** L4 result read and direct status evidence for staged continuations. */
  readonly runtime: Pick<SkillExecutionRuntime, "readResult"> &
    Partial<Pick<SkillExecutionRuntime, "getStatus">>;
  readonly materialStore: ExecutionMaterialStore;
  readonly adapter: SkillAdapterPort;
  readonly resolve: SkillExecutionResolver;
  readonly environmentFor: (
    request: SkillEnvironmentRequest,
  ) => Promise<TrustedResolveEnvironment>;
  readonly expectedEffects?: readonly AdapterEffectDeclaration[];
  readonly actor?: ExecutionActor;
  /**
   * Bounded synchronous window for short actions. A terminal snapshot inside
   * the window is returned in the `skill__execute` tool result; otherwise the
   * existing P6 handoff and notice path applies. `0` disables the wait.
   */
  readonly terminalWaitMs?: number;
  /**
   * Bounded synchronous window for `skill__cancel` to confirm that a requested
   * cancellation reached a terminal state before returning so a follow-up
   * `skill__execute` in the same turn can proceed immediately. `0` (default)
   * disables the stand-alone cancel wait. Replacement uses 1,500 ms when
   * no positive window is configured.
   */
  readonly cancelSettleWaitMs?: number;
  /**
   * Optional early-yield predicate checked while waiting inside `terminalWaitMs`
   * for both `skill__execute` and `skill__sequence`.
   */
  readonly shouldYieldWait?: (
    sessionId: SessionId,
    sinceMs: number
  ) => Promise<boolean> | boolean;
  /**
   * Session-scoped handle store shared with `capability__list` for resolving
   * `sk_N` handles and unambiguous discovered Skill identifiers.
   */
  readonly handles?: Pick<ToolHandleStore, "resolveSkillRef"> &
    Partial<Pick<ToolHandleStore, "projectSkillRef">>;
  /** Optional continuation-staging tool name surfaced when an execution remains running. */
  readonly queueNextToolName?: string;
  /**
   * Optional read-only inspection of an already-dispatched composition-managed
   * execution (a staged continuation or standing reflex) outside P6 so
   * `skill__execute` / `skill__sequence` report the live in-flight fact and
   * `replaceActive: true` / `skill__cancel` can cancel it instead of colliding
   * on single-actor adapters. If the L4 status reader is unavailable, clearing
   * this marker must mean the execution has stopped.
   */
  readonly getActiveContinuation?: () => {
    readonly executionId: string;
    readonly skillLabel: string;
    readonly kind?: "continuation" | "standing_order";
  } | null;
  /**
   * Optional read-only inspection of any currently running P6 execution in
   * this Session so `skill__execute` / `skill__sequence` reject concurrent
   * launches on single-actor adapters instead of colliding in flight.
   */
  readonly getActiveExecution?: () =>
    | Promise<{ readonly executionId: string; readonly label?: string } | null>
    | { readonly executionId: string; readonly label?: string }
    | null;
  /** Optional cancellation bridge for an in-flight staged continuation. */
  readonly cancelActiveContinuation?: (
    executionId: string,
    reason: string,
  ) => Promise<boolean>;
  /**
   * When true, declares an optional top-level `thought` property in the JSON
   * schemas of `skill__execute` and `skill__sequence` for pre-execution
   * observability (using a permissive union so `null` or non-string values
   * never reject execution). Defaults to false so disabled sessions pay zero
   * schema tokens; direct argument parsers still defensively strip `thought`.
   */
  readonly includeThoughtArgument?: boolean;
  /**
   * Optional character limit advertised in the `thought` parameter description
   * when `includeThoughtArgument` is true. Defaults to 50.
   */
  readonly thoughtMaxChars?: number;
  /** Advertise the optional top-level focus annotation. Defaults to false. */
  readonly includeFocusRefArgument?: boolean;
  /** Called before resolution, including for retries and requests with omitted refs. */
  readonly onFocusRefObserved?: (observation: SkillFocusRefObservation) => void;
  /**
   * Default error policy for `skill__sequence` when the caller omits `onError`.
   * Defaults to `"stop"` so dependent action chains halt immediately on the
   * first failure; adapters for games where batched actions are typically
   * independent may set `"continue"`. Persisted derived-skill IR always
   * defaults to `"stop"` regardless of this setting.
   */
  readonly defaultSequenceOnError?: "stop" | "continue";
  readonly clock?: () => number;
}

/** The L4 surface the P6 bridge needs; it never reads results or shuts L4 down. */
export type SkillExecutionRuntimePort = Pick<
  SkillExecutionRuntime,
  "start" | "getStatus" | "cancel" | "subscribe"
>;

export interface SkillExecutionPortOptions {
  readonly runtime: SkillExecutionRuntimePort;
  readonly materialStore: ExecutionMaterialStore;
  readonly adapter: SkillAdapterPort;
  readonly grantAuthority: SkillGrantAuthority;
  readonly effectLimits?: readonly AdapterEffectDeclaration[];
  readonly clock?: () => number;
}
