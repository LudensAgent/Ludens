/**
 * Rules shared by the Memory composition provider and its SQLite backend.
 * They must agree on the resource type, default page size, scope equality and
 * the shape of public input errors; error codes for stored-data corruption
 * stay backend-specific.
 */

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts/types";

export const RESOURCE_TYPE = "memory" as const;
export const DEFAULT_LIMIT = 20;

export function invalidInput(
  field: string,
  message: string,
): DomainProviderError {
  return new DomainProviderError("invalid_input", `${field}: ${message}`, {
    details: { field },
  });
}

export function isOneOf<T extends string>(
  value: unknown,
  values: readonly T[],
): value is T {
  return (
    typeof value === "string" &&
    (values as readonly string[]).includes(value)
  );
}

export function scopeKey(scope: ResourceScope): string {
  return JSON.stringify(scope);
}

export function sameScope(a: ResourceScope, b: ResourceScope): boolean {
  return scopeKey(a) === scopeKey(b);
}
