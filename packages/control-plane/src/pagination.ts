/** Cursor pagination shared by list routes. */

import { HttpError } from "@ludensagent/control-plane/http";

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;

export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
}

export interface PageInput {
  readonly cursor?: string;
  readonly limit?: number;
  readonly defaultLimit?: number;
}

function offsetOf(cursor: string | undefined): number {
  if (cursor === undefined) {
    return 0;
  }
  const match = /^offset:(\d+)$/.exec(cursor);
  if (match === null) {
    throw new HttpError(
      400,
      "invalid_cursor",
      "cursor must be offset:<non-negative integer>"
    );
  }
  return Number(match[1]);
}

export function paginate<T>(
  items: readonly T[],
  input: PageInput = {}
): Page<T> {
  const offset = offsetOf(input.cursor);
  const requested = input.limit ?? input.defaultLimit ?? DEFAULT_PAGE_LIMIT;
  const limit = Math.min(Math.max(requested, 1), MAX_PAGE_LIMIT);
  const page = items.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return {
    items: page,
    ...(nextOffset < items.length
      ? { nextCursor: `offset:${nextOffset}` }
      : {}),
  };
}
