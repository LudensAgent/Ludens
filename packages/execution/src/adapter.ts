/**
 * Adapter Port helpers.
 *
 * The Port itself lives in `contracts.ts`; this module only provides pure
 * identity comparisons so admission and reconciliation agree on what
 * "same binding", "same environment", and "same implementation" mean.
 */

import type {
  AdapterEnvironmentSnapshot,
  BaseImplementationIdentity,
  ExecutionBindingRef,
  SkillAdapterPort,
} from "@ludens/execution/contracts";

export function sameBinding(
  left: ExecutionBindingRef,
  right: ExecutionBindingRef,
): boolean {
  return left.portId === right.portId && left.scopeId === right.scopeId;
}

export function sameImplementationIdentity(
  left: BaseImplementationIdentity,
  right: BaseImplementationIdentity,
): boolean {
  return (
    left.registrationId === right.registrationId &&
    left.providerRegistrationRevision ===
      right.providerRegistrationRevision &&
    left.bindingKey === right.bindingKey &&
    left.implementationId === right.implementationId &&
    left.implementationVersion === right.implementationVersion
  );
}

export function sameEnvironment(
  left: AdapterEnvironmentSnapshot,
  right: AdapterEnvironmentSnapshot,
): boolean {
  return (
    left.adapterId === right.adapterId &&
    left.gameId === right.gameId &&
    left.environmentRevision === right.environmentRevision &&
    left.gameVersion.scheme === right.gameVersion.scheme &&
    left.gameVersion.value === right.gameVersion.value
  );
}

/** Structural Port check used by composition before handing an Adapter to L4. */
export function isSkillAdapterPort(value: unknown): value is SkillAdapterPort {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  const binding = candidate.binding;
  return (
    typeof candidate.getEnvironment === "function" &&
    typeof candidate.getBaseImplementation === "function" &&
    typeof binding === "object" &&
    binding !== null &&
    typeof (binding as Record<string, unknown>).portId === "string" &&
    typeof (binding as Record<string, unknown>).scopeId === "string"
  );
}
