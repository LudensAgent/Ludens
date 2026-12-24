/**
 * Typed REST boundary for the control plane.
 *
 * Every request through this module carries the in-memory bearer token and
 * state-changing requests carry an `Idempotency-Key`. Responses are parsed
 * once here; pages receive typed wire views and never build URLs themselves.
 *
 * Success payloads are validated at this boundary; pages receive typed wire
 * views and never build URLs themselves.
 */

import type {
  AdapterOperationAccepted,
  AffectVectorView,
  AgentProfileDraftView,
  AgentProfileView,
  AgendaListResponse,
  AuditPageResponse,
  CatalogEntryView,
  CloneFromBackupResultView,
  ConnectionSchemaResponse,
  CreateSessionBackupResultView,
  ExecuteSessionMigrationResultView,
  ExecutionView,
  HealthResponse,
  LlmTraceDetailView,
  LlmTraceSummaryView,
  PackageDetailView,
  PackageLifecycleEventView,
  Paginated,
  PlanOutcomeView,
  ProviderCheckResultWire,
  ProviderDraftWireView,
  ProviderWireView,
  ReflexActivityResponse,
  RestoreSessionBackupResultView,
  RunDetailView,
  RunView,
  SessionAffectStatusView,
  SessionBackupListView,
  SessionBlueprintDetailView,
  SessionBlueprintsListView,
  SessionDetailView,
  SessionEvaluationView,
  SessionMigrationPlanView,
  SessionSpecView,
  SessionStateView,
  SkillActivityResponse,
  SkillMetricsResponse,
  SkillSummaryView,
  StandingOrderView,
  StreamTicketResponse,
  TokenUsageBucketMinutesView,
  TokenUsageQueryResponse,
  TokenUsageSettingsView,
  VoxelDatabaseSummaryView,
  VoxelRegionDataView,
  VoxelRegionQueryView,
  WorldStateView,
} from "@ludensagent/control-plane/api-types";
import { API_PREFIX } from "@ludensagent/web/api/contract";
import {
  parseAffectResponse,
  parseAffectUpdateResponse,
  parseAgendaList,
  parseAuditPage,
  parseLlmTraceDetail,
  parseLlmTraceList,
  parseCatalogEntry,
  parseCloneFromBackupResult,
  parseConnectionSchema,
  parseCreateSessionBackupResult,
  parseDefaultVersionResult,
  parseDeleteSessionBackupResult,
  parseExecuteSessionMigrationResult,
  parseExecution,
  parseHealth,
  parseInterrupt,
  parseMessageAccepted,
  parseNextMode,
  parseOperationAccepted,
  parseOperationRecord,
  parsePackageDetail,
  parsePaginated,
  parsePlanResponse,
  parseProfile,
  parseProvider,
  parseProviderCheck,
  parseReflex,
  parseReflexActivity,
  parseRemoved,
  parseRestoreSessionBackupResult,
  parseRun,
  parseRunDetail,
  parseSessionBackupList,
  parseSessionBlueprintDetail,
  parseSessionEvaluation,
  parseSessionBlueprintsList,
  parseSessionDetail,
  parseSessionMigrationPlan,
  parseSessionState,
  parseSkill,
  parseSkillActivity,
  parseSkillMetrics,
  parseTicket,
  parseTokenUsageClear,
  parseTokenUsageQuery,
  parseTokenUsageSettings,
  parseVoxelDatabaseSummary,
  parseVoxelRegionData,
  parseWorkspace,
  parseWorld,
} from "@ludensagent/web/api/validate";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

export type TicketResponse = StreamTicketResponse;

export interface PageOptions {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface SkillMetricsQuery {
  readonly scope?: "all" | "current";
  readonly runId?: string;
  readonly failureLimit?: number;
}

export interface AgendaListQuery {
  readonly status?: "all" | "open" | "active" | "done" | "dropped";
  readonly limit?: number;
}

export interface TokenUsageQueryOptions {
  readonly scope?: "all" | "session";
  readonly sessionKey?: string;
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly granularityMinutes?: TokenUsageBucketMinutesView;
}

export interface RequestOptions {
  readonly signal?: AbortSignal;
  /** Overrides the stored credential for this request (used by login). */
  readonly token?: string;
}

export interface WriteOptions extends RequestOptions {
  /** Reused when retrying the same logical operation. */
  readonly idempotencyKey?: string;
}

export type RequestCallOptions = RequestOptions;

export interface ApiClientOptions {
  readonly baseUrl?: string;
  readonly getToken?: () => string | null;
  readonly fetch?: typeof fetch;
  readonly generateIdempotencyKey?: () => string;
  /** Called once per 401 so the shell can clear the credential and views. */
  readonly onUnauthorized?: () => void;
}

export interface ProfileSecretInput {
  readonly apiKey?: string;
}

export interface ProviderSecretInput {
  readonly apiKey?: string;
}

/** Mutable Session fields. Identity fields are fixed by the Session route. */
export type SessionUpdateView = Partial<
  Pick<
    SessionSpecView,
    | "connection"
    | "brief"
    | "limits"
    | "grants"
    | "driver"
    | "debug"
    | "affect"
    | "actionThought"
    | "supervision"
    | "retrospective"
  >
>;

export interface ApiClient {
  health(options?: RequestOptions): Promise<HealthResponse>;

  listAdapters(
    page?: PageOptions,
    options?: RequestOptions
  ): Promise<Paginated<CatalogEntryView>>;
  getAdapter(
    packageId: string,
    options?: RequestOptions & { readonly version?: string }
  ): Promise<PackageDetailView>;
  planAdapter(
    packageId: string,
    options?: RequestOptions & { readonly version?: string }
  ): Promise<{ readonly plan: PlanOutcomeView }>;
  connectionSchema(
    packageId: string,
    options?: RequestOptions & { readonly version?: string }
  ): Promise<ConnectionSchemaResponse>;
  installAdapter(
    packageId: string,
    options?: WriteOptions & { readonly version?: string }
  ): Promise<AdapterOperationAccepted>;
  enableAdapter(
    packageId: string,
    options?: WriteOptions & { readonly version?: string }
  ): Promise<AdapterOperationAccepted>;
  disableAdapter(
    packageId: string,
    options?: WriteOptions & { readonly version?: string }
  ): Promise<AdapterOperationAccepted>;
  uninstallAdapter(
    packageId: string,
    options?: WriteOptions & { readonly version?: string }
  ): Promise<AdapterOperationAccepted>;
  upgradeAdapter(
    packageId: string,
    options?: WriteOptions & { readonly version?: string }
  ): Promise<AdapterOperationAccepted>;
  retryAdapter(
    packageId: string,
    options?: WriteOptions & { readonly version?: string }
  ): Promise<AdapterOperationAccepted>;
  setDefaultAdapterVersion(
    packageId: string,
    version: string,
    options?: WriteOptions
  ): Promise<{ readonly packageId: string; readonly defaultVersion: string }>;
  getOperation(
    operationId: string,
    options?: RequestOptions
  ): Promise<PackageLifecycleEventView>;

  listProviders(
    page?: PageOptions,
    options?: RequestOptions
  ): Promise<Paginated<ProviderWireView>>;
  getProvider(
    providerId: string,
    options?: RequestOptions
  ): Promise<ProviderWireView>;
  createProvider(
    provider: ProviderDraftWireView,
    secret?: ProviderSecretInput,
    options?: WriteOptions
  ): Promise<ProviderWireView>;
  updateProvider(
    providerId: string,
    revision: number,
    provider: ProviderDraftWireView,
    secret?: ProviderSecretInput,
    options?: WriteOptions
  ): Promise<ProviderWireView>;
  deleteProvider(
    providerId: string,
    revision?: number,
    options?: WriteOptions
  ): Promise<{ readonly removed: boolean }>;
  checkProvider(
    providerId: string,
    model: string,
    options?: WriteOptions
  ): Promise<ProviderCheckResultWire>;

  listProfiles(
    page?: PageOptions,
    options?: RequestOptions
  ): Promise<Paginated<AgentProfileView>>;
  getProfile(
    profileId: string,
    options?: RequestOptions
  ): Promise<AgentProfileView>;
  createProfile(
    profile: AgentProfileDraftView,
    secret?: ProfileSecretInput,
    options?: WriteOptions
  ): Promise<AgentProfileView>;
  updateProfile(
    profileId: string,
    revision: number,
    profile: AgentProfileDraftView,
    secret?: ProfileSecretInput,
    options?: WriteOptions
  ): Promise<AgentProfileView>;
  deleteProfile(
    profileId: string,
    revision?: number,
    options?: WriteOptions
  ): Promise<{ readonly removed: boolean }>;

  listSessions(
    page?: PageOptions,
    options?: RequestOptions
  ): Promise<Paginated<SessionStateView>>;
  createSession(
    session: SessionSpecView,
    options?: WriteOptions
  ): Promise<SessionStateView>;
  getSession(
    sessionKey: string,
    options?: RequestOptions
  ): Promise<SessionDetailView>;
  updateSession(
    sessionKey: string,
    revision: number | undefined,
    session: SessionUpdateView,
    options?: WriteOptions
  ): Promise<SessionStateView>;
  deleteSession(
    sessionKey: string,
    options?: WriteOptions
  ): Promise<{ readonly removed: boolean }>;
  listLlmTraces(
    sessionKey: string,
    limit?: number,
    options?: RequestOptions
  ): Promise<{ readonly items: readonly LlmTraceSummaryView[] }>;
  getLlmTrace(
    sessionKey: string,
    callId: string,
    options?: RequestOptions
  ): Promise<LlmTraceDetailView>;
  startSession(
    sessionKey: string,
    options?: WriteOptions
  ): Promise<SessionStateView>;
  pauseSession(
    sessionKey: string,
    interrupt?: boolean,
    options?: WriteOptions
  ): Promise<SessionStateView>;
  resumeSession(
    sessionKey: string,
    options?: WriteOptions
  ): Promise<SessionStateView>;
  stopSession(
    sessionKey: string,
    options?: WriteOptions
  ): Promise<SessionStateView>;
  sendSessionMessage(
    sessionKey: string,
    content: string,
    options?: WriteOptions & { readonly interrupt?: boolean }
  ): Promise<{
    readonly accepted: boolean;
    readonly trigger: string;
    readonly annotation?: string;
    readonly interruptedRunId?: string;
  }>;
  setNextMode(
    sessionKey: string,
    mode: "fast" | "deliberate",
    reason?: string,
    options?: WriteOptions
  ): Promise<{ readonly mode: string }>;
  interruptSession(
    sessionKey: string,
    reason?: string,
    options?: WriteOptions
  ): Promise<{ readonly interrupted: boolean; readonly runId: string }>;

  listRuns(
    sessionKey: string,
    page?: PageOptions,
    options?: RequestOptions
  ): Promise<Paginated<RunView>>;
  getRun(
    sessionKey: string,
    runId: string,
    options?: RequestOptions
  ): Promise<RunDetailView>;
  listExecutions(
    sessionKey: string,
    page?: PageOptions,
    options?: RequestOptions
  ): Promise<Paginated<ExecutionView>>;
  getWorld(
    sessionKey: string,
    options?: RequestOptions
  ): Promise<WorldStateView>;
  listSkills(
    sessionKey: string,
    page?: PageOptions,
    options?: RequestOptions
  ): Promise<Paginated<SkillSummaryView>>;
  getSkillActivity(
    sessionKey: string,
    options?: RequestOptions
  ): Promise<SkillActivityResponse>;
  getSkillMetrics(
    sessionKey: string,
    query?: SkillMetricsQuery,
    options?: RequestOptions
  ): Promise<SkillMetricsResponse>;
  getWorkspace(
    sessionKey: string,
    options?: RequestOptions
  ): Promise<ReturnType<typeof parseWorkspace>>;
  getAgenda(
    sessionKey: string,
    query?: AgendaListQuery,
    options?: RequestOptions
  ): Promise<AgendaListResponse>;
  getAffect(
    sessionKey: string,
    options?: RequestOptions
  ): Promise<{ readonly affect: SessionAffectStatusView | null }>;
  updateAffect(
    sessionKey: string,
    vector: Partial<AffectVectorView>,
    options?: WriteOptions
  ): Promise<{ readonly affect: SessionAffectStatusView }>;
  listReflexes(
    sessionKey: string,
    page?: PageOptions,
    options?: RequestOptions
  ): Promise<Paginated<StandingOrderView>>;
  getReflexActivity(
    sessionKey: string,
    options?: RequestOptions
  ): Promise<ReflexActivityResponse>;
  getSessionVoxelSummary(
    sessionKey: string,
    options?: RequestOptions
  ): Promise<VoxelDatabaseSummaryView>;
  listSessionBlueprints(sessionKey: string, options?: RequestCallOptions): Promise<SessionBlueprintsListView>;
  getSessionBlueprint(sessionKey: string, blueprintId: string, options?: RequestCallOptions): Promise<SessionBlueprintDetailView>;
  getSessionEvaluation(
    sessionKey: string,
    options?: RequestOptions
  ): Promise<SessionEvaluationView>;
  runSessionEvaluation(
    sessionKey: string,
    body?: {
      readonly mode?: "auto" | "save_file" | "live_memory";
      readonly upload?: {
        readonly filename: string;
        readonly contentBase64: string;
      };
    },
    options?: WriteOptions
  ): Promise<SessionEvaluationView>;
  getSessionVoxelRegion(
    sessionKey: string,
    query: VoxelRegionQueryView,
    options?: RequestOptions
  ): Promise<VoxelRegionDataView>;

  listSessionBackups(
    sessionKey: string,
    options?: RequestOptions
  ): Promise<SessionBackupListView>;
  createSessionBackup(
    sessionKey: string,
    body?: {
      readonly label?: string;
      readonly includeTraces?: boolean;
      readonly stopIfRunning?: boolean;
      readonly resumeAfter?: boolean;
    },
    options?: WriteOptions
  ): Promise<CreateSessionBackupResultView>;
  restoreSessionBackup(
    sessionKey: string,
    backupId: string,
    body?: {
      readonly stopIfRunning?: boolean;
      readonly resumeAfter?: boolean;
      readonly restoreSharedMemory?: boolean;
    },
    options?: WriteOptions
  ): Promise<RestoreSessionBackupResultView>;
  cloneSessionFromBackup(
    sessionKey: string,
    backupId: string,
    body?: {
      readonly targetSessionKey?: string;
      readonly targetWorldKey?: string;
      readonly connectionOverride?: unknown;
      readonly startCloned?: boolean;
    },
    options?: WriteOptions
  ): Promise<CloneFromBackupResultView>;
  deleteSessionBackup(
    sessionKey: string,
    backupId: string,
    options?: WriteOptions
  ): Promise<{ readonly deleted: true; readonly backupId: string }>;
  planSessionMigration(
    sessionKey: string,
    body: {
      readonly targetVersion: string;
      readonly mode: "in_place" | "clone";
    },
    options?: WriteOptions
  ): Promise<SessionMigrationPlanView>;
  executeSessionMigration(
    sessionKey: string,
    body: {
      readonly targetVersion: string;
      readonly mode: "in_place" | "clone";
      readonly stopIfRunning?: boolean;
      readonly resumeAfter?: boolean;
      readonly includeTraces?: boolean;
      readonly targetSessionKey?: string;
      readonly targetWorldKey?: string;
      readonly connectionOverride?: unknown;
      readonly startCloned?: boolean;
    },
    options?: WriteOptions
  ): Promise<ExecuteSessionMigrationResultView>;

  listAudit(
    page?: PageOptions,
    options?: RequestOptions
  ): Promise<AuditPageResponse>;

  getTokenUsageSettings(
    options?: RequestOptions
  ): Promise<TokenUsageSettingsView>;
  updateTokenUsageSettings(
    patch: Partial<TokenUsageSettingsView>,
    options?: WriteOptions
  ): Promise<TokenUsageSettingsView>;
  getTokenUsage(
    query?: TokenUsageQueryOptions,
    options?: RequestOptions
  ): Promise<TokenUsageQueryResponse>;
  clearTokenUsage(
    sessionKey?: string,
    options?: WriteOptions
  ): Promise<{ readonly cleared: true; readonly deleted: number; readonly sessionKey?: string }>;

  issueStreamTicket(
    sessions: readonly string[],
    options?: WriteOptions
  ): Promise<TicketResponse>;
}

function queryString(
  entries: Readonly<Record<string, string | number | undefined>>
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) {
      query.set(key, String(value));
    }
  }
  const text = query.toString();
  return text.length === 0 ? "" : `?${text}`;
}

function pageValues(page: PageOptions | undefined): {
  limit?: number;
  cursor?: string;
} {
  return {
    ...(page?.limit === undefined ? {} : { limit: page.limit }),
    ...(page?.cursor === undefined || page.cursor.length === 0
      ? {}
      : { cursor: page.cursor }),
  };
}

function errorFromBody(
  status: number,
  body: unknown
): ApiError {
  if (typeof body === "object" && body !== null && "error" in body) {
    const error = (body as { error?: unknown }).error;
    if (typeof error === "object" && error !== null) {
      const code = (error as { code?: unknown }).code;
      const message = (error as { message?: unknown }).message;
      const details = (error as { details?: unknown }).details;
      if (typeof code === "string") {
        return new ApiError(
          status,
          code,
          typeof message === "string" ? message : code,
          details
        );
      }
    }
  }
  return new ApiError(
    status,
    "invalid_response",
    `the control plane returned status ${status}`
  );
}

function defaultIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `console-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function adapterLifecyclePath(
  packageId: string,
  action: "install" | "enable" | "disable" | "uninstall" | "upgrade" | "retry",
  version?: string
): string {
  const base = `${API_PREFIX}/adapters/${encodeURIComponent(packageId)}`;
  return version === undefined
    ? `${base}/${action}`
    : `${base}/versions/${encodeURIComponent(version)}/${action}`;
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const baseUrl = options.baseUrl ?? "";
  const getToken = options.getToken ?? (() => null);
  const fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const generateKey = options.generateIdempotencyKey ?? defaultIdempotencyKey;

  const request = async <T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    parse: (body: unknown) => T,
    input: {
      readonly body?: unknown;
      readonly query?: string;
      readonly signal?: AbortSignal;
      readonly token?: string;
      readonly idempotencyKey?: string;
    } = {}
  ): Promise<T> => {
    const headers: Record<string, string> = {
      accept: "application/json",
    };
    const token = input.token ?? getToken();
    if (token !== null && token.length > 0) {
      headers.authorization = `Bearer ${token}`;
    }
    if (input.body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (method !== "GET") {
      headers["idempotency-key"] = input.idempotencyKey ?? generateKey();
    }

    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}${input.query ?? ""}`, {
        method,
        headers,
        ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        throw error;
      }
      throw new ApiError(
        0,
        "network_error",
        error instanceof Error ? error.message : String(error)
      );
    }

    const text = await response.text();
    let parsed: unknown;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new ApiError(
          response.status,
          "invalid_response",
          "the control plane returned malformed JSON"
        );
      }
    }
    if (!response.ok) {
      if (response.status === 401) {
        options.onUnauthorized?.();
      }
      throw errorFromBody(response.status, parsed);
    }
    try {
      return parse(parsed);
    } catch (error) {
      throw new ApiError(
        response.status,
        "invalid_response",
        error instanceof Error ? error.message : String(error)
      );
    }
  };

  const readOptions = (options: RequestOptions | undefined) => ({
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
    ...(options?.token === undefined ? {} : { token: options.token }),
  });
  const writeOptions = (options: WriteOptions | undefined) => ({
    ...readOptions(options),
    ...(options?.idempotencyKey === undefined
      ? {}
      : { idempotencyKey: options.idempotencyKey }),
  });
  const pageQuery = (page: PageOptions | undefined): string =>
    queryString(pageValues(page));

  return {
    health(options) {
      return request<HealthResponse>(
        "GET",
        `${API_PREFIX}/health`,
        parseHealth,
        readOptions(options)
      );
    },

    listAdapters(page, options) {
      return request<Paginated<CatalogEntryView>>(
        "GET",
        `${API_PREFIX}/adapters`,
        parsePaginated(parseCatalogEntry),
        { ...readOptions(options), query: pageQuery(page) }
      );
    },
    getAdapter(packageId, options) {
      return request<PackageDetailView>(
        "GET",
        `${API_PREFIX}/adapters/${encodeURIComponent(packageId)}`,
        parsePackageDetail,
        {
          ...readOptions(options),
          ...(options?.version === undefined
            ? {}
            : { query: queryString({ version: options.version }) }),
        }
      );
    },
    planAdapter(packageId, options) {
      return request<{ plan: PlanOutcomeView }>(
        "POST",
        `${API_PREFIX}/adapters/${encodeURIComponent(packageId)}/plan`,
        parsePlanResponse,
        {
          ...writeOptions(options),
          ...(options?.version === undefined
            ? {}
            : { query: queryString({ version: options.version }) }),
        }
      );
    },
    connectionSchema(packageId, options) {
      return request<ConnectionSchemaResponse>(
        "GET",
        `${API_PREFIX}/adapters/${encodeURIComponent(packageId)}/connection-schema`,
        parseConnectionSchema,
        {
          ...readOptions(options),
          ...(options?.version === undefined
            ? {}
            : { query: queryString({ version: options.version }) }),
        }
      );
    },
    installAdapter(packageId, options) {
      return request<AdapterOperationAccepted>(
        "POST",
        adapterLifecyclePath(packageId, "install", options?.version),
        parseOperationAccepted,
        writeOptions(options)
      );
    },
    enableAdapter(packageId, options) {
      return request<AdapterOperationAccepted>(
        "POST",
        adapterLifecyclePath(packageId, "enable", options?.version),
        parseOperationAccepted,
        writeOptions(options)
      );
    },
    disableAdapter(packageId, options) {
      return request<AdapterOperationAccepted>(
        "POST",
        adapterLifecyclePath(packageId, "disable", options?.version),
        parseOperationAccepted,
        writeOptions(options)
      );
    },
    uninstallAdapter(packageId, options) {
      return request<AdapterOperationAccepted>(
        "POST",
        adapterLifecyclePath(packageId, "uninstall", options?.version),
        parseOperationAccepted,
        writeOptions(options)
      );
    },
    upgradeAdapter(packageId, options) {
      return request<AdapterOperationAccepted>(
        "POST",
        adapterLifecyclePath(packageId, "upgrade", options?.version),
        parseOperationAccepted,
        writeOptions(options)
      );
    },
    retryAdapter(packageId, options) {
      return request<AdapterOperationAccepted>(
        "POST",
        adapterLifecyclePath(packageId, "retry", options?.version),
        parseOperationAccepted,
        writeOptions(options)
      );
    },
    setDefaultAdapterVersion(packageId, version, options) {
      return request<{ readonly packageId: string; readonly defaultVersion: string }>(
        "POST",
        `${API_PREFIX}/adapters/${encodeURIComponent(packageId)}/default-version`,
        parseDefaultVersionResult,
        { ...writeOptions(options), body: { version } }
      );
    },
    getOperation(operationId, options) {
      return request<PackageLifecycleEventView>(
        "GET",
        `${API_PREFIX}/operations/${encodeURIComponent(operationId)}`,
        parseOperationRecord,
        readOptions(options)
      );
    },

    listProviders(page, options) {
      return request<Paginated<ProviderWireView>>(
        "GET",
        `${API_PREFIX}/providers`,
        parsePaginated(parseProvider),
        { ...readOptions(options), query: pageQuery(page) }
      );
    },
    getProvider(providerId, options) {
      return request<ProviderWireView>(
        "GET",
        `${API_PREFIX}/providers/${encodeURIComponent(providerId)}`,
        parseProvider,
        readOptions(options)
      );
    },
    createProvider(provider, secret, options) {
      return request<ProviderWireView>(
        "POST",
        `${API_PREFIX}/providers`,
        parseProvider,
        {
          ...writeOptions(options),
          body: { provider, ...(secret === undefined ? {} : { secret }) },
        }
      );
    },
    updateProvider(providerId, revision, provider, secret, options) {
      return request<ProviderWireView>(
        "PUT",
        `${API_PREFIX}/providers/${encodeURIComponent(providerId)}`,
        parseProvider,
        {
          ...writeOptions(options),
          body: {
            revision,
            provider,
            ...(secret === undefined ? {} : { secret }),
          },
        }
      );
    },
    deleteProvider(providerId, revision, options) {
      return request<{ removed: boolean }>(
        "DELETE",
        `${API_PREFIX}/providers/${encodeURIComponent(providerId)}`,
        parseRemoved,
        {
          ...writeOptions(options),
          query: queryString({ revision }),
        }
      );
    },
    checkProvider(providerId, model, options) {
      return request<ProviderCheckResultWire>(
        "POST",
        `${API_PREFIX}/providers/${encodeURIComponent(providerId)}/check`,
        parseProviderCheck,
        { ...writeOptions(options), body: { model } }
      );
    },

    listProfiles(page, options) {
      return request<Paginated<AgentProfileView>>(
        "GET",
        `${API_PREFIX}/profiles`,
        parsePaginated(parseProfile),
        { ...readOptions(options), query: pageQuery(page) }
      );
    },
    getProfile(profileId, options) {
      return request<AgentProfileView>(
        "GET",
        `${API_PREFIX}/profiles/${encodeURIComponent(profileId)}`,
        parseProfile,
        readOptions(options)
      );
    },
    createProfile(profile, secret, options) {
      return request<AgentProfileView>(
        "POST",
        `${API_PREFIX}/profiles`,
        parseProfile,
        {
          ...writeOptions(options),
          body: { profile, ...(secret === undefined ? {} : { secret }) },
        }
      );
    },
    updateProfile(profileId, revision, profile, secret, options) {
      return request<AgentProfileView>(
        "PUT",
        `${API_PREFIX}/profiles/${encodeURIComponent(profileId)}`,
        parseProfile,
        {
          ...writeOptions(options),
          body: {
            revision,
            profile,
            ...(secret === undefined ? {} : { secret }),
          },
        }
      );
    },
    deleteProfile(profileId, revision, options) {
      return request<{ removed: boolean }>(
        "DELETE",
        `${API_PREFIX}/profiles/${encodeURIComponent(profileId)}`,
        parseRemoved,
        {
          ...writeOptions(options),
          query: queryString({ revision }),
        }
      );
    },

    listSessions(page, options) {
      return request<Paginated<SessionStateView>>(
        "GET",
        `${API_PREFIX}/sessions`,
        parsePaginated(parseSessionState),
        { ...readOptions(options), query: pageQuery(page) }
      );
    },
    createSession(session, options) {
      return request<SessionStateView>(
        "POST",
        `${API_PREFIX}/sessions`,
        parseSessionState,
        {
          ...writeOptions(options),
          body: { session },
        }
      );
    },
    getSession(sessionKey, options) {
      return request<SessionDetailView>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}`,
        parseSessionDetail,
        readOptions(options)
      );
    },
    updateSession(sessionKey, revision, session, options) {
      return request<SessionStateView>(
        "PUT",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}`,
        parseSessionState,
        {
          ...writeOptions(options),
          body: {
            ...(revision === undefined ? {} : { revision }),
            session,
          },
        }
      );
    },
    deleteSession(sessionKey, options) {
      return request<{ removed: boolean }>(
        "DELETE",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}`,
        parseRemoved,
        writeOptions(options)
      );
    },
    listLlmTraces(sessionKey, limit, options) {
      return request<{ items: readonly LlmTraceSummaryView[] }>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/llm-traces${
          limit === undefined ? "" : `?limit=${limit}`
        }`,
        parseLlmTraceList,
        readOptions(options)
      );
    },
    getLlmTrace(sessionKey, callId, options) {
      return request<LlmTraceDetailView>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/llm-traces/${encodeURIComponent(callId)}`,
        parseLlmTraceDetail,
        readOptions(options)
      );
    },
    startSession(sessionKey, options) {
      return request<SessionStateView>(
        "POST",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/start`,
        parseSessionState,
        writeOptions(options)
      );
    },
    pauseSession(sessionKey, interrupt, options) {
      return request<SessionStateView>(
        "POST",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/pause`,
        parseSessionState,
        {
          ...writeOptions(options),
          body: interrupt === undefined ? {} : { interrupt },
        }
      );
    },
    resumeSession(sessionKey, options) {
      return request<SessionStateView>(
        "POST",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/resume`,
        parseSessionState,
        writeOptions(options)
      );
    },
    stopSession(sessionKey, options) {
      return request<SessionStateView>(
        "POST",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/stop`,
        parseSessionState,
        writeOptions(options)
      );
    },
    sendSessionMessage(sessionKey, content, options) {
      return request<{
        accepted: boolean;
        trigger: string;
        annotation?: string;
        interruptedRunId?: string;
      }>(
        "POST",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/messages`,
        parseMessageAccepted,
        {
          ...writeOptions(options),
          body: {
            content,
            ...(options?.interrupt === undefined
              ? {}
              : { interrupt: options.interrupt }),
          },
        }
      );
    },
    setNextMode(sessionKey, mode, reason, options) {
      return request<{ mode: string }>(
        "POST",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/next-mode`,
        parseNextMode,
        {
          ...writeOptions(options),
          body: {
            mode,
            ...(reason === undefined ? {} : { reason }),
          },
        }
      );
    },
    interruptSession(sessionKey, reason, options) {
      return request<{ interrupted: boolean; runId: string }>(
        "POST",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/interrupt`,
        parseInterrupt,
        {
          ...writeOptions(options),
          body: reason === undefined ? {} : { reason },
        }
      );
    },

    listRuns(sessionKey, page, options) {
      return request<Paginated<RunView>>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/runs`,
        parsePaginated(parseRun),
        { ...readOptions(options), query: pageQuery(page) }
      );
    },
    getRun(sessionKey, runId, options) {
      return request<RunDetailView>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/runs/${encodeURIComponent(runId)}`,
        parseRunDetail,
        readOptions(options)
      );
    },
    listExecutions(sessionKey, page, options) {
      return request<Paginated<ExecutionView>>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/executions`,
        parsePaginated(parseExecution),
        { ...readOptions(options), query: pageQuery(page) }
      );
    },
    getWorld(sessionKey, options) {
      return request<WorldStateView>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/world`,
        parseWorld,
        readOptions(options)
      );
    },
    listSkills(sessionKey, page, options) {
      return request<Paginated<SkillSummaryView>>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/skills`,
        parsePaginated(parseSkill),
        { ...readOptions(options), query: pageQuery(page) }
      );
    },
    getSkillActivity(sessionKey, options) {
      return request<SkillActivityResponse>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/skill-activity`,
        parseSkillActivity,
        readOptions(options)
      );
    },
    getSkillMetrics(sessionKey, query, options) {
      return request<SkillMetricsResponse>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/skill-metrics`,
        parseSkillMetrics,
        {
          ...readOptions(options),
          query: queryString({
            scope: query?.scope,
            runId: query?.runId,
            failureLimit: query?.failureLimit,
          }),
        }
      );
    },
    getWorkspace(sessionKey, options) {
      return request(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/workspace`,
        parseWorkspace,
        readOptions(options)
      );
    },
    getAgenda(sessionKey, query, options) {
      return request<AgendaListResponse>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/agenda`,
        parseAgendaList,
        {
          ...readOptions(options),
          query: queryString({
            status: query?.status,
            limit: query?.limit,
          }),
        }
      );
    },
    getAffect(sessionKey, options) {
      return request<{ affect: SessionAffectStatusView | null }>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/affect`,
        parseAffectResponse,
        readOptions(options)
      );
    },
    updateAffect(sessionKey, vector, options) {
      return request<{ affect: SessionAffectStatusView }>(
        "PUT",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/affect`,
        parseAffectUpdateResponse,
        {
          ...writeOptions(options),
          body: { vector },
        }
      );
    },
    listReflexes(sessionKey, page, options) {
      return request<Paginated<StandingOrderView>>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/reflexes`,
        parsePaginated(parseReflex),
        { ...readOptions(options), query: pageQuery(page) }
      );
    },
    getReflexActivity(sessionKey, options) {
      return request<ReflexActivityResponse>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/reflex-activity`,
        parseReflexActivity,
        readOptions(options)
      );
    },
    getSessionVoxelSummary(sessionKey, options) {
      return request<VoxelDatabaseSummaryView>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/voxel-map/summary`,
        parseVoxelDatabaseSummary,
        readOptions(options)
      );
    },
    listSessionBlueprints(sessionKey, options) {
      return request("GET", `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/blueprints`,
        parseSessionBlueprintsList, readOptions(options));
    },
    getSessionBlueprint(sessionKey, blueprintId, options) {
      return request("GET", `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/blueprints/${encodeURIComponent(blueprintId)}`,
        parseSessionBlueprintDetail, readOptions(options));
    },
    getSessionEvaluation(sessionKey, options) {
      return request<SessionEvaluationView>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/evaluation`,
        parseSessionEvaluation,
        readOptions(options)
      );
    },
    runSessionEvaluation(sessionKey, body = {}, options) {
      return request<SessionEvaluationView>(
        "POST",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/evaluation/run`,
        parseSessionEvaluation,
        {
          ...writeOptions(options),
          body,
        }
      );
    },
    getSessionVoxelRegion(sessionKey, query, options) {
      return request<VoxelRegionDataView>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/voxel-map/region`,
        parseVoxelRegionData,
        {
          ...readOptions(options),
          query: queryString({
            worldId: query.worldId,
            dimension: query.dimension,
            minX: query.bounds.minX,
            maxX: query.bounds.maxX,
            minY: query.bounds.minY,
            maxY: query.bounds.maxY,
            minZ: query.bounds.minZ,
            maxZ: query.bounds.maxZ,
            limitPreset: query.limitPreset,
          }),
        }
      );
    },

    listSessionBackups(sessionKey, options) {
      return request<SessionBackupListView>(
        "GET",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/backups`,
        parseSessionBackupList,
        readOptions(options)
      );
    },
    createSessionBackup(sessionKey, body, options) {
      return request<CreateSessionBackupResultView>(
        "POST",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/backups`,
        parseCreateSessionBackupResult,
        { ...writeOptions(options), body: body ?? {} }
      );
    },
    restoreSessionBackup(sessionKey, backupId, body, options) {
      return request<RestoreSessionBackupResultView>(
        "POST",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/backups/${encodeURIComponent(backupId)}/restore`,
        parseRestoreSessionBackupResult,
        { ...writeOptions(options), body: body ?? {} }
      );
    },
    cloneSessionFromBackup(sessionKey, backupId, body, options) {
      return request<CloneFromBackupResultView>(
        "POST",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/backups/${encodeURIComponent(backupId)}/clone`,
        parseCloneFromBackupResult,
        { ...writeOptions(options), body: body ?? {} }
      );
    },
    deleteSessionBackup(sessionKey, backupId, options) {
      return request<{ readonly deleted: true; readonly backupId: string }>(
        "DELETE",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/backups/${encodeURIComponent(backupId)}`,
        parseDeleteSessionBackupResult,
        writeOptions(options)
      );
    },
    planSessionMigration(sessionKey, body, options) {
      return request<SessionMigrationPlanView>(
        "POST",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/migration/plan`,
        parseSessionMigrationPlan,
        { ...writeOptions(options), body }
      );
    },
    executeSessionMigration(sessionKey, body, options) {
      return request<ExecuteSessionMigrationResultView>(
        "POST",
        `${API_PREFIX}/sessions/${encodeURIComponent(sessionKey)}/migration/execute`,
        parseExecuteSessionMigrationResult,
        { ...writeOptions(options), body }
      );
    },

    listAudit(page, options) {
      return request<AuditPageResponse>(
        "GET",
        `${API_PREFIX}/audit`,
        parseAuditPage,
        { ...readOptions(options), query: pageQuery(page) }
      );
    },

    getTokenUsageSettings(options) {
      return request<TokenUsageSettingsView>(
        "GET",
        `${API_PREFIX}/settings/token-usage`,
        parseTokenUsageSettings,
        readOptions(options)
      );
    },
    updateTokenUsageSettings(patch, options) {
      return request<TokenUsageSettingsView>(
        "PUT",
        `${API_PREFIX}/settings/token-usage`,
        parseTokenUsageSettings,
        { ...writeOptions(options), body: patch }
      );
    },
    getTokenUsage(query, options) {
      return request<TokenUsageQueryResponse>(
        "GET",
        `${API_PREFIX}/token-usage`,
        parseTokenUsageQuery,
        {
          ...readOptions(options),
          query: queryString({
            scope: query?.scope,
            sessionKey: query?.sessionKey,
            from: query?.fromMs,
            to: query?.toMs,
            granularity: query?.granularityMinutes,
          }),
        }
      );
    },
    clearTokenUsage(sessionKey, options) {
      return request<{ readonly cleared: true; readonly deleted: number; readonly sessionKey?: string }>(
        "DELETE",
        `${API_PREFIX}/token-usage`,
        parseTokenUsageClear,
        {
          ...writeOptions(options),
          query: queryString({ sessionKey }),
        }
      );
    },

    issueStreamTicket(sessions, options) {
      return request<TicketResponse>(
        "POST",
        `${API_PREFIX}/stream-ticket`,
        parseTicket,
        { ...writeOptions(options), body: { sessions } }
      );
    },
  };
}
