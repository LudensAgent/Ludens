/**
 * L4 admission: compatibility, availability, and authorization are separate
 * facts.
 *
 * Admission never repairs the fixed description, resolves a newer version, or
 * treats a stored authorization reference as a grant. Base implementations
 * must be present with exact identity, the environment must still match the
 * invocation snapshot, and a trusted grant authority must allow the call.
 */

import { matchGameVersion } from "@ludensagent/capabilities/contracts";
import type {
  FixedExecutionNode,
} from "@ludensagent/capabilities/resolution/fixed-description";
import type {
  AdapterEffectDeclaration,
  AdapterEnvironmentSnapshot,
  BaseImplementationIdentity,
  BaseSkillImplementation,
  ExecutionMaterial,
  SkillAdapterPort,
  SkillGrantAuthority,
} from "@ludensagent/execution/contracts";
import {
  bindingFailure,
  sameEnvironment,
  sameImplementationIdentity,
} from "@ludensagent/execution/adapter";
import {
  skillRefKey,
  verifyFixedDescription,
} from "@ludensagent/execution/description";
import { executionFailure } from "@ludensagent/execution/errors";

/**
 * Facts proven by a successful admission. `nodes` is total over the fixed
 * closure and `implementations` is total over its base nodes, so execution
 * may rely on both lookups without repeating fail-closed guards.
 */
export interface AdmissionResult {
  readonly nodes: ReadonlyMap<string, FixedExecutionNode>;
  readonly implementations: ReadonlyMap<string, BaseSkillImplementation>;
  readonly environment: AdapterEnvironmentSnapshot;
  readonly effectLimits: readonly AdapterEffectDeclaration[];
  /** The trusted authority that granted this admission. */
  readonly grantAuthority: SkillGrantAuthority;
}

function containsAll(
  available: readonly string[],
  required: readonly string[],
): boolean {
  return required.every((namespace) => available.includes(namespace));
}

/** Intersect two effect caps per key. Neither side may widen the other. */
export function mergeEffectLimits(
  primary: readonly AdapterEffectDeclaration[] | undefined,
  fallback: readonly AdapterEffectDeclaration[] | undefined,
): readonly AdapterEffectDeclaration[] {
  if (primary === undefined) {
    return fallback ?? [];
  }
  if (fallback === undefined) {
    return primary;
  }
  const limits = new Map<string, number>();
  for (const entry of [...primary, ...fallback]) {
    const current = limits.get(entry.effectKey);
    limits.set(
      entry.effectKey,
      current === undefined ? entry.amount : Math.min(current, entry.amount),
    );
  }
  return [...limits].map(([effectKey, amount]) => ({ effectKey, amount }));
}

export async function admitExecution(input: {
  readonly executionId: string;
  readonly material: ExecutionMaterial;
  readonly adapter: SkillAdapterPort;
  readonly grantAuthority?: SkillGrantAuthority;
  readonly effectLimits?: readonly AdapterEffectDeclaration[];
  readonly signal?: AbortSignal;
}): Promise<AdmissionResult> {
  if (input.executionId.length === 0) {
    throw executionFailure("invalid_input", "executionId is required");
  }
  if (
    input.material.executionId !== null &&
    input.material.executionId !== input.executionId
  ) {
    throw executionFailure(
      "material_conflict",
      "execution material is already linked to another execution id",
    );
  }
  const bindingError = bindingFailure(
    input.material.binding,
    input.adapter.binding,
  );
  if (bindingError !== null) {
    throw executionFailure(bindingError.code, bindingError.reason);
  }
  if (
    input.material.descriptionFingerprint !==
    input.material.description.fingerprint
  ) {
    throw executionFailure(
      "invalid_description",
      "the stored description fingerprint does not match the description",
    );
  }

  const { nodes } = verifyFixedDescription(input.material.description);
  const description = input.material.description;

  // The invocation snapshot must be the same environment the description
  // pinned. Comparing only against the live Adapter would let a divergent
  // material pass admission after the Adapter changed underneath it.
  if (
    description.environment.actualGameVersion.scheme !==
      input.material.environment.gameVersion.scheme ||
    description.environment.actualGameVersion.value !==
      input.material.environment.gameVersion.value ||
    description.environment.environmentRevision !==
      input.material.environment.environmentRevision
  ) {
    throw executionFailure(
      "stale_environment",
      "the material environment diverges from the fixed description",
    );
  }
  for (const node of nodes.values()) {
    const match = matchGameVersion(
      node.gameVersionRequirement,
      description.environment.actualGameVersion,
    );
    if (match.status !== "compatible") {
      throw executionFailure(
        "invalid_description",
        `node ${node.ref.skillId} is no longer version-compatible with the pinned environment`,
      );
    }
  }

  let environment: AdapterEnvironmentSnapshot;
  try {
    environment = await input.adapter.getEnvironment(input.signal);
  } catch (error) {
    throw executionFailure(
      "adapter_unavailable",
      "the Adapter environment snapshot is unavailable",
      { cause: error },
    );
  }
  if (!sameEnvironment(environment, input.material.environment)) {
    throw executionFailure(
      "stale_environment",
      "the Adapter environment no longer matches the invocation snapshot",
      {
        details: {
          expected: input.material.environment,
          actual: environment,
        },
      },
    );
  }

  const required = description.authorization.requiredNamespaces;
  if (
    !containsAll(description.environment.allowedNamespaces, required) ||
    !containsAll(description.authorization.allowedNamespaces, required)
  ) {
    throw executionFailure(
      "permission_denied",
      "the fixed authorization scope does not cover the required namespaces",
    );
  }

  const implementations = new Map<string, BaseSkillImplementation>();
  for (const node of nodes.values()) {
    if (node.kind !== "base") {
      continue;
    }
    const identity: BaseImplementationIdentity = {
      registrationId: node.base.registrationId,
      providerRegistrationRevision:
        node.base.providerRegistrationRevision,
      bindingKey: node.base.implementation.bindingKey,
      implementationId: node.base.implementation.implementationId,
      implementationVersion:
        node.base.implementation.implementationVersion,
    };
    let implementation: BaseSkillImplementation | null;
    try {
      implementation = await input.adapter.getBaseImplementation(identity);
    } catch (error) {
      throw executionFailure(
        "adapter_unavailable",
        `base implementation ${identity.implementationId} could not be resolved`,
        { cause: error },
      );
    }
    if (implementation === null) {
      throw executionFailure(
        "binding_unavailable",
        `base implementation ${identity.implementationId}@${identity.implementationVersion} is unavailable`,
      );
    }
    if (!sameImplementationIdentity(implementation.identity, identity)) {
      throw executionFailure(
        "binding_mismatch",
        "the Adapter returned a different base implementation identity",
      );
    }
    implementations.set(skillRefKey(node.ref), implementation);
  }

  if (input.grantAuthority === undefined) {
    throw executionFailure(
      "permission_denied",
      "no trusted grant authority is available; refusing to execute",
    );
  }
  const grant = await input.grantAuthority.check(
    {
      sessionId: input.material.sessionId,
      grantRef: description.authorization.grantRef,
      root: description.root,
      requiredNamespaces: required,
    },
    input.signal,
  );
  if (!grant.allowed) {
    throw executionFailure(
      "permission_denied",
      grant.reason,
      { details: { grantCode: grant.code } },
    );
  }
  if (!containsAll(grant.allowedNamespaces, required)) {
    throw executionFailure(
      "permission_denied",
      "the current grant no longer covers the required namespaces",
    );
  }

  return {
    nodes,
    implementations,
    environment,
    effectLimits: mergeEffectLimits(
      grant.effectLimits,
      input.effectLimits,
    ),
    grantAuthority: input.grantAuthority,
  };
}
