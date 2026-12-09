/**
 * Adapter Port helpers.
 *
 * The Port itself lives in `contracts.ts`; this module provides pure binding
 * shape and identity comparisons so admission, start, and reconciliation
 * agree on what "same binding", "same environment", and "same implementation"
 * mean.
 */

import type {
  AdapterEnvironmentSnapshot,
  BaseImplementationIdentity,
  ExecutionBindingRef,
} from "@ludensagent/execution/contracts";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isBindingRef(
  value: unknown,
): value is ExecutionBindingRef {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const binding = value as { portId?: unknown; scopeId?: unknown };
  return (
    isNonEmptyString(binding.portId) &&
    isNonEmptyString(binding.scopeId)
  );
}

export function sameBinding(
  left: ExecutionBindingRef,
  right: ExecutionBindingRef,
): boolean {
  return left.portId === right.portId && left.scopeId === right.scopeId;
}

export interface BindingFailure {
  readonly code: "invalid_input" | "binding_mismatch";
  readonly reason: string;
}

/**
 * One binding decision shared by admission (throws) and start (rejects), so
 * the two layers cannot drift on codes, reasons, or check order.
 */
export function bindingFailure(
  materialBinding: ExecutionBindingRef,
  adapterBinding: unknown,
): BindingFailure | null {
  if (!isBindingRef(adapterBinding)) {
    return {
      code: "invalid_input",
      reason: "the Adapter Port binding is malformed",
    };
  }
  return sameBinding(materialBinding, adapterBinding)
    ? null
    : {
        code: "binding_mismatch",
        reason: "the Adapter Port does not match the material binding",
      };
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

