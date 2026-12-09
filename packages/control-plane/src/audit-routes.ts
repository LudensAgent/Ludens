/**
 * Read-only operator audit view (F5-T2 contract extension).
 *
 * The audit log redacts credentials when writing. This route only exposes the
 * stored entries with cursor pagination; it never mutates state and never
 * re-reads raw request bodies. The log is bounded (default 5 MiB) and rotated,
 * so reading it in full to support newest-first ordering is acceptable for the
 * local single-process deployment.
 */

import type { AuditEntry, AuditLog } from "@ludensagent/control-plane/audit";
import { API_PREFIX } from "@ludensagent/control-plane/api-types";
import { HttpError, type ControlRoute } from "@ludensagent/control-plane/http";
import { paginate } from "@ludensagent/control-plane/pagination";
import { pageInput } from "@ludensagent/control-plane/route-utils";

const READ_PAGE_LIMIT = 500;

export interface AuditRoutesOptions {
  readonly audit: AuditLog;
}

async function readAll(
  audit: AuditLog
): Promise<{ entries: readonly AuditEntry[]; skipped: number }> {
  const entries: AuditEntry[] = [];
  let skipped = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await audit.read({
      limit: READ_PAGE_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    });
    entries.push(...page.entries);
    skipped += page.skipped;
    if (page.nextCursor === undefined) {
      return { entries, skipped };
    }
    cursor = page.nextCursor;
  }
}

export function createAuditRoutes(
  options: AuditRoutesOptions
): readonly ControlRoute[] {
  return [
    {
      method: "GET",
      path: `${API_PREFIX}/audit`,
      handler: async (context) => {
        const order = context.url.searchParams.get("order") ?? "desc";
        if (order !== "asc" && order !== "desc") {
          throw new HttpError(
            400,
            "invalid_input",
            'order must be "asc" or "desc"'
          );
        }
        const all = await readAll(options.audit);
        const ordered =
          order === "desc" ? [...all.entries].reverse() : all.entries;
        const page = paginate(ordered, pageInput(context.url));
        return {
          status: 200,
          body: {
            items: page.items,
            skipped: all.skipped,
            ...(page.nextCursor === undefined
              ? {}
              : { nextCursor: page.nextCursor }),
          },
        };
      },
    },
  ];
}
