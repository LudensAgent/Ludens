/**
 * Per-Session Skill grant authority.
 *
 * Grants are trusted operator configuration. They are never read from model
 * arguments, manifests, Skill definitions, or package provenance. Revocation
 * takes precedence over version pinning, and operation counters are per
 * Session so a child call cannot expand the parent budget.
 */

import { SEQUENCE_NAMESPACE } from "@ludensagent/capabilities/resolution";
import type {
  AdapterEffectDeclaration,
  SkillGrantAuthority,
  SkillGrantCheck,
  SkillGrantDecision,
} from "@ludensagent/execution";

export interface SessionGrantConfig {
  /** Optional; composition binds the real Session id when it is created. */
  readonly sessionId?: string;
  readonly grantRef: string;
  readonly allowedNamespaces: readonly string[];
  readonly revoked?: boolean;
  /** Maximum base operations for this grant in one Session. */
  readonly maxCalls?: number;
  readonly effectLimits?: readonly AdapterEffectDeclaration[];
}

function deny(code: string, reason: string): SkillGrantDecision {
  return { allowed: false, code, reason };
}

function granted(
  config: SessionGrantConfig
): SkillGrantDecision {
  return {
    allowed: true,
    grantRef: config.grantRef,
    allowedNamespaces: [...config.allowedNamespaces],
    ...(config.effectLimits === undefined
      ? {}
      : { effectLimits: config.effectLimits }),
  };
}

export function createSessionGrantAuthority(
  configs: readonly SessionGrantConfig[],
  boundSessionId?: string
): SkillGrantAuthority {
  const sessionId = boundSessionId ?? configs[0]?.sessionId;
  if (sessionId === undefined || sessionId.length === 0) {
    throw new Error(
      "a Session grant authority requires a bound Session id"
    );
  }
  const byRef = new Map<string, SessionGrantConfig>();
  for (const config of configs) {
    if (config.grantRef.length === 0) {
      throw new Error("a Session grant requires grantRef");
    }
    if (
      boundSessionId === undefined &&
      config.sessionId !== undefined &&
      config.sessionId !== sessionId
    ) {
      throw new Error("Session grants must share one Session id");
    }
    if (byRef.has(config.grantRef)) {
      throw new Error(`duplicate Session grantRef: ${config.grantRef}`);
    }
    byRef.set(config.grantRef, config);
  }
  const calls = new Map<string, number>();

  return {
    async check(request: SkillGrantCheck): Promise<SkillGrantDecision> {
      const config = byRef.get(request.grantRef);
      if (config === undefined) {
        return deny("grant_not_found", "the grant is not configured");
      }
      if (request.sessionId !== sessionId) {
        return deny(
          "grant_session_mismatch",
          "the grant belongs to another Session"
        );
      }
      if (config.revoked === true) {
        return deny("grant_revoked", "the grant was revoked");
      }
      // Sequence plans use the synthetic `ludens.sequence` root namespace;
      // every invoked step's actual namespace is already in requiredNamespaces.
      const needed = new Set([
        ...request.requiredNamespaces,
        ...(request.operation === undefined
          ? []
          : [request.operation.namespace]),
        ...(request.root.namespace === SEQUENCE_NAMESPACE
          ? []
          : [request.root.namespace]),
      ]);
      const missing = [...needed].filter(
        (namespace) => !config.allowedNamespaces.includes(namespace)
      );
      if (missing.length > 0) {
        return deny(
          "namespace_not_granted",
          `the grant does not cover: ${missing.join(", ")}`
        );
      }
      if (
        request.operation !== undefined &&
        config.maxCalls !== undefined
      ) {
        const key = `${sessionId}\u0000${config.grantRef}`;
        const used = (calls.get(key) ?? 0) + 1;
        if (used > config.maxCalls) {
          return deny(
            "grant_exhausted",
            "the grant call budget is exhausted"
          );
        }
        calls.set(key, used);
      }
      return granted(config);
    },
  };
}
