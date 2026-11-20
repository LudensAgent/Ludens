/**
 * Safe on-disk path segments shared by deployment stores and Session data
 * stores (F1 §2.3.1, F3 §2.4).
 *
 * The rules are identical everywhere a trusted identifier becomes a directory
 * or file name: non-empty, at most 128 characters, no separators, no control
 * characters, no `.`/`..`, no trailing dot or space, no Windows reserved name,
 * and no case-insensitive collision with an existing sibling.
 */

import { existsSync, readdirSync } from "node:fs";

const WINDOWS_RESERVED =
  /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function invalidPath(field: string, reason: string): never {
  throw new Error(`${field} ${reason}`);
}

export function assertSafePathSegment(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    return invalidPath(field, "must be a non-empty string");
  }
  if (value.length > 128) {
    return invalidPath(field, "must be at most 128 characters");
  }
  if (
    value === "." ||
    value === ".." ||
    /[/\\:\u0000-\u001f]/.test(value) ||
    /[. ]$/.test(value) ||
    WINDOWS_RESERVED.test(value)
  ) {
    return invalidPath(
      field,
      "contains a reserved, separator or Windows-normalized character"
    );
  }
  return value;
}

/**
 * Rejects an on-disk sibling that differs only by case. In-memory maps catch
 * collisions created in this process; this check catches entries created by an
 * earlier process.
 */
export function assertNoCaseCollision(
  directory: string,
  value: string,
  field: string,
  suffix = ""
): void {
  if (!existsSync(directory)) {
    return;
  }
  const folded = value.toLowerCase();
  const clash = readdirSync(directory).find((entry) => {
    if (!entry.endsWith(suffix)) {
      return false;
    }
    const name = suffix.length === 0 ? entry : entry.slice(0, -suffix.length);
    return name !== value && name.toLowerCase() === folded;
  });
  if (clash !== undefined) {
    invalidPath(field, `collides case-insensitively with "${clash}"`);
  }
}
