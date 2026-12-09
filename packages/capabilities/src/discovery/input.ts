/**
 * Input validation for the discovery search/list boundary.
 *
 * These checks run once at the facade boundary so the projection and matching
 * modules can work with typed values. They reject unknown shapes rather than
 * silently widening a query.
 */

import type { SkillKind } from "@ludensagent/capabilities/contracts";
import { invalidDiscoveryInput } from "@ludensagent/capabilities/discovery/errors";

const MAX_NAMESPACE_CHARS = 200;

export function validateQueryString(
  value: unknown,
  path: string,
  maxLength = 2_000,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw invalidDiscoveryInput(path, "must be a string");
  }
  if (value.length > maxLength) {
    throw invalidDiscoveryInput(
      path,
      `must be at most ${maxLength} characters`,
    );
  }
  return value;
}

export function validateBoolean(
  value: unknown,
  path: string,
): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw invalidDiscoveryInput(path, "must be a boolean");
  }
  return value;
}

export function validateSkillKindFilter(
  value: unknown,
  path: string,
): SkillKind | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value !== "base" && value !== "derived") {
    throw invalidDiscoveryInput(path, 'must be "base" or "derived"');
  }
  return value;
}

export function validateNamespaces(
  value: unknown,
  path: string,
  maxEntries = 32,
): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length > maxEntries) {
    throw invalidDiscoveryInput(
      path,
      `must be an array of at most ${maxEntries} namespaces`,
    );
  }
  const unique: string[] = [];
  for (const [index, entry] of value.entries()) {
    if (
      typeof entry !== "string" ||
      entry.length === 0 ||
      entry.length > MAX_NAMESPACE_CHARS
    ) {
      throw invalidDiscoveryInput(
        `${path}[${index}]`,
        `must be a non-empty string of at most ${MAX_NAMESPACE_CHARS} characters`,
      );
    }
    if (!unique.includes(entry)) {
      unique.push(entry);
    }
  }
  return unique;
}

export function validateLimit(
  value: unknown,
  path: string,
  maxPageSize: number,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw invalidDiscoveryInput(path, "must be a positive integer");
  }
  return Math.min(value as number, maxPageSize);
}

export function validateCursor(
  value: unknown,
  path: string,
  maxChars: number,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.length === 0) {
    throw invalidDiscoveryInput(path, "must be a non-empty string");
  }
  if (value.length > maxChars) {
    throw invalidDiscoveryInput(path, "is too long");
  }
  return value;
}
