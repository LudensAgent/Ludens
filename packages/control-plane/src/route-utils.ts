/** Small request-shape helpers shared by F4 route modules. */

import { HttpError } from "@ludensagent/control-plane/http";
import {
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  type PageInput,
} from "@ludensagent/control-plane/pagination";

export function objectBody(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "invalid_body", "request body must be an object");
  }
  return body as Record<string, unknown>;
}

export function requiredString(
  value: unknown,
  field: string
): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HttpError(400, "invalid_input", `${field} must be a non-empty string`);
  }
  return value;
}

export function optionalRevision(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new HttpError(400, "invalid_input", "revision must be a positive integer");
  }
  return value;
}

export function optionalQueryRevision(url: URL): number | undefined {
  const raw = url.searchParams.get("revision");
  return raw === null ? undefined : optionalRevision(Number(raw));
}

export function pageInput(url: URL): PageInput {
  const cursor = url.searchParams.get("cursor") ?? undefined;
  const rawLimit = url.searchParams.get("limit");
  const limit =
    rawLimit === null
      ? DEFAULT_PAGE_LIMIT
      : Number(rawLimit);
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_PAGE_LIMIT
  ) {
    throw new HttpError(
      400,
      "invalid_limit",
      `limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`
    );
  }
  return { cursor, limit };
}
