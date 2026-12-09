import { isNonEmptyString, isRecord } from "@ludensagent/core/protocol/guards.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";
import type {
  ToolAccessDecision,
  ToolAccessPolicy,
  ToolAccessRequest,
} from "@ludensagent/core/tools/dispatcher.ts";
import { TOOL_PACKAGE_TOOL_NAMES } from "@ludensagent/core/tool-packages/types.ts";

const MANAGEMENT_TOOL_NAMES: ReadonlySet<string> = new Set(
  Object.values(TOOL_PACKAGE_TOOL_NAMES)
);

export interface ToolPackageAccessPolicyOptions {
  /** Session this composition is bound to. */
  readonly sessionId: SessionId;

  /**
   * Caller authorization. When present it fully decides every tool, including
   * package management. The built-in rule is only a default when absent.
   */
  readonly fallback?: ToolAccessPolicy;
}

/**
 * Default authorization for the session-scoped load/unload side effects.
 *
 * Side-effect-free tools with no declared permissions are allowed, matching
 * the Dispatcher's no-policy contract. The session-scoped load/unload tools
 * are allowed only for the bound Session. Package-contributed side-effect or
 * permission-bearing tools still need the caller's policy and fail closed
 * without one.
 */
export function createToolPackageAccessPolicy(
  options: ToolPackageAccessPolicyOptions
): ToolAccessPolicy {
  if (
    !isRecord(options) ||
    !isNonEmptyString(options.sessionId)
  ) {
    throw new TypeError(
      "tool package access policy requires a bound sessionId"
    );
  }
  const sessionId = options.sessionId;
  const fallback = options.fallback;
  if (
    fallback !== undefined &&
    (!isRecord(fallback) || typeof fallback.check !== "function")
  ) {
    throw new TypeError("fallback access policy must provide check()");
  }

  return {
    async check(request: ToolAccessRequest): Promise<ToolAccessDecision> {
      if (fallback !== undefined) {
        return fallback.check(request);
      }
      // Tools without side effects or declared permissions do not need an
      // authorization decision; the Dispatcher would allow them by contract.
      if (
        request.tool.sideEffect === "none" &&
        request.tool.permissions.length === 0
      ) {
        return { allowed: true };
      }
      const allowed =
        MANAGEMENT_TOOL_NAMES.has(request.tool.name) &&
        request.context.sessionId === sessionId;
      return allowed
        ? { allowed: true }
        : {
            allowed: false,
            code: "permission_denied",
            reason:
              "tool package management is limited to the bound Session",
          };
    },
  };
}
