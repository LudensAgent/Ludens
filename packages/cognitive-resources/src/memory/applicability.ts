/**
 * Shared applicability shape rules for the Memory domain.
 *
 * The public write boundary and the stored-record decoder must agree on which
 * keys are allowed and that every present value is a non-empty string. They
 * intentionally map failures to different provider errors (`invalid_input` vs
 * `storage_error`), so this module returns a shape result instead of throwing.
 */

import type { MemoryApplicability } from "@ludensagent/cognitive-resources/memory/contracts";

/** Known applicability keys. Unknown keys are rejected, never dropped. */
export const MEMORY_APPLICABILITY_KEYS = [
  "gameVersion",
  "environmentRevision",
  "worldId",
] as const;

export type MemoryApplicabilityShape =
  | { readonly ok: true; readonly value: MemoryApplicability }
  | {
      readonly ok: false;
      readonly key: string;
      readonly reason: "unsupported_key" | "invalid_value";
    };

export function parseApplicabilityShape(
  object: Record<string, unknown>,
): MemoryApplicabilityShape {
  for (const key of Object.keys(object)) {
    if (!(MEMORY_APPLICABILITY_KEYS as readonly string[]).includes(key)) {
      return { ok: false, key, reason: "unsupported_key" };
    }
  }
  for (const key of MEMORY_APPLICABILITY_KEYS) {
    const item = object[key];
    if (
      item !== undefined &&
      (typeof item !== "string" || item.length === 0)
    ) {
      return { ok: false, key, reason: "invalid_value" };
    }
  }
  const value: { -readonly [K in keyof MemoryApplicability]: string } = {};
  for (const key of MEMORY_APPLICABILITY_KEYS) {
    const item = object[key];
    if (typeof item === "string") {
      value[key] = item;
    }
  }
  return { ok: true, value };
}
