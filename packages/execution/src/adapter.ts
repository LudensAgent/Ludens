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

