/**
 * Shared runtime readers for L5.5 contract parsers.
 *
 * This is a shared seam, not part of the stable public entry: the package
 * wildcard makes it importable, but callers should use the domain modules.
 * It centralizes strict object/array reading so every cognition submodule
 * rejects unknown fields, sparse arrays, symbol keys and unbounded values
 * consistently.
 */

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts/errors";

export function invalid(path: string, message: string): DomainProviderError {
  return new DomainProviderError(
    "invalid_input",
    `${path} ${message}`,
    { details: { field: path } },
  );
}

export function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readRecord(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw invalid(path, "must be a non-null object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(path, "must be a plain object");
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw invalid(path, "must not contain symbol keys");
  }
  return value;
}

export function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(value).find((key) => !allowedSet.has(key));
  if (unknown !== undefined) {
    throw invalid(`${path}.${unknown}`, "is not a supported field");
  }
}

export function readNonEmptyString(
  value: unknown,
  path: string,
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalid(path, "must be a non-empty string");
  }
  return value;
}

export function readBoundedString(
  value: unknown,
  path: string,
  maxChars: number,
): string {
  const text = readNonEmptyString(value, path);
  if (text.length > maxChars) {
    throw invalid(path, `must be at most ${maxChars} characters`);
  }
  return text;
}

export function readOptionalString(
  value: Record<string, unknown>,
  key: string,
  path: string,
  maxChars: number,
): string | undefined {
  if (value[key] === undefined) {
    return undefined;
  }
  return readBoundedString(value[key], `${path}.${key}`, maxChars);
}

export function readNonNegativeInteger(
  value: unknown,
  path: string,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw invalid(path, "must be a non-negative safe integer");
  }
  return value;
}

export function readNonNegativeNumber(
  value: unknown,
  path: string,
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0
  ) {
    throw invalid(path, "must be a finite non-negative number");
  }
  return value;
}

export function readBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") {
    throw invalid(path, "must be a boolean");
  }
  return value;
}

export function readArray(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw invalid(path, "must be an array");
  }
  const keys = Object.keys(value);
  if (
    keys.length !== value.length ||
    keys.some((key) => !/^(0|[1-9]\d*)$/.test(key))
  ) {
    throw invalid(path, "must not be sparse or contain non-index properties");
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw invalid(path, "must not contain symbol keys");
  }
  return value;
}

export function readBoundedArray(
  value: unknown,
  path: string,
  maxEntries: number,
): readonly unknown[] {
  const array = readArray(value, path);
  if (array.length > maxEntries) {
    throw invalid(path, `must have at most ${maxEntries} entries`);
  }
  return array;
}

export function readStringArray(
  value: unknown,
  path: string,
  maxEntries: number,
  maxChars: number,
): readonly string[] {
  const array = readBoundedArray(value, path, maxEntries);
  const seen = new Set<string>();
  return array.map((entry, index) => {
    const text = readBoundedString(
      entry,
      `${path}[${index}]`,
      maxChars,
    );
    if (seen.has(text)) {
      throw invalid(`${path}[${index}]`, "must not repeat another entry");
    }
    seen.add(text);
    return text;
  });
}

export function readOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw invalid(path, `must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

export function readAbortSignal(
  value: unknown,
  path: string,
): AbortSignal {
  if (!(value instanceof AbortSignal)) {
    throw invalid(path, "must be an AbortSignal");
  }
  return value;
}

export function deepFreeze<T>(value: T): T {
  // AbortSignal is a live host object: freezing it makes later abort() calls
  // throw. It is also shared with the caller, so it must never be frozen.
  if (value instanceof AbortSignal) {
    return value;
  }
  if (value !== null && typeof value === "object") {
    const record = value as unknown as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      deepFreeze(record[key]);
    }
    Object.freeze(value);
  }
  return value;
}
