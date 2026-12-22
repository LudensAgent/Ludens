/**
 * Session routes and read-only operator views (F4-T3).
 *
 * Lifecycle calls delegate to F3's SessionService and SessionDriver. The
 * read-only views read committed facts (Session storage, P6 journal, World,
 * Registry, Workspace, reflex store). No route executes a Skill, writes the
 * Workspace, changes a goal, or grants anything.
 */

import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";

import type { RegistryContext } from "@ludensagent/capabilities/registry";
import {
  EVALUATION_MODES,
  resolveAdapterBlueprintSupport,
  resolveAdapterEvaluationSupport,
  type EvaluationMode,
} from "@ludensagent/composition/adapter-module";
import type { AdapterCatalog } from "@ludensagent/composition/packages";
import type { ProfileStore, SessionSpec } from "@ludensagent/composition/profiles";
import type { SessionUpdate } from "@ludensagent/composition/session-service";
import type { SessionDriver } from "@ludensagent/composition/driver";
import { createReflexStore } from "@ludensagent/composition/reflex";
import { createFileReflexDesignJobStore } from "@ludensagent/composition/reflex-design";
import type { SessionBackupManager } from "@ludensagent/composition/session-backup";
import type { SessionService } from "@ludensagent/composition/session-service";
import { createLlmTraceRecorder } from "@ludensagent/composition/llm-trace";
import { createSkillMetricsRecorder } from "@ludensagent/composition/skill-metrics";
import type { SessionStateRecord } from "@ludensagent/composition/session-state";
import type { SessionSupervisor } from "@ludensagent/composition/session-supervisor";
import type { DeploymentStores } from "@ludensagent/composition/stores";
import {
  MAX_EXTERNAL_SIGNAL_INGEST_BATCH,
  type ExternalSignalInput,
} from "@ludensagent/composition/external-signals";
import { API_PREFIX, type AffectVectorView } from "@ludensagent/control-plane/api-types";
import {
  BlueprintReaderError,
  readSessionBlueprintDetail,
  readSessionBlueprintsList,
} from "@ludensagent/control-plane/blueprint-reader";
import { isMissingFileError } from "@ludensagent/control-plane/fs-errors";
import { HttpError, type ControlRoute, type HttpResult } from "@ludensagent/control-plane/http";
import { sanitizeOperatorError } from "@ludensagent/control-plane/operator-errors";
import { paginate } from "@ludensagent/control-plane/pagination";
import {
  objectBody,
  optionalRevision,
  pageInput,
  requiredString,
} from "@ludensagent/control-plane/route-utils";
import {
  readSessionVoxelRegion,
  readSessionVoxelSummary,
  resolveSessionVoxelDbPath,
  VoxelMapReaderError,
} from "@ludensagent/control-plane/voxel-map-reader";
import { workspaceAnchorMarkers } from "@ludensagent/control-plane/voxel-workspace-anchors";
import {
  createSessionStehStore,
  type SessionStehStore,
} from "@ludensagent/control-plane/steh-telemetry";
import {
  MAX_EVALUATION_UPLOAD_BYTES,
  type SessionEvaluationManager,
} from "@ludensagent/control-plane/session-evaluation";

export interface SessionRoutesOptions {
  readonly service: Omit<SessionService, "workspaces"> & { readonly workspaces?: SessionService["workspaces"] };
  readonly driver: SessionDriver;
  readonly supervisor?: SessionSupervisor;
  readonly backups?: SessionBackupManager;
  readonly steh?: SessionStehStore;
  readonly evaluation?: SessionEvaluationManager;
  /** Shared per-Session lifecycle lock so routes and supervision never race. */
  readonly serialize?: <T>(
    sessionKey: string,
    action: () => Promise<T>
  ) => Promise<T>;
  /**
   * Deployment stores plus an optional Profile lookup. The lookup lets the
   * read-only Session view resolve model-aware STEH pricing weights without
   * widening the deployment contract.
   */
  readonly stores: DeploymentStores & {
    readonly profiles?: Pick<ProfileStore, "get">;
  };
  readonly catalog: AdapterCatalog;
  readonly dataDir: string;
  readonly clock?: () => number;
  /** Maximum time to wait for an active Run to stop when `POST /messages` sets `interrupt: true`. */
  readonly messageInterruptTimeoutMs?: number;
  /**
   * Called once a Session's runtime exists and before its Driver starts the
   * opening Run. The observer subscription must be in place first, otherwise
   * the first Run's model/context/execution facts are lost.
   */
  readonly onSessionLive?: (sessionKey: string) => void | Promise<void>;
  /** Called after a Session runtime is stopped or a failed start rolls back. */
  readonly onSessionStopped?: (sessionKey: string) => void | Promise<void>;
  /** Called after every lifecycle transition with the committed state. */
  readonly onSessionState?: (
    state: SessionStateRecord,
    change: string
  ) => void | Promise<void>;
}

export { sanitizeOperatorError } from "@ludensagent/control-plane/operator-errors";

/**
 * Mutable Session fields plus the identity fields the operator may resend
 * unchanged. Unknown fields are rejected instead of silently ignored.
 */
const SESSION_UPDATE_FIELDS = new Set([
  "connection",
  "brief",
  "limits",
  "grants",
  "driver",
  "debug",
  "affect",
  "actionThought",
  "externalSignals",
  "supervision",
  "retrospective",
  "profileId",
  "packageId",
  "adapterVersion",
  "worldKey",
]);

function publicState(record: SessionStateRecord): SessionStateRecord {
  const { lastError, ...rest } = record;
  const safe = sanitizeOperatorError(lastError);
  return safe === undefined ? rest : { ...rest, lastError: safe };
}

function publicDriverError(value: unknown): string | null {
  return sanitizeOperatorError(value) ?? null;
}

const DEFAULT_MESSAGE_INTERRUPT_TIMEOUT_MS = 10_000;
const MAX_MESSAGE_INTERRUPT_ATTEMPTS = 5;

function errorCodeOf(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
}

async function awaitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<
  | { readonly status: "resolved"; readonly value: T }
  | { readonly status: "rejected"; readonly error: unknown }
  | { readonly status: "timed_out" }
> {
  const settled = promise.then(
    (value) => ({ status: "resolved" as const, value }),
    (error: unknown) => ({ status: "rejected" as const, error })
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ readonly status: "timed_out" }>((resolve) => {
    timer = setTimeout(
      () => resolve({ status: "timed_out" }),
      Math.max(1, timeoutMs)
    );
  });
  try {
    return await Promise.race([settled, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function reasonText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

function requiredIntegerParam(
  params: URLSearchParams,
  name: string
): number {
  const raw = params.get(name);
  if (raw === null || !/^-?\d+$/.test(raw.trim())) {
    throw new HttpError(
      400,
      "invalid_input",
      `query parameter ${name} must be an integer`
    );
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value)) {
    throw new HttpError(
      400,
      "invalid_input",
      `query parameter ${name} must be a safe integer`
    );
  }
  return value;
}

function requiredStringParam(
  params: URLSearchParams,
  name: string
): string {
  const raw = params.get(name);
  if (raw === null || raw.trim().length === 0) {
    throw new HttpError(
      400,
      "invalid_input",
      `query parameter ${name} must be a non-empty string`
    );
  }
  return raw;
}

export function createSessionRoutes(
  options: SessionRoutesOptions
): readonly ControlRoute[] {
  const { service, driver, supervisor, stores, catalog, dataDir } = options;
  const clock = options.clock ?? Date.now;
  const stehStore =
    options.steh ??
    (dataDir.trim().length > 0 ? createSessionStehStore({ dataDir }) : undefined);
  const lifecycleLocks = new Map<string, Promise<unknown>>();
  const skillViews = new Map<string, { stamp: string; result: HttpResult }>();

  const skillViewStamp = async (primary: string, ...dependencies: string[]) => {
    const stamps = await Promise.all([primary, ...dependencies].map((path) =>
      stat(path).then(
        (info) => info.isFile() ? [info.mtimeMs, info.size, info.ctimeMs, info.ino] : undefined,
        (error: unknown) => isMissingFileError(error) ? null : undefined
      )
    ));
    // Missing dependencies are part of the snapshot. The primary file must
    // exist, and unexpected stat failures always bypass the cache.
    if (stamps[0] == null || stamps.includes(undefined)) return undefined;
    return JSON.stringify(stamps);
  };

  const getSkillView = (key: string, stamp: string | undefined) => {
    const cached = skillViews.get(key);
    if (cached === undefined) return undefined;
    skillViews.delete(key);
    if (cached.stamp !== stamp) return undefined;
    skillViews.set(key, cached);
    return cached.result;
  };

  const cacheSkillView = (key: string, stamp: string | undefined, result: HttpResult) => {
    if (stamp !== undefined) {
      skillViews.delete(key);
      skillViews.set(key, { stamp, result });
      if (skillViews.size > 32) {
        skillViews.delete(skillViews.keys().next().value!);
      }
    }
    return result;
  };

  /** Serializes lifecycle actions per Session; a double start cannot race. */
  const serializeSession =
    options.serialize ??
    (<T>(sessionKey: string, action: () => Promise<T>): Promise<T> => {
      const previous = lifecycleLocks.get(sessionKey) ?? Promise.resolve();
      const run = previous.then(action, action);
      const settled = run.then(
        () => undefined,
        () => undefined
      );
      lifecycleLocks.set(sessionKey, settled);
      void settled.finally(() => {
        if (lifecycleLocks.get(sessionKey) === settled) {
          lifecycleLocks.delete(sessionKey);
        }
      });
      return run;
    });

  const requireSession = async (
    sessionKey: string
  ): Promise<SessionStateRecord> => {
    const record = await service.get(sessionKey);
    if (record === null) {
      throw new HttpError(404, "session_not_found", "session not found");
    }
    return record;
  };

  /**
   * Reads every workspace record for a Session. Voxel views must keep serving
   * map data when workspace storage is unavailable, so failures fall open to
   * no anchors instead of breaking the summary or region response.
   */
  const readSessionWorkspaces = async (sessionKey: string) =>
    service.workspaces === undefined
      ? []
      : await service.workspaces(sessionKey).catch(() => []);

  const requireLive = async (sessionKey: string) => {
    const port = await service.driverPort(sessionKey);
    if (port === null) {
      throw new HttpError(
        409,
        "session_not_live",
        "session has no live runtime"
      );
    }
    return port;
  };

  const resolveCatalogEntry = (
    packageId: string,
    adapterVersion: string | undefined
  ) => catalog.get(packageId, adapterVersion) ?? catalog.get(packageId);

  const sessionStateView = (record: SessionStateRecord) => {
    const base = publicState(record);
    const entry = resolveCatalogEntry(record.packageId, record.adapterVersion);
    if (entry?.module === undefined) {
      return base;
    }
    return {
      ...base,
      supportsBlueprints: resolveAdapterBlueprintSupport(entry.module),
      supportsEvaluation: resolveAdapterEvaluationSupport(entry.module),
    };
  };

  const readBlueprints: ControlRoute["handler"] = async ({ params }) => {
    const state = await requireSession(params["sessionKey"]!);
    const entry = resolveCatalogEntry(state.packageId, state.adapterVersion);
    if (entry === undefined) {
      throw new HttpError(404, "package_not_found", "the Session package is no longer in the catalog");
    }
    if (!resolveAdapterBlueprintSupport(entry.module)) {
      throw new HttpError(
        422,
        "blueprints_unsupported",
        `adapter ${entry.adapterId} does not support spatial blueprints`
      );
    }
    const input = {
      dataDir,
      sessionKey: state.sessionKey,
      profileId: state.profileId,
      memoryPartition: state.memoryPartition,
      codec: entry.module.blueprintDesign?.codec,
    };
    const blueprintId = params["blueprintId"];
    try {
      const body = blueprintId === undefined
        ? await readSessionBlueprintsList(input)
        : await readSessionBlueprintDetail({ ...input, blueprintId });
      return { status: 200, body };
    } catch (error) {
      if (error instanceof BlueprintReaderError) throw error.toHttpError();
      throw error;
    }
  };

  const requireCoreId = (record: SessionStateRecord): string => {
    if (record.coreSessionId === undefined) {
      throw new HttpError(
        409,
        "session_not_live",
        "session has no core runtime id"
      );
    }
    return record.coreSessionId;
  };

  /** One Run view for the list and the detail route. */
  const runView = <T extends object>(run: T, trigger: unknown) => ({
    ...run,
    trigger: trigger ?? null,
    usage: {
      available: false,
      reason: "token and cache usage are projected per model call in F4-T4",
    },
  });

  const lifecycleRoute = (
    action: "start" | "pause" | "resume" | "stop"
  ): ControlRoute => ({
    method: "POST",
    path: `${API_PREFIX}/sessions/:sessionKey/${action}`,
    handler: async (context) => {
      const sessionKey = context.params["sessionKey"]!;
      await requireSession(sessionKey);
      return serializeSession(sessionKey, async () => {
        if (action === "start") {
          supervisor?.disarm(sessionKey);
          let state: SessionStateRecord;
          try {
            state = await service.start(sessionKey);
          } catch (error) {
            await supervisor
              ?.notifyError(sessionKey, error)
              .catch(() => undefined);
            throw error;
          }
          try {
            await options.onSessionLive?.(sessionKey);
            // The committed running state is published before the Driver
            // starts, so clients see readiness before the first Run.
            await options.onSessionState?.(state, "start");
            await driver.start(sessionKey, {
              waitForFirstRun: false,
              triggerInitialRun: true,
            });
            await supervisor?.arm(sessionKey);
          } catch (error) {
            await service.stop(sessionKey).catch(() => undefined);
            await Promise.resolve(
              options.onSessionStopped?.(sessionKey)
            ).catch(() => undefined);
            throw error;
          }
          return { status: 200, body: sessionStateView(state) };
        }
        if (action === "pause") {
          const body =
            context.body === undefined ? {} : objectBody(context.body);
          // Service.pause validates phase/live state and owns the wait or
          // interrupt decision first; a rejected pause (such as 409 run_active)
          // must not deactivate the Driver as a side effect.
          const state = await service.pause(sessionKey, {
            interrupt: body["interrupt"] === true,
          });
          supervisor?.disarm(sessionKey);
          await driver.stop(sessionKey, { timeoutMs: 5_000 });
          const finalState = (await service.get(sessionKey)) ?? state;
          void Promise.resolve(
            options.onSessionState?.(finalState, "pause")
          ).catch(() => undefined);
          return { status: 200, body: sessionStateView(finalState) };
        }
        if (action === "resume") {
          supervisor?.disarm(sessionKey);
          let state: SessionStateRecord;
          try {
            state = await service.resume(sessionKey);
          } catch (error) {
            await supervisor
              ?.notifyError(sessionKey, error)
              .catch(() => undefined);
            throw error;
          }
          try {
            await options.onSessionLive?.(sessionKey);
            await options.onSessionState?.(state, "resume");
            await driver.start(sessionKey, {
              waitForFirstRun: false,
              triggerInitialRun: true,
            });
            await supervisor?.arm(sessionKey);
          } catch (error) {
            await service
              .pause(sessionKey, { interrupt: true })
              .catch(() => undefined);
            await Promise.resolve(
              options.onSessionStopped?.(sessionKey)
            ).catch(() => undefined);
            throw error;
          }
          return { status: 200, body: sessionStateView(state) };
        }
        // Disarm supervision and freeze Driver timers/subscriptions first so
        // interrupting the active Run cannot race with a follow-up Run or auto-restart.
        supervisor?.disarm(sessionKey);
        await driver.stop(sessionKey, { timeoutMs: 0 }).catch(() => undefined);
        let state;
        try {
          state = await service.stop(sessionKey);
        } finally {
          await driver
            .stop(sessionKey, { timeoutMs: 500 })
            .catch(() => undefined);
          await Promise.resolve(
            options.onSessionStopped?.(sessionKey)
          ).catch(() => undefined);
        }
        const finalState = (await service.get(sessionKey)) ?? state;
        void Promise.resolve(
          options.onSessionState?.(finalState, "stop")
        ).catch(() => undefined);
        return { status: 200, body: sessionStateView(finalState) };
      });
    },
  });

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/sessions`,
      handler: async (context) => ({
        status: 200,
        body: paginate((await service.list()).map(sessionStateView), pageInput(context.url)),
      }),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/sessions`,
      handler: async (context) => {
        const body = objectBody(context.body);
        const spec = objectBody(body["session"]);
        const state = await service.createSession(
          spec as unknown as SessionSpec
        );
        void Promise.resolve(
          options.onSessionState?.(state, "create")
        ).catch(() => undefined);
        return { status: 201, body: sessionStateView(state) };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        const state = await requireSession(sessionKey);
        const spec = await service.spec(sessionKey);
        const effectiveDriver =
          (await service.effectiveDriver?.(sessionKey)) ?? null;
        const port = await service.driverPort(sessionKey);
        const runtimeStatus =
          port === null
            ? null
            : await port.runtime.getSessionStatus(port.sessionId);
        const driverStatus = driver.status(sessionKey);
        const externalSignalsStatus =
          (await service.externalSignalsStatus?.(sessionKey)) ?? null;
        const affectStatus = spec?.affect?.enabled ? await service.affectStatus(sessionKey) : null;
        const profile =
          spec === null
            ? null
            : (await stores.profiles?.get(spec.profileId)) ?? null;
        const stehModel = profile?.models.fast;
        const steh =
          stehStore === undefined
            ? undefined
            : await stehStore.readSummary({
                sessionKey,
                ...(stehModel === undefined ? {} : { model: stehModel }),
                ...(effectiveDriver === null
                  ? {}
                  : { driverPacing: effectiveDriver }),
                pausedIntervals: state.pausedIntervals,
                offlineIntervals: state.offlineIntervals,
              });
        const rawSupervision = supervisor?.status(sessionKey) ?? null;
        const supervision =
          rawSupervision !== null
            ? {
                ...rawSupervision,
                lastFailure:
                  rawSupervision.lastFailure === null
                    ? null
                    : sanitizeOperatorError(rawSupervision.lastFailure) ?? null,
              }
            : spec?.supervision?.enabled === true
              ? {
                  enabled: true,
                  state: "idle" as const,
                  attempt: 0,
                  maxAttempts: spec.supervision.maxAttempts ?? 10,
                  nextRetryAt: null,
                  lastFailure: null,
                  lastRecoveryAt: null,
                  totalRecoveries: 0,
                }
              : null;
        return {
          status: 200,
          body: {
            state: sessionStateView(state),
            spec,
            ...(effectiveDriver === null ? {} : { effectiveDriver }),
            driver:
              driverStatus === null
                ? null
                : {
                    ...driverStatus,
                    lastError: publicDriverError(driverStatus.lastError),
                  },
            mode: runtimeStatus?.currentReasoningMode ?? null,
            counters: {
              runsThisWindow: driverStatus?.runsThisWindow ?? 0,
              activeRun: runtimeStatus?.activeRun ?? null,
              openExecutions: runtimeStatus?.openExecutionIds.length ?? 0,
            },
            limits:
              spec === null
                ? null
                : {
                    maxRunsPerHour: spec.limits.maxRunsPerHour ?? 120,
                    maxTokensPerHour: spec.limits.maxTokensPerHour ?? null,
                    maxCostPerDay: spec.limits.maxCostPerDay ?? null,
                  },
            ...(affectStatus && { affectStatus }),
            ...(externalSignalsStatus === null
              ? {}
              : { externalSignalsStatus }),
            ...(supervision === null ? {} : { supervision }),
            ...(steh === undefined || steh.firstAtMs === undefined ? {} : { steh }),
          },
        };
      },
    },
    {
      method: "PUT",
      path: `${API_PREFIX}/sessions/:sessionKey`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        await requireSession(sessionKey);
        const body = objectBody(context.body);
        const spec = objectBody(body["session"]);
        const unknown = Object.keys(spec).filter(
          (field) => !SESSION_UPDATE_FIELDS.has(field)
        );
        if (unknown.length > 0) {
          throw new HttpError(
            400,
            "invalid_input",
            `unknown session fields: ${unknown.join(", ")}`
          );
        }
        const expected = optionalRevision(body["revision"]);
        const state = await serializeSession(sessionKey, async () => {
          if (expected !== undefined) {
            const current = await service.spec(sessionKey);
            if (current?.revision !== expected) {
              throw new HttpError(
                409,
                "revision_conflict",
                `session ${sessionKey} is at revision ${current?.revision ?? "missing"}`
              );
            }
          }
          const next = await service.updateSession(
            sessionKey,
            spec as SessionUpdate
          );
          void Promise.resolve(
            options.onSessionState?.(next, "update")
          ).catch(() => undefined);
          return next;
        });
        return { status: 200, body: sessionStateView(state) };
      },
    },
    {
      method: "DELETE",
      path: `${API_PREFIX}/sessions/:sessionKey`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        await requireSession(sessionKey);
        await serializeSession(sessionKey, async () => {
          // The service validates phase/live state first; a refused delete
          // must not stop the Driver or detach observers as a side effect.
          await service.deleteSession(sessionKey);
          stehStore?.clear(sessionKey);
          await options.evaluation?.clear(sessionKey).catch(() => undefined);
          supervisor?.disarm(sessionKey);
          await driver.stop(sessionKey).catch(() => undefined);
          await Promise.resolve(
            options.onSessionStopped?.(sessionKey)
          ).catch(() => undefined);
        });
        return { status: 200, body: { removed: true } };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/llm-traces`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        await requireSession(sessionKey);
        const rawLimit = context.url.searchParams.get("limit");
        const limit =
          rawLimit === null ? undefined : Number(rawLimit);
        if (
          limit !== undefined &&
          (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
        ) {
          throw new HttpError(
            400,
            "invalid_limit",
            "limit must be an integer between 1 and 200"
          );
        }
        const recorder = createLlmTraceRecorder({
          dataDir: options.dataDir,
          sessionKey,
          ...(options.clock === undefined ? {} : { clock: options.clock }),
        });
        return {
          status: 200,
          body: { items: await recorder.list(limit) },
        };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/llm-traces/:callId`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        await requireSession(sessionKey);
        const callId = context.params["callId"]!;
        if (!/^[A-Za-z0-9._-]{1,160}$/.test(callId)) {
          throw new HttpError(400, "invalid_input", "invalid call id");
        }
        const recorder = createLlmTraceRecorder({
          dataDir: options.dataDir,
          sessionKey,
          ...(options.clock === undefined ? {} : { clock: options.clock }),
        });
        const detail = await recorder.read(callId);
        if (detail === null) {
          throw new HttpError(404, "not_found", "llm trace not found");
        }
        return { status: 200, body: detail };
      },
    },
    lifecycleRoute("start"),
    lifecycleRoute("pause"),
    lifecycleRoute("resume"),
    lifecycleRoute("stop"),
    {
      method: "POST",
      path: `${API_PREFIX}/sessions/:sessionKey/messages`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        const body = objectBody(context.body);
        const content = requiredString(body["content"], "content");
        const rawInterrupt = body["interrupt"];
        if (rawInterrupt !== undefined && typeof rawInterrupt !== "boolean") {
          throw new HttpError(
            400,
            "invalid_input",
            "interrupt must be a boolean"
          );
        }
        const interrupt = rawInterrupt === true;
        const annotation = `[operator_message] ${content}`;
        const runActiveError = (
          message = "the session is already running a Run"
        ): HttpError => new HttpError(409, "run_active", message);
        const startMessageRun = async (
          port: Awaited<ReturnType<typeof requireLive>>
        ): Promise<"accepted" | "session_busy"> => {
          let settleAccepted!: () => void;
          let rejectAccepted!: (error: unknown) => void;
          const accepted = new Promise<void>((resolve, reject) => {
            settleAccepted = resolve;
            rejectAccepted = reject;
          });
          // Wait for this specific Run to be accepted by MindRuntime (via
          // `onAccepted`) or fail pre-acceptance (`session_busy` / startup error)
          // instead of polling `activeRun`, which could belong to a concurrent
          // wakeup Run.
          void port.runtime
            .run({
              sessionId: port.sessionId,
              trigger: { type: "user_input", content: annotation },
              onAccepted() {
                settleAccepted();
              },
            })
            .then(
              () => {
                settleAccepted();
              },
              (error: unknown) => {
                rejectAccepted(error);
              }
            );
          try {
            await accepted;
            return "accepted";
          } catch (error) {
            if (errorCodeOf(error) === "session_busy") {
              return "session_busy";
            }
            const rawMessage =
              error instanceof Error ? error.message : String(error);
            throw new HttpError(
              500,
              "run_start_failed",
              sanitizeOperatorError(rawMessage) ?? "run failed to start"
            );
          }
        };

        if (!interrupt) {
          const state = await requireSession(sessionKey);
          if (state.phase !== "running") {
            throw new HttpError(
              409,
              "invalid_phase",
              `session ${sessionKey} is ${state.phase}`
            );
          }
          const port = await requireLive(sessionKey);
          const status = await port.runtime.getSessionStatus(port.sessionId);
          if (status.activeRun !== undefined) {
            throw runActiveError();
          }
          const outcome = await startMessageRun(port);
          if (outcome === "session_busy") {
            throw runActiveError();
          }
          return {
            status: 202,
            body: {
              accepted: true,
              trigger: "user_input",
              annotation: "operator_message",
              note: "the Run result is observable via runs and SSE",
            },
          };
        }

        // Atomic interrupt-and-deliver inside the per-Session lock so an
        // operator suggestion does not race with pause/stop or lose the slot
        // between interrupting an active Run and starting the message Run.
        return serializeSession(sessionKey, async () => {
          const interruptTimeoutMs =
            options.messageInterruptTimeoutMs ??
            DEFAULT_MESSAGE_INTERRUPT_TIMEOUT_MS;
          const deadline = clock() + interruptTimeoutMs;
          let interruptedRunId: string | undefined;

          for (
            let attempt = 0;
            attempt < MAX_MESSAGE_INTERRUPT_ATTEMPTS;
            attempt += 1
          ) {
            const state = await requireSession(sessionKey);
            if (state.phase !== "running") {
              throw new HttpError(
                409,
                "invalid_phase",
                `session ${sessionKey} is ${state.phase}`
              );
            }
            const port = await requireLive(sessionKey);
            const status = await port.runtime.getSessionStatus(port.sessionId);
            if (status.activeRun !== undefined) {
              const activeId = status.activeRun.runId;
              const remaining = deadline - clock();
              if (remaining <= 0) {
                throw runActiveError(
                  "the active Run did not stop in time after interrupt"
                );
              }
              if (interruptedRunId === activeId) {
                await new Promise<void>((resolve) => {
                  setTimeout(resolve, Math.min(10, Math.max(1, remaining)));
                });
              }
              const interruptRemaining = deadline - clock();
              if (interruptRemaining <= 0) {
                throw runActiveError(
                  "the active Run did not stop in time after interrupt"
                );
              }
              const outcome = await awaitWithTimeout(
                port.runtime.interruptRun(
                  port.sessionId,
                  activeId,
                  "operator_message"
                ),
                interruptRemaining
              );
              if (outcome.status === "timed_out") {
                throw runActiveError(
                  "the active Run did not stop in time after interrupt"
                );
              }
              if (outcome.status === "rejected") {
                if (errorCodeOf(outcome.error) === "session_busy") {
                  continue;
                }
                const rawMessage =
                  outcome.error instanceof Error
                    ? outcome.error.message
                    : String(outcome.error);
                throw new HttpError(
                  500,
                  "run_interrupt_failed",
                  sanitizeOperatorError(rawMessage) ??
                    "failed to interrupt active Run"
                );
              }
              interruptedRunId = activeId;
              const refreshed = await requireSession(sessionKey);
              if (refreshed.phase !== "running") {
                throw new HttpError(
                  409,
                  "invalid_phase",
                  `session ${sessionKey} is ${refreshed.phase}`
                );
              }
            }

            const startResult = await startMessageRun(port);
            if (startResult === "accepted") {
              return {
                status: 202,
                body: {
                  accepted: true,
                  trigger: "user_input",
                  annotation: "operator_message",
                  ...(interruptedRunId === undefined
                    ? {}
                    : { interruptedRunId }),
                  note: "the Run result is observable via runs and SSE",
                },
              };
            }
            if (clock() >= deadline) {
              throw runActiveError(
                "the session remained busy after interrupting the active Run"
              );
            }
          }
          throw runActiveError(
            "the session remained busy after interrupting the active Run"
          );
        });
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/sessions/:sessionKey/next-mode`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        await requireSession(sessionKey);
        const body = objectBody(context.body);
        const mode = body["mode"];
        if (mode !== "fast" && mode !== "deliberate") {
          throw new HttpError(
            400,
            "invalid_input",
            "mode must be fast or deliberate"
          );
        }
        const port = await requireLive(sessionKey);
        await port.runtime.setNextRunMode(
          port.sessionId,
          mode,
          reasonText(body["reason"]) ?? "operator_override"
        );
        return { status: 200, body: { mode } };
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/sessions/:sessionKey/interrupt`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        await requireSession(sessionKey);
        const port = await requireLive(sessionKey);
        const body =
          context.body === undefined ? {} : objectBody(context.body);
        const status = await port.runtime.getSessionStatus(port.sessionId);
        if (status.activeRun === undefined) {
          throw new HttpError(
            409,
            "no_active_run",
            "the session has no active Run to interrupt"
          );
        }
        await port.runtime.interruptRun(
          port.sessionId,
          status.activeRun.runId,
          reasonText(body["reason"]) ?? "operator_interrupt"
        );
        return {
          status: 200,
          body: { interrupted: true, runId: status.activeRun.runId },
        };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/runs`,
      handler: async (context) => {
        const state = await requireSession(context.params["sessionKey"]!);
        if (state.coreSessionId === undefined) {
          return { status: 200, body: { items: [] } };
        }
        const runs = await stores.sessionStorage.read(async (session) => {
          const list = await session.sessions.listRuns(state.coreSessionId!);
          const turns = await session.sessions.listTurns(
            state.coreSessionId!
          );
          const triggers = new Map(
            turns.map((turn) => [turn.id, turn.trigger])
          );
          return list.map((run) =>
            runView(run, triggers.get(run.turnId) ?? null)
          );
        });
        const sorted = [...runs].sort(
          (left, right) => right.createdAt - left.createdAt
        );
        return { status: 200, body: paginate(sorted, pageInput(context.url)) };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/runs/:runId`,
      handler: async (context) => {
        const state = await requireSession(context.params["sessionKey"]!);
        const coreSessionId = requireCoreId(state);
        const runId = context.params["runId"]!;
        const read = await stores.sessionStorage.read(async (session) => {
          const runs = await session.sessions.listRuns(coreSessionId);
          const run = runs.find((entry) => entry.id === runId) ?? null;
          if (run === null) {
            return { run: null, transcript: [], context: null };
          }
          const turns = await session.sessions.listTurns(coreSessionId);
          const trigger =
            turns.find((turn) => turn.id === run.turnId)?.trigger ?? null;
          const transcript = await session.transcript.read(coreSessionId);
          const correlated = transcript.filter(
            (entry) =>
              entry.message.metadata?.runId === runId ||
              entry.message.metadata?.turnId === run.turnId
          );
          const entries =
            correlated.length > 0 ? correlated : transcript.slice(-200);
          return {
            // The detail uses the same Run view as the list so a client can
            // validate and render it without a second lookup.
            run: runView(run, trigger),
            transcript: entries.slice(-200),
            transcriptScope: correlated.length > 0 ? "run" : "session_recent",
            context: await session.activeContext.load(coreSessionId),
          };
        });
        if (read.run === null) {
          throw new HttpError(404, "not_found", "run not found");
        }
        return {
          status: 200,
          body: {
            run: read.run,
            transcript: read.transcript,
            transcriptScope: read.transcriptScope,
            contextSnapshot: read.context,
            contextTrace: {
              available: false,
              reason:
                "per-Run context traces are projected by SSE context.built in F4-T4",
            },
          },
        };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/executions`,
      handler: async (context) => {
        const state = await requireSession(context.params["sessionKey"]!);
        if (state.coreSessionId === undefined) {
          return { status: 200, body: { items: [] } };
        }
        const refs = await stores.sessionStorage.read((session) =>
          session.sessions.listExecutions(state.coreSessionId!)
        );
        const sorted = [...refs].sort(
          (left, right) => right.startedAt - left.startedAt
        );
        const page = paginate(sorted, pageInput(context.url));
        const items = await Promise.all(
          page.items.map(async (ref) => ({
            ref,
            journal: await stores.journal.get(ref.externalExecutionId),
          }))
        );
        return {
          status: 200,
          body: {
            items,
            ...(page.nextCursor === undefined
              ? {}
              : { nextCursor: page.nextCursor }),
          },
        };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/world`,
      handler: async (context) => {
        const state = await requireSession(context.params["sessionKey"]!);
        const entry = catalog.get(state.packageId);
        if (entry === undefined) {
          throw new HttpError(
            404,
            "package_not_found",
            "the Session package is no longer in the catalog"
          );
        }
        const provider = stores.openWorldProvider(state.worldKey, {
          sessionKey: state.sessionKey,
          trustedSourceIds: [entry.adapterId],
        });
        const result = await provider.getCurrent(
          {
            world: {
              worldId: state.world.worldId,
              generation: state.world.generation,
              adapterId: entry.adapterId,
              gameId: entry.gameId,
            },
          },
          { scope: { type: "agent", agentId: state.sessionKey } }
        );
        return { status: 200, body: result };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/skills`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        await requireSession(sessionKey);
        const spec = await service.spec(sessionKey);
        const namespaces = spec?.grants.allowedNamespaces ?? [];
        if (namespaces.length === 0) {
          return { status: 200, body: { items: [] } };
        }
        const registryContext: RegistryContext = {
          actorId: "control-plane",
          source: "control-plane",
          permissions: ["registry.read", "registry.candidate.read"],
          readableNamespaces: [...namespaces],
        };
        const sessionRegistry = await stores.getSessionRegistry(sessionKey);
        const summaries = await sessionRegistry.listAuthorized(
          { namespaces: [...namespaces], includeCandidates: true },
          registryContext
        );
        const maxCandidateRevisionBySkill = new Map<string, number>();
        for (const summary of summaries) {
          if (summary.candidateRevision === undefined) continue;
          const skillKey = `${summary.namespace}/${summary.skillId}`;
          const prev = maxCandidateRevisionBySkill.get(skillKey) ?? -1;
          if (summary.candidateRevision > prev) {
            maxCandidateRevisionBySkill.set(skillKey, summary.candidateRevision);
          }
        }
        const viewCache = new Map<
          string,
          Awaited<ReturnType<typeof sessionRegistry.getExact>> | null
        >();
        const readExactCached = async (
          summary: (typeof summaries)[number]
        ) => {
          const cacheKey = `${summary.namespace}/${summary.skillId}@${summary.version}#${summary.contentHash}`;
          if (viewCache.has(cacheKey)) {
            return viewCache.get(cacheKey)!;
          }
          const view = await sessionRegistry
            .getExact(
              {
                namespace: summary.namespace,
                skillId: summary.skillId,
                version: summary.version,
                contentHash: summary.contentHash,
              },
              registryContext
            )
            .catch(() => null);
          viewCache.set(cacheKey, view);
          return view;
        };
        // Hide unreleased historical candidate revisions that have been
        // superseded by a newer revision of the same (namespace, skillId).
        const visibleSummaries: (typeof summaries)[number][] = [];
        for (const summary of summaries) {
          if (summary.candidateRevision !== undefined) {
            const maxRev = maxCandidateRevisionBySkill.get(
              `${summary.namespace}/${summary.skillId}`
            );
            if (maxRev !== undefined && summary.candidateRevision < maxRev) {
              const view = await readExactCached(summary);
              // Keep the entry if detail lookup failed (unknown release status);
              // only hide confirmed unreleased historical revisions.
              if (view !== null && view.releases.length === 0) {
                continue;
              }
            }
          }
          visibleSummaries.push(summary);
        }
        const page = paginate(visibleSummaries, pageInput(context.url));
        const items = await Promise.all(
          page.items.map(async (summary) => {
            const view = await readExactCached(summary);
            return {
              ...summary,
              releases:
                view === null
                  ? null
                  : view.releases.map((release) => ({
                      releaseId: release.releaseId,
                      status: release.status,
                      publishedAt: release.publishedAt,
                    })),
            };
          })
        );
        return {
          status: 200,
          body: {
            items,
            ...(page.nextCursor === undefined
              ? {}
              : { nextCursor: page.nextCursor }),
          },
        };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/skill-activity`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        const state = await requireSession(sessionKey);
        const coreSessionId = state.coreSessionId;
        const rawJobs = (await service.skillAuthorJobs?.(sessionKey)) ?? [];
        const cacheKey = JSON.stringify(["activity", sessionKey, coreSessionId]);
        const coreDir = coreSessionId === undefined || stores.dataDir === undefined
          ? undefined
          : join(stores.dataDir, "sessions", coreSessionId);
        const files = coreDir === undefined
          ? undefined
          : await skillViewStamp(
              join(coreDir, "transcript.jsonl"),
              join(coreDir, "runs.jsonl"),
              join(coreDir, "turns.jsonl")
            );
        const stamp = files === undefined ? undefined : JSON.stringify([files, rawJobs]);
        const cached = getSkillView(cacheKey, stamp);
        if (cached !== undefined) return cached;
        const authorJobs = [...rawJobs]
          .sort((left, right) => right.updatedAt - left.updatedAt)
          .map((job) => {
            const safeError = sanitizeOperatorError(job.errorMessage);
            return {
              jobId: job.jobId,
              sessionId: job.sessionId,
              mode: job.mode,
              intent: job.intent,
              targetSkills: [...job.targetSkills],
              ...(job.desiredSkillId === undefined
                ? {}
                : { desiredSkillId: job.desiredSkillId }),
              status: job.status,
              stage: job.stage,
              createdAt: job.createdAt,
              updatedAt: job.updatedAt,
              ...(job.completedAt === undefined
                ? {}
                : { completedAt: job.completedAt }),
              modelCalls: job.modelCalls,
              toolCalls: job.toolCalls,
              ...(job.candidateRef === undefined
                ? {}
                : { candidateRef: job.candidateRef }),
              ...(job.validationStatus === undefined
                ? {}
                : { validationStatus: job.validationStatus }),
              ...(job.summary === undefined ? {} : { summary: job.summary }),
              ...(job.inputHint === undefined
                ? {}
                : { inputHint: job.inputHint }),
              ...(job.trialSuggestion === undefined
                ? {}
                : { trialSuggestion: job.trialSuggestion }),
              ...(job.errorCode === undefined
                ? {}
                : { errorCode: job.errorCode }),
              ...(safeError === undefined ? {} : { errorMessage: safeError }),
              ...(job.sourceRunId === undefined
                ? {}
                : { sourceRunId: job.sourceRunId }),
            };
          });
        if (state.coreSessionId === undefined) {
          return {
            status: 200,
            body: { authorJobs, manageCalls: [], learningTriggers: [] },
          };
        }
        const extracted = await stores.sessionStorage.read(async (session) => {
          const runs = await session.sessions.listRuns(state.coreSessionId!);
          const turns = await session.sessions.listTurns(state.coreSessionId!);
          const triggersByTurn = new Map(
            turns.map((turn) => [turn.id, turn.trigger])
          );
          const learningTriggers = runs
            .map((run) => {
              const trigger = triggersByTurn.get(run.turnId) ?? null;
              if (
                trigger === null ||
                trigger.type !== "game_event" ||
                typeof trigger.event !== "string"
              ) {
                return null;
              }
              if (
                trigger.event !== "ludens.learning.opportunity" &&
                !trigger.event.startsWith("ludens.skill_author.")
              ) {
                return null;
              }
              const payload =
                typeof trigger.payload === "object" && trigger.payload !== null
                  ? (trigger.payload as Record<string, unknown>)
                  : null;
              const rawSummary =
                payload !== null && typeof payload["summary"] === "string"
                  ? payload["summary"]
                  : undefined;
              return {
                runId: run.id,
                at: run.createdAt,
                event: trigger.event,
                reasoningMode: run.reasoningMode,
                status: run.status,
                ...(rawSummary === undefined
                  ? {}
                  : { summary: rawSummary.slice(0, 320) }),
              };
            })
            .filter((entry) => entry !== null)
            .sort((left, right) => right.at - left.at)
            .slice(0, 30);

          const transcript = await session.transcript.read(
            state.coreSessionId!
          );
          const toolResultByCallId = new Map<
            string,
            { readonly status: string; readonly summary: string }
          >();
          for (const entry of transcript) {
            const msg = entry.message;
            if (msg.role === "tool" && typeof msg.toolCallId === "string") {
              const raw =
                typeof msg.content === "string"
                  ? msg.content
                  : JSON.stringify(msg.content ?? "");
              const authoritativeStatus =
                typeof msg.metadata?.toolResultStatus === "string"
                  ? msg.metadata.toolResultStatus
                  : undefined;
              let status: string = authoritativeStatus ?? "unknown";
              if (authoritativeStatus === undefined || authoritativeStatus === "completed") {
                try {
                  const parsed = JSON.parse(raw) as unknown;
                  if (
                    typeof parsed === "object" &&
                    parsed !== null &&
                    "error" in parsed
                  ) {
                    status = "failed";
                  } else if (
                    typeof parsed === "object" &&
                    parsed !== null &&
                    "status" in parsed &&
                    typeof (parsed as { status?: unknown }).status === "string"
                  ) {
                    status = (parsed as { status: string }).status;
                  } else if (authoritativeStatus === undefined) {
                    status = "completed";
                  }
                } catch {
                  if (authoritativeStatus === undefined) {
                    status = raw.toLowerCase().includes("failed")
                      ? "failed"
                      : "completed";
                  }
                }
              }
              toolResultByCallId.set(msg.toolCallId, {
                status,
                summary: raw.slice(0, 260),
              });
            }
          }

          const manageCalls: Array<{
            readonly callId: string;
            readonly runId?: string;
            readonly turnId?: string;
            readonly at: number;
            readonly toolName: string;
            readonly operation: string;
            readonly targetSkill?: string;
            readonly status: string;
            readonly summary?: string;
          }> = [];
          for (const entry of transcript) {
            const msg = entry.message;
            if (msg.role !== "assistant" || !Array.isArray(msg.toolCalls)) {
              continue;
            }
            for (const tc of msg.toolCalls) {
              if (
                tc.name !== "skill__manage" &&
                tc.name !== "skill__author"
              ) {
                continue;
              }
              const args =
                typeof tc.arguments === "object" && tc.arguments !== null
                  ? (tc.arguments as Record<string, unknown>)
                  : {};
              const operation =
                tc.name === "skill__manage"
                  ? typeof args["op"] === "string"
                    ? args["op"]
                    : "unknown"
                  : typeof args["operation"] === "string" &&
                      args["operation"] !== "start"
                    ? args["operation"]
                    : typeof args["mode"] === "string"
                      ? args["mode"]
                      : "start";
              let targetSkill: string | undefined;
              if (tc.name === "skill__manage") {
                const payload =
                  typeof args["payload"] === "object" &&
                  args["payload"] !== null
                    ? (args["payload"] as Record<string, unknown>)
                    : {};
                const ref = payload["ref"];
                const def = payload["definition"];
                const target = payload["target"];
                if (typeof ref === "string") {
                  targetSkill = ref;
                } else if (
                  typeof ref === "object" &&
                  ref !== null &&
                  typeof (ref as { skillId?: unknown }).skillId === "string"
                ) {
                  targetSkill = (ref as { skillId: string }).skillId;
                } else if (
                  typeof def === "object" &&
                  def !== null &&
                  typeof (def as { skillId?: unknown }).skillId === "string"
                ) {
                  targetSkill = (def as { skillId: string }).skillId;
                } else if (
                  typeof target === "object" &&
                  target !== null &&
                  typeof (target as { skillId?: unknown }).skillId === "string"
                ) {
                  targetSkill = (target as { skillId: string }).skillId;
                }
              } else {
                if (typeof args["desiredSkillId"] === "string") {
                  targetSkill = args["desiredSkillId"];
                } else if (
                  Array.isArray(args["targetSkills"]) &&
                  args["targetSkills"].length > 0
                ) {
                  targetSkill = args["targetSkills"]
                    .filter((item): item is string => typeof item === "string")
                    .slice(0, 3)
                    .join(", ");
                } else if (typeof args["jobId"] === "string") {
                  targetSkill = args["jobId"];
                }
              }
              const res = toolResultByCallId.get(tc.id);
              const runId =
                typeof msg.metadata?.runId === "string"
                  ? msg.metadata.runId
                  : undefined;
              const turnId =
                typeof msg.metadata?.turnId === "string"
                  ? msg.metadata.turnId
                  : undefined;
              manageCalls.push({
                callId: tc.id,
                ...(runId === undefined ? {} : { runId }),
                ...(turnId === undefined ? {} : { turnId }),
                at: msg.createdAt ?? entry.appendedAt,
                toolName: tc.name,
                operation,
                ...(targetSkill === undefined ? {} : { targetSkill }),
                status: res?.status ?? "unknown",
                ...(res?.summary === undefined ? {} : { summary: res.summary }),
              });
            }
          }
          manageCalls.sort((left, right) => right.at - left.at);
          return {
            manageCalls: manageCalls.slice(0, 50),
            learningTriggers,
          };
        });
        return cacheSkillView(cacheKey, stamp, {
          status: 200,
          body: {
            authorJobs,
            manageCalls: extracted.manageCalls,
            learningTriggers: extracted.learningTriggers,
          },
        });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/skill-metrics`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        const state = await requireSession(sessionKey);
        const spec = await service.spec(sessionKey);
        const rawScope = context.url.searchParams.get("scope");
        if (
          rawScope !== null &&
          rawScope !== "all" &&
          rawScope !== "current"
        ) {
          throw new HttpError(
            400,
            "invalid_input",
            "query parameter scope must be all or current"
          );
        }
        const scope = rawScope ?? "all";
        const rawRunId = context.url.searchParams.get("runId");
        if (rawRunId !== null && rawRunId.trim().length === 0) {
          throw new HttpError(
            400,
            "invalid_input",
            "query parameter runId must be a non-empty string"
          );
        }
        const runId = rawRunId === null ? undefined : rawRunId.trim();
        const rawFailureLimit = context.url.searchParams.get("failureLimit");
        const failureLimit =
          rawFailureLimit === null ? undefined : Number(rawFailureLimit);
        if (
          failureLimit !== undefined &&
          (!Number.isSafeInteger(failureLimit) ||
            failureLimit < 1 ||
            failureLimit > 500)
        ) {
          throw new HttpError(
            400,
            "invalid_limit",
            "failureLimit must be an integer between 1 and 500"
          );
        }
        await service.flushSkillMetrics?.(sessionKey).catch(() => undefined);
        const enabled = spec?.debug?.skillMetrics === true;
        const cacheKey = JSON.stringify([
          "metrics", sessionKey, scope, state.coreSessionId, runId, failureLimit, enabled,
        ]);
        const stamp = await skillViewStamp(
          join(dataDir, "sessions", sessionKey, "skill-metrics", "invocations.jsonl")
        );
        const cached = getSkillView(cacheKey, stamp);
        if (cached !== undefined) return cached;
        const recorder = createSkillMetricsRecorder({
          dataDir: options.dataDir,
          sessionKey,
          ...(options.clock === undefined ? {} : { clock: options.clock }),
        });
        const snapshot = await recorder.query({
          scope,
          ...(state.coreSessionId === undefined
            ? {}
            : { coreSessionId: state.coreSessionId }),
          ...(runId === undefined ? {} : { runId }),
          ...(failureLimit === undefined ? {} : { failureLimit }),
        });
        const failures = snapshot.failures.map((item) => {
          const { errorMessage, summary, ...rest } = item;
          const safeError = sanitizeOperatorError(errorMessage);
          const safeSummary = sanitizeOperatorError(summary);
          return {
            ...rest,
            ...(safeError === undefined ? {} : { errorMessage: safeError }),
            ...(safeSummary === undefined ? {} : { summary: safeSummary }),
          };
        });
        return cacheSkillView(cacheKey, stamp, {
          status: 200,
          body: {
            enabled,
            ...snapshot,
            failures,
          },
        });
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/affect`,
      handler: async (context) => ({
        status: 200,
        body: { affect: await service.affectStatus(context.params["sessionKey"]!) },
      }),
    },
    {
      method: "PUT",
      path: `${API_PREFIX}/sessions/:sessionKey/affect`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        const body = objectBody(context.body);
        const affect = await serializeSession(sessionKey, () =>
          service.updateAffect(sessionKey, body["vector"] as Partial<AffectVectorView>)
        );
        return { status: 200, body: { affect } };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/agenda`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        await requireSession(sessionKey);
        const params = context.url.searchParams;
        const status = params.get("status") ?? "all";
        if (status !== "all" && status !== "open" && status !== "active" && status !== "done" && status !== "dropped") {
          throw new HttpError(400, "invalid_input", "unknown agenda status");
        }
        const limit = params.has("limit") ? requiredIntegerParam(params, "limit") : 50;
        if (limit < 1) throw new HttpError(400, "invalid_limit", "limit must be positive");
        return { status: 200, body: { items: await service.agenda(sessionKey, { status, limit }) } };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/workspace`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        await requireSession(sessionKey);
        const workspace = await service.workspace(sessionKey);
        const workspaces = service.workspaces ? await service.workspaces(sessionKey) : (workspace ? [workspace] : []);
        return { status: 200, body: { workspace, workspaces } };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/external-signal-channels`,
      handler: () => ({
        status: 200,
        body: {
          items: service.listExternalSignalChannels?.() ?? [],
        },
      }),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/sessions/:sessionKey/external-signals`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        const state = await requireSession(sessionKey);
        if (state.phase !== "running") {
          throw new HttpError(
            409,
            "session_not_live",
            `session ${sessionKey} is ${state.phase}`
          );
        }
        const body = objectBody(context.body);
        const rawItems = body["items"];
        if (
          !Array.isArray(rawItems) ||
          rawItems.length === 0 ||
          rawItems.length > MAX_EXTERNAL_SIGNAL_INGEST_BATCH
        ) {
          throw new HttpError(
            400,
            "invalid_input",
            `items must be a non-empty array of at most ${MAX_EXTERNAL_SIGNAL_INGEST_BATCH} entries`
          );
        }
        const items: ExternalSignalInput[] = rawItems.map((entry, index) => {
          if (
            typeof entry !== "object" ||
            entry === null ||
            Array.isArray(entry)
          ) {
            throw new HttpError(
              400,
              "invalid_input",
              `items[${index}] must be an object`
            );
          }
          const item = entry as Record<string, unknown>;
          const text = item["text"];
          if (typeof text !== "string") {
            throw new HttpError(
              400,
              "invalid_input",
              `items[${index}].text must be a string`
            );
          }
          const sender = item["sender"];
          if (sender !== undefined && typeof sender !== "string") {
            throw new HttpError(
              400,
              "invalid_input",
              `items[${index}].sender must be a string`
            );
          }
          const tag = item["tag"];
          if (tag !== undefined && typeof tag !== "string") {
            throw new HttpError(
              400,
              "invalid_input",
              `items[${index}].tag must be a string`
            );
          }
          const receivedAt = item["receivedAt"];
          if (
            receivedAt !== undefined &&
            (typeof receivedAt !== "number" ||
              !Number.isFinite(receivedAt) ||
              receivedAt < 0)
          ) {
            throw new HttpError(
              400,
              "invalid_input",
              `items[${index}].receivedAt must be a non-negative finite number`
            );
          }
          return {
            text,
            ...(sender === undefined ? {} : { sender }),
            ...(tag === undefined ? {} : { tag }),
            ...(receivedAt === undefined ? {} : { receivedAt }),
          };
        });
        if (service.ingestExternalSignals === undefined) {
          throw new HttpError(
            409,
            "external_signals_disabled",
            "external signals are not enabled on this service"
          );
        }
        const result = await service.ingestExternalSignals(sessionKey, items);
        return {
          status: 202,
          body: result,
        };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/reflexes`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        await requireSession(sessionKey);
        const store = createReflexStore({ dataDir });
        return {
          status: 200,
          body: paginate(
            await store.list(sessionKey),
            pageInput(context.url)
          ),
        };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/reflex-activity`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        await requireSession(sessionKey);
        const rawJobs =
          service.reflexDesignJobs !== undefined
            ? await service.reflexDesignJobs(sessionKey)
            : await createFileReflexDesignJobStore({ dataDir }).list(sessionKey);
        const designJobs = [...rawJobs]
          .sort((left, right) => right.updatedAt - left.updatedAt)
          .map((job) => {
            const safeError = sanitizeOperatorError(job.errorMessage);
            return {
              jobId: job.jobId,
              sessionId: job.sessionId,
              intent: job.intent,
              status: job.status,
              attempts: job.attempts,
              createdAt: job.createdAt,
              updatedAt: job.updatedAt,
              ...(job.completedAt === undefined
                ? {}
                : { completedAt: job.completedAt }),
              ...(job.summary === undefined ? {} : { summary: job.summary }),
              ...(job.mountedOrderIds === undefined
                ? {}
                : { mountedOrderIds: [...job.mountedOrderIds] }),
              ...(job.reusedOrderIds === undefined
                ? {}
                : { reusedOrderIds: [...job.reusedOrderIds] }),
              ...(job.replacedOrderIds === undefined
                ? {}
                : { replacedOrderIds: [...job.replacedOrderIds] }),
              ...(job.missingFacts === undefined
                ? {}
                : { missingFacts: [...job.missingFacts] }),
              ...(safeError === undefined ? {} : { errorMessage: safeError }),
            };
          });
        return {
          status: 200,
          body: { designJobs },
        };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/blueprints`,
      handler: readBlueprints,
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/blueprints/:blueprintId`,
      handler: readBlueprints,
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/evaluation`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        const state = await requireSession(sessionKey);
        if (options.evaluation === undefined) {
          const entry = resolveCatalogEntry(state.packageId, state.adapterVersion);
          const supported =
            entry?.module !== undefined &&
            resolveAdapterEvaluationSupport(entry.module);
          return {
            status: 200,
            body: {
              sessionKey,
              supported,
              latest: null,
              history: [],
              updatedAt: null,
            },
          };
        }
        return {
          status: 200,
          body: await options.evaluation.read(sessionKey),
        };
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/sessions/:sessionKey/evaluation/run`,
      maxBodyBytes: Math.ceil((MAX_EVALUATION_UPLOAD_BYTES * 4) / 3) + 65_536,
      auditParams: (body) => {
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          return body;
        }
        const record = body as Record<string, unknown>;
        const upload = record["upload"];
        if (typeof upload !== "object" || upload === null || Array.isArray(upload)) {
          return { mode: record["mode"] ?? "auto" };
        }
        const uploadRec = upload as Record<string, unknown>;
        return {
          mode: record["mode"] ?? "save_file",
          uploadFilename:
            typeof uploadRec["filename"] === "string" ? uploadRec["filename"] : null,
          uploadBase64Length:
            typeof uploadRec["contentBase64"] === "string"
              ? uploadRec["contentBase64"].length
              : 0,
        };
      },
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        await requireSession(sessionKey);
        if (options.evaluation === undefined) {
          throw new HttpError(
            422,
            "not_supported",
            "evaluation manager is not enabled on this control plane"
          );
        }
        const body =
          context.body === undefined ? {} : objectBody(context.body);
        const rawMode = body["mode"];
        let mode: EvaluationMode | undefined;
        if (rawMode !== undefined) {
          if (
            typeof rawMode !== "string" ||
            !(EVALUATION_MODES as readonly string[]).includes(rawMode)
          ) {
            throw new HttpError(
              400,
              "invalid_input",
              `mode must be one of ${EVALUATION_MODES.join(", ")}`
            );
          }
          mode = rawMode as EvaluationMode;
        }
        let upload:
          | { readonly filename: string; readonly bytes: Uint8Array }
          | undefined;
        if (body["upload"] !== undefined) {
          const uploadObj = objectBody(body["upload"]);
          const filename = requiredString(uploadObj["filename"], "upload.filename");
          const contentBase64 = requiredString(
            uploadObj["contentBase64"],
            "upload.contentBase64"
          );
          const maxB64Len = Math.ceil((MAX_EVALUATION_UPLOAD_BYTES * 4) / 3) + 64;
          if (contentBase64.length > maxB64Len) {
            throw new HttpError(
              413,
              "payload_too_large",
              `uploaded save exceeds ${String(MAX_EVALUATION_UPLOAD_BYTES)} bytes`
            );
          }
          const compactBase64 = contentBase64.replace(/\s+/g, "");
          if (
            compactBase64.length === 0 ||
            compactBase64.length % 4 !== 0 ||
            !/^[A-Za-z0-9+/]+={0,2}$/.test(compactBase64)
          ) {
            throw new HttpError(
              400,
              "invalid_input",
              "upload.contentBase64 must be valid base64"
            );
          }
          const decoded = Buffer.from(compactBase64, "base64");
          upload = { filename, bytes: new Uint8Array(decoded) };
        }
        const view = await options.evaluation.evaluateNow(sessionKey, {
          ...(mode === undefined ? {} : { mode }),
          ...(upload === undefined ? {} : { upload }),
        });
        return { status: 200, body: view };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/voxel-map/summary`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        if (options.backups?.isUnderMaintenance(sessionKey) === true) {
          throw new HttpError(
            409,
            "maintenance_in_progress",
            `session ${sessionKey} is currently undergoing backup or restore`
          );
        }
        const state = await requireSession(sessionKey);
        const entry =
          catalog.get(state.packageId, state.adapterVersion) ??
          catalog.get(state.packageId);
        if (entry === undefined) {
          throw new HttpError(
            404,
            "package_not_found",
            "the Session package is no longer in the catalog"
          );
        }
        try {
          const dbPath = resolveSessionVoxelDbPath(
            dataDir,
            entry.adapterId,
            state.sessionKey
          );
          const summary = await readSessionVoxelSummary(
            dbPath,
            `${state.sessionKey} · spatial.sqlite`
          );
          const workspaces = await readSessionWorkspaces(state.sessionKey);
          const knownSpaces = summary.scopes.map((scope) => scope.dimension);
          return {
            status: 200,
            body: {
              ...summary,
              scopes: summary.scopes.map((scope) => {
                const anchorMarkers = workspaceAnchorMarkers(workspaces, {
                  worldId: scope.worldId,
                  dimension: scope.dimension,
                  knownSpaces,
                });
                const markers = [...(scope.markers ?? []), ...anchorMarkers];
                return markers.length === 0 ? scope : { ...scope, markers };
              }),
            },
          };
        } catch (error) {
          if (error instanceof VoxelMapReaderError) {
            throw error.toHttpError();
          }
          throw error;
        }
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/sessions/:sessionKey/voxel-map/region`,
      handler: async (context) => {
        const sessionKey = context.params["sessionKey"]!;
        if (options.backups?.isUnderMaintenance(sessionKey) === true) {
          throw new HttpError(
            409,
            "maintenance_in_progress",
            `session ${sessionKey} is currently undergoing backup or restore`
          );
        }
        const state = await requireSession(sessionKey);
        const entry =
          catalog.get(state.packageId, state.adapterVersion) ??
          catalog.get(state.packageId);
        if (entry === undefined) {
          throw new HttpError(
            404,
            "package_not_found",
            "the Session package is no longer in the catalog"
          );
        }
        const params = context.url.searchParams;
        const worldId = requiredStringParam(params, "worldId");
        const dimension = requiredStringParam(params, "dimension");
        const bounds = {
          minX: requiredIntegerParam(params, "minX"),
          maxX: requiredIntegerParam(params, "maxX"),
          minY: requiredIntegerParam(params, "minY"),
          maxY: requiredIntegerParam(params, "maxY"),
          minZ: requiredIntegerParam(params, "minZ"),
          maxZ: requiredIntegerParam(params, "maxZ"),
        };
        const rawPreset = params.get("limitPreset");
        if (
          rawPreset !== null &&
          rawPreset !== "standard" &&
          rawPreset !== "expanded"
        ) {
          throw new HttpError(
            400,
            "invalid_input",
            "query parameter limitPreset must be standard or expanded"
          );
        }
        try {
          const dbPath = resolveSessionVoxelDbPath(
            dataDir,
            entry.adapterId,
            state.sessionKey
          );
          const region = await readSessionVoxelRegion(dbPath, {
            worldId,
            dimension,
            bounds,
            ...(rawPreset === null ? {} : { limitPreset: rawPreset }),
          });
          const workspaces = await readSessionWorkspaces(state.sessionKey);
          const anchorMarkers = workspaceAnchorMarkers(workspaces, {
            worldId,
            dimension,
            knownSpaces: [dimension],
          }).filter(
            (marker) =>
              marker.pos.x >= bounds.minX &&
              marker.pos.x <= bounds.maxX &&
              marker.pos.y >= bounds.minY &&
              marker.pos.y <= bounds.maxY &&
              marker.pos.z >= bounds.minZ &&
              marker.pos.z <= bounds.maxZ
          );
          return {
            status: 200,
            body:
              anchorMarkers.length === 0
                ? region
                : { ...region, markers: [...region.markers, ...anchorMarkers] },
          };
        } catch (error) {
          if (error instanceof VoxelMapReaderError) {
            throw error.toHttpError();
          }
          throw error;
        }
      },
    },
    ...(options.backups === undefined
      ? []
      : (() => {
          const backups = options.backups;
          return [
            {
              method: "GET" as const,
              path: `${API_PREFIX}/sessions/:sessionKey/backups`,
              handler: async (context: Parameters<ControlRoute["handler"]>[0]) => {
                const sessionKey = context.params["sessionKey"]!;
                await requireSession(sessionKey);
                return {
                  status: 200,
                  body: await backups.listBackups(sessionKey),
                };
              },
            },
            {
              method: "POST" as const,
              path: `${API_PREFIX}/sessions/:sessionKey/backups`,
              handler: async (context: Parameters<ControlRoute["handler"]>[0]) => {
                const sessionKey = context.params["sessionKey"]!;
                await requireSession(sessionKey);
                const body =
                  context.body === undefined || context.body === null
                    ? {}
                    : objectBody(context.body);
                const label =
                  typeof body["label"] === "string" && body["label"].trim().length > 0
                    ? body["label"].trim()
                    : undefined;
                const includeTraces = body["includeTraces"] === true;
                const stopIfRunning = body["stopIfRunning"] === true;
                const resumeAfter = body["resumeAfter"] === true;
                const result = await backups.createBackup(sessionKey, {
                  kind: "manual",
                  ...(label === undefined ? {} : { label }),
                  includeTraces,
                  stopIfRunning,
                  resumeAfter,
                });
                return { status: 201, body: result };
              },
            },
            {
              method: "POST" as const,
              path: `${API_PREFIX}/sessions/:sessionKey/backups/:backupId/restore`,
              handler: async (context: Parameters<ControlRoute["handler"]>[0]) => {
                const sessionKey = context.params["sessionKey"]!;
                const backupId = context.params["backupId"]!;
                await requireSession(sessionKey);
                const body =
                  context.body === undefined || context.body === null
                    ? {}
                    : objectBody(context.body);
                const result = await backups.restoreBackup(sessionKey, backupId, {
                  stopIfRunning: body["stopIfRunning"] === true,
                  resumeAfter: body["resumeAfter"] === true,
                  restoreSharedMemory: body["restoreSharedMemory"] === true,
                });
                const updatedState = await service.get(sessionKey);
                if (updatedState !== null) {
                  void Promise.resolve(
                    options.onSessionState?.(updatedState, "restore_backup")
                  ).catch(() => undefined);
                }
                return { status: 200, body: result };
              },
            },
            {
              method: "POST" as const,
              path: `${API_PREFIX}/sessions/:sessionKey/backups/:backupId/clone`,
              handler: async (context: Parameters<ControlRoute["handler"]>[0]) => {
                const sessionKey = context.params["sessionKey"]!;
                const backupId = context.params["backupId"]!;
                await requireSession(sessionKey);
                const body =
                  context.body === undefined ? {} : objectBody(context.body);
                const targetSessionKey =
                  typeof body["targetSessionKey"] === "string" &&
                  body["targetSessionKey"].trim().length > 0
                    ? body["targetSessionKey"].trim()
                    : undefined;
                const targetWorldKey =
                  typeof body["targetWorldKey"] === "string" &&
                  body["targetWorldKey"].trim().length > 0
                    ? body["targetWorldKey"].trim()
                    : undefined;
                const result = await backups.cloneFromBackup(sessionKey, backupId, {
                  ...(targetSessionKey === undefined ? {} : { targetSessionKey }),
                  ...(targetWorldKey === undefined ? {} : { targetWorldKey }),
                  ...(body["connectionOverride"] === undefined
                    ? {}
                    : { connectionOverride: body["connectionOverride"] }),
                  startCloned: body["startCloned"] === true,
                });
                const clonedState = await service.get(result.clonedSessionKey);
                if (clonedState !== null) {
                  void Promise.resolve(
                    options.onSessionState?.(clonedState, "clone_from_backup")
                  ).catch(() => undefined);
                }
                return { status: 201, body: result };
              },
            },
            {
              method: "DELETE" as const,
              path: `${API_PREFIX}/sessions/:sessionKey/backups/:backupId`,
              handler: async (context: Parameters<ControlRoute["handler"]>[0]) => {
                const sessionKey = context.params["sessionKey"]!;
                const backupId = context.params["backupId"]!;
                await requireSession(sessionKey);
                const deleted = await backups.deleteBackup(sessionKey, backupId);
                if (!deleted) {
                  throw new HttpError(
                    404,
                    "not_found",
                    `backup ${backupId} not found for session ${sessionKey}`
                  );
                }
                return { status: 200, body: { deleted: true, backupId } };
              },
            },
            {
              method: "POST" as const,
              path: `${API_PREFIX}/sessions/:sessionKey/migration/plan`,
              handler: async (context: Parameters<ControlRoute["handler"]>[0]) => {
                const sessionKey = context.params["sessionKey"]!;
                await requireSession(sessionKey);
                const body = objectBody(context.body);
                const targetVersion = requiredString(
                  body["targetVersion"],
                  "targetVersion"
                );
                const mode = body["mode"];
                if (mode !== "in_place" && mode !== "clone") {
                  throw new HttpError(
                    400,
                    "invalid_input",
                    'mode must be "in_place" or "clone"'
                  );
                }
                const plan = await backups.planMigration(sessionKey, {
                  targetVersion,
                  mode,
                });
                return { status: 200, body: plan };
              },
            },
            {
              method: "POST" as const,
              path: `${API_PREFIX}/sessions/:sessionKey/migration/execute`,
              handler: async (context: Parameters<ControlRoute["handler"]>[0]) => {
                const sessionKey = context.params["sessionKey"]!;
                await requireSession(sessionKey);
                const body = objectBody(context.body);
                const targetVersion = requiredString(
                  body["targetVersion"],
                  "targetVersion"
                );
                const mode = body["mode"];
                if (mode !== "in_place" && mode !== "clone") {
                  throw new HttpError(
                    400,
                    "invalid_input",
                    'mode must be "in_place" or "clone"'
                  );
                }
                const targetSessionKey =
                  typeof body["targetSessionKey"] === "string" &&
                  body["targetSessionKey"].trim().length > 0
                    ? body["targetSessionKey"].trim()
                    : undefined;
                const targetWorldKey =
                  typeof body["targetWorldKey"] === "string" &&
                  body["targetWorldKey"].trim().length > 0
                    ? body["targetWorldKey"].trim()
                    : undefined;
                const result = await backups.executeMigration(sessionKey, {
                  targetVersion,
                  mode,
                  stopIfRunning: body["stopIfRunning"] === true,
                  resumeAfter: body["resumeAfter"] === true,
                  includeTraces: body["includeTraces"] === true,
                  ...(targetSessionKey === undefined ? {} : { targetSessionKey }),
                  ...(targetWorldKey === undefined ? {} : { targetWorldKey }),
                  ...(body["connectionOverride"] === undefined
                    ? {}
                    : { connectionOverride: body["connectionOverride"] }),
                  startCloned: body["startCloned"] === true,
                });
                const notifyKey =
                  result.mode === "clone" ? result.clonedSessionKey : sessionKey;
                const updatedState = await service.get(notifyKey);
                if (updatedState !== null) {
                  void Promise.resolve(
                    options.onSessionState?.(
                      updatedState,
                      result.mode === "clone" ? "clone" : "migrate"
                    )
                  ).catch(() => undefined);
                }
                return {
                  status: result.mode === "clone" ? 201 : 200,
                  body: result,
                };
              },
            },
          ] satisfies ControlRoute[];
        })()),
  ];
}
