/**
 * Append-only operator audit log.
 *
 * Every state-changing request records the actor, wall-clock time, a redacted
 * parameter summary and the outcome. Secrets never reach the log: connection
 * parameters, credentials and token-like fields are replaced wholesale.
 */

import { appendFile, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";

import type { AuditEntryBody } from "@ludensagent/control-plane/api-types";
import { DEFAULT_AUDIT_MAX_BYTES } from "@ludensagent/control-plane/config";
import { isMissingFileError } from "@ludensagent/control-plane/fs-errors";
import { isRecord } from "@ludensagent/control-plane/guards";

export const AUDIT_STRING_LIMIT = 512;
export const AUDIT_DEPTH_LIMIT = 4;
export const AUDIT_ENTRY_LIMIT = 50;

const SENSITIVE_KEY =
  /(api[-_]?key|token|secret|password|passphrase|authorization|credential|cookie|connection|headers?)/i;

export type AuditEntry = AuditEntryBody;

export interface AuditReadInput {
  readonly cursor?: string;
  readonly limit?: number;
}

export interface AuditReadResult {
  readonly entries: readonly AuditEntry[];
  readonly nextCursor?: string;
  /** Lines that were not valid audit entries. */
  readonly skipped: number;
}

export interface AuditLog {
  append(entry: AuditEntry): Promise<void>;
  read(input?: AuditReadInput): Promise<AuditReadResult>;
  close(): Promise<void>;
}

export interface AuditLogOptions {
  readonly filePath: string;
  /** Rotates to `<filePath>.1` when appending would exceed this size. */
  readonly maxBytes?: number;
}

function isAuditEntry(value: unknown): value is AuditEntry {
  return (
    isRecord(value) &&
    typeof value.at === "string" &&
    typeof value.actor === "string" &&
    typeof value.action === "string" &&
    isRecord(value.result) &&
    typeof value.result.ok === "boolean"
  );
}

function boundedString(value: string): string {
  return value.length <= AUDIT_STRING_LIMIT
    ? value
    : `${value.slice(0, AUDIT_STRING_LIMIT)}…`;
}

const SECRET_VALUE =
  /^(?:Bearer\s+|(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})/i;

/** Removes credentials embedded in a URL and secret-named query values. */
function redactString(value: string): string {
  if (SECRET_VALUE.test(value)) {
    return "[redacted]";
  }
  if (!/^https?:\/\//i.test(value)) {
    return boundedString(value);
  }
  try {
    const url = new URL(value);
    let changed = false;
    if (url.username.length > 0 || url.password.length > 0) {
      url.username = "";
      url.password = "";
      changed = true;
    }
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_KEY.test(key)) {
        url.searchParams.set(key, "[redacted]");
        changed = true;
      }
    }
    return changed ? url.toString() : boundedString(value);
  } catch {
    return boundedString(value);
  }
}

/**
 * Produces a bounded JSON-safe copy for the audit log. The result is data
 * only; it never contains a secret value under a recognized key, a bearer or
 * API-key-shaped value, or credentials embedded in a URL. Value-pattern
 * matching is best-effort; route handlers should also avoid putting secrets
 * in unexpected fields.
 */
export function redactAuditValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    return redactString(value);
  }
  if (depth >= AUDIT_DEPTH_LIMIT) {
    return "[truncated]";
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, AUDIT_ENTRY_LIMIT)
      .map((entry) => redactAuditValue(entry, depth + 1));
  }
  if (!isRecord(value)) {
    return "[unsupported]";
  }
  const result: Record<string, unknown> = {};
  let count = 0;
  for (const [key, entry] of Object.entries(value)) {
    if (count >= AUDIT_ENTRY_LIMIT) {
      result["…"] = "[truncated]";
      break;
    }
    count += 1;
    // defineProperty keeps a literal "__proto__" key as data.
    Object.defineProperty(result, key, {
      value: SENSITIVE_KEY.test(key)
        ? "[redacted]"
        : redactAuditValue(entry, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

function lineFor(entry: AuditEntry): string {
  const body: AuditEntryBody = {
    at: entry.at,
    actor: entry.actor,
    action: entry.action,
    ...(entry.target === undefined ? {} : { target: entry.target }),
    ...(entry.params === undefined
      ? {}
      : { params: redactAuditValue(entry.params) }),
    result: entry.result,
    ...(entry.requestId === undefined ? {} : { requestId: entry.requestId }),
  };
  return `${JSON.stringify(body)}\n`;
}

function cursorOffset(cursor: string | undefined): number {
  if (cursor === undefined) {
    return 0;
  }
  const match = /^offset:(\d+)$/.exec(cursor);
  return match === null ? 0 : Number(match[1]);
}

export function createAuditLog(options: AuditLogOptions): AuditLog {
  const maxBytes = options.maxBytes ?? DEFAULT_AUDIT_MAX_BYTES;
  let size = 0;
  let opened = false;
  let tail: Promise<void> = Promise.resolve();
  let closed = false;

  const ensureOpen = async (): Promise<void> => {
    if (opened) {
      return;
    }
    await mkdir(dirname(options.filePath), { recursive: true, mode: 0o700 });
    try {
      size = (await stat(options.filePath)).size;
    } catch (error) {
      if (isMissingFileError(error)) {
        size = 0;
      } else {
        throw error;
      }
    }
    opened = true;
  };

  const rotate = async (): Promise<void> => {
    await rm(`${options.filePath}.1`, { force: true });
    await rename(options.filePath, `${options.filePath}.1`);
    size = 0;
  };

  const appendOne = async (entry: AuditEntry): Promise<void> => {
    if (closed) {
      throw new Error("the audit log is closed");
    }
    const line = lineFor(entry);
    const bytes = Buffer.byteLength(line, "utf8");
    await ensureOpen();
    if (size > 0 && size + bytes > maxBytes) {
      await rotate();
    }
    await appendFile(options.filePath, line, {
      encoding: "utf8",
      mode: 0o600,
    });
    size += bytes;
  };

  return {
    append(entry) {
      const run = tail.then(() => appendOne(entry));
      tail = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
    async read(input = {}) {
      await ensureOpen();
      let text: string;
      try {
        text = await readFile(options.filePath, "utf8");
      } catch (error) {
        if (isMissingFileError(error)) {
          return { entries: [], skipped: 0 };
        }
        throw error;
      }
      const lines = text.split("\n").filter((line) => line.length > 0);
      const offset = cursorOffset(input.cursor);
      const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
      const entries: AuditEntry[] = [];
      let skipped = 0;
      let index = 0;
      let consumed = offset;
      while (index < lines.length && entries.length < limit) {
        if (index < offset) {
          index += 1;
          continue;
        }
        const line = lines[index]!;
        consumed = index + 1;
        try {
          const parsed: unknown = JSON.parse(line);
          if (isAuditEntry(parsed)) {
            entries.push(parsed);
          } else {
            skipped += 1;
          }
        } catch {
          skipped += 1;
        }
        index += 1;
      }
      return {
        entries,
        ...(consumed < lines.length
          ? { nextCursor: `offset:${consumed}` }
          : {}),
        skipped,
      };
    },
    async close() {
      closed = true;
      await tail;
    },
  };
}
