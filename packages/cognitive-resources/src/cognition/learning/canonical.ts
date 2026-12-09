/**
 * Canonical JSON and digest helpers for learning records.
 *
 * Digests must not depend on object key order, so proposals and frozen memory
 * payloads are normalized before hashing. Arrays stay order-sensitive.
 */

import { createHash } from "node:crypto";

import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts/types";
import type { MemoryWriteInput } from "@ludensagent/cognitive-resources/memory/contracts";

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("canonical JSON does not support non-finite numbers");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson(record[key])}`,
      )
      .join(",")}}`;
  }
  throw new Error(`canonical JSON does not support ${typeof value}`);
}

export function sha256Digest(value: unknown): string {
  return `sha256:${createHash("sha256")
    .update(canonicalJson(value))
    .digest("hex")}`;
}

/** Scope identity is exact; no hierarchy or wildcard is implied. */
export function learningScopeKey(scope: ResourceScope): string {
  switch (scope.type) {
    case "global":
      return "global";
    case "agent":
      return JSON.stringify(["agent", scope.agentId]);
    case "world":
      return JSON.stringify(["world", scope.worldId]);
    case "session":
      return JSON.stringify(["session", scope.sessionId]);
    case "project":
      return JSON.stringify(["project", scope.projectId]);
    case "adapter":
      return JSON.stringify(["adapter", scope.adapterId]);
  }
}

/**
 * Digest of the frozen memory payload. `idempotencyKey` is excluded because it
 * is derived from the proposal identity, not semantic content.
 */
export function memoryPayloadDigest(payload: MemoryWriteInput): string {
  const {
    idempotencyKey: _ignored,
    ...semantic
  } = payload;
  return sha256Digest(semantic);
}
