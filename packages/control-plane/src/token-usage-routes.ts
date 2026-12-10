/**
 * Token bucket statistics settings & query routes.
 *
 * - `GET  /api/v1/settings/token-usage` — read enabled flag & bucket granularity
 * - `PUT  /api/v1/settings/token-usage` — hot-update & persist to `<dataDir>/config.json`
 * - `GET  /api/v1/token-usage`          — query aggregated totals, time buckets,
 *                                         per-Session & per-Model breakdowns
 * - `DELETE /api/v1/token-usage`        — clear all or one Session's token history
 */

import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { renameWithRetry } from "@ludensagent/core/fs";
import {
  API_PREFIX,
  type TokenUsageBucketMinutesView,
  type TokenUsageSettingsView,
} from "@ludensagent/control-plane/api-types";
import { TOKEN_USAGE_BUCKET_MINUTES } from "@ludensagent/control-plane/config";
import { isMissingFileError } from "@ludensagent/control-plane/fs-errors";
import { isRecord } from "@ludensagent/control-plane/guards";
import { HttpError, type ControlRoute } from "@ludensagent/control-plane/http";
import { objectBody } from "@ludensagent/control-plane/route-utils";
import type { TokenUsageStore } from "@ludensagent/control-plane/token-usage";

const ALLOWED_MINUTES = new Set<number>(TOKEN_USAGE_BUCKET_MINUTES);
const SESSION_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;

export interface TokenUsageRoutesOptions {
  readonly dataDir: string;
  readonly tokenUsage: TokenUsageStore;
}

function parseBucketMinutes(
  value: unknown,
  field: string
): TokenUsageBucketMinutesView {
  const numeric =
    typeof value === "string" && /^\d+$/.test(value.trim())
      ? Number.parseInt(value.trim(), 10)
      : value;
  if (typeof numeric !== "number" || !ALLOWED_MINUTES.has(numeric)) {
    throw new HttpError(
      400,
      "invalid_input",
      `${field} must be one of 1, 5, 15, 30, 60`
    );
  }
  return numeric as TokenUsageBucketMinutesView;
}

function optionalEpochMs(
  raw: string | null,
  field: string
): number | undefined {
  if (raw === null || raw.trim().length === 0) return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    throw new HttpError(
      400,
      "invalid_input",
      `query parameter ${field} must be a non-negative integer epoch ms`
    );
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new HttpError(
      400,
      "invalid_input",
      `query parameter ${field} must be a safe non-negative integer`
    );
  }
  return value;
}

function validateSessionKey(raw: string, field: string): string {
  const trimmed = raw.trim();
  if (!SESSION_KEY_RE.test(trimmed)) {
    throw new HttpError(400, "invalid_input", `${field} is invalid`);
  }
  return trimmed;
}

async function persistTokenUsageConfig(
  dataDir: string,
  settings: TokenUsageSettingsView
): Promise<void> {
  const filePath = join(dataDir, "config.json");
  let current: Record<string, unknown> = {};
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) {
      current = { ...parsed };
    }
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }
  current["tokenUsage"] = {
    enabled: settings.enabled,
    bucketMinutes: settings.bucketMinutes,
  };
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(tempPath, "w");
  try {
    await handle.writeFile(`${JSON.stringify(current, null, 2)}\n`, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
  await handle.close();
  await renameWithRetry({ rename }, tempPath, filePath);
}

export function createTokenUsageRoutes(
  options: TokenUsageRoutesOptions
): readonly ControlRoute[] {
  const { dataDir, tokenUsage } = options;

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/settings/token-usage`,
      handler: () => ({
        status: 200,
        body: tokenUsage.getSettings(),
      }),
    },
    {
      method: "PUT",
      path: `${API_PREFIX}/settings/token-usage`,
      handler: async (context) => {
        const body = objectBody(context.body);
        const rawEnabled = body["enabled"];
        const rawMinutes = body["bucketMinutes"];
        if (rawEnabled === undefined && rawMinutes === undefined) {
          throw new HttpError(
            400,
            "invalid_input",
            "provide at least one of enabled or bucketMinutes"
          );
        }
        if (rawEnabled !== undefined && typeof rawEnabled !== "boolean") {
          throw new HttpError(
            400,
            "invalid_input",
            "enabled must be a boolean"
          );
        }
        const bucketMinutes =
          rawMinutes === undefined
            ? undefined
            : parseBucketMinutes(rawMinutes, "bucketMinutes");

        const updated = await tokenUsage.updateSettings({
          ...(rawEnabled === undefined ? {} : { enabled: rawEnabled }),
          ...(bucketMinutes === undefined ? {} : { bucketMinutes }),
        });
        await persistTokenUsageConfig(dataDir, updated);
        return { status: 200, body: updated };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/token-usage`,
      handler: async (context) => {
        const params = context.url.searchParams;
        const rawScope = params.get("scope");
        const rawSessionKey = params.get("sessionKey");
        const sessionKey =
          rawSessionKey === null || rawSessionKey.trim().length === 0
            ? undefined
            : validateSessionKey(rawSessionKey, "sessionKey");
        const scope =
          rawScope === null || rawScope.trim().length === 0
            ? sessionKey === undefined
              ? "all"
              : "session"
            : rawScope === "all" || rawScope === "session"
              ? rawScope
              : (() => {
                  throw new HttpError(
                    400,
                    "invalid_input",
                    "scope must be all or session"
                  );
                })();
        if (scope === "session" && sessionKey === undefined) {
          throw new HttpError(
            400,
            "invalid_input",
            "sessionKey is required when scope is session"
          );
        }
        const fromMs = optionalEpochMs(params.get("from"), "from");
        const toMs = optionalEpochMs(params.get("to"), "to");
        if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
          throw new HttpError(
            400,
            "invalid_input",
            "from must be less than or equal to to"
          );
        }
        const rawGranularity = params.get("granularity");
        const granularityMinutes =
          rawGranularity === null || rawGranularity.trim().length === 0
            ? undefined
            : parseBucketMinutes(rawGranularity, "granularity");

        const result = await tokenUsage.query({
          scope,
          ...(sessionKey === undefined ? {} : { sessionKey }),
          ...(fromMs === undefined ? {} : { fromMs }),
          ...(toMs === undefined ? {} : { toMs }),
          ...(granularityMinutes === undefined ? {} : { granularityMinutes }),
        });
        return { status: 200, body: result };
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/token-usage`,
      handler: async (context) => {
        const rawSessionKey = context.url.searchParams.get("sessionKey");
        const sessionKey =
          rawSessionKey === null || rawSessionKey.trim().length === 0
            ? undefined
            : validateSessionKey(rawSessionKey, "sessionKey");
        const cleared = await tokenUsage.clear(sessionKey);
        return {
          status: 200,
          body: {
            cleared: true,
            deleted: cleared.deleted,
            ...(sessionKey === undefined ? {} : { sessionKey }),
          },
        };
      },
    },
  ];
}
