/**
 * Runtime validation for control-plane success payloads.
 *
 * The client validates each response at its owning boundary and passes typed
 * values inward. Only fields the console renders or acts on are required;
 * unknown extra fields are preserved for forward compatibility.
 */

import type {
  AdapterOperationAccepted,
  AffectVectorView,
  AgentProfileView,
  AgendaItemView,
  AgendaListResponse,
  AuditEntryBody,
  AuditPageResponse,
  BlueprintCellView,
  BlueprintDesignJobView,
  BlueprintRouteView,
  BlueprintSummaryItemView,
  CatalogEntryView,
  CloneFromBackupResultView,
  ConnectionSchemaResponse,
  CreateSessionBackupResultView,
  DriverStatusView,
  EvaluationDiagnosticView,
  EvaluationDimensionView,
  EvaluationEvaluatorMetaView,
  EvaluationHistoryPointView,
  EvaluationMetricView,
  EvaluationReportLocaleOverlayView,
  EvaluationReportView,
  ExecuteSessionMigrationResultView,
  ExecutionView,
  HealthResponse,
  HealthSessionSummary,
  InstallPlanView,
  LlmTraceDetailView,
  LlmTraceSummaryView,
  MemoryPartitionView,
  PackageDetailView,
  PackageLifecycleEventView,
  PackageRecordView,
  Paginated,
  PlanOutcomeView,
  ProviderCheckResultWire,
  ProviderWireView,
  ReasoningTemplateView,
  ReflexActivityResponse,
  ReflexConditionView,
  ReflexDesignJobStatusView,
  ReflexDesignJobView,
  ReflexOperatorView,
  RestoreSessionBackupResultView,
  RunDetailView,
  RunView,
  SessionAffectConfigView,
  SessionAffectStatusView,
  SessionBackupListView,
  SessionBackupSummaryView,
  SessionBlueprintDetailView,
  SessionBlueprintsListView,
  SessionDetailView,
  SessionEvaluationView,
  SessionMigrationPlanView,
  SessionRetrospectiveConfigView,
  SessionSpecView,
  SessionStateView,
  SkillActivityResponse,
  SkillAuthorJobView,
  SkillFailedInvocationView,
  SkillIrComparisonOperatorView,
  SkillIrConditionView,
  SkillIrDocumentView,
  SkillIrNodeView,
  SkillIrValueExpressionView,
  SkillLearningTriggerView,
  SkillManageCallView,
  SkillMetricCountsView,
  SkillMetricErrorCountView,
  SkillMetricRunView,
  SkillMetricSkillView,
  SkillMetricSourceView,
  SkillMetricsResponse,
  SkillRefView,
  SkillSummaryView,
  StandingOrderView,
  StehActionQualityView,
  StehETokBreakdownView,
  StehEpochBalanceView,
  StehPricingWeightsView,
  StehRawTokensView,
  StehSubagentUsageView,
  StreamTicketResponse,
  TimeIntervalView,
  TokenUsageBucketMinutesView,
  TokenUsageBucketView,
  TokenUsageModelBreakdownView,
  TokenUsageQueryResponse,
  TokenUsageSessionBreakdownView,
  TokenUsageSettingsView,
  TokenUsageTotalsView,
  TranscriptEntryView,
  VoxelBoundsView,
  VoxelCellEvidenceView,
  VoxelCellView,
  VoxelChunkTileView,
  VoxelDatabaseSummaryView,
  VoxelFactMarkerView,
  VoxelPathHeatCellView,
  VoxelRegionDataView,
  VoxelRegionQueryView,
  VoxelScopeSummaryView,
  VoxelVec3View,
  WorldStateView,
  WorkingContextView,
} from "@ludensagent/control-plane/api-types";

export class ResponseValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResponseValidationError";
  }
}

function fail(path: string, expected: string): never {
  throw new ResponseValidationError(`${path} must be ${expected}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown, path: string): Record<string, unknown> {
  return isRecord(value) ? value : fail(path, "an object");
}

function text(value: unknown, path: string): string {
  return typeof value === "string" ? value : fail(path, "a string");
}

function number(value: unknown, path: string): number {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : fail(path, "a finite number");
}

function boolean(value: unknown, path: string): boolean {
  return typeof value === "boolean" ? value : fail(path, "a boolean");
}

function array(value: unknown, path: string): readonly unknown[] {
  return Array.isArray(value) ? value : fail(path, "an array");
}

function optionalText(
  value: unknown,
  path: string
): string | undefined {
  return value === undefined ? undefined : text(value, path);
}

function nullable<T>(
  value: unknown,
  path: string,
  parse: (input: unknown, path: string) => T
): T | null {
  return value === null ? null : parse(value, path);
}

function optional<T>(value: unknown, path: string, parse: (value: unknown, path: string) => T) {
  return value === undefined ? undefined : parse(value, path);
}

function parseArray<T>(
  value: unknown,
  path: string,
  parse: (input: unknown, path: string) => T
): readonly T[] {
  return array(value, path).map((item, index) =>
    parse(item, `${path}[${index}]`)
  );
}

function optionalArray<T>(
  value: unknown,
  path: string,
  parse: (value: unknown, path: string) => T
): readonly T[] | undefined {
  return value === undefined ? undefined : parseArray(value, path, parse);
}

function optionalStringArray(
  value: unknown,
  path: string
): readonly string[] | undefined {
  return optionalArray(value, path, text);
}

function oneOf<T extends string>(
  value: unknown,
  path: string,
  allowed: readonly T[]
): T {
  const parsed = text(value, path);
  if (!(allowed as readonly string[]).includes(parsed)) {
    fail(path, `one of ${allowed.join(", ")}`);
  }
  return parsed as T;
}

function parseRecord(value: unknown, path: string): Record<string, unknown> {
  return object(value, path);
}

function parseHealthSession(
  value: unknown,
  path: string
): HealthSessionSummary {
  const entry = object(value, path);
  return {
    sessionKey: text(entry["sessionKey"], `${path}.sessionKey`),
    phase: text(entry["phase"], `${path}.phase`),
    packageId: text(entry["packageId"], `${path}.packageId`),
  };
}

export function parseHealth(value: unknown): HealthResponse {
  const entry = object(value, "health");
  if (entry["status"] !== "ok") {
    fail("health.status", '"ok"');
  }
  return {
    status: "ok",
    version: text(entry["version"], "health.version"),
    uptimeMs: number(entry["uptimeMs"], "health.uptimeMs"),
    sessions: parseArray(
      entry["sessions"],
      "health.sessions",
      parseHealthSession
    ),
    ...(entry["packages"] === undefined
      ? {}
      : { packages: number(entry["packages"], "health.packages") }),
    ...(entry["sessionCount"] === undefined
      ? {}
      : { sessionCount: number(entry["sessionCount"], "health.sessionCount") }),
    ...(entry["gate"] === undefined
      ? {}
      : { gate: text(entry["gate"], "health.gate") }),
    ...(entry["activeRuns"] === undefined
      ? {}
      : { activeRuns: number(entry["activeRuns"], "health.activeRuns") }),
    ...(entry["supervision"] === undefined
      ? {}
      : {
          supervision: (() => {
            const sup = object(entry["supervision"], "health.supervision");
            return {
              supervised: boolean(
                sup["supervised"],
                "health.supervision.supervised"
              ),
              ...(sup["supervisorPid"] === undefined
                ? {}
                : {
                    supervisorPid: number(
                      sup["supervisorPid"],
                      "health.supervision.supervisorPid"
                    ),
                  }),
              restartCount: number(
                sup["restartCount"],
                "health.supervision.restartCount"
              ),
              ...(sup["lastCrashAt"] === undefined
                ? {}
                : {
                    lastCrashAt: number(
                      sup["lastCrashAt"],
                      "health.supervision.lastCrashAt"
                    ),
                  }),
              ...(sup["lastCrashKind"] === undefined
                ? {}
                : {
                    lastCrashKind: text(
                      sup["lastCrashKind"],
                      "health.supervision.lastCrashKind"
                    ),
                  }),
            };
          })(),
        }),
  };
}

export function parsePaginated<T>(
  parseItem: (value: unknown, path: string) => T
) {
  return (value: unknown): Paginated<T> => {
    const entry = object(value, "page");
    const nextCursor = optionalText(entry["nextCursor"], "page.nextCursor");
    return {
      items: parseArray(entry["items"], "page.items", parseItem),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  };
}

const PACKAGE_STATES = [
  "available",
  "installing",
  "install_failed",
  "installed",
  "enabled",
  "uninstalling",
  "uninstall_failed",
] as const;

function parseAllowlist(value: unknown, path: string) {
  const entry = object(value, path);
  return {
    approvedAt: text(entry["approvedAt"], `${path}.approvedAt`),
    approvedBy: text(entry["approvedBy"], `${path}.approvedBy`),
    digest: text(entry["digest"], `${path}.digest`),
  };
}

export function parseCatalogEntry(
  value: unknown,
  path = "package"
): CatalogEntryView {
  const entry = object(value, path);
  return {
    packageId: text(entry["packageId"], `${path}.packageId`),
    packageVersion: text(entry["packageVersion"], `${path}.packageVersion`),
    ...(entry["slotKey"] === undefined
      ? {}
      : { slotKey: text(entry["slotKey"], `${path}.slotKey`) }),
    ...(entry["isDefault"] === undefined
      ? {}
      : { isDefault: boolean(entry["isDefault"], `${path}.isDefault`) }),
    ...(entry["boundSessionCount"] === undefined
      ? {}
      : {
          boundSessionCount: number(
            entry["boundSessionCount"],
            `${path}.boundSessionCount`
          ),
        }),
    ...(entry["backupRefCount"] === undefined
      ? {}
      : {
          backupRefCount: number(
            entry["backupRefCount"],
            `${path}.backupRefCount`
          ),
        }),
    ...(entry["hostCompatible"] === undefined
      ? {}
      : {
          hostCompatible: boolean(
            entry["hostCompatible"],
            `${path}.hostCompatible`
          ),
        }),
    ...(entry["sourceKind"] === undefined
      ? {}
      : {
          sourceKind: oneOf(entry["sourceKind"], `${path}.sourceKind`, [
            "npm",
            "local",
            "builtin",
          ] as const),
        }),
    adapterId: text(entry["adapterId"], `${path}.adapterId`),
    gameId: text(entry["gameId"], `${path}.gameId`),
    moduleId: text(entry["moduleId"], `${path}.moduleId`),
    runtimeVersion: text(entry["runtimeVersion"], `${path}.runtimeVersion`),
    moduleDigest: text(entry["moduleDigest"], `${path}.moduleDigest`),
    manifestDigest: text(entry["manifestDigest"], `${path}.manifestDigest`),
    state: oneOf(entry["state"], `${path}.state`, PACKAGE_STATES),
    allowlist: nullable(entry["allowlist"], `${path}.allowlist`, parseAllowlist),
    upgradeAvailable: boolean(
      entry["upgradeAvailable"],
      `${path}.upgradeAvailable`
    ),
    ...(entry["supportsBlueprints"] === undefined
      ? {}
      : {
          supportsBlueprints: boolean(
            entry["supportsBlueprints"],
            `${path}.supportsBlueprints`
          ),
        }),
    ...(entry["supportsEvaluation"] === undefined
      ? {}
      : {
          supportsEvaluation: boolean(
            entry["supportsEvaluation"],
            `${path}.supportsEvaluation`
          ),
        }),
  };
}

function parseStep(value: unknown, path: string) {
  const entry = object(value, path);
  return {
    step: text(entry["step"], `${path}.step`),
    status: oneOf(entry["status"], `${path}.status`, ["done", "skipped", "failed"] as const),
    at: text(entry["at"], `${path}.at`),
    ...(entry["evidenceRef"] === undefined
      ? {}
      : { evidenceRef: text(entry["evidenceRef"], `${path}.evidenceRef`) }),
    ...(entry["error"] === undefined
      ? {}
      : { error: text(entry["error"], `${path}.error`) }),
  };
}

function parseRegistration(value: unknown, path: string) {
  const entry = object(value, path);
  const skillRef = object(entry["skillRef"], `${path}.skillRef`);
  return {
    skillRef: {
      namespace: text(skillRef["namespace"], `${path}.skillRef.namespace`),
      skillId: text(skillRef["skillId"], `${path}.skillRef.skillId`),
      version: text(skillRef["version"], `${path}.skillRef.version`),
    },
    registrationId: text(entry["registrationId"], `${path}.registrationId`),
    releaseStatus: text(entry["releaseStatus"], `${path}.releaseStatus`),
  };
}

function parseHistory(value: unknown, path: string) {
  const entry = object(value, path);
  return {
    action: text(entry["action"], `${path}.action`),
    at: text(entry["at"], `${path}.at`),
    by: text(entry["by"], `${path}.by`),
    result: text(entry["result"], `${path}.result`),
  };
}

function parsePackageRecord(value: unknown, path: string): PackageRecordView {
  const entry = object(value, path);
  return {
    packageId: text(entry["packageId"], `${path}.packageId`),
    packageVersion: text(entry["packageVersion"], `${path}.packageVersion`),
    adapterId: text(entry["adapterId"], `${path}.adapterId`),
    moduleId: text(entry["moduleId"], `${path}.moduleId`),
    runtimeVersion: text(entry["runtimeVersion"], `${path}.runtimeVersion`),
    moduleDigest: text(entry["moduleDigest"], `${path}.moduleDigest`),
    manifestDigest: text(entry["manifestDigest"], `${path}.manifestDigest`),
    state: oneOf(entry["state"], `${path}.state`, PACKAGE_STATES),
    steps: parseArray(entry["steps"], `${path}.steps`, parseStep),
    ...(entry["allowlist"] === undefined
      ? {}
      : {
          allowlist: parseAllowlist(
            entry["allowlist"],
            `${path}.allowlist`
          ),
        }),
    knowledgeDomains: parseArray(
      entry["knowledgeDomains"],
      `${path}.knowledgeDomains`,
      text
    ),
    contractRefs: parseArray(entry["contractRefs"], `${path}.contractRefs`, text),
    baseRegistrations: parseArray(
      entry["baseRegistrations"],
      `${path}.baseRegistrations`,
      parseRegistration
    ),
    history: parseArray(entry["history"], `${path}.history`, parseHistory),
  };
}

function parseInstallPlan(value: unknown, path: string): InstallPlanView {
  const entry = object(value, path);
  const manifest = object(entry["manifest"], `${path}.manifest`);
  const integrity = object(entry["integrity"], `${path}.integrity`);
  const allowlist = object(entry["allowlist"], `${path}.allowlist`);
  return {
    packageId: text(entry["packageId"], `${path}.packageId`),
    packageVersion: text(entry["packageVersion"], `${path}.packageVersion`),
    adapterId: text(entry["adapterId"], `${path}.adapterId`),
    gameId: text(entry["gameId"], `${path}.gameId`),
    moduleId: text(entry["moduleId"], `${path}.moduleId`),
    runtimeVersion: text(entry["runtimeVersion"], `${path}.runtimeVersion`),
    moduleDigest: text(entry["moduleDigest"], `${path}.moduleDigest`),
    manifestDigest: text(entry["manifestDigest"], `${path}.manifestDigest`),
    manifest: {
      ...(manifest["skillNamespace"] === undefined
        ? {}
        : {
            skillNamespace: text(
              manifest["skillNamespace"],
              `${path}.manifest.skillNamespace`
            ),
          }),
      ...(manifest["assets"] === undefined
        ? {}
        : {
            assets: object(
              manifest["assets"],
              `${path}.manifest.assets`
            ) as NonNullable<InstallPlanView["manifest"]["assets"]>,
          }),
      ...(manifest["provenance"] === undefined
        ? {}
        : {
            provenance: object(
              manifest["provenance"],
              `${path}.manifest.provenance`
            ) as NonNullable<InstallPlanView["manifest"]["provenance"]>,
          }),
    },
    knowledgeDomains: parseArray(
      entry["knowledgeDomains"],
      `${path}.knowledgeDomains`,
      (item, itemPath) => {
        const domain = object(item, itemPath);
        return {
          domainId: text(domain["domainId"], `${itemPath}.domainId`),
          ...(domain["title"] === undefined
            ? {}
            : { title: text(domain["title"], `${itemPath}.title`) }),
          ...(domain["description"] === undefined
            ? {}
            : {
                description: text(
                  domain["description"],
                  `${itemPath}.description`
                ),
              }),
        };
      }
    ),
    knowledge: parseArray(entry["knowledge"], `${path}.knowledge`, parseRecord),
    contracts: parseArray(entry["contracts"], `${path}.contracts`, parseRecord),
    baseSkills: parseArray(entry["baseSkills"], `${path}.baseSkills`, parseRecord),
    observationContracts: parseArray(
      entry["observationContracts"],
      `${path}.observationContracts`,
      parseRecord
    ),
    eventContracts: parseArray(
      entry["eventContracts"],
      `${path}.eventContracts`,
      parseRecord
    ),
    integrity: {
      files: number(integrity["files"], `${path}.integrity.files`),
      verified: number(integrity["verified"], `${path}.integrity.verified`),
    },
    allowlist: {
      runtimeTrusted: boolean(
        allowlist["runtimeTrusted"],
        `${path}.allowlist.runtimeTrusted`
      ),
      approved: boolean(allowlist["approved"], `${path}.allowlist.approved`),
      ...(allowlist["digest"] === undefined
        ? {}
        : {
            digest: text(allowlist["digest"], `${path}.allowlist.digest`),
          }),
    },
  };
}

export function parsePlanOutcome(
  value: unknown,
  path = "plan"
): PlanOutcomeView {
  const entry = object(value, path);
  if (entry["ok"] === true) {
    return { ok: true, plan: parseInstallPlan(entry["plan"], `${path}.plan`) };
  }
  if (entry["ok"] === false) {
    return {
      ok: false,
      code: text(entry["code"], `${path}.code`),
      step: text(entry["step"], `${path}.step`),
      reason: text(entry["reason"], `${path}.reason`),
    };
  }
  return fail(`${path}.ok`, "a boolean");
}

function parsePackageRegistration(value: unknown, path: string) {
  const entry = object(value, path);
  const ref = object(entry["ref"], `${path}.ref`);
  return {
    ref: {
      namespace: text(ref["namespace"], `${path}.ref.namespace`),
      skillId: text(ref["skillId"], `${path}.ref.skillId`),
      version: text(ref["version"], `${path}.ref.version`),
    },
    registrationId: text(entry["registrationId"], `${path}.registrationId`),
    recordedReleaseStatus: text(
      entry["recordedReleaseStatus"],
      `${path}.recordedReleaseStatus`
    ),
    currentReleaseStatus: text(
      entry["currentReleaseStatus"],
      `${path}.currentReleaseStatus`
    ),
  };
}

export function parsePackageDetail(value: unknown): PackageDetailView {
  const entry = object(value, "package");
  return {
    packageId: text(entry["packageId"], "package.packageId"),
    record: nullable(entry["record"], "package.record", parsePackageRecord),
    catalog: nullable(
      entry["catalog"],
      "package.catalog",
      parseCatalogEntry
    ),
    plan: parsePlanOutcome(entry["plan"], "package.plan"),
    registrations: parseArray(
      entry["registrations"],
      "package.registrations",
      parsePackageRegistration
    ),
    affectedDerivedSkills:
      entry["affectedDerivedSkills"] === null
        ? null
        : number(
            entry["affectedDerivedSkills"],
            "package.affectedDerivedSkills"
          ),
  };
}

export function parsePlanResponse(value: unknown): {
  readonly plan: PlanOutcomeView;
} {
  const entry = object(value, "planResponse");
  return { plan: parsePlanOutcome(entry["plan"], "planResponse.plan") };
}

export function parseRemoved(value: unknown): { readonly removed: boolean } {
  const entry = object(value, "removed");
  return { removed: boolean(entry["removed"], "removed.removed") };
}

export function parseMessageAccepted(value: unknown): {
  readonly accepted: boolean;
  readonly trigger: string;
  readonly annotation?: string;
  readonly interruptedRunId?: string;
} {
  const entry = object(value, "messageAccepted");
  return {
    accepted: boolean(entry["accepted"], "messageAccepted.accepted"),
    trigger: text(entry["trigger"], "messageAccepted.trigger"),
    ...(entry["annotation"] === undefined
      ? {}
      : {
          annotation: text(
            entry["annotation"],
            "messageAccepted.annotation"
          ),
        }),
    ...(entry["interruptedRunId"] === undefined
      ? {}
      : {
          interruptedRunId: text(
            entry["interruptedRunId"],
            "messageAccepted.interruptedRunId"
          ),
        }),
  };
}

export function parseNextMode(value: unknown): { readonly mode: string } {
  const entry = object(value, "nextMode");
  return { mode: text(entry["mode"], "nextMode.mode") };
}

export function parseInterrupt(value: unknown): {
  readonly interrupted: boolean;
  readonly runId: string;
} {
  const entry = object(value, "interrupt");
  return {
    interrupted: boolean(entry["interrupted"], "interrupt.interrupted"),
    runId: text(entry["runId"], "interrupt.runId"),
  };
}

export function parseConnectionSchema(
  value: unknown
): ConnectionSchemaResponse {
  const entry = object(value, "connectionSchema");
  return {
    packageId: text(entry["packageId"], "connectionSchema.packageId"),
    adapterId: text(entry["adapterId"], "connectionSchema.adapterId"),
    schema: object(entry["schema"], "connectionSchema.schema"),
    secretFields: parseArray(
      entry["secretFields"],
      "connectionSchema.secretFields",
      text
    ),
  };
}

export function parseOperationAccepted(
  value: unknown
): AdapterOperationAccepted {
  const entry = object(value, "operation");
  return {
    operationId: text(entry["operationId"], "operation.operationId"),
    status: text(entry["status"], "operation.status"),
  };
}

export function parseOperationRecord(
  value: unknown
): PackageLifecycleEventView {
  const entry = object(value, "operationRecord");
  const rawResult = entry["result"];
  const result =
    rawResult === null || rawResult === undefined
      ? null
      : (() => {
          const obj = object(rawResult, "operationRecord.result");
          return {
            ok: obj["ok"] ?? null,
            code: obj["code"] ?? null,
            step: obj["step"] ?? null,
          };
        })();
  return {
    operationId: text(entry["operationId"], "operationRecord.operationId"),
    kind: text(entry["kind"], "operationRecord.kind"),
    packageId: text(entry["packageId"], "operationRecord.packageId"),
    actor: text(entry["actor"], "operationRecord.actor"),
    status: text(entry["status"], "operationRecord.status"),
    startedAt: number(entry["startedAt"], "operationRecord.startedAt"),
    finishedAt: nullable(entry["finishedAt"], "operationRecord.finishedAt", number),
    error: nullable(entry["error"], "operationRecord.error", text),
    result,
  };
}

export function parseProvider(value: unknown, path = "provider"): ProviderWireView {
  const entry = object(value, path);
  const extraHeaders =
    entry["extraHeaders"] === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(
            object(entry["extraHeaders"], `${path}.extraHeaders`)
          ).map(([key, header]) => [
            key,
            text(header, `${path}.extraHeaders.${key}`),
          ])
        );
  return {
    providerId: text(entry["providerId"], `${path}.providerId`),
    kind: oneOf(entry["kind"], `${path}.kind`, [
      "openai-compatible",
      "deepseek",
    ] as const),
    baseUrl: text(entry["baseUrl"], `${path}.baseUrl`),
    ...(extraHeaders === undefined ? {} : { extraHeaders }),
    ...(entry["reasoningEffort"] === undefined
      ? {}
      : {
          reasoningEffort: oneOf(
            entry["reasoningEffort"],
            `${path}.reasoningEffort`,
            ["low", "medium", "high", "max"] as const
          ),
        }),
    createdAt: text(entry["createdAt"], `${path}.createdAt`),
    revision: number(entry["revision"], `${path}.revision`),
    hasApiKey: boolean(entry["hasApiKey"], `${path}.hasApiKey`),
    ...(entry["apiKeyMask"] === undefined
      ? {}
      : { apiKeyMask: text(entry["apiKeyMask"], `${path}.apiKeyMask`) }),
  };
}

export function parseProviderCheck(
  value: unknown
): ProviderCheckResultWire {
  const entry = object(value, "providerCheck");
  if (entry["ok"] === true) {
    return {
      ok: true,
      latencyMs: number(entry["latencyMs"], "providerCheck.latencyMs"),
      finishReason: text(
        entry["finishReason"],
        "providerCheck.finishReason"
      ),
      ...(entry["usage"] === undefined ? {} : { usage: entry["usage"] }),
    };
  }
  if (entry["ok"] === false) {
    return {
      ok: false,
      latencyMs: number(entry["latencyMs"], "providerCheck.latencyMs"),
      code: text(entry["code"], "providerCheck.code"),
      message: text(entry["message"], "providerCheck.message"),
      ...(entry["retryable"] === undefined
        ? {}
        : { retryable: boolean(entry["retryable"], "providerCheck.retryable") }),
    };
  }
  return fail("providerCheck.ok", "a boolean");
}

function parseTemplate(value: unknown, path: string): ReasoningTemplateView {
  const entry = object(value, path);
  const reasoning =
    entry["reasoning"] === undefined
      ? undefined
      : object(entry["reasoning"], `${path}.reasoning`);
  const {
    reasoning: _rawReasoning,
    thinkingGuidance: rawThinkingGuidance,
    maxModelCalls: rawMaxModelCalls,
    maxToolCalls: rawMaxToolCalls,
    maxDurationMs: rawMaxDurationMs,
    maxOutputTokens: rawMaxOutputTokens,
    ...rest
  } = entry;
  return {
    ...rest,
    ...(reasoning === undefined
      ? {}
      : {
          reasoning: {
            enabled: boolean(reasoning["enabled"], `${path}.reasoning.enabled`),
            ...(reasoning["effort"] === undefined
              ? {}
              : {
                  effort: text(
                    reasoning["effort"],
                    `${path}.reasoning.effort`
                  ),
                }),
          },
        }),
    ...(rawThinkingGuidance === undefined
      ? {}
      : {
          thinkingGuidance: text(
            rawThinkingGuidance,
            `${path}.thinkingGuidance`
          ),
        }),
    ...(rawMaxModelCalls === undefined
      ? {}
      : { maxModelCalls: number(rawMaxModelCalls, `${path}.maxModelCalls`) }),
    ...(rawMaxToolCalls === undefined
      ? {}
      : { maxToolCalls: number(rawMaxToolCalls, `${path}.maxToolCalls`) }),
    ...(rawMaxDurationMs === undefined
      ? {}
      : { maxDurationMs: number(rawMaxDurationMs, `${path}.maxDurationMs`) }),
    ...(rawMaxOutputTokens === undefined
      ? {}
      : {
          maxOutputTokens: number(
            rawMaxOutputTokens,
            `${path}.maxOutputTokens`
          ),
        }),
  };
}

export function parseProfile(value: unknown, path = "profile"): AgentProfileView {
  const entry = object(value, path);
  const models = object(entry["models"], `${path}.models`);
  const provider = object(models["provider"], `${path}.models.provider`);
  return {
    profileId: text(entry["profileId"], `${path}.profileId`),
    displayName: text(entry["displayName"], `${path}.displayName`),
    persona: text(entry["persona"], `${path}.persona`),
    ...(entry["locale"] === undefined
      ? {}
      : { locale: text(entry["locale"], `${path}.locale`) }),
    models: {
      provider: {
        providerId: text(
          provider["providerId"],
          `${path}.models.provider.providerId`
        ),
        ...(provider["baseUrl"] === undefined
          ? {}
          : {
              baseUrl: text(
                provider["baseUrl"],
                `${path}.models.provider.baseUrl`
              ),
            }),
      },
      fast: text(models["fast"], `${path}.models.fast`),
      deliberate: text(models["deliberate"], `${path}.models.deliberate`),
      ...(models["fastTemplate"] === undefined
        ? {}
        : {
            fastTemplate: parseTemplate(
              models["fastTemplate"],
              `${path}.models.fastTemplate`
            ),
          }),
      ...(models["deliberateTemplate"] === undefined
        ? {}
        : {
            deliberateTemplate: parseTemplate(
              models["deliberateTemplate"],
              `${path}.models.deliberateTemplate`
            ),
          }),
      ...(models["retrospectiveTemplate"] === undefined
        ? {}
        : {
            retrospectiveTemplate: parseTemplate(
              models["retrospectiveTemplate"],
              `${path}.models.retrospectiveTemplate`
            ),
          }),
    },
    memoryScope: oneOf(entry["memoryScope"], `${path}.memoryScope`, [
      "per_session",
      "per_world",
      "shared_across_worlds",
    ] as const),
    createdAt: text(entry["createdAt"], `${path}.createdAt`),
    revision: number(entry["revision"], `${path}.revision`),
    hasApiKey: boolean(entry["hasApiKey"], `${path}.hasApiKey`),
  };
}

function parseInterval(value: unknown, path: string): TimeIntervalView {
  const entry = object(value, path);
  return {
    from: number(entry["from"], `${path}.from`),
    ...(entry["to"] === undefined
      ? {}
      : { to: number(entry["to"], `${path}.to`) }),
  };
}

function parsePartition(value: unknown, path: string): MemoryPartitionView {
  const entry = object(value, path);
  if (entry["kind"] === "session") {
    return {
      kind: "session",
      sessionKey: text(entry["sessionKey"], `${path}.sessionKey`),
    };
  }
  const profileId = text(entry["profileId"], `${path}.profileId`);
  if (entry["kind"] === "shared") {
    return { kind: "shared", profileId };
  }
  if (entry["kind"] === "world") {
    return {
      kind: "world",
      profileId,
      worldKey: text(entry["worldKey"], `${path}.worldKey`),
    };
  }
  return fail(`${path}.kind`, 'one of "session", "world", "shared"');
}

export function parseSessionState(
  value: unknown,
  path = "session"
): SessionStateView {
  const entry = object(value, path);
  const world = object(entry["world"], `${path}.world`);
  return {
    sessionKey: text(entry["sessionKey"], `${path}.sessionKey`),
    phase: text(entry["phase"], `${path}.phase`),
    ...(entry["coreSessionId"] === undefined
      ? {}
      : { coreSessionId: text(entry["coreSessionId"], `${path}.coreSessionId`) }),
    profileId: text(entry["profileId"], `${path}.profileId`),
    profileRevision: number(entry["profileRevision"], `${path}.profileRevision`),
    packageId: text(entry["packageId"], `${path}.packageId`),
    ...(entry["adapterVersion"] === undefined
      ? {}
      : {
          adapterVersion: text(
            entry["adapterVersion"],
            `${path}.adapterVersion`
          ),
        }),
    worldKey: text(entry["worldKey"], `${path}.worldKey`),
    memoryPartition: parsePartition(
      entry["memoryPartition"],
      `${path}.memoryPartition`
    ),
    world: {
      worldKey: text(world["worldKey"], `${path}.world.worldKey`),
      worldId: text(world["worldId"], `${path}.world.worldId`),
      generation: text(world["generation"], `${path}.world.generation`),
    },
    createdAt: number(entry["createdAt"], `${path}.createdAt`),
    updatedAt: number(entry["updatedAt"], `${path}.updatedAt`),
    ...(entry["lastObservedAt"] === undefined
      ? {}
      : {
          lastObservedAt: number(
            entry["lastObservedAt"],
            `${path}.lastObservedAt`
          ),
        }),
    pausedIntervals: parseArray(
      entry["pausedIntervals"],
      `${path}.pausedIntervals`,
      parseInterval
    ),
    offlineIntervals: parseArray(
      entry["offlineIntervals"],
      `${path}.offlineIntervals`,
      parseInterval
    ),
    briefDelivered: boolean(entry["briefDelivered"], `${path}.briefDelivered`),
    ...(entry["lastRunEndedAt"] === undefined
      ? {}
      : {
          lastRunEndedAt: number(
            entry["lastRunEndedAt"],
            `${path}.lastRunEndedAt`
          ),
        }),
    ...(entry["lastError"] === undefined
      ? {}
      : { lastError: text(entry["lastError"], `${path}.lastError`) }),
    ...(entry["supportsBlueprints"] === undefined
      ? {}
      : {
          supportsBlueprints: boolean(
            entry["supportsBlueprints"],
            `${path}.supportsBlueprints`
          ),
        }),
    ...(entry["supportsEvaluation"] === undefined
      ? {}
      : {
          supportsEvaluation: boolean(
            entry["supportsEvaluation"],
            `${path}.supportsEvaluation`
          ),
        }),
  };
}

function parseDriverConfig(
  value: unknown,
  path: string
): SessionSpecView["driver"] {
  const entry = object(value, path);
  const modeDefaults =
    entry["modeDefaults"] === undefined
      ? undefined
      : (() => {
          const map = object(entry["modeDefaults"], `${path}.modeDefaults`);
          const parsed: Record<string, "fast" | "deliberate"> = {};
          for (const [key, mode] of Object.entries(map)) {
            if (mode !== "fast" && mode !== "deliberate") {
              fail(`${path}.modeDefaults.${key}`, '"fast" or "deliberate"');
            }
            parsed[key] = mode;
          }
          return parsed;
        })();
  const sequenceDefaultOnError =
    entry["sequenceDefaultOnError"] === undefined
      ? undefined
      : entry["sequenceDefaultOnError"] === "stop" ||
          entry["sequenceDefaultOnError"] === "continue"
        ? entry["sequenceDefaultOnError"]
        : fail(`${path}.sequenceDefaultOnError`, '"stop" or "continue"');
  return {
    ...(entry["idleHeartbeatSeconds"] === undefined
      ? {}
      : {
          idleHeartbeatSeconds: number(
            entry["idleHeartbeatSeconds"],
            `${path}.idleHeartbeatSeconds`
          ),
        }),
    ...(entry["maxIdleHeartbeatSeconds"] === undefined
      ? {}
      : {
          maxIdleHeartbeatSeconds: number(
            entry["maxIdleHeartbeatSeconds"],
            `${path}.maxIdleHeartbeatSeconds`
          ),
        }),
    ...(entry["activeWorkspaceFollowupSeconds"] === undefined
      ? {}
      : {
          activeWorkspaceFollowupSeconds: number(
            entry["activeWorkspaceFollowupSeconds"],
            `${path}.activeWorkspaceFollowupSeconds`
          ),
        }),
    ...(entry["activeWorkspaceMaxIdleSeconds"] === undefined
      ? {}
      : {
          activeWorkspaceMaxIdleSeconds: number(
            entry["activeWorkspaceMaxIdleSeconds"],
            `${path}.activeWorkspaceMaxIdleSeconds`
          ),
        }),
    ...(entry["maxScheduleWakeupSeconds"] === undefined
      ? {}
      : {
          maxScheduleWakeupSeconds: number(
            entry["maxScheduleWakeupSeconds"],
            `${path}.maxScheduleWakeupSeconds`
          ),
        }),
    ...(entry["shortActionWaitMs"] === undefined
      ? {}
      : {
          shortActionWaitMs: number(
            entry["shortActionWaitMs"],
            `${path}.shortActionWaitMs`
          ),
        }),
    ...(entry["prePlanDelayMs"] === undefined
      ? {}
      : {
          prePlanDelayMs: number(
            entry["prePlanDelayMs"],
            `${path}.prePlanDelayMs`
          ),
        }),
    ...(modeDefaults === undefined ? {} : { modeDefaults }),
    ...(entry["reflexEnabled"] === undefined
      ? {}
      : {
          reflexEnabled: boolean(
            entry["reflexEnabled"],
            `${path}.reflexEnabled`
          ),
        }),
    ...(entry["reflexCooldownSeconds"] === undefined
      ? {}
      : {
          reflexCooldownSeconds: number(
            entry["reflexCooldownSeconds"],
            `${path}.reflexCooldownSeconds`
          ),
        }),
    ...(entry["skillDerivationEnabled"] === undefined
      ? {}
      : {
          skillDerivationEnabled: boolean(
            entry["skillDerivationEnabled"],
            `${path}.skillDerivationEnabled`
          ),
        }),
    ...(entry["idleWakeupEscalateConsecutive"] === undefined
      ? {}
      : {
          idleWakeupEscalateConsecutive: number(
            entry["idleWakeupEscalateConsecutive"],
            `${path}.idleWakeupEscalateConsecutive`
          ),
        }),
    ...(entry["idleWakeupEscalateWindowSeconds"] === undefined
      ? {}
      : {
          idleWakeupEscalateWindowSeconds: number(
            entry["idleWakeupEscalateWindowSeconds"],
            `${path}.idleWakeupEscalateWindowSeconds`
          ),
        }),
    ...(entry["emergencyFastRouting"] === undefined
      ? {}
      : {
          emergencyFastRouting: boolean(
            entry["emergencyFastRouting"],
            `${path}.emergencyFastRouting`
          ),
        }),
    ...(entry["hazardQuietMs"] === undefined
      ? {}
      : {
          hazardQuietMs: number(
            entry["hazardQuietMs"],
            `${path}.hazardQuietMs`
          ),
        }),
    ...(entry["hazardRecoveryFallbackMs"] === undefined
      ? {}
      : {
          hazardRecoveryFallbackMs: number(
            entry["hazardRecoveryFallbackMs"],
            `${path}.hazardRecoveryFallbackMs`
          ),
        }),
    ...(sequenceDefaultOnError === undefined ? {} : { sequenceDefaultOnError }),
  };
}

function parseRetrospectiveConfig(
  value: unknown,
  path: string
): SessionRetrospectiveConfigView {
  const entry = object(value, path);
  const builtInThresholds =
    entry["builtInThresholds"] === undefined
      ? undefined
      : (() => {
          const thresholds = object(
            entry["builtInThresholds"],
            `${path}.builtInThresholds`
          );
          return {
            ...(thresholds["minOnlineMs"] === undefined
              ? {}
              : {
                  minOnlineMs: number(
                    thresholds["minOnlineMs"],
                    `${path}.builtInThresholds.minOnlineMs`
                  ),
                }),
            ...(thresholds["cooldownOnlineMs"] === undefined
              ? {}
              : {
                  cooldownOnlineMs: number(
                    thresholds["cooldownOnlineMs"],
                    `${path}.builtInThresholds.cooldownOnlineMs`
                  ),
                }),
            ...(thresholds["stageStalledMs"] === undefined
              ? {}
              : {
                  stageStalledMs: number(
                    thresholds["stageStalledMs"],
                    `${path}.builtInThresholds.stageStalledMs`
                  ),
                }),
          };
        })();
  const items =
    entry["items"] === undefined
      ? undefined
      : (() => {
          const map = object(entry["items"], `${path}.items`);
          const parsed: Record<string, boolean> = {};
          for (const [key, flag] of Object.entries(map)) {
            parsed[key] = boolean(flag, `${path}.items.${key}`);
          }
          return parsed;
        })();
  return {
    ...(entry["enabled"] === undefined
      ? {}
      : { enabled: boolean(entry["enabled"], `${path}.enabled`) }),
    ...(items === undefined ? {} : { items }),
    ...(entry["minIntervalMs"] === undefined
      ? {}
      : {
          minIntervalMs: number(
            entry["minIntervalMs"],
            `${path}.minIntervalMs`
          ),
        }),
    ...(builtInThresholds === undefined ? {} : { builtInThresholds }),
  };
}

function parseBrief(
  value: unknown,
  path: string
): NonNullable<SessionSpecView["brief"]> {
  const entry = object(value, path);
  const goal =
    entry["goal"] === undefined
      ? undefined
      : object(entry["goal"], `${path}.goal`);
  return {
    ...(goal === undefined
      ? {}
      : {
          goal: {
            description: text(
              goal["description"],
              `${path}.goal.description`
            ),
            ...(goal["constraints"] === undefined
              ? {}
              : {
                  constraints: parseArray(
                    goal["constraints"],
                    `${path}.goal.constraints`,
                    text
                  ),
                }),
          },
        }),
    ...(entry["note"] === undefined
      ? {}
      : { note: text(entry["note"], `${path}.note`) }),
  };
}

function parseAffectConfig(
  value: unknown,
  path: string
): SessionAffectConfigView {
  const entry = object(value, path);
  return {
    enabled: boolean(entry["enabled"], `${path}.enabled`),
    ...(entry["stallOnlineMinutes"] === undefined
      ? {}
      : {
          stallOnlineMinutes: number(
            entry["stallOnlineMinutes"],
            `${path}.stallOnlineMinutes`
          ),
        }),
    ...(entry["stallRuns"] === undefined
      ? {}
      : { stallRuns: number(entry["stallRuns"], `${path}.stallRuns`) }),
    ...(entry["frustrationReviewThreshold"] === undefined
      ? {}
      : {
          frustrationReviewThreshold: number(
            entry["frustrationReviewThreshold"],
            `${path}.frustrationReviewThreshold`
          ),
        }),
    ...(entry["boredomReviewThreshold"] === undefined
      ? {}
      : {
          boredomReviewThreshold: number(
            entry["boredomReviewThreshold"],
            `${path}.boredomReviewThreshold`
          ),
        }),
    ...(entry["reviewCooldownMinMinutes"] === undefined
      ? {}
      : {
          reviewCooldownMinMinutes: number(
            entry["reviewCooldownMinMinutes"],
            `${path}.reviewCooldownMinMinutes`
          ),
        }),
    ...(entry["reviewCooldownMaxMinutes"] === undefined
      ? {}
      : {
          reviewCooldownMaxMinutes: number(
            entry["reviewCooldownMaxMinutes"],
            `${path}.reviewCooldownMaxMinutes`
          ),
        }),
    ...(entry["reviewCooldownRuns"] === undefined
      ? {}
      : {
          reviewCooldownRuns: number(
            entry["reviewCooldownRuns"],
            `${path}.reviewCooldownRuns`
          ),
        }),
    ...(entry["overdueStageMinutes"] === undefined
      ? {}
      : {
          overdueStageMinutes: number(
            entry["overdueStageMinutes"],
            `${path}.overdueStageMinutes`
          ),
        }),
  };
}

function parseAffectVector(value: unknown, path: string): AffectVectorView {
  const entry = object(value, path);
  return {
    energy: number(entry["energy"], `${path}.energy`),
    boredom: number(entry["boredom"], `${path}.boredom`),
    frustration: number(entry["frustration"], `${path}.frustration`),
    satisfaction: number(entry["satisfaction"], `${path}.satisfaction`),
    curiosity: number(entry["curiosity"], `${path}.curiosity`),
  };
}

function parseAffectStatus(
  value: unknown,
  path: string
): SessionAffectStatusView {
  const entry = object(value, path);
  if (entry["enabled"] !== true) {
    fail(`${path}.enabled`, "true");
  }
  return {
    enabled: true,
    vector: parseAffectVector(entry["vector"], `${path}.vector`),
    labels: parseArray(entry["labels"], `${path}.labels`, text),
    summary: text(entry["summary"], `${path}.summary`),
    stalled: boolean(entry["stalled"], `${path}.stalled`),
    reviewDue: boolean(entry["reviewDue"], `${path}.reviewDue`),
    stageOnlineMinutes: number(
      entry["stageOnlineMinutes"],
      `${path}.stageOnlineMinutes`
    ),
    stalledOnlineMinutes: number(
      entry["stalledOnlineMinutes"],
      `${path}.stalledOnlineMinutes`
    ),
    runsSinceLastProgress: number(
      entry["runsSinceLastProgress"],
      `${path}.runsSinceLastProgress`
    ),
    ...(entry["lastReviewAt"] === undefined
      ? {}
      : {
          lastReviewAt: number(entry["lastReviewAt"], `${path}.lastReviewAt`),
        }),
  };
}

export function parseAffectResponse(value: unknown): {
  readonly affect: SessionAffectStatusView | null;
} {
  const entry = object(value, "affectResponse");
  return {
    affect: nullable(entry["affect"], "affectResponse.affect", parseAffectStatus),
  };
}

export function parseAffectUpdateResponse(value: unknown): {
  readonly affect: SessionAffectStatusView;
} {
  const entry = object(value, "affectUpdateResponse");
  return {
    affect: parseAffectStatus(entry["affect"], "affectUpdateResponse.affect"),
  };
}

const AGENDA_KINDS = ["goal", "idea", "question"] as const;
const AGENDA_HORIZONS = ["soon", "later"] as const;
const AGENDA_STATUSES = ["open", "active", "done", "dropped"] as const;

function parseAgendaItem(value: unknown, path: string): AgendaItemView {
  const entry = object(value, path);
  return {
    id: text(entry["id"], `${path}.id`),
    text: text(entry["text"], `${path}.text`),
    kind: oneOf(entry["kind"], `${path}.kind`, AGENDA_KINDS),
    horizon: oneOf(entry["horizon"], `${path}.horizon`, AGENDA_HORIZONS),
    status: oneOf(entry["status"], `${path}.status`, AGENDA_STATUSES),
    ...(entry["note"] === undefined
      ? {}
      : { note: text(entry["note"], `${path}.note`) }),
    ...(entry["workspaceId"] === undefined
      ? {}
      : { workspaceId: text(entry["workspaceId"], `${path}.workspaceId`) }),
    attempts: number(entry["attempts"], `${path}.attempts`),
    createdAt: number(entry["createdAt"], `${path}.createdAt`),
    updatedAt: number(entry["updatedAt"], `${path}.updatedAt`),
  };
}

export function parseAgendaList(value: unknown): AgendaListResponse {
  const entry = object(value, "agendaResponse");
  return {
    items: parseArray(entry["items"], "agendaResponse.items", parseAgendaItem),
  };
}

export function parseSessionSpec(
  value: unknown,
  path = "session.spec"
): SessionSpecView {
  const entry = object(value, path);
  const limits = object(entry["limits"], `${path}.limits`);
  const grants = object(entry["grants"], `${path}.grants`);
  const effectLimits =
    grants["effectLimits"] === undefined
      ? undefined
      : object(grants["effectLimits"], `${path}.grants.effectLimits`);
  return {
    sessionKey: text(entry["sessionKey"], `${path}.sessionKey`),
    profileId: text(entry["profileId"], `${path}.profileId`),
    profileRevision: number(entry["profileRevision"], `${path}.profileRevision`),
    packageId: text(entry["packageId"], `${path}.packageId`),
    ...(entry["adapterVersion"] === undefined
      ? {}
      : {
          adapterVersion: text(
            entry["adapterVersion"],
            `${path}.adapterVersion`
          ),
        }),
    connection: entry["connection"],
    worldKey: text(entry["worldKey"], `${path}.worldKey`),
    ...(entry["brief"] === undefined
      ? {}
      : { brief: parseBrief(entry["brief"], `${path}.brief`) }),
    limits: {
      ...(limits["maxRunsPerHour"] === undefined
        ? {}
        : {
            maxRunsPerHour: number(
              limits["maxRunsPerHour"],
              `${path}.limits.maxRunsPerHour`
            ),
          }),
      ...(limits["maxTokensPerHour"] === undefined
        ? {}
        : {
            maxTokensPerHour: number(
              limits["maxTokensPerHour"],
              `${path}.limits.maxTokensPerHour`
            ),
          }),
      ...(limits["maxCostPerDay"] === undefined
        ? {}
        : {
            maxCostPerDay: number(
              limits["maxCostPerDay"],
              `${path}.limits.maxCostPerDay`
            ),
          }),
      ...(limits["maxConsecutiveFailedRuns"] === undefined
        ? {}
        : {
            maxConsecutiveFailedRuns: number(
              limits["maxConsecutiveFailedRuns"],
              `${path}.limits.maxConsecutiveFailedRuns`
            ),
          }),
      ...(limits["maxPendingEvents"] === undefined
        ? {}
        : {
            maxPendingEvents: number(
              limits["maxPendingEvents"],
              `${path}.limits.maxPendingEvents`
            ),
          }),
    },
    grants: {
      allowedNamespaces: parseArray(
        grants["allowedNamespaces"],
        `${path}.grants.allowedNamespaces`,
        text
      ),
      ...(effectLimits === undefined
        ? {}
        : {
            effectLimits: Object.fromEntries(
              Object.entries(effectLimits).map(([key, amount]) => [
                key,
                number(amount, `${path}.grants.effectLimits.${key}`),
              ])
            ),
          }),
    },
    driver: parseDriverConfig(entry["driver"], `${path}.driver`),
    ...(entry["debug"] === undefined
      ? {}
      : {
          debug: (() => {
            const debug = object(entry["debug"], `${path}.debug`);
            return {
              ...(debug["llmTrace"] === undefined
                ? {}
                : {
                    llmTrace: boolean(
                      debug["llmTrace"],
                      `${path}.debug.llmTrace`
                    ),
                  }),
              ...(debug["skillMetrics"] === undefined
                ? {}
                : {
                    skillMetrics: boolean(
                      debug["skillMetrics"],
                      `${path}.debug.skillMetrics`
                    ),
                  }),
            };
          })(),
        }),
    ...(entry["actionThought"] === undefined
      ? {}
      : {
          actionThought: (() => {
            const thought = object(
              entry["actionThought"],
              `${path}.actionThought`
            );
            return {
              enabled: boolean(
                thought["enabled"],
                `${path}.actionThought.enabled`
              ),
              ...(thought["maxChars"] === undefined
                ? {}
                : {
                    maxChars: number(
                      thought["maxChars"],
                      `${path}.actionThought.maxChars`
                    ),
                  }),
              ...(thought["promptGuidance"] === undefined
                ? {}
                : {
                    promptGuidance: text(
                      thought["promptGuidance"],
                      `${path}.actionThought.promptGuidance`
                    ),
                  }),
              ...(thought["emitOnTextOnlyStep"] === undefined
                ? {}
                : {
                    emitOnTextOnlyStep: boolean(
                      thought["emitOnTextOnlyStep"],
                      `${path}.actionThought.emitOnTextOnlyStep`
                    ),
                  }),
            };
          })(),
        }),
    ...(entry["affect"] === undefined
      ? {}
      : {
          affect: parseAffectConfig(entry["affect"], `${path}.affect`),
        }),
    ...(entry["supervision"] === undefined
      ? {}
      : {
          supervision: (() => {
            const sup = object(entry["supervision"], `${path}.supervision`);
            return {
              enabled: boolean(sup["enabled"], `${path}.supervision.enabled`),
              ...(sup["healthCheckIntervalSeconds"] === undefined
                ? {}
                : {
                    healthCheckIntervalSeconds: number(
                      sup["healthCheckIntervalSeconds"],
                      `${path}.supervision.healthCheckIntervalSeconds`
                    ),
                  }),
              ...(sup["initialBackoffSeconds"] === undefined
                ? {}
                : {
                    initialBackoffSeconds: number(
                      sup["initialBackoffSeconds"],
                      `${path}.supervision.initialBackoffSeconds`
                    ),
                  }),
              ...(sup["maxBackoffSeconds"] === undefined
                ? {}
                : {
                    maxBackoffSeconds: number(
                      sup["maxBackoffSeconds"],
                      `${path}.supervision.maxBackoffSeconds`
                    ),
                  }),
              ...(sup["maxAttempts"] === undefined
                ? {}
                : {
                    maxAttempts: number(
                      sup["maxAttempts"],
                      `${path}.supervision.maxAttempts`
                    ),
                  }),
              ...(sup["stableResetSeconds"] === undefined
                ? {}
                : {
                    stableResetSeconds: number(
                      sup["stableResetSeconds"],
                      `${path}.supervision.stableResetSeconds`
                    ),
                  }),
              ...(sup["restartOnDriverLimit"] === undefined
                ? {}
                : {
                    restartOnDriverLimit: boolean(
                      sup["restartOnDriverLimit"],
                      `${path}.supervision.restartOnDriverLimit`
                    ),
                  }),
            };
          })(),
        }),
    ...(entry["retrospective"] === undefined
      ? {}
      : {
          retrospective: parseRetrospectiveConfig(
            entry["retrospective"],
            `${path}.retrospective`
          ),
        }),
    ...(entry["memoryPartition"] === undefined
      ? {}
      : {
          memoryPartition: parsePartition(
            entry["memoryPartition"],
            `${path}.memoryPartition`
          ),
        }),
    ...(entry["createdAt"] === undefined
      ? {}
      : { createdAt: text(entry["createdAt"], `${path}.createdAt`) }),
    ...(entry["revision"] === undefined
      ? {}
      : { revision: number(entry["revision"], `${path}.revision`) }),
  };
}

function parseDriverStatus(value: unknown, path: string): DriverStatusView {
  const entry = object(value, path);
  return {
    active: boolean(entry["active"], `${path}.active`),
    limited: boolean(entry["limited"], `${path}.limited`),
    lastRunEndedAt:
      entry["lastRunEndedAt"] === null
        ? null
        : number(entry["lastRunEndedAt"], `${path}.lastRunEndedAt`),
    pendingMissedWakeups: number(
      entry["pendingMissedWakeups"],
      `${path}.pendingMissedWakeups`
    ),
    runsThisWindow: number(
      entry["runsThisWindow"],
      `${path}.runsThisWindow`
    ),
    lastError:
      entry["lastError"] === null
        ? null
        : text(entry["lastError"], `${path}.lastError`),
  };
}

function parseStehPricingWeights(
  value: unknown,
  path: string
): StehPricingWeightsView {
  const entry = object(value, path);
  const hit = number(entry["hit"], `${path}.hit`);
  const miss = number(entry["miss"], `${path}.miss`);
  const out = number(entry["out"], `${path}.out`);
  if (hit < 0) fail(`${path}.hit`, "a non-negative finite number");
  if (miss <= 0) fail(`${path}.miss`, "a positive finite number");
  if (out < 0) fail(`${path}.out`, "a non-negative finite number");
  return {
    hit,
    miss,
    out,
    ...(entry["model"] === undefined
      ? {}
      : { model: text(entry["model"], `${path}.model`) }),
  };
}

function parseStehBreakdown(
  value: unknown,
  path: string
): StehETokBreakdownView {
  const entry = object(value, path);
  return {
    hitBase: number(entry["hitBase"], `${path}.hitBase`),
    hitGrowth: number(entry["hitGrowth"], `${path}.hitGrowth`),
    missBreak: number(entry["missBreak"], `${path}.missBreak`),
    missDelta: number(entry["missDelta"], `${path}.missDelta`),
    missTail: number(entry["missTail"], `${path}.missTail`),
    out: number(entry["out"], `${path}.out`),
  };
}

function parseStehRawTokens(
  value: unknown,
  path: string
): StehRawTokensView {
  const entry = object(value, path);
  const cacheHit = number(entry["cacheHit"], `${path}.cacheHit`);
  const cacheMiss = number(entry["cacheMiss"], `${path}.cacheMiss`);
  const output = number(entry["output"], `${path}.output`);
  if (cacheHit < 0) fail(`${path}.cacheHit`, "a non-negative finite number");
  if (cacheMiss < 0) fail(`${path}.cacheMiss`, "a non-negative finite number");
  if (output < 0) fail(`${path}.output`, "a non-negative finite number");
  return { cacheHit, cacheMiss, output };
}

function parseStehActionQuality(
  value: unknown,
  path: string
): StehActionQualityView {
  const entry = object(value, path);
  const dispatches = number(entry["dispatches"], `${path}.dispatches`);
  const units = number(entry["units"], `${path}.units`);
  const rejected = number(entry["rejected"], `${path}.rejected`);
  if (dispatches < 0) fail(`${path}.dispatches`, "a non-negative finite number");
  if (units < 0) fail(`${path}.units`, "a non-negative finite number");
  if (rejected < 0) fail(`${path}.rejected`, "a non-negative finite number");
  return {
    dispatches,
    units,
    rejected,
    ...(entry["stepsPerDispatch"] === undefined
      ? {}
      : {
          stepsPerDispatch: number(
            entry["stepsPerDispatch"],
            `${path}.stepsPerDispatch`
          ),
        }),
    ...(entry["rejectRate"] === undefined
      ? {}
      : {
          rejectRate: number(entry["rejectRate"], `${path}.rejectRate`),
        }),
  };
}

function parseStehSubagentUsage(
  value: unknown,
  path: string
): StehSubagentUsageView {
  const entry = object(value, path);
  const calls = number(entry["calls"], `${path}.calls`);
  const totalETok = number(entry["totalETok"], `${path}.totalETok`);
  const eTokShare = number(entry["eTokShare"], `${path}.eTokShare`);
  if (calls < 0) fail(`${path}.calls`, "a non-negative finite number");
  if (totalETok < 0) fail(`${path}.totalETok`, "a non-negative finite number");
  if (eTokShare < 0 || eTokShare > 1) {
    fail(`${path}.eTokShare`, "a finite number in [0, 1]");
  }
  return {
    calls,
    totalETok,
    eTokShare,
    rawTokens: parseStehRawTokens(entry["rawTokens"], `${path}.rawTokens`),
    ...(entry["latestAt"] === undefined
      ? {}
      : { latestAt: number(entry["latestAt"], `${path}.latestAt`) }),
  };
}

const STEH_BALANCE_ZONES = [
  "under_cached",
  "balanced",
  "over_retained",
] as const;

function parseStehEpochBalance(
  value: unknown,
  path: string
): StehEpochBalanceView {
  const entry = object(value, path);
  return {
    epochs: number(entry["epochs"], `${path}.epochs`),
    observedLength: number(entry["observedLength"], `${path}.observedLength`),
    optimalLength: number(entry["optimalLength"], `${path}.optimalLength`),
    balanceIndex: number(entry["balanceIndex"], `${path}.balanceIndex`),
    excessETokPerCall: number(
      entry["excessETokPerCall"],
      `${path}.excessETokPerCall`
    ),
    ...(entry["breakEvenVsShort5"] === undefined
      ? {}
      : {
          breakEvenVsShort5: number(
            entry["breakEvenVsShort5"],
            `${path}.breakEvenVsShort5`
          ),
        }),
    balanceZone: oneOf(
      entry["balanceZone"],
      `${path}.balanceZone`,
      STEH_BALANCE_ZONES
    ),
  };
}

export function parseSessionDetail(value: unknown): SessionDetailView {
  const entry = object(value, "session");
  const counters = object(entry["counters"], "session.counters");
  const limits =
    entry["limits"] === null
      ? null
      : object(entry["limits"], "session.limits");
  const activeRun =
    counters["activeRun"] === null
      ? null
      : object(counters["activeRun"], "session.counters.activeRun");
  return {
    state: parseSessionState(entry["state"], "session.state"),
    spec:
      entry["spec"] === null
        ? null
        : parseSessionSpec(entry["spec"], "session.spec"),
    ...(entry["effectiveDriver"] === undefined
      ? {}
      : {
          effectiveDriver:
            entry["effectiveDriver"] === null
              ? null
              : parseDriverConfig(
                  entry["effectiveDriver"],
                  "session.effectiveDriver"
                ),
        }),
    driver:
      entry["driver"] === null
        ? null
        : parseDriverStatus(entry["driver"], "session.driver"),
    mode:
      entry["mode"] === null
        ? null
        : oneOf(entry["mode"], "session.mode", ["fast", "deliberate"] as const),
    counters: {
      runsThisWindow: number(
        counters["runsThisWindow"],
        "session.counters.runsThisWindow"
      ),
      activeRun:
        activeRun === null
          ? null
          : { runId: text(activeRun["runId"], "session.counters.activeRun.runId") },
      openExecutions: number(
        counters["openExecutions"],
        "session.counters.openExecutions"
      ),
    },
    limits:
      limits === null
        ? null
        : {
            maxRunsPerHour: number(
              limits["maxRunsPerHour"],
              "session.limits.maxRunsPerHour"
            ),
            maxTokensPerHour:
              limits["maxTokensPerHour"] === null
                ? null
                : number(
                    limits["maxTokensPerHour"],
                    "session.limits.maxTokensPerHour"
                  ),
            maxCostPerDay:
              limits["maxCostPerDay"] === null
                ? null
                : number(
                    limits["maxCostPerDay"],
                    "session.limits.maxCostPerDay"
                  ),
          },
    ...(entry["affectStatus"] === undefined
      ? {}
      : {
          affectStatus: parseAffectStatus(
            entry["affectStatus"],
            "session.affectStatus"
          ),
        }),
    ...(entry["supervision"] === undefined
      ? {}
      : {
          supervision:
            entry["supervision"] === null
              ? null
              : (() => {
                  const sup = object(
                    entry["supervision"],
                    "session.supervision"
                  );
                  return {
                    enabled: boolean(
                      sup["enabled"],
                      "session.supervision.enabled"
                    ),
                    state: oneOf(sup["state"], "session.supervision.state", [
                      "idle",
                      "monitoring",
                      "backoff",
                      "recovering",
                      "exhausted",
                    ] as const),
                    attempt: number(
                      sup["attempt"],
                      "session.supervision.attempt"
                    ),
                    maxAttempts: number(
                      sup["maxAttempts"],
                      "session.supervision.maxAttempts"
                    ),
                    nextRetryAt:
                      sup["nextRetryAt"] === null
                        ? null
                        : number(
                            sup["nextRetryAt"],
                            "session.supervision.nextRetryAt"
                          ),
                    lastFailure:
                      sup["lastFailure"] === null
                        ? null
                        : text(
                            sup["lastFailure"],
                            "session.supervision.lastFailure"
                          ),
                    lastRecoveryAt:
                      sup["lastRecoveryAt"] === null
                        ? null
                        : number(
                            sup["lastRecoveryAt"],
                            "session.supervision.lastRecoveryAt"
                          ),
                    totalRecoveries: number(
                      sup["totalRecoveries"],
                      "session.supervision.totalRecoveries"
                    ),
                    ...(sup["nonRetryable"] === undefined
                      ? {}
                      : {
                          nonRetryable: boolean(
                            sup["nonRetryable"],
                            "session.supervision.nonRetryable"
                          ),
                        }),
                  };
                })(),
        }),
    ...(entry["steh"] === undefined
      ? {}
      : {
          steh: (() => {
            const steh = object(entry["steh"], "session.steh");
            return {
              ...(steh["firstAtMs"] === undefined
                ? {}
                : { firstAtMs: number(steh["firstAtMs"], "session.steh.firstAtMs") }),
              ...(steh["latestSegmentStartAt"] === undefined
                ? {}
                : {
                    latestSegmentStartAt: number(
                      steh["latestSegmentStartAt"],
                      "session.steh.latestSegmentStartAt"
                    ),
                  }),
              ...(steh["tailWindowStartAt"] === undefined
                ? {}
                : {
                    tailWindowStartAt: number(
                      steh["tailWindowStartAt"],
                      "session.steh.tailWindowStartAt"
                    ),
                  }),
              ...(steh["windowMs"] === undefined
                ? {}
                : {
                    windowMs: (() => {
                      const val = number(steh["windowMs"], "session.steh.windowMs");
                      if (val <= 0) fail("session.steh.windowMs", "a positive finite number");
                      return val;
                    })(),
                  }),
              ...(steh["tailSlackMs"] === undefined
                ? {}
                : {
                    tailSlackMs: (() => {
                      const val = number(steh["tailSlackMs"], "session.steh.tailSlackMs");
                      if (val < 0) fail("session.steh.tailSlackMs", "a non-negative finite number");
                      return val;
                    })(),
                  }),
              ...(steh["maxGapMs"] === undefined
                ? {}
                : {
                    maxGapMs: (() => {
                      const val = number(steh["maxGapMs"], "session.steh.maxGapMs");
                      if (val <= 0) fail("session.steh.maxGapMs", "a positive finite number");
                      return val;
                    })(),
                  }),
              ...(steh["quietWindows"] === undefined
                ? {}
                : {
                    quietWindows: (() => {
                      const val = number(steh["quietWindows"], "session.steh.quietWindows");
                      if (val < 0) fail("session.steh.quietWindows", "a non-negative finite number");
                      return val;
                    })(),
                  }),
              ...(steh["onlineMs"] === undefined
                ? {}
                : {
                    onlineMs: (() => {
                      const val = number(steh["onlineMs"], "session.steh.onlineMs");
                      if (val < 0) fail("session.steh.onlineMs", "a non-negative finite number");
                      return val;
                    })(),
                  }),
              sealedWindows: array(
                steh["sealedWindows"],
                "session.steh.sealedWindows"
              ).map((win, index) => {
                const w = object(win, `session.steh.sealedWindows[${index}]`);
                return {
                  endAt: number(w["endAt"], `session.steh.sealedWindows[${index}].endAt`),
                  actionsPerHour: number(
                    w["actionsPerHour"],
                    `session.steh.sealedWindows[${index}].actionsPerHour`
                  ),
                  eTokPerHour: number(
                    w["eTokPerHour"],
                    `session.steh.sealedWindows[${index}].eTokPerHour`
                  ),
                  eTokPerCall: number(
                    w["eTokPerCall"],
                    `session.steh.sealedWindows[${index}].eTokPerCall`
                  ),
                  ...(w["callsPerHour"] === undefined
                    ? {}
                    : {
                        callsPerHour: number(
                          w["callsPerHour"],
                          `session.steh.sealedWindows[${index}].callsPerHour`
                        ),
                      }),
                  ...(w["runsPerHour"] === undefined
                    ? {}
                    : {
                        runsPerHour: number(
                          w["runsPerHour"],
                          `session.steh.sealedWindows[${index}].runsPerHour`
                        ),
                      }),
                  ...(w["eTokPerAction"] === undefined
                    ? {}
                    : {
                        eTokPerAction: number(
                          w["eTokPerAction"],
                          `session.steh.sealedWindows[${index}].eTokPerAction`
                        ),
                      }),
                  ...(w["breakdown"] === undefined
                    ? {}
                    : {
                        breakdown: parseStehBreakdown(
                          w["breakdown"],
                          `session.steh.sealedWindows[${index}].breakdown`
                        ),
                      }),
                  ...(w["rawTokens"] === undefined
                    ? {}
                    : {
                        rawTokens: parseStehRawTokens(
                          w["rawTokens"],
                          `session.steh.sealedWindows[${index}].rawTokens`
                        ),
                      }),
                  ...(w["quietBefore"] === undefined
                    ? {}
                    : {
                        quietBefore: (() => {
                          const val = number(
                            w["quietBefore"],
                            `session.steh.sealedWindows[${index}].quietBefore`
                          );
                          if (val < 0) {
                            fail(
                              `session.steh.sealedWindows[${index}].quietBefore`,
                              "a non-negative finite number"
                            );
                          }
                          return val;
                        })(),
                      }),
                };
              }),
              tailCalls: array(steh["tailCalls"], "session.steh.tailCalls").map(
                (call, index) => {
                  const c = object(call, `session.steh.tailCalls[${index}]`);
                  return {
                    at: number(c["at"], `session.steh.tailCalls[${index}].at`),
                    eTok: number(c["eTok"], `session.steh.tailCalls[${index}].eTok`),
                    ...(c["operationId"] === undefined
                      ? {}
                      : {
                          operationId: text(
                            c["operationId"],
                            `session.steh.tailCalls[${index}].operationId`
                          ),
                        }),
                    ...(c["runId"] === undefined
                      ? {}
                      : {
                          runId: text(
                            c["runId"],
                            `session.steh.tailCalls[${index}].runId`
                          ),
                        }),
                    ...(c["inputTokens"] === undefined
                      ? {}
                      : {
                          inputTokens: number(
                            c["inputTokens"],
                            `session.steh.tailCalls[${index}].inputTokens`
                          ),
                        }),
                    ...(c["cacheReadTokens"] === undefined
                      ? {}
                      : {
                          cacheReadTokens: number(
                            c["cacheReadTokens"],
                            `session.steh.tailCalls[${index}].cacheReadTokens`
                          ),
                        }),
                    ...(c["cacheMissTokens"] === undefined
                      ? {}
                      : {
                          cacheMissTokens: number(
                            c["cacheMissTokens"],
                            `session.steh.tailCalls[${index}].cacheMissTokens`
                          ),
                        }),
                    ...(c["outputTokens"] === undefined
                      ? {}
                      : {
                          outputTokens: number(
                            c["outputTokens"],
                            `session.steh.tailCalls[${index}].outputTokens`
                          ),
                        }),
                  };
                }
              ),
              tailActions: array(
                steh["tailActions"],
                "session.steh.tailActions"
              ).map((act, index) => {
                const a = object(act, `session.steh.tailActions[${index}]`);
                return {
                  at: number(a["at"], `session.steh.tailActions[${index}].at`),
                  count: number(a["count"], `session.steh.tailActions[${index}].count`),
                  ...(a["dispatches"] === undefined
                    ? {}
                    : {
                        dispatches: (() => {
                          const val = number(
                            a["dispatches"],
                            `session.steh.tailActions[${index}].dispatches`
                          );
                          if (val < 0) {
                            fail(
                              `session.steh.tailActions[${index}].dispatches`,
                              "a non-negative finite number"
                            );
                          }
                          return val;
                        })(),
                      }),
                  ...(a["rejected"] === undefined
                    ? {}
                    : {
                        rejected: (() => {
                          const val = number(
                            a["rejected"],
                            `session.steh.tailActions[${index}].rejected`
                          );
                          if (val < 0) {
                            fail(
                              `session.steh.tailActions[${index}].rejected`,
                              "a non-negative finite number"
                            );
                          }
                          return val;
                        })(),
                      }),
                  ...(a["operationId"] === undefined
                    ? {}
                    : {
                        operationId: text(
                          a["operationId"],
                          `session.steh.tailActions[${index}].operationId`
                        ),
                      }),
                };
              }),
              ...(steh["weights"] === undefined
                ? {}
                : {
                    weights: parseStehPricingWeights(
                      steh["weights"],
                      "session.steh.weights"
                    ),
                  }),
              ...(steh["breakdown"] === undefined
                ? {}
                : {
                    breakdown: parseStehBreakdown(
                      steh["breakdown"],
                      "session.steh.breakdown"
                    ),
                  }),
              ...(steh["rawTokens"] === undefined
                ? {}
                : {
                    rawTokens: parseStehRawTokens(
                      steh["rawTokens"],
                      "session.steh.rawTokens"
                    ),
                  }),
              ...(steh["actionQuality"] === undefined
                ? {}
                : {
                    actionQuality: parseStehActionQuality(
                      steh["actionQuality"],
                      "session.steh.actionQuality"
                    ),
                  }),
              ...(steh["subagent"] === undefined
                ? {}
                : {
                    subagent: parseStehSubagentUsage(
                      steh["subagent"],
                      "session.steh.subagent"
                    ),
                  }),
              ...(steh["epochBalance"] === undefined
                ? {}
                : {
                    epochBalance: parseStehEpochBalance(
                      steh["epochBalance"],
                      "session.steh.epochBalance"
                    ),
                  }),
            };
          })(),
        }),
  };
}

function parseRunFailure(
  value: unknown,
  path: string
): NonNullable<RunView["failure"]> {
  const entry = object(value, path);
  return {
    ...(entry["code"] === undefined
      ? {}
      : { code: text(entry["code"], `${path}.code`) }),
    ...(entry["message"] === undefined
      ? {}
      : { message: text(entry["message"], `${path}.message`) }),
  };
}

function parseTrigger(value: unknown, path: string): RunView["trigger"] {
  const entry = object(value, path);
  return {
    type: text(entry["type"], `${path}.type`),
    ...(entry["reason"] === undefined || entry["reason"] === null
      ? {}
      : { reason: text(entry["reason"], `${path}.reason`) }),
    ...(entry["annotation"] === undefined
      ? {}
      : { annotation: text(entry["annotation"], `${path}.annotation`) }),
    ...(entry["externalExecutionId"] === undefined
      ? {}
      : {
          externalExecutionId: text(
            entry["externalExecutionId"],
            `${path}.externalExecutionId`
          ),
        }),
    ...(entry["event"] === undefined ? {} : { event: entry["event"] }),
  };
}

export function parseRun(value: unknown, path = "run"): RunView {
  const entry = object(value, path);
  const usage = object(entry["usage"], `${path}.usage`);
  return {
    id: text(entry["id"], `${path}.id`),
    turnId: text(entry["turnId"], `${path}.turnId`),
    reasoningMode: text(entry["reasoningMode"], `${path}.reasoningMode`),
    ...(entry["modeDecisionSource"] === undefined
      ? {}
      : {
          modeDecisionSource: text(
            entry["modeDecisionSource"],
            `${path}.modeDecisionSource`
          ),
        }),
    status: text(entry["status"], `${path}.status`),
    modelCallCount: number(entry["modelCallCount"], `${path}.modelCallCount`),
    toolCallCount: number(entry["toolCallCount"], `${path}.toolCallCount`),
    createdAt: number(entry["createdAt"], `${path}.createdAt`),
    ...(entry["startedAt"] === undefined
      ? {}
      : { startedAt: number(entry["startedAt"], `${path}.startedAt`) }),
    ...(entry["finishedAt"] === undefined
      ? {}
      : { finishedAt: number(entry["finishedAt"], `${path}.finishedAt`) }),
    ...(entry["failure"] === undefined
      ? {}
      : {
          failure: parseRunFailure(
            entry["failure"],
            `${path}.failure`
          ),
        }),
    trigger:
      entry["trigger"] === null
        ? null
        : parseTrigger(entry["trigger"], `${path}.trigger`),
    usage: {
      available: boolean(usage["available"], `${path}.usage.available`),
      ...(usage["reason"] === undefined
        ? {}
        : { reason: text(usage["reason"], `${path}.usage.reason`) }),
    },
  };
}

function parseTranscriptEntry(
  value: unknown,
  path: string
): TranscriptEntryView {
  const entry = object(value, path);
  const message = object(entry["message"], `${path}.message`);
  return {
    sequence: number(entry["sequence"], `${path}.sequence`),
    appendedAt: number(entry["appendedAt"], `${path}.appendedAt`),
    message: {
      ...(message["id"] === undefined
        ? {}
        : { id: text(message["id"], `${path}.message.id`) }),
      role: text(message["role"], `${path}.message.role`),
      ...(message["content"] === undefined
        ? {}
        : { content: text(message["content"], `${path}.message.content`) }),
      ...(message["createdAt"] === undefined
        ? {}
        : { createdAt: number(message["createdAt"], `${path}.message.createdAt`) }),
      ...(message["metadata"] === undefined
        ? {}
        : {
            metadata: object(
              message["metadata"],
              `${path}.message.metadata`
            ),
          }),
      ...(message["toolCalls"] === undefined
        ? {}
        : {
            toolCalls: parseArray(
              message["toolCalls"],
              `${path}.message.toolCalls`,
              (item, itemPath) => {
                const call = object(item, itemPath);
                return {
                  id: text(call["id"], `${itemPath}.id`),
                  name: text(call["name"], `${itemPath}.name`),
                  ...(call["arguments"] === undefined
                    ? {}
                    : { arguments: call["arguments"] }),
                };
              }
            ),
          }),
      ...(message["toolCallId"] === undefined
        ? {}
        : {
            toolCallId: text(
              message["toolCallId"],
              `${path}.message.toolCallId`
            ),
          }),
    },
  };
}

export function parseRunDetail(value: unknown): RunDetailView {
  const entry = object(value, "runDetail");
  const trace = object(entry["contextTrace"], "runDetail.contextTrace");
  return {
    run: parseRun(entry["run"], "runDetail.run"),
    transcript: parseArray(
      entry["transcript"],
      "runDetail.transcript",
      parseTranscriptEntry
    ),
    transcriptScope: oneOf(entry["transcriptScope"], "runDetail.transcriptScope", [
      "run",
      "session_recent",
    ] as const),
    contextSnapshot: entry["contextSnapshot"],
    contextTrace:
      trace["available"] === true
        ? { available: true }
        : {
            available: false,
            reason: text(trace["reason"], "runDetail.contextTrace.reason"),
          },
  };
}

export function parseExecution(value: unknown, path = "execution"): ExecutionView {
  const entry = object(value, path);
  const ref = object(entry["ref"], `${path}.ref`);
  return {
    ref: {
      externalExecutionId: text(
        ref["externalExecutionId"],
        `${path}.ref.externalExecutionId`
      ),
      ...(ref["sessionId"] === undefined
        ? {}
        : { sessionId: text(ref["sessionId"], `${path}.ref.sessionId`) }),
      ...(ref["turnId"] === undefined
        ? {}
        : { turnId: text(ref["turnId"], `${path}.ref.turnId`) }),
      ...(ref["runId"] === undefined
        ? {}
        : { runId: text(ref["runId"], `${path}.ref.runId`) }),
      ...(ref["toolCallId"] === undefined
        ? {}
        : { toolCallId: text(ref["toolCallId"], `${path}.ref.toolCallId`) }),
      ...(ref["capability"] === undefined
        ? {}
        : { capability: text(ref["capability"], `${path}.ref.capability`) }),
      ...(ref["status"] === undefined
        ? {}
        : { status: text(ref["status"], `${path}.ref.status`) }),
      ...(ref["startedAt"] === undefined
        ? {}
        : { startedAt: number(ref["startedAt"], `${path}.ref.startedAt`) }),
      ...(ref["updatedAt"] === undefined
        ? {}
        : { updatedAt: number(ref["updatedAt"], `${path}.ref.updatedAt`) }),
    },
    journal:
      entry["journal"] === null
        ? null
        : (object(entry["journal"], `${path}.journal`) as ExecutionView["journal"]),
  };
}

function parseWorldProperty(
  value: unknown,
  path: string
): { readonly namespace: string; readonly name: string } {
  const entry = object(value, path);
  return {
    namespace: text(entry["namespace"], `${path}.namespace`),
    name: text(entry["name"], `${path}.name`),
  };
}

export function parseWorld(value: unknown): WorldStateView {
  const entry = object(value, "world");
  return {
    worldId: text(entry["worldId"], "world.worldId"),
    generation: text(entry["generation"], "world.generation"),
    revision: text(entry["revision"], "world.revision"),
    items: parseArray(entry["items"], "world.items", (item, itemPath) => {
      const record = object(item, itemPath);
      return {
        ...(record["subject"] === undefined
          ? {}
          : { subject: object(record["subject"], `${itemPath}.subject`) }),
        ...(record["property"] === undefined
          ? {}
          : {
              property: parseWorldProperty(
                record["property"],
                `${itemPath}.property`
              ),
            }),
        ...(record["state"] === undefined
          ? {}
          : { state: object(record["state"], `${itemPath}.state`) }),
        ...(record["ref"] === undefined ? {} : { ref: record["ref"] }),
      };
    }),
    summary: text(entry["summary"], "world.summary"),
    ...(entry["diagnostics"] === undefined
      ? {}
      : { diagnostics: object(entry["diagnostics"], "world.diagnostics") as never }),
  };
}

export function parseSkill(value: unknown, path = "skill"): SkillSummaryView {
  const entry = object(value, path);
  return {
    ...(entry["kind"] === undefined
      ? {}
      : { kind: text(entry["kind"], `${path}.kind`) }),
    namespace: text(entry["namespace"], `${path}.namespace`),
    skillId: text(entry["skillId"], `${path}.skillId`),
    version: text(entry["version"], `${path}.version`),
    contentHash: text(entry["contentHash"], `${path}.contentHash`),
    ...(entry["candidateRevision"] === undefined
      ? {}
      : {
          candidateRevision: number(
            entry["candidateRevision"],
            `${path}.candidateRevision`
          ),
        }),
    releases:
      entry["releases"] === null
        ? null
        : parseArray(entry["releases"], `${path}.releases`, (item, itemPath) => {
            const release = object(item, itemPath);
            return {
              releaseId: text(release["releaseId"], `${itemPath}.releaseId`),
              status: text(release["status"], `${itemPath}.status`),
              publishedAt: text(
                release["publishedAt"],
                `${itemPath}.publishedAt`
              ),
            };
          }),
  };
}

function parseSkillRefView(value: unknown, path: string): SkillRefView {
  const entry = object(value, path);
  return {
    namespace: text(entry["namespace"], `${path}.namespace`),
    skillId: text(entry["skillId"], `${path}.skillId`),
    version: text(entry["version"], `${path}.version`),
    contentHash: text(entry["contentHash"], `${path}.contentHash`),
  };
}

function parseSkillAuthorJob(value: unknown, path: string): SkillAuthorJobView {
  const entry = object(value, path);
  const desiredSkillId = optionalText(
    entry["desiredSkillId"],
    `${path}.desiredSkillId`
  );
  const validationStatus = optionalText(
    entry["validationStatus"],
    `${path}.validationStatus`
  );
  const summary = optionalText(entry["summary"], `${path}.summary`);
  const inputHint = optionalText(entry["inputHint"], `${path}.inputHint`);
  const trialSuggestion = optionalText(
    entry["trialSuggestion"],
    `${path}.trialSuggestion`
  );
  const errorCode = optionalText(entry["errorCode"], `${path}.errorCode`);
  const errorMessage = optionalText(
    entry["errorMessage"],
    `${path}.errorMessage`
  );
  const sourceRunId = optionalText(entry["sourceRunId"], `${path}.sourceRunId`);
  return {
    jobId: text(entry["jobId"], `${path}.jobId`),
    sessionId: text(entry["sessionId"], `${path}.sessionId`),
    mode: text(entry["mode"], `${path}.mode`),
    intent: text(entry["intent"], `${path}.intent`),
    targetSkills: parseArray(
      entry["targetSkills"],
      `${path}.targetSkills`,
      text
    ),
    ...(desiredSkillId === undefined ? {} : { desiredSkillId }),
    status: text(entry["status"], `${path}.status`),
    stage: text(entry["stage"], `${path}.stage`),
    createdAt: number(entry["createdAt"], `${path}.createdAt`),
    updatedAt: number(entry["updatedAt"], `${path}.updatedAt`),
    ...(entry["completedAt"] === undefined
      ? {}
      : {
          completedAt: number(entry["completedAt"], `${path}.completedAt`),
        }),
    modelCalls: number(entry["modelCalls"], `${path}.modelCalls`),
    toolCalls: number(entry["toolCalls"], `${path}.toolCalls`),
    ...(entry["candidateRef"] === undefined
      ? {}
      : {
          candidateRef: parseSkillRefView(
            entry["candidateRef"],
            `${path}.candidateRef`
          ),
        }),
    ...(validationStatus === undefined ? {} : { validationStatus }),
    ...(summary === undefined ? {} : { summary }),
    ...(inputHint === undefined ? {} : { inputHint }),
    ...(trialSuggestion === undefined ? {} : { trialSuggestion }),
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(errorMessage === undefined ? {} : { errorMessage }),
    ...(sourceRunId === undefined ? {} : { sourceRunId }),
  };
}

function parseSkillManageCall(
  value: unknown,
  path: string
): SkillManageCallView {
  const entry = object(value, path);
  const runId = optionalText(entry["runId"], `${path}.runId`);
  const turnId = optionalText(entry["turnId"], `${path}.turnId`);
  const targetSkill = optionalText(entry["targetSkill"], `${path}.targetSkill`);
  const summary = optionalText(entry["summary"], `${path}.summary`);
  return {
    callId: text(entry["callId"], `${path}.callId`),
    ...(runId === undefined ? {} : { runId }),
    ...(turnId === undefined ? {} : { turnId }),
    at: number(entry["at"], `${path}.at`),
    toolName: text(entry["toolName"], `${path}.toolName`),
    operation: text(entry["operation"], `${path}.operation`),
    ...(targetSkill === undefined ? {} : { targetSkill }),
    status: text(entry["status"], `${path}.status`),
    ...(summary === undefined ? {} : { summary }),
  };
}

function parseSkillLearningTrigger(
  value: unknown,
  path: string
): SkillLearningTriggerView {
  const entry = object(value, path);
  const summary = optionalText(entry["summary"], `${path}.summary`);
  return {
    runId: text(entry["runId"], `${path}.runId`),
    at: number(entry["at"], `${path}.at`),
    event: text(entry["event"], `${path}.event`),
    reasoningMode: text(entry["reasoningMode"], `${path}.reasoningMode`),
    status: text(entry["status"], `${path}.status`),
    ...(summary === undefined ? {} : { summary }),
  };
}

export function parseSkillActivity(value: unknown): SkillActivityResponse {
  const entry = object(value, "skillActivity");
  return {
    authorJobs: parseArray(
      entry["authorJobs"],
      "skillActivity.authorJobs",
      parseSkillAuthorJob
    ),
    manageCalls: parseArray(
      entry["manageCalls"],
      "skillActivity.manageCalls",
      parseSkillManageCall
    ),
    learningTriggers: parseArray(
      entry["learningTriggers"],
      "skillActivity.learningTriggers",
      parseSkillLearningTrigger
    ),
  };
}

const SKILL_METRIC_KINDS = ["base", "derived", "unknown"] as const;
const SKILL_METRIC_SOURCES: readonly SkillMetricSourceView[] = [
  "execute",
  "sequence",
  "queued",
  "standing_order",
];
const SKILL_FAILED_STATUSES = ["failed", "rejected", "unknown"] as const;

function parseSkillMetricCounts(
  entry: Record<string, unknown>,
  path: string
): SkillMetricCountsView {
  return {
    total: number(entry["total"], `${path}.total`),
    decided: number(entry["decided"], `${path}.decided`),
    completed: number(entry["completed"], `${path}.completed`),
    failed: number(entry["failed"], `${path}.failed`),
    rejected: number(entry["rejected"], `${path}.rejected`),
    unknown: number(entry["unknown"], `${path}.unknown`),
    cancelled: number(entry["cancelled"], `${path}.cancelled`),
    failureCount: number(entry["failureCount"], `${path}.failureCount`),
    failureRate: nullable(entry["failureRate"], `${path}.failureRate`, number),
  };
}

function parseSkillMetricErrorCount(
  value: unknown,
  path: string
): SkillMetricErrorCountView {
  const entry = object(value, path);
  return {
    code: text(entry["code"], `${path}.code`),
    count: number(entry["count"], `${path}.count`),
  };
}

function parseSkillMetricSkill(
  value: unknown,
  path: string
): SkillMetricSkillView {
  const entry = object(value, path);
  return {
    namespace: text(entry["namespace"], `${path}.namespace`),
    skillId: text(entry["skillId"], `${path}.skillId`),
    version: text(entry["version"], `${path}.version`),
    kind: oneOf(entry["kind"], `${path}.kind`, SKILL_METRIC_KINDS),
    ...parseSkillMetricCounts(entry, path),
    topErrors: parseArray(
      entry["topErrors"],
      `${path}.topErrors`,
      parseSkillMetricErrorCount
    ),
    lastInvokedAt: nullable(
      entry["lastInvokedAt"],
      `${path}.lastInvokedAt`,
      number
    ),
    lastFailedAt: nullable(
      entry["lastFailedAt"],
      `${path}.lastFailedAt`,
      number
    ),
  };
}

function parseSkillMetricRun(
  value: unknown,
  path: string
): SkillMetricRunView {
  const entry = object(value, path);
  return {
    runId: text(entry["runId"], `${path}.runId`),
    ...parseSkillMetricCounts(entry, path),
    firstAtMs: number(entry["firstAtMs"], `${path}.firstAtMs`),
    lastAtMs: number(entry["lastAtMs"], `${path}.lastAtMs`),
    failedSkills: parseArray(
      entry["failedSkills"],
      `${path}.failedSkills`,
      text
    ),
  };
}

function parseSkillFailedInvocation(
  value: unknown,
  path: string
): SkillFailedInvocationView {
  const entry = object(value, path);
  const runId = optionalText(entry["runId"], `${path}.runId`);
  const turnId = optionalText(entry["turnId"], `${path}.turnId`);
  const toolCallId = optionalText(entry["toolCallId"], `${path}.toolCallId`);
  const executionId = optionalText(entry["executionId"], `${path}.executionId`);
  const stepCallId = optionalText(entry["stepCallId"], `${path}.stepCallId`);
  const errorCode = optionalText(entry["errorCode"], `${path}.errorCode`);
  const errorMessage = optionalText(
    entry["errorMessage"],
    `${path}.errorMessage`
  );
  const summary = optionalText(entry["summary"], `${path}.summary`);
  return {
    id: text(entry["id"], `${path}.id`),
    atMs: number(entry["atMs"], `${path}.atMs`),
    ...(runId === undefined ? {} : { runId }),
    ...(turnId === undefined ? {} : { turnId }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(executionId === undefined ? {} : { executionId }),
    ...(stepCallId === undefined ? {} : { stepCallId }),
    namespace: text(entry["namespace"], `${path}.namespace`),
    skillId: text(entry["skillId"], `${path}.skillId`),
    version: text(entry["version"], `${path}.version`),
    kind: oneOf(entry["kind"], `${path}.kind`, SKILL_METRIC_KINDS),
    source: oneOf(entry["source"], `${path}.source`, SKILL_METRIC_SOURCES),
    status: oneOf(entry["status"], `${path}.status`, SKILL_FAILED_STATUSES),
    ...(entry["durationMs"] === undefined
      ? {}
      : { durationMs: number(entry["durationMs"], `${path}.durationMs`) }),
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(errorMessage === undefined ? {} : { errorMessage }),
    ...(summary === undefined ? {} : { summary }),
  };
}

export function parseSkillMetrics(value: unknown): SkillMetricsResponse {
  const entry = object(value, "skillMetrics");
  const summary = object(entry["summary"], "skillMetrics.summary");
  return {
    enabled: boolean(entry["enabled"], "skillMetrics.enabled"),
    scope: oneOf(entry["scope"], "skillMetrics.scope", [
      "all",
      "current",
    ] as const),
    runId: nullable(entry["runId"], "skillMetrics.runId", text),
    coreSessionId: nullable(
      entry["coreSessionId"],
      "skillMetrics.coreSessionId",
      text
    ),
    totalRecorded: number(entry["totalRecorded"], "skillMetrics.totalRecorded"),
    summary: parseSkillMetricCounts(summary, "skillMetrics.summary"),
    runs: parseArray(entry["runs"], "skillMetrics.runs", parseSkillMetricRun),
    skills: parseArray(
      entry["skills"],
      "skillMetrics.skills",
      parseSkillMetricSkill
    ),
    failures: parseArray(
      entry["failures"],
      "skillMetrics.failures",
      parseSkillFailedInvocation
    ),
  };
}

function parseWorkingContext(value: unknown, path: string): WorkingContextView {
  const entry = object(value, path);
  return {
    workspaceId: text(entry.workspaceId, `${path}.workspaceId`),
    sessionId: text(entry.sessionId, `${path}.sessionId`),
    revision: number(entry.revision, `${path}.revision`),
    taskRef: optionalText(entry.taskRef, `${path}.taskRef`),
    lifecycle: optionalText(entry.lifecycle, `${path}.lifecycle`),
    summary: optionalText(entry.summary, `${path}.summary`),
    horizon: optional(entry.horizon, `${path}.horizon`, (v, p) => oneOf(v, p, ["project", "stage"] as const)),
    goal: optionalText(entry.goal, `${path}.goal`),
    exitCriterion: optionalText(entry.exitCriterion, `${path}.exitCriterion`),
    parentWorkspaceId: optionalText(entry.parentWorkspaceId, `${path}.parentWorkspaceId`),
    parentMilestoneId: optionalText(entry.parentMilestoneId, `${path}.parentMilestoneId`),
    switchKind: optionalText(entry.switchKind, `${path}.switchKind`),
    switchReason: optionalText(entry.switchReason, `${path}.switchReason`),
    currentMethod: optionalText(entry.currentMethod, `${path}.currentMethod`),
    milestones: optionalArray(entry.milestones, `${path}.milestones`, (value, p) => {
      const item = object(value, p);
      return {
        id: text(item.id, `${p}.id`),
        title: text(item.title, `${p}.title`),
        status: oneOf(item.status, `${p}.status`, ["pending", "active", "done", "deferred", "dropped"] as const),
        successCriterion: optionalText(item.successCriterion, `${p}.successCriterion`),
        evidence: optionalText(item.evidence, `${p}.evidence`),
        note: optionalText(item.note, `${p}.note`),
        updatedAt: optional(item.updatedAt, `${p}.updatedAt`, number),
      };
    }),
    checklist: optionalArray(entry.checklist, `${path}.checklist`, (value, p) => {
      const item = object(value, p);
      return {
        id: text(item.id, `${p}.id`),
        text: text(item.text, `${p}.text`),
        status: oneOf(item.status, `${p}.status`, ["pending", "active", "done", "blocked", "dropped"] as const),
        evidence: optionalText(item.evidence, `${p}.evidence`),
        note: optionalText(item.note, `${p}.note`),
        updatedAt: optional(item.updatedAt, `${p}.updatedAt`, number),
      };
    }),
    anchors: optionalArray(entry.anchors, `${path}.anchors`, (value, p) => {
      const item = object(value, p);
      return {
        id: text(item.id, `${p}.id`),
        label: text(item.label, `${p}.label`),
        location: text(item.location, `${p}.location`),
        note: optionalText(item.note, `${p}.note`),
        createdAt: optional(item.createdAt, `${p}.createdAt`, number),
      };
    }),
    needs: optionalArray(entry.needs, `${path}.needs`, (value, p) => {
      const item = object(value, p);
      return {
        resource: text(item.resource, `${p}.resource`),
        quantity: number(item.quantity, `${p}.quantity`),
        note: optionalText(item.note, `${p}.note`),
      };
    }),
    detour: optional(entry.detour, `${path}.detour`, (value, p) => {
      const item = object(value, p);
      return {
        reason: text(item.reason, `${p}.reason`),
        resumeAnchorId: optionalText(item.resumeAnchorId, `${p}.resumeAnchorId`),
        note: optionalText(item.note, `${p}.note`),
        startedAt: optional(item.startedAt, `${p}.startedAt`, number),
      };
    }),
    findings: optionalArray(entry.findings, `${path}.findings`, (value, p) => {
      const item = object(value, p);
      return {
        statement: text(item.statement, `${p}.statement`),
        kind: optionalText(item.kind, `${p}.kind`),
        evidenceRefs: optionalStringArray(item.evidenceRefs, `${p}.evidenceRefs`),
      };
    }),
    constraints: optionalArray(entry.constraints, `${path}.constraints`, (value, p) => {
      const item = object(value, p);
      return {
        id: optionalText(item.id, `${p}.id`),
        text: text(item.text, `${p}.text`),
        appliesWhen: optionalText(item.appliesWhen, `${p}.appliesWhen`),
        revisitWhen: optionalText(item.revisitWhen, `${p}.revisitWhen`),
        evidenceRefs: optionalStringArray(item.evidenceRefs, `${p}.evidenceRefs`),
      };
    }),
    uncertainties: optionalStringArray(entry.uncertainties, `${path}.uncertainties`),
    conflicts: optionalStringArray(entry.conflicts, `${path}.conflicts`),
    createdAt: optional(entry.createdAt, `${path}.createdAt`, number),
    updatedAt: optional(entry.updatedAt, `${path}.updatedAt`, number),
  };
}

export function parseWorkspace(value: unknown): {
  readonly workspace: WorkingContextView | null;
  readonly workspaces: readonly WorkingContextView[];
} {
  const entry = object(value, "workspaceResponse");
  const workspace = nullable(entry.workspace, "workspaceResponse.workspace", parseWorkingContext);
  const workspaces = optionalArray(entry.workspaces, "workspaceResponse.workspaces", parseWorkingContext);
  return { workspace, workspaces: workspaces ?? (workspace ? [workspace] : []) };
}

const REFLEX_OPERATORS: readonly ReflexOperatorView[] = [
  "eq",
  "ne",
  "lt",
  "gt",
  "in",
  "exists",
];

const IR_CMP_OPERATORS: readonly SkillIrComparisonOperatorView[] = [
  "eq",
  "neq",
  "lt",
  "lte",
  "gt",
  "gte",
];

const REFLEX_DESIGN_JOB_STATUSES: readonly ReflexDesignJobStatusView[] = [
  "running",
  "completed",
  "cannot_fulfill",
  "failed",
  "cancelled",
];

function parseReflexCondition(
  value: unknown,
  path: string
): ReflexConditionView {
  const entry = object(value, path);
  const field = text(entry["field"], `${path}.field`);
  const op = oneOf(entry["op"], `${path}.op`, REFLEX_OPERATORS);
  const rawVal = entry["value"];
  if (rawVal === undefined) return { field, op };
  if (
    typeof rawVal === "string" ||
    (typeof rawVal === "number" && Number.isFinite(rawVal)) ||
    typeof rawVal === "boolean"
  ) {
    return { field, op, value: rawVal };
  }
  if (Array.isArray(rawVal)) {
    return { field, op, value: parseArray(rawVal, `${path}.value`, text) };
  }
  return fail(`${path}.value`, "a scalar or string array");
}

function parseSkillIrValue(
  value: unknown,
  path: string
): SkillIrValueExpressionView {
  const entry = object(value, path);
  const kind = text(entry["type"], `${path}.type`);
  switch (kind) {
    case "literal": {
      const v = entry["value"];
      if (
        v === null ||
        typeof v === "string" ||
        typeof v === "boolean" ||
        (typeof v === "number" && Number.isFinite(v))
      ) {
        return { type: "literal", value: v };
      }
      return fail(`${path}.value`, "a JSON literal");
    }
    case "ref": {
      const source = oneOf(entry["source"], `${path}.source`, [
        "input",
        "item",
        "call",
      ] as const);
      const refPath = parseArray(entry["path"], `${path}.path`, text);
      if (source === "call") {
        return {
          type: "ref",
          source: "call",
          callId: text(entry["callId"], `${path}.callId`),
          path: refPath,
        };
      }
      return { type: "ref", source, path: refPath };
    }
    case "object": {
      const rawFields = object(entry["fields"], `${path}.fields`);
      const fields: Record<string, SkillIrValueExpressionView> = {};
      for (const [k, val] of Object.entries(rawFields)) {
        fields[k] = parseSkillIrValue(val, `${path}.fields.${k}`);
      }
      return { type: "object", fields };
    }
    case "array":
      return {
        type: "array",
        items: parseArray(entry["items"], `${path}.items`, parseSkillIrValue),
      };
    default:
      return fail(`${path}.type`, "one of literal, ref, object, array");
  }
}

function parseSkillIrCondition(
  value: unknown,
  path: string
): SkillIrConditionView {
  const entry = object(value, path);
  const op = text(entry["op"], `${path}.op`);
  switch (op) {
    case "compare":
      return {
        op: "compare",
        cmp: oneOf(entry["cmp"], `${path}.cmp`, IR_CMP_OPERATORS),
        left: parseSkillIrValue(entry["left"], `${path}.left`),
        right: parseSkillIrValue(entry["right"], `${path}.right`),
      };
    case "exists":
      return {
        op: "exists",
        value: parseSkillIrValue(entry["value"], `${path}.value`),
      };
    case "not":
      return {
        op: "not",
        value: parseSkillIrCondition(entry["value"], `${path}.value`),
      };
    case "and":
    case "or":
      return {
        op,
        values: parseArray(
          entry["values"],
          `${path}.values`,
          parseSkillIrCondition
        ),
      };
    default:
      return fail(`${path}.op`, "one of compare, exists, not, and, or");
  }
}

function parseSkillTargetRef(value: unknown, path: string) {
  const entry = object(value, path);
  const contentHash = optionalText(entry["contentHash"], `${path}.contentHash`);
  return {
    namespace: text(entry["namespace"], `${path}.namespace`),
    skillId: text(entry["skillId"], `${path}.skillId`),
    version: text(entry["version"], `${path}.version`),
    ...(contentHash === undefined ? {} : { contentHash }),
  };
}

function parseSkillIrNode(value: unknown, path: string): SkillIrNodeView {
  const entry = object(value, path);
  const kind = text(entry["type"], `${path}.type`);
  switch (kind) {
    case "sequence":
      return {
        type: "sequence",
        steps: parseArray(entry["steps"], `${path}.steps`, parseSkillIrNode),
      };
    case "call": {
      const rawInputs = object(entry["inputs"], `${path}.inputs`);
      const inputs: Record<string, SkillIrValueExpressionView> = {};
      for (const [k, val] of Object.entries(rawInputs)) {
        inputs[k] = parseSkillIrValue(val, `${path}.inputs.${k}`);
      }
      return {
        type: "call",
        callId: text(entry["callId"], `${path}.callId`),
        target: parseSkillTargetRef(entry["target"], `${path}.target`),
        inputs,
      };
    }
    case "if": {
      const elseBranch = optional(
        entry["else"],
        `${path}.else`,
        parseSkillIrNode
      );
      const unknownBranch = optional(
        entry["unknown"],
        `${path}.unknown`,
        parseSkillIrNode
      );
      const onFalse = optional(entry["onFalse"], `${path}.onFalse`, (v, p) =>
        oneOf(v, p, ["continue", "stop"] as const)
      );
      const onUnknown = optional(
        entry["onUnknown"],
        `${path}.onUnknown`,
        (v, p) => oneOf(v, p, ["continue", "stop"] as const)
      );
      return {
        type: "if",
        condition: parseSkillIrCondition(
          entry["condition"],
          `${path}.condition`
        ),
        then: parseSkillIrNode(entry["then"], `${path}.then`),
        ...(elseBranch === undefined ? {} : { else: elseBranch }),
        ...(unknownBranch === undefined ? {} : { unknown: unknownBranch }),
        ...(onFalse === undefined ? {} : { onFalse }),
        ...(onUnknown === undefined ? {} : { onUnknown }),
      };
    }
    case "foreach":
      return {
        type: "foreach",
        over: parseSkillIrValue(entry["over"], `${path}.over`),
        itemAs: text(entry["itemAs"], `${path}.itemAs`),
        maxItems: number(entry["maxItems"], `${path}.maxItems`),
        body: parseSkillIrNode(entry["body"], `${path}.body`),
      };
    case "repeat": {
      const until = optional(
        entry["until"],
        `${path}.until`,
        parseSkillIrCondition
      );
      return {
        type: "repeat",
        maxIterations: number(entry["maxIterations"], `${path}.maxIterations`),
        body: parseSkillIrNode(entry["body"], `${path}.body`),
        ...(until === undefined ? {} : { until }),
      };
    }
    default:
      return fail(
        `${path}.type`,
        "one of sequence, call, if, foreach, repeat"
      );
  }
}

function parseSkillIrDocument(
  value: unknown,
  path: string
): SkillIrDocumentView {
  const entry = object(value, path);
  const format = text(entry["format"], `${path}.format`);
  if (format !== "ludens.skill-ir") {
    fail(`${path}.format`, '"ludens.skill-ir"');
  }
  const schemaVersion = number(entry["schemaVersion"], `${path}.schemaVersion`);
  if (schemaVersion !== 1) {
    fail(`${path}.schemaVersion`, "1");
  }
  let outputs: Record<string, SkillIrValueExpressionView> | undefined;
  if (entry["outputs"] !== undefined) {
    const rawOutputs = object(entry["outputs"], `${path}.outputs`);
    outputs = {};
    for (const [k, val] of Object.entries(rawOutputs)) {
      outputs[k] = parseSkillIrValue(val, `${path}.outputs.${k}`);
    }
  }
  return {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: parseSkillIrNode(entry["root"], `${path}.root`),
    ...(outputs === undefined ? {} : { outputs }),
  };
}

export function parseReflex(value: unknown, path = "reflex"): StandingOrderView {
  const entry = object(value, path);
  const conditions = optionalArray(
    entry["conditions"],
    `${path}.conditions`,
    parseReflexCondition
  );
  const skill = optional(entry["skill"], `${path}.skill`, parseSkillTargetRef);
  const inputs = optional(entry["inputs"], `${path}.inputs`, object);
  const program = optional(
    entry["program"],
    `${path}.program`,
    parseSkillIrDocument
  );
  const summarySkills = optionalStringArray(
    entry["summarySkills"],
    `${path}.summarySkills`
  );
  const interruptActive = optional(
    entry["interruptActive"],
    `${path}.interruptActive`,
    boolean
  );
  const note = optionalText(entry["note"], `${path}.note`);
  const preemptedCount = optional(
    entry["preemptedCount"],
    `${path}.preemptedCount`,
    number
  );
  const lastPreemptedAt = optional(
    entry["lastPreemptedAt"],
    `${path}.lastPreemptedAt`,
    number
  );
  const rejectedCount = optional(
    entry["rejectedCount"],
    `${path}.rejectedCount`,
    number
  );
  const lastTriggeredAt = optional(
    entry["lastTriggeredAt"],
    `${path}.lastTriggeredAt`,
    number
  );
  return {
    id: text(entry["id"], `${path}.id`),
    eventType: text(entry["eventType"], `${path}.eventType`),
    ...(conditions === undefined ? {} : { conditions }),
    ...(skill === undefined ? {} : { skill }),
    ...(inputs === undefined ? {} : { inputs }),
    ...(program === undefined ? {} : { program }),
    ...(summarySkills === undefined ? {} : { summarySkills }),
    ...(interruptActive === undefined ? {} : { interruptActive }),
    ...(note === undefined ? {} : { note }),
    createdAt: number(entry["createdAt"], `${path}.createdAt`),
    expiresAt: number(entry["expiresAt"], `${path}.expiresAt`),
    maxTriggers: number(entry["maxTriggers"], `${path}.maxTriggers`),
    cooldownSeconds: number(
      entry["cooldownSeconds"],
      `${path}.cooldownSeconds`
    ),
    triggerCount: number(entry["triggerCount"], `${path}.triggerCount`),
    ...(preemptedCount === undefined ? {} : { preemptedCount }),
    ...(lastPreemptedAt === undefined ? {} : { lastPreemptedAt }),
    ...(rejectedCount === undefined ? {} : { rejectedCount }),
    ...(lastTriggeredAt === undefined ? {} : { lastTriggeredAt }),
  };
}

function parseReflexDesignJob(
  value: unknown,
  path: string
): ReflexDesignJobView {
  const entry = object(value, path);
  const completedAt = optional(
    entry["completedAt"],
    `${path}.completedAt`,
    number
  );
  const summary = optionalText(entry["summary"], `${path}.summary`);
  const mountedOrderIds = optionalStringArray(
    entry["mountedOrderIds"],
    `${path}.mountedOrderIds`
  );
  const reusedOrderIds = optionalStringArray(
    entry["reusedOrderIds"],
    `${path}.reusedOrderIds`
  );
  const replacedOrderIds = optionalStringArray(
    entry["replacedOrderIds"],
    `${path}.replacedOrderIds`
  );
  const missingFacts = optionalStringArray(
    entry["missingFacts"],
    `${path}.missingFacts`
  );
  const errorMessage = optionalText(
    entry["errorMessage"],
    `${path}.errorMessage`
  );
  return {
    jobId: text(entry["jobId"], `${path}.jobId`),
    sessionId: text(entry["sessionId"], `${path}.sessionId`),
    intent: text(entry["intent"], `${path}.intent`),
    status: oneOf(entry["status"], `${path}.status`, REFLEX_DESIGN_JOB_STATUSES),
    attempts: number(entry["attempts"], `${path}.attempts`),
    createdAt: number(entry["createdAt"], `${path}.createdAt`),
    updatedAt: number(entry["updatedAt"], `${path}.updatedAt`),
    ...(completedAt === undefined ? {} : { completedAt }),
    ...(summary === undefined ? {} : { summary }),
    ...(mountedOrderIds === undefined ? {} : { mountedOrderIds }),
    ...(reusedOrderIds === undefined ? {} : { reusedOrderIds }),
    ...(replacedOrderIds === undefined ? {} : { replacedOrderIds }),
    ...(missingFacts === undefined ? {} : { missingFacts }),
    ...(errorMessage === undefined ? {} : { errorMessage }),
  };
}

export function parseReflexActivity(
  value: unknown,
  path = "reflexActivity"
): ReflexActivityResponse {
  const entry = object(value, path);
  return {
    designJobs: parseArray(
      entry["designJobs"],
      `${path}.designJobs`,
      parseReflexDesignJob
    ),
  };
}

export function parseAuditEntry(value: unknown, path = "auditEntry"): AuditEntryBody {
  const entry = object(value, path);
  const result = object(entry["result"], `${path}.result`);
  return {
    at: text(entry["at"], `${path}.at`),
    actor: text(entry["actor"], `${path}.actor`),
    action: text(entry["action"], `${path}.action`),
    ...(entry["target"] === undefined
      ? {}
      : { target: text(entry["target"], `${path}.target`) }),
    ...(entry["params"] === undefined ? {} : { params: entry["params"] }),
    result: {
      ok: boolean(result["ok"], `${path}.result.ok`),
      ...(result["code"] === undefined
        ? {}
        : { code: text(result["code"], `${path}.result.code`) }),
    },
    ...(entry["requestId"] === undefined
      ? {}
      : { requestId: text(entry["requestId"], `${path}.requestId`) }),
  };
}

export function parseAuditPage(value: unknown): AuditPageResponse {
  const entry = object(value, "audit");
  return {
    items: parseArray(entry["items"], "audit.items", parseAuditEntry),
    ...(entry["nextCursor"] === undefined
      ? {}
      : { nextCursor: text(entry["nextCursor"], "audit.nextCursor") }),
    ...(entry["skipped"] === undefined
      ? {}
      : { skipped: number(entry["skipped"], "audit.skipped") }),
  };
}

function traceStatus(value: unknown, path: string): "success" | "error" | "cancelled" {
  const status = text(value, path);
  if (status !== "success" && status !== "error" && status !== "cancelled") {
    throw new TypeError(`${path} must be success, error or cancelled`);
  }
  return status;
}

function parseTraceUsage(value: unknown, path: string): NonNullable<LlmTraceSummaryView["usage"]> {
  const entry = object(value, path);
  return {
    inputTokens: number(entry["inputTokens"], `${path}.inputTokens`),
    outputTokens: number(entry["outputTokens"], `${path}.outputTokens`),
    totalTokens: number(entry["totalTokens"], `${path}.totalTokens`),
    ...(entry["cacheReadTokens"] === undefined
      ? {}
      : { cacheReadTokens: number(entry["cacheReadTokens"], `${path}.cacheReadTokens`) }),
    ...(entry["cacheMissTokens"] === undefined
      ? {}
      : { cacheMissTokens: number(entry["cacheMissTokens"], `${path}.cacheMissTokens`) }),
    ...(entry["cacheWriteTokens"] === undefined
      ? {}
      : { cacheWriteTokens: number(entry["cacheWriteTokens"], `${path}.cacheWriteTokens`) }),
  };
}

export function parseLlmTraceSummary(
  value: unknown,
  path = "llmTrace"
): LlmTraceSummaryView {
  const entry = object(value, path);
  return {
    callId: text(entry["callId"], `${path}.callId`),
    at: text(entry["at"], `${path}.at`),
    atMs: number(entry["atMs"], `${path}.atMs`),
    model: text(entry["model"], `${path}.model`),
    messageCount: number(entry["messageCount"], `${path}.messageCount`),
    toolCount: number(entry["toolCount"], `${path}.toolCount`),
    maxOutputTokens: number(
      entry["maxOutputTokens"],
      `${path}.maxOutputTokens`
    ),
    durationMs: number(entry["durationMs"], `${path}.durationMs`),
    status: traceStatus(entry["status"], `${path}.status`),
    ...(entry["errorCode"] === undefined
      ? {}
      : { errorCode: text(entry["errorCode"], `${path}.errorCode`) }),
    ...(entry["errorMessage"] === undefined
      ? {}
      : { errorMessage: text(entry["errorMessage"], `${path}.errorMessage`) }),
    ...(entry["runId"] === undefined
      ? {}
      : { runId: text(entry["runId"], `${path}.runId`) }),
    ...(entry["turnId"] === undefined
      ? {}
      : { turnId: text(entry["turnId"], `${path}.turnId`) }),
    ...(entry["usage"] === undefined
      ? {}
      : { usage: parseTraceUsage(entry["usage"], `${path}.usage`) }),
  };
}

export function parseLlmTraceList(value: unknown): {
  readonly items: readonly LlmTraceSummaryView[];
} {
  const entry = object(value, "llmTraces");
  const items = entry["items"];
  if (!Array.isArray(items)) {
    throw new TypeError("llmTraces.items must be an array");
  }
  return {
    items: items.map((item, index) =>
      parseLlmTraceSummary(item, `llmTraces.items[${index}]`)
    ),
  };
}

export function parseLlmTraceDetail(value: unknown): LlmTraceDetailView {
  const entry = object(value, "llmTraceDetail");
  return {
    summary: parseLlmTraceSummary(entry["summary"], "llmTraceDetail.summary"),
    input: entry["input"],
    output: entry["output"],
  };
}

export function parseTicket(value: unknown): StreamTicketResponse {
  const entry = object(value, "ticket");
  return {
    ticket: text(entry["ticket"], "ticket.ticket"),
    expiresAt: number(entry["expiresAt"], "ticket.expiresAt"),
    sessions: parseArray(entry["sessions"], "ticket.sessions", text),
  };
}

function dictionary<T>(value: unknown, path: string, parse: (value: unknown, path: string) => T) {
  return Object.fromEntries(Object.entries(object(value, path)).map(([key, item]) =>
    [key, parse(item, `${path}.${key}`)] as const
  ));
}

function count(value: unknown, path: string): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value : fail(path, "a non-negative integer");
}

function gridCoordinate(value: unknown, path: string): number {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : fail(path, "an integer grid coordinate");
}

function blueprintPosition(value: unknown, path: string) {
  return parseCoordinates(object(value, path), path, gridCoordinate);
}

function blueprintBounds(value: unknown, path: string) {
  const entry = object(value, path);
  const min = blueprintPosition(entry.min, `${path}.min`);
  const max = blueprintPosition(entry.max, `${path}.max`);
  if (min.x > max.x || min.y > max.y || min.z > max.z) fail(path, "ordered bounds");
  return { min, max };
}

export function parseBlueprintMetadata(entry: Record<string, unknown>, path: string) {
  return {
    blueprintId: text(entry.blueprintId, `${path}.blueprintId`),
    title: text(entry.title, `${path}.title`),
    bounds: blueprintBounds(entry.bounds, `${path}.bounds`),
    note: optionalText(entry.note, `${path}.note`),
    statusReason: optionalText(entry.statusReason, `${path}.statusReason`),
    currentPhaseId: optionalText(entry.currentPhaseId, `${path}.currentPhaseId`),
    status: optional(entry.status, `${path}.status`, (v, p) => oneOf(v, p, ["planned", "in_progress", "paused", "completed", "abandoned"] as const)),
    revision: optional(entry.revision, `${path}.revision`, count),
  };
}

export function parseBlueprintBlock(entry: Record<string, unknown>, path: string) {
  return {
    expect: text(entry.expect, `${path}.expect`),
    ...(entry.properties === undefined ? {} : {
      properties: dictionary(entry.properties, `${path}.properties`, (v, p) =>
        typeof v === "boolean" || typeof v === "string" ? v : number(v, p)),
    }),
  };
}

export function parseBlueprintCell(value: unknown, path: string): BlueprintCellView {
  const entry = object(value, path);
  return { ...parseCoordinates(entry, path, gridCoordinate), ...parseBlueprintBlock(entry, path) };
}

function blueprintRoute(value: unknown, path: string): BlueprintRouteView {
  const route = object(value, path);
  return {
    prerequisites: optionalStringArray(route.prerequisites, `${path}.prerequisites`),
    warnings: optionalStringArray(route.warnings, `${path}.warnings`),
    designedBy: optionalText(route.designedBy, `${path}.designedBy`),
    phases: parseArray(route.phases, `${path}.phases`, (item, p) => {
      const phase = object(item, p);
      return {
        phaseId: text(phase.phaseId, `${p}.phaseId`),
        title: text(phase.title, `${p}.title`),
        goal: optionalText(phase.goal, `${p}.goal`),
        note: optionalText(phase.note, `${p}.note`),
        dependsOn: optionalStringArray(phase.dependsOn, `${p}.dependsOn`),
        suggestedVantage: optional(phase.suggestedVantage, `${p}.suggestedVantage`, blueprintPosition),
        cells: parseArray(phase.cells, `${p}.cells`, blueprintPosition),
      };
    }),
  };
}

function blueprintCounts(entry: Record<string, unknown>, p: string) {
  return {
    totalCells: count(entry.totalCells, `${p}.totalCells`),
    matchedCells: count(entry.matchedCells, `${p}.matchedCells`),
    missingCells: count(entry.missingCells, `${p}.missingCells`),
    misplacedCells: count(entry.misplacedCells, `${p}.misplacedCells`),
    unobservedCells: count(entry.unobservedCells, `${p}.unobservedCells`),
  };
}

function blueprintProgress<S extends string>(value: unknown, path: string, extraPhaseStatuses: readonly S[]) {
  const entry = object(value, path);
  return {
    ...blueprintCounts(entry, path),
    blueprintId: text(entry.blueprintId, `${path}.blueprintId`),
    revision: count(entry.revision, `${path}.revision`),
    status: text(entry.status, `${path}.status`),
    statusReason: optionalText(entry.statusReason, `${path}.statusReason`),
    updatedAt: number(entry.updatedAt, `${path}.updatedAt`),
    currentPhaseId: optionalText(entry.currentPhaseId, `${path}.currentPhaseId`),
    lastReconciledAt: optional(entry.lastReconciledAt, `${path}.lastReconciledAt`, number),
    phases: optional(entry.phases, `${path}.phases`, (v, p) => parseArray(v, p, (item, key) => {
      const phase = object(item, key);
      return {
        phaseId: text(phase.phaseId, `${key}.phaseId`),
        title: text(phase.title, `${key}.title`),
        status: oneOf(phase.status, `${key}.status`, ["pending", "in_progress", "completed", ...extraPhaseStatuses] as const),
        total: count(phase.total, `${key}.total`),
        matched: count(phase.matched, `${key}.matched`),
        missing: count(phase.missing, `${key}.missing`),
        misplaced: count(phase.misplaced, `${key}.misplaced`),
        unobserved: count(phase.unobserved, `${key}.unobserved`),
      };
    })),
    materialProgress: optional(entry.materialProgress, `${path}.materialProgress`, (v, p) => dictionary(v, p, (item, key) => {
      const material = object(item, key);
      return {
        total: count(material.total, `${key}.total`),
        matched: count(material.matched, `${key}.matched`),
        remaining: count(material.remaining, `${key}.remaining`),
      };
    })),
    observedCellStatuses: optional(entry.observedCellStatuses, `${path}.observedCellStatuses`, (v, p) => dictionary(v, p,
      (status, key) => oneOf(status, key, ["matched", "missing", "misplaced", "unobserved"] as const))),
  };
}

export function parseBlueprintAnnotations<S extends string = never>(entry: Record<string, unknown>, path: string, extraPhaseStatuses: readonly S[] = []) {
  return {
    route: optional(entry.route, `${path}.route`, blueprintRoute),
    progress: optional(entry.progress, `${path}.progress`, (v, p) => blueprintProgress(v, p, extraPhaseStatuses)),
  };
}

function blueprintSummary(entry: Record<string, unknown>, path: string): BlueprintSummaryItemView {
  const meta = parseBlueprintMetadata(entry, path);
  return {
    ...meta,
    ...blueprintCounts(entry, path),
    revision: meta.revision ?? fail(`${path}.revision`, "present"),
    status: meta.status ?? fail(`${path}.status`, "present"),
    solidCount: count(entry.solidCount, `${path}.solidCount`),
    emptyCount: count(entry.emptyCount, `${path}.emptyCount`),
    countsByExpect: dictionary(entry.countsByExpect, `${path}.countsByExpect`, count),
    hasRoute: boolean(entry.hasRoute, `${path}.hasRoute`),
    phaseCount: count(entry.phaseCount, `${path}.phaseCount`),
    designedBy: optionalText(entry.designedBy, `${path}.designedBy`),
    updatedAt: number(entry.updatedAt, `${path}.updatedAt`),
  };
}

function blueprintJob(value: unknown, path: string): BlueprintDesignJobView {
  const entry = object(value, path);
  return {
    jobId: text(entry.jobId, `${path}.jobId`),
    blueprintId: text(entry.blueprintId, `${path}.blueprintId`),
    intent: text(entry.intent, `${path}.intent`),
    siteBounds: blueprintBounds(entry.siteBounds, `${path}.siteBounds`),
    status: oneOf(entry.status, `${path}.status`, ["running", "completed", "failed", "disconnected", "cancelled", "unknown"]),
    stage: oneOf(entry.stage, `${path}.stage`, ["reading_site", "generating", "validating", "repairing", "persisting", "finished"]),
    attemptsUsed: count(entry.attemptsUsed, `${path}.attemptsUsed`),
    startedAt: number(entry.startedAt, `${path}.startedAt`),
    updatedAt: number(entry.updatedAt, `${path}.updatedAt`),
    endedAt: optional(entry.endedAt, `${path}.endedAt`, number),
    blueprintRevision: optional(entry.blueprintRevision, `${path}.blueprintRevision`, count),
    errorCode: optionalText(entry.errorCode, `${path}.errorCode`),
    errorMessage: optionalText(entry.errorMessage, `${path}.errorMessage`),
    errors: optionalStringArray(entry.errors, `${path}.errors`),
    warnings: optionalStringArray(entry.warnings, `${path}.warnings`),
    disconnected: optional(entry.disconnected, `${path}.disconnected`, boolean),
    recoveryNote: optionalText(entry.recoveryNote, `${path}.recoveryNote`),
  };
}

function blueprintSession(entry: Record<string, unknown>) {
  return {
    sessionKey: text(entry.sessionKey, "sessionKey"),
    profileId: text(entry.profileId, "profileId"),
    partition: text(entry.partition, "partition"),
  };
}

export function parseSessionBlueprintsList(value: unknown): SessionBlueprintsListView {
  const entry = object(value, "sessionBlueprints");
  return {
    ...blueprintSession(entry),
    blueprints: parseArray(entry.blueprints, "blueprints", (item, path) => blueprintSummary(object(item, path), path)),
    designJobs: parseArray(entry.designJobs, "designJobs", blueprintJob),
  };
}

export function parseSessionBlueprintDetail(value: unknown): SessionBlueprintDetailView {
  const entry = object(value, "sessionBlueprint");
  const plan = object(entry.blueprint, "blueprint");
  return {
    ...blueprintSession(entry),
    blueprint: {
      ...blueprintSummary(plan, "blueprint"),
      cells: parseArray(plan.cells, "blueprint.cells", parseBlueprintCell),
      ...parseBlueprintAnnotations(plan, "blueprint"),
    },
  };
}

function parseVoxelVec3(value: unknown, path: string): VoxelVec3View {
  return parseCoordinates(object(value, path), path, number);
}

function parseCoordinates(entry: Record<string, unknown>, path: string, parse: typeof number) {
  return {
    x: parse(entry["x"], `${path}.x`),
    y: parse(entry["y"], `${path}.y`),
    z: parse(entry["z"], `${path}.z`),
  };
}

function parseVoxelBounds(value: unknown, path: string): VoxelBoundsView {
  const entry = object(value, path);
  return {
    minX: number(entry["minX"], `${path}.minX`),
    maxX: number(entry["maxX"], `${path}.maxX`),
    minY: number(entry["minY"], `${path}.minY`),
    maxY: number(entry["maxY"], `${path}.maxY`),
    minZ: number(entry["minZ"], `${path}.minZ`),
    maxZ: number(entry["maxZ"], `${path}.maxZ`),
  };
}

function parseVoxelChunkTile(value: unknown, path: string): VoxelChunkTileView {
  const entry = object(value, path);
  return {
    cx: number(entry["cx"], `${path}.cx`),
    cz: number(entry["cz"], `${path}.cz`),
    sections: number(entry["sections"], `${path}.sections`),
    observedCells: number(entry["observedCells"], `${path}.observedCells`),
  };
}

function parseVoxelScopeSummary(
  value: unknown,
  path: string
): VoxelScopeSummaryView {
  const entry = object(value, path);
  return {
    worldId: text(entry["worldId"], `${path}.worldId`),
    dimension: text(entry["dimension"], `${path}.dimension`),
    sections: number(entry["sections"], `${path}.sections`),
    observedCells: number(entry["observedCells"], `${path}.observedCells`),
    bounds: parseVoxelBounds(entry["bounds"], `${path}.bounds`),
    suggestedCenter: parseVoxelVec3(
      entry["suggestedCenter"],
      `${path}.suggestedCenter`
    ),
    chunks: parseArray(entry["chunks"], `${path}.chunks`, parseVoxelChunkTile),
    ...(entry["markers"] === undefined
      ? {}
      : {
          markers: parseArray(
            entry["markers"],
            `${path}.markers`,
            parseVoxelFactMarker
          ),
        }),
  };
}

export function parseVoxelDatabaseSummary(
  value: unknown
): VoxelDatabaseSummaryView {
  const entry = object(value, "voxelSummary");
  return {
    fileName: text(entry["fileName"], "voxelSummary.fileName"),
    fileBytes: number(entry["fileBytes"], "voxelSummary.fileBytes"),
    schemaVersion: number(entry["schemaVersion"], "voxelSummary.schemaVersion"),
    scopes: parseArray(
      entry["scopes"],
      "voxelSummary.scopes",
      parseVoxelScopeSummary
    ),
  };
}

function parseVoxelCellEvidence(
  value: unknown,
  path: string
): VoxelCellEvidenceView {
  const entry = object(value, path);
  return {
    stateComplete: boolean(entry["stateComplete"], `${path}.stateComplete`),
    evidence: oneOf(entry["evidence"], `${path}.evidence`, [
      "seen",
      "contact",
      "confirmed_effect",
    ] as const),
    observedAt: number(entry["observedAt"], `${path}.observedAt`),
    ...(entry["observedWorldTick"] === undefined
      ? {}
      : {
          observedWorldTick: number(
            entry["observedWorldTick"],
            `${path}.observedWorldTick`
          ),
        }),
    source: oneOf(entry["source"], `${path}.source`, [
      "vision",
      "agent_action",
      "local_rescan",
    ] as const),
    sessionId: text(entry["sessionId"], `${path}.sessionId`),
    ...(entry["originObservationId"] === undefined
      ? {}
      : {
          originObservationId: number(
            entry["originObservationId"],
            `${path}.originObservationId`
          ),
        }),
    sequence: number(entry["sequence"], `${path}.sequence`),
    ...(entry["actionId"] === undefined
      ? {}
      : { actionId: text(entry["actionId"], `${path}.actionId`) }),
    revision: number(entry["revision"], `${path}.revision`),
    freshness: oneOf(entry["freshness"], `${path}.freshness`, [
      "FRESH",
      "STALE",
    ] as const),
    ...(entry["staleReason"] === undefined
      ? {}
      : {
          staleReason: oneOf(entry["staleReason"], `${path}.staleReason`, [
            "unloaded",
            "observation_gap",
            "expired",
            "pending_effect",
            "conflict",
          ] as const),
        }),
    validUntil: number(entry["validUntil"], `${path}.validUntil`),
  };
}

function parseVoxelCell(value: unknown, path: string): VoxelCellView {
  const entry = object(value, path);
  return {
    x: number(entry["x"], `${path}.x`),
    y: number(entry["y"], `${path}.y`),
    z: number(entry["z"], `${path}.z`),
    state: text(entry["state"], `${path}.state`),
    observedAt: number(entry["observedAt"], `${path}.observedAt`),
    source: text(entry["source"], `${path}.source`),
    evidence: text(entry["evidence"], `${path}.evidence`),
    stateComplete: boolean(entry["stateComplete"], `${path}.stateComplete`),
    freshness: text(entry["freshness"], `${path}.freshness`),
    ...(entry["staleReason"] === undefined
      ? {}
      : { staleReason: text(entry["staleReason"], `${path}.staleReason`) }),
    sessionId: text(entry["sessionId"], `${path}.sessionId`),
    traversed: boolean(entry["traversed"], `${path}.traversed`),
    modified: boolean(entry["modified"], `${path}.modified`),
    risk: boolean(entry["risk"], `${path}.risk`),
    ...(entry["snapshotEvidence"] === undefined
      ? {}
      : {
          snapshotEvidence: parseVoxelCellEvidence(
            entry["snapshotEvidence"],
            `${path}.snapshotEvidence`
          ),
        }),
  };
}

const VOXEL_FACT_MARKER_TYPE_MAP = {
  resource: true,
  container: true,
  portal: true,
  place: true,
  anchor: true,
  entity: true,
} as const satisfies Record<VoxelFactMarkerView["type"], true>;

const VOXEL_FACT_MARKER_TYPES = Object.keys(
  VOXEL_FACT_MARKER_TYPE_MAP
) as readonly VoxelFactMarkerView["type"][];

function parseVoxelFactMarker(
  value: unknown,
  path: string
): VoxelFactMarkerView {
  const entry = object(value, path);
  return {
    id: text(entry["id"], `${path}.id`),
    type: oneOf(entry["type"], `${path}.type`, VOXEL_FACT_MARKER_TYPES),
    kind: text(entry["kind"], `${path}.kind`),
    label: text(entry["label"], `${path}.label`),
    worldId: text(entry["worldId"], `${path}.worldId`),
    dimension: text(entry["dimension"], `${path}.dimension`),
    pos: parseVoxelVec3(entry["pos"], `${path}.pos`),
    locationKind: oneOf(entry["locationKind"], `${path}.locationKind`, [
      "exact",
      "area",
    ] as const),
    ...(entry["radius"] === undefined
      ? {}
      : { radius: number(entry["radius"], `${path}.radius`) }),
    observedAt: number(entry["observedAt"], `${path}.observedAt`),
    source: text(entry["source"], `${path}.source`),
    gone: boolean(entry["gone"], `${path}.gone`),
    data: parseRecord(entry["data"], `${path}.data`),
  };
}

function parseVoxelPathHeatCell(
  value: unknown,
  path: string
): VoxelPathHeatCellView {
  const entry = object(value, path);
  return {
    bx: number(entry["bx"], `${path}.bx`),
    by: number(entry["by"], `${path}.by`),
    bz: number(entry["bz"], `${path}.bz`),
    x: number(entry["x"], `${path}.x`),
    y: number(entry["y"], `${path}.y`),
    z: number(entry["z"], `${path}.z`),
    outMask: number(entry["outMask"], `${path}.outMask`),
    hits: number(entry["hits"], `${path}.hits`),
    lastVisitedAt: number(entry["lastVisitedAt"], `${path}.lastVisitedAt`),
    flags: number(entry["flags"], `${path}.flags`),
  };
}

function parseVoxelRegionQuery(
  value: unknown,
  path: string
): VoxelRegionQueryView {
  const entry = object(value, path);
  return {
    worldId: text(entry["worldId"], `${path}.worldId`),
    dimension: text(entry["dimension"], `${path}.dimension`),
    bounds: parseVoxelBounds(entry["bounds"], `${path}.bounds`),
    ...(entry["limitPreset"] === undefined
      ? {}
      : {
          limitPreset: oneOf(entry["limitPreset"], `${path}.limitPreset`, [
            "standard",
            "expanded",
          ] as const),
        }),
  };
}

export function parseVoxelRegionData(value: unknown): VoxelRegionDataView {
  const entry = object(value, "voxelRegion");
  const stats = object(entry["stats"], "voxelRegion.stats");
  return {
    query: parseVoxelRegionQuery(entry["query"], "voxelRegion.query"),
    bounds: parseVoxelBounds(entry["bounds"], "voxelRegion.bounds"),
    cells: parseArray(entry["cells"], "voxelRegion.cells", parseVoxelCell),
    markers: parseArray(
      entry["markers"],
      "voxelRegion.markers",
      parseVoxelFactMarker
    ),
    ...(entry["pathHeatmap"] === undefined
      ? {}
      : {
          pathHeatmap: parseArray(
            entry["pathHeatmap"],
            "voxelRegion.pathHeatmap",
            parseVoxelPathHeatCell
          ),
        }),
    stats: {
      sections: number(stats["sections"], "voxelRegion.stats.sections"),
      observedCells: number(
        stats["observedCells"],
        "voxelRegion.stats.observedCells"
      ),
      airCells: number(stats["airCells"], "voxelRegion.stats.airCells"),
      solidCells: number(stats["solidCells"], "voxelRegion.stats.solidCells"),
      staleCells: number(stats["staleCells"], "voxelRegion.stats.staleCells"),
      latestObservedAt: nullable(
        stats["latestObservedAt"],
        "voxelRegion.stats.latestObservedAt",
        number
      ),
    },
  };
}

const TOKEN_USAGE_GRANULARITIES = [1, 5, 15, 30, 60] as const;

function parseTokenUsageBucketMinutes(
  value: unknown,
  path: string
): TokenUsageBucketMinutesView {
  const num = number(value, path);
  if ((TOKEN_USAGE_GRANULARITIES as readonly number[]).includes(num)) {
    return num as TokenUsageBucketMinutesView;
  }
  return fail(path, "one of 1, 5, 15, 30, 60");
}

function parseTokenUsageTotals(
  value: unknown,
  path: string
): TokenUsageTotalsView {
  const entry = object(value, path);
  return {
    callCount: number(entry["callCount"], `${path}.callCount`),
    errorCount: number(entry["errorCount"], `${path}.errorCount`),
    inputTokens: number(entry["inputTokens"], `${path}.inputTokens`),
    cacheHitTokens: number(entry["cacheHitTokens"], `${path}.cacheHitTokens`),
    cacheMissTokens: number(
      entry["cacheMissTokens"],
      `${path}.cacheMissTokens`
    ),
    outputTokens: number(entry["outputTokens"], `${path}.outputTokens`),
    reasoningTokens: number(entry["reasoningTokens"], `${path}.reasoningTokens`),
    totalDurationMs: number(
      entry["totalDurationMs"],
      `${path}.totalDurationMs`
    ),
  };
}

function parseTokenUsageBucket(
  value: unknown,
  path: string
): TokenUsageBucketView {
  const entry = object(value, path);
  return {
    bucketStartMs: number(entry["bucketStartMs"], `${path}.bucketStartMs`),
    bucketMinutes: number(entry["bucketMinutes"], `${path}.bucketMinutes`),
    ...parseTokenUsageTotals(entry, path),
  };
}

function parseTokenUsageSessionBreakdown(
  value: unknown,
  path: string
): TokenUsageSessionBreakdownView {
  const entry = object(value, path);
  return {
    sessionKey: text(entry["sessionKey"], `${path}.sessionKey`),
    lastActiveAt: number(entry["lastActiveAt"], `${path}.lastActiveAt`),
    ...parseTokenUsageTotals(entry, path),
  };
}

function parseTokenUsageModelBreakdown(
  value: unknown,
  path: string
): TokenUsageModelBreakdownView {
  const entry = object(value, path);
  return {
    model: text(entry["model"], `${path}.model`),
    providerId: text(entry["providerId"], `${path}.providerId`),
    ...parseTokenUsageTotals(entry, path),
  };
}

export function parseTokenUsageSettings(
  value: unknown
): TokenUsageSettingsView {
  const entry = object(value, "tokenUsageSettings");
  return {
    enabled: boolean(entry["enabled"], "tokenUsageSettings.enabled"),
    bucketMinutes: parseTokenUsageBucketMinutes(
      entry["bucketMinutes"],
      "tokenUsageSettings.bucketMinutes"
    ),
  };
}

export function parseTokenUsageQuery(value: unknown): TokenUsageQueryResponse {
  const entry = object(value, "tokenUsage");
  return {
    enabled: boolean(entry["enabled"], "tokenUsage.enabled"),
    bucketMinutes: parseTokenUsageBucketMinutes(
      entry["bucketMinutes"],
      "tokenUsage.bucketMinutes"
    ),
    granularityMinutes: parseTokenUsageBucketMinutes(
      entry["granularityMinutes"],
      "tokenUsage.granularityMinutes"
    ),
    scope: oneOf(entry["scope"], "tokenUsage.scope", ["all", "session"] as const),
    ...(entry["sessionKey"] === undefined
      ? {}
      : { sessionKey: text(entry["sessionKey"], "tokenUsage.sessionKey") }),
    ...(entry["fromMs"] === undefined
      ? {}
      : { fromMs: number(entry["fromMs"], "tokenUsage.fromMs") }),
    ...(entry["toMs"] === undefined
      ? {}
      : { toMs: number(entry["toMs"], "tokenUsage.toMs") }),
    totals: parseTokenUsageTotals(entry["totals"], "tokenUsage.totals"),
    buckets: parseArray(
      entry["buckets"],
      "tokenUsage.buckets",
      parseTokenUsageBucket
    ),
    bySession: parseArray(
      entry["bySession"],
      "tokenUsage.bySession",
      parseTokenUsageSessionBreakdown
    ),
    byModel: parseArray(
      entry["byModel"],
      "tokenUsage.byModel",
      parseTokenUsageModelBreakdown
    ),
  };
}

export function parseTokenUsageClear(value: unknown): {
  readonly cleared: true;
  readonly deleted: number;
  readonly sessionKey?: string;
} {
  const entry = object(value, "tokenUsageClear");
  const cleared = boolean(entry["cleared"], "tokenUsageClear.cleared");
  if (!cleared) {
    fail("tokenUsageClear.cleared", "true");
  }
  return {
    cleared: true,
    deleted: number(entry["deleted"], "tokenUsageClear.deleted"),
    ...(entry["sessionKey"] === undefined
      ? {}
      : { sessionKey: text(entry["sessionKey"], "tokenUsageClear.sessionKey") }),
  };
}

export function parseSessionBackupSummary(
  value: unknown,
  path = "backup"
): SessionBackupSummaryView {
  const entry = object(value, path);
  return {
    backupId: text(entry["backupId"], `${path}.backupId`),
    sessionKey: text(entry["sessionKey"], `${path}.sessionKey`),
    kind: oneOf(entry["kind"], `${path}.kind`, ["manual", "pre_upgrade"] as const),
    ...(entry["label"] === undefined
      ? {}
      : { label: text(entry["label"], `${path}.label`) }),
    createdAt: text(entry["createdAt"], `${path}.createdAt`),
    ludensVersion: text(entry["ludensVersion"], `${path}.ludensVersion`),
    packageId: text(entry["packageId"], `${path}.packageId`),
    adapterId: text(entry["adapterId"], `${path}.adapterId`),
    adapterVersion: text(entry["adapterVersion"], `${path}.adapterVersion`),
    worldKey: text(entry["worldKey"], `${path}.worldKey`),
    memoryPartition: parsePartition(
      entry["memoryPartition"],
      `${path}.memoryPartition`
    ),
    memoryBackend: oneOf(entry["memoryBackend"], `${path}.memoryBackend`, [
      "sqlite",
      "hindsight",
    ] as const),
    sharedPartition: boolean(
      entry["sharedPartition"],
      `${path}.sharedPartition`
    ),
    includesTraces: boolean(entry["includesTraces"], `${path}.includesTraces`),
    ...(entry["upgradeFromVersion"] === undefined
      ? {}
      : {
          upgradeFromVersion: text(
            entry["upgradeFromVersion"],
            `${path}.upgradeFromVersion`
          ),
        }),
    ...(entry["upgradeToVersion"] === undefined
      ? {}
      : {
          upgradeToVersion: text(
            entry["upgradeToVersion"],
            `${path}.upgradeToVersion`
          ),
        }),
    totalBytes: number(entry["totalBytes"], `${path}.totalBytes`),
    backupPath: text(entry["backupPath"], `${path}.backupPath`),
    canRollback: boolean(entry["canRollback"], `${path}.canRollback`),
    missingAdapterVersion: boolean(
      entry["missingAdapterVersion"],
      `${path}.missingAdapterVersion`
    ),
  };
}

export function parseSessionBackupList(value: unknown): SessionBackupListView {
  const entry = object(value, "backups");
  return {
    sessionKey: text(entry["sessionKey"], "backups.sessionKey"),
    totalBytes: number(entry["totalBytes"], "backups.totalBytes"),
    ...(entry["tracesBytes"] === undefined
      ? {}
      : { tracesBytes: number(entry["tracesBytes"], "backups.tracesBytes") }),
    ...(entry["availableDiskBytes"] === undefined
      ? {}
      : {
          availableDiskBytes: nullable(
            entry["availableDiskBytes"],
            "backups.availableDiskBytes",
            number
          ),
        }),
    backups: parseArray(
      entry["backups"],
      "backups.backups",
      parseSessionBackupSummary
    ),
  };
}

export function parseCloneFromBackupResult(
  value: unknown
): CloneFromBackupResultView {
  const entry = object(value, "backupClone");
  return {
    sourceSessionKey: text(
      entry["sourceSessionKey"],
      "backupClone.sourceSessionKey"
    ),
    backupId: text(entry["backupId"], "backupClone.backupId"),
    clonedSessionKey: text(
      entry["clonedSessionKey"],
      "backupClone.clonedSessionKey"
    ),
    clonedWorldKey: text(entry["clonedWorldKey"], "backupClone.clonedWorldKey"),
    adapterVersion: text(entry["adapterVersion"], "backupClone.adapterVersion"),
    clonedStarted: boolean(entry["clonedStarted"], "backupClone.clonedStarted"),
    ...(entry["clonedStartError"] === undefined
      ? {}
      : {
          clonedStartError: text(
            entry["clonedStartError"],
            "backupClone.clonedStartError"
          ),
        }),
  };
}

export function parseCreateSessionBackupResult(
  value: unknown
): CreateSessionBackupResultView {
  const entry = object(value, "backupCreate");
  return {
    backup: parseSessionBackupSummary(entry["backup"], "backupCreate.backup"),
    stoppedForBackup: boolean(
      entry["stoppedForBackup"],
      "backupCreate.stoppedForBackup"
    ),
    resumed: boolean(entry["resumed"], "backupCreate.resumed"),
    ...(entry["resumeError"] === undefined
      ? {}
      : { resumeError: text(entry["resumeError"], "backupCreate.resumeError") }),
  };
}

export function parseRestoreSessionBackupResult(
  value: unknown
): RestoreSessionBackupResultView {
  const entry = object(value, "backupRestore");
  return {
    sessionKey: text(entry["sessionKey"], "backupRestore.sessionKey"),
    backupId: text(entry["backupId"], "backupRestore.backupId"),
    restoredAdapterVersion: text(
      entry["restoredAdapterVersion"],
      "backupRestore.restoredAdapterVersion"
    ),
    restoredSharedMemory: boolean(
      entry["restoredSharedMemory"],
      "backupRestore.restoredSharedMemory"
    ),
    resumed: boolean(entry["resumed"], "backupRestore.resumed"),
    ...(entry["resumeError"] === undefined
      ? {}
      : { resumeError: text(entry["resumeError"], "backupRestore.resumeError") }),
  };
}

export function parseDeleteSessionBackupResult(value: unknown): {
  readonly deleted: true;
  readonly backupId: string;
} {
  const entry = object(value, "backupDelete");
  const deleted = boolean(entry["deleted"], "backupDelete.deleted");
  if (!deleted) {
    fail("backupDelete.deleted", "true");
  }
  return {
    deleted: true,
    backupId: text(entry["backupId"], "backupDelete.backupId"),
  };
}

export function parseSessionMigrationPlan(
  value: unknown
): SessionMigrationPlanView {
  const entry = object(value, "migrationPlan");
  const diff = object(entry["baseSkillDiff"], "migrationPlan.baseSkillDiff");
  return {
    sessionKey: text(entry["sessionKey"], "migrationPlan.sessionKey"),
    packageId: text(entry["packageId"], "migrationPlan.packageId"),
    mode: oneOf(entry["mode"], "migrationPlan.mode", [
      "in_place",
      "clone",
    ] as const),
    currentVersion: text(
      entry["currentVersion"],
      "migrationPlan.currentVersion"
    ),
    targetVersion: text(entry["targetVersion"], "migrationPlan.targetVersion"),
    targetEnabled: boolean(
      entry["targetEnabled"],
      "migrationPlan.targetEnabled"
    ),
    isLive: boolean(entry["isLive"], "migrationPlan.isLive"),
    estimatedBackupBytes: number(
      entry["estimatedBackupBytes"],
      "migrationPlan.estimatedBackupBytes"
    ),
    tracesBytes: number(entry["tracesBytes"], "migrationPlan.tracesBytes"),
    availableDiskBytes: nullable(
      entry["availableDiskBytes"],
      "migrationPlan.availableDiskBytes",
      number
    ),
    memoryPartition: parsePartition(
      entry["memoryPartition"],
      "migrationPlan.memoryPartition"
    ),
    memoryBackend: oneOf(entry["memoryBackend"], "migrationPlan.memoryBackend", [
      "sqlite",
      "hindsight",
    ] as const),
    sharedPartition: boolean(
      entry["sharedPartition"],
      "migrationPlan.sharedPartition"
    ),
    baseSkillDiff: {
      added: parseArray(diff["added"], "migrationPlan.baseSkillDiff.added", text),
      changed: parseArray(
        diff["changed"],
        "migrationPlan.baseSkillDiff.changed",
        text
      ),
      removed: parseArray(
        diff["removed"],
        "migrationPlan.baseSkillDiff.removed",
        text
      ),
    },
    affectedDerivedSkills: parseArray(
      entry["affectedDerivedSkills"],
      "migrationPlan.affectedDerivedSkills",
      (item, itemPath) => {
        const obj = object(item, itemPath);
        return {
          namespace: text(obj["namespace"], `${itemPath}.namespace`),
          skillId: text(obj["skillId"], `${itemPath}.skillId`),
          version: text(obj["version"], `${itemPath}.version`),
          dependsOn: parseArray(obj["dependsOn"], `${itemPath}.dependsOn`, text),
        };
      }
    ),
    connectionConflictSessions: parseArray(
      entry["connectionConflictSessions"],
      "migrationPlan.connectionConflictSessions",
      text
    ),
    warnings: parseArray(entry["warnings"], "migrationPlan.warnings", text),
  };
}

export function parseExecuteSessionMigrationResult(
  value: unknown
): ExecuteSessionMigrationResultView {
  const entry = object(value, "migrationResult");
  const mode = oneOf(entry["mode"], "migrationResult.mode", [
    "in_place",
    "clone",
  ] as const);
  if (mode === "in_place") {
    return {
      mode: "in_place",
      sessionKey: text(entry["sessionKey"], "migrationResult.sessionKey"),
      fromVersion: text(entry["fromVersion"], "migrationResult.fromVersion"),
      toVersion: text(entry["toVersion"], "migrationResult.toVersion"),
      backup: parseSessionBackupSummary(
        entry["backup"],
        "migrationResult.backup"
      ),
      resumed: boolean(entry["resumed"], "migrationResult.resumed"),
      ...(entry["resumeError"] === undefined
        ? {}
        : {
            resumeError: text(
              entry["resumeError"],
              "migrationResult.resumeError"
            ),
          }),
    };
  }
  return {
    mode: "clone",
    sourceSessionKey: text(
      entry["sourceSessionKey"],
      "migrationResult.sourceSessionKey"
    ),
    clonedSessionKey: text(
      entry["clonedSessionKey"],
      "migrationResult.clonedSessionKey"
    ),
    clonedWorldKey: text(
      entry["clonedWorldKey"],
      "migrationResult.clonedWorldKey"
    ),
    fromVersion: text(entry["fromVersion"], "migrationResult.fromVersion"),
    toVersion: text(entry["toVersion"], "migrationResult.toVersion"),
    sourceStoppedForSnapshot: boolean(
      entry["sourceStoppedForSnapshot"],
      "migrationResult.sourceStoppedForSnapshot"
    ),
    sourceResumed: boolean(
      entry["sourceResumed"],
      "migrationResult.sourceResumed"
    ),
    ...(entry["sourceResumeError"] === undefined
      ? {}
      : {
          sourceResumeError: text(
            entry["sourceResumeError"],
            "migrationResult.sourceResumeError"
          ),
        }),
    clonedStarted: boolean(
      entry["clonedStarted"],
      "migrationResult.clonedStarted"
    ),
    ...(entry["clonedStartError"] === undefined
      ? {}
      : {
          clonedStartError: text(
            entry["clonedStartError"],
            "migrationResult.clonedStartError"
          ),
        }),
  };
}

export function parseDefaultVersionResult(value: unknown): {
  readonly packageId: string;
  readonly defaultVersion: string;
} {
  const entry = object(value, "defaultVersion");
  return {
    packageId: text(entry["packageId"], "defaultVersion.packageId"),
    defaultVersion: text(entry["defaultVersion"], "defaultVersion.defaultVersion"),
  };
}

const EVAL_SOURCES = ["save_file", "live_memory", "hybrid"] as const;
const EVAL_PROVENANCES = ["omniscient_save", "viewer_scoped"] as const;
const EVAL_STATUSES = ["ok", "warn", "bottleneck", "unavailable"] as const;
const EVAL_SEVERITIES = ["info", "warn", "critical"] as const;

function parseEvaluationMetric(value: unknown, path: string): EvaluationMetricView {
  const entry = object(value, path);
  const rawVal = entry["value"];
  return {
    id: text(entry["id"], `${path}.id`),
    label: text(entry["label"], `${path}.label`),
    value: rawVal === null ? null : number(rawVal, `${path}.value`),
    formattedValue: text(entry["formattedValue"], `${path}.formattedValue`),
    ...(entry["unit"] === undefined ? {} : { unit: text(entry["unit"], `${path}.unit`) }),
    ...(entry["targetLabel"] === undefined
      ? {}
      : { targetLabel: text(entry["targetLabel"], `${path}.targetLabel`) }),
    ...(entry["percentile"] === undefined
      ? {}
      : {
          percentile:
            entry["percentile"] === null
              ? null
              : number(entry["percentile"], `${path}.percentile`),
        }),
    ...(entry["tier"] === undefined ? {} : { tier: text(entry["tier"], `${path}.tier`) }),
    ...(entry["status"] === undefined
      ? {}
      : { status: oneOf(entry["status"], `${path}.status`, EVAL_STATUSES) }),
  };
}

function parseEvaluationDimension(value: unknown, path: string): EvaluationDimensionView {
  const entry = object(value, path);
  return {
    id: text(entry["id"], `${path}.id`),
    label: text(entry["label"], `${path}.label`),
    score: entry["score"] === null ? null : number(entry["score"], `${path}.score`),
    maxScore: number(entry["maxScore"], `${path}.maxScore`),
    ...(entry["weight"] === undefined
      ? {}
      : { weight: number(entry["weight"], `${path}.weight`) }),
    ...(entry["grade"] === undefined ? {} : { grade: text(entry["grade"], `${path}.grade`) }),
    ...(entry["tier"] === undefined ? {} : { tier: text(entry["tier"], `${path}.tier`) }),
    ...(entry["status"] === undefined
      ? {}
      : { status: oneOf(entry["status"], `${path}.status`, EVAL_STATUSES) }),
    ...(entry["note"] === undefined ? {} : { note: text(entry["note"], `${path}.note`) }),
    metrics: parseArray(entry["metrics"], `${path}.metrics`, parseEvaluationMetric),
  };
}

function parseEvaluationDiagnostic(
  value: unknown,
  path: string
): EvaluationDiagnosticView {
  const entry = object(value, path);
  return {
    severity: oneOf(entry["severity"], `${path}.severity`, EVAL_SEVERITIES),
    code: text(entry["code"], `${path}.code`),
    title: text(entry["title"], `${path}.title`),
    detail: text(entry["detail"], `${path}.detail`),
  };
}

function parseStringRecord(
  value: unknown,
  path: string
): Readonly<Record<string, string>> {
  const entry = object(value, path);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(entry)) {
    out[k] = text(v, `${path}.${k}`);
  }
  return out;
}

function parseLocaleOverlay(
  value: unknown,
  path: string
): EvaluationReportLocaleOverlayView {
  const entry = object(value, path);
  let dimensions:
    | Record<string, { readonly label?: string; readonly note?: string }>
    | undefined;
  if (entry["dimensions"] !== undefined) {
    const raw = object(entry["dimensions"], `${path}.dimensions`);
    dimensions = {};
    for (const [id, item] of Object.entries(raw)) {
      const rec = object(item, `${path}.dimensions.${id}`);
      dimensions[id] = {
        ...(rec["label"] === undefined
          ? {}
          : { label: text(rec["label"], `${path}.dimensions.${id}.label`) }),
        ...(rec["note"] === undefined
          ? {}
          : { note: text(rec["note"], `${path}.dimensions.${id}.note`) }),
      };
    }
  }
  let metrics:
    | Record<
        string,
        {
          readonly label?: string;
          readonly formattedValue?: string;
          readonly targetLabel?: string;
        }
      >
    | undefined;
  if (entry["metrics"] !== undefined) {
    const raw = object(entry["metrics"], `${path}.metrics`);
    metrics = {};
    for (const [id, item] of Object.entries(raw)) {
      const rec = object(item, `${path}.metrics.${id}`);
      metrics[id] = {
        ...(rec["label"] === undefined
          ? {}
          : { label: text(rec["label"], `${path}.metrics.${id}.label`) }),
        ...(rec["formattedValue"] === undefined
          ? {}
          : {
              formattedValue: text(
                rec["formattedValue"],
                `${path}.metrics.${id}.formattedValue`
              ),
            }),
        ...(rec["targetLabel"] === undefined
          ? {}
          : {
              targetLabel: text(
                rec["targetLabel"],
                `${path}.metrics.${id}.targetLabel`
              ),
            }),
      };
    }
  }
  let diagnostics:
    | Record<string, { readonly title?: string; readonly detail?: string }>
    | undefined;
  if (entry["diagnostics"] !== undefined) {
    const raw = object(entry["diagnostics"], `${path}.diagnostics`);
    diagnostics = {};
    for (const [code, item] of Object.entries(raw)) {
      const rec = object(item, `${path}.diagnostics.${code}`);
      diagnostics[code] = {
        ...(rec["title"] === undefined
          ? {}
          : { title: text(rec["title"], `${path}.diagnostics.${code}.title`) }),
        ...(rec["detail"] === undefined
          ? {}
          : {
              detail: text(rec["detail"], `${path}.diagnostics.${code}.detail`),
            }),
      };
    }
  }
  return {
    ...(entry["evaluatorName"] === undefined
      ? {}
      : { evaluatorName: text(entry["evaluatorName"], `${path}.evaluatorName`) }),
    ...(entry["gameTimeLabel"] === undefined
      ? {}
      : { gameTimeLabel: text(entry["gameTimeLabel"], `${path}.gameTimeLabel`) }),
    ...(entry["overallLabel"] === undefined
      ? {}
      : { overallLabel: text(entry["overallLabel"], `${path}.overallLabel`) }),
    ...(entry["overallSummary"] === undefined
      ? {}
      : {
          overallSummary: text(
            entry["overallSummary"],
            `${path}.overallSummary`
          ),
        }),
    ...(dimensions === undefined ? {} : { dimensions }),
    ...(metrics === undefined ? {} : { metrics }),
    ...(diagnostics === undefined ? {} : { diagnostics }),
    ...(entry["metadataLabels"] === undefined
      ? {}
      : {
          metadataLabels: parseStringRecord(
            entry["metadataLabels"],
            `${path}.metadataLabels`
          ),
        }),
    ...(entry["metadataValues"] === undefined
      ? {}
      : {
          metadataValues: parseStringRecord(
            entry["metadataValues"],
            `${path}.metadataValues`
          ),
        }),
    ...(entry["tierLabels"] === undefined
      ? {}
      : {
          tierLabels: parseStringRecord(
            entry["tierLabels"],
            `${path}.tierLabels`
          ),
        }),
  };
}

function parseEvaluationReport(value: unknown, path: string): EvaluationReportView {
  const entry = object(value, path);
  if (entry["schemaVersion"] !== 1) {
    fail(`${path}.schemaVersion`, "1");
  }
  const overall = object(entry["overall"], `${path}.overall`);
  let metadata: Record<string, string | number | boolean | null> | undefined;
  if (entry["metadata"] !== undefined) {
    const rawMeta = object(entry["metadata"], `${path}.metadata`);
    metadata = {};
    for (const [k, v] of Object.entries(rawMeta)) {
      if (
        v === null ||
        typeof v === "string" ||
        typeof v === "number" ||
        typeof v === "boolean"
      ) {
        metadata[k] = v;
      }
    }
  }
  let locales: Record<string, EvaluationReportLocaleOverlayView> | undefined;
  if (entry["locales"] !== undefined) {
    const rawLocales = object(entry["locales"], `${path}.locales`);
    locales = {};
    for (const [tag, overlay] of Object.entries(rawLocales)) {
      if (tag.trim().length === 0) {
        fail(`${path}.locales`, "non-empty locale tags");
      }
      locales[tag] = parseLocaleOverlay(overlay, `${path}.locales.${tag}`);
    }
  }
  return {
    schemaVersion: 1,
    evaluatorId: text(entry["evaluatorId"], `${path}.evaluatorId`),
    evaluatorName: text(entry["evaluatorName"], `${path}.evaluatorName`),
    evaluatedAt: number(entry["evaluatedAt"], `${path}.evaluatedAt`),
    gameTimeLabel: text(entry["gameTimeLabel"], `${path}.gameTimeLabel`),
    gameTimeNumeric: number(entry["gameTimeNumeric"], `${path}.gameTimeNumeric`),
    sourceKind: oneOf(entry["sourceKind"], `${path}.sourceKind`, EVAL_SOURCES),
    sourceRef: text(entry["sourceRef"], `${path}.sourceRef`),
    provenance: oneOf(entry["provenance"], `${path}.provenance`, EVAL_PROVENANCES),
    overall: {
      score: number(overall["score"], `${path}.overall.score`),
      maxScore: number(overall["maxScore"], `${path}.overall.maxScore`),
      ...(overall["grade"] === undefined
        ? {}
        : { grade: text(overall["grade"], `${path}.overall.grade`) }),
      ...(overall["tier"] === undefined
        ? {}
        : { tier: text(overall["tier"], `${path}.overall.tier`) }),
      label: text(overall["label"], `${path}.overall.label`),
      ...(overall["summary"] === undefined
        ? {}
        : { summary: text(overall["summary"], `${path}.overall.summary`) }),
    },
    dimensions: parseArray(entry["dimensions"], `${path}.dimensions`, parseEvaluationDimension),
    diagnostics: parseArray(
      entry["diagnostics"],
      `${path}.diagnostics`,
      parseEvaluationDiagnostic
    ),
    ...(metadata === undefined ? {} : { metadata }),
    ...(locales === undefined ? {} : { locales }),
  };
}

function parseEvaluationHistoryPoint(
  value: unknown,
  path: string
): EvaluationHistoryPointView {
  const entry = object(value, path);
  const rawDims = object(entry["dimensionScores"] ?? {}, `${path}.dimensionScores`);
  const dimensionScores: Record<string, number | null> = {};
  for (const [k, v] of Object.entries(rawDims)) {
    dimensionScores[k] = v === null ? null : number(v, `${path}.dimensionScores.${k}`);
  }
  return {
    evaluatedAt: number(entry["evaluatedAt"], `${path}.evaluatedAt`),
    gameTimeLabel: text(entry["gameTimeLabel"], `${path}.gameTimeLabel`),
    gameTimeNumeric: number(entry["gameTimeNumeric"], `${path}.gameTimeNumeric`),
    sourceKind: oneOf(entry["sourceKind"], `${path}.sourceKind`, EVAL_SOURCES),
    sourceRef: text(entry["sourceRef"], `${path}.sourceRef`),
    provenance: oneOf(entry["provenance"], `${path}.provenance`, EVAL_PROVENANCES),
    score: number(entry["score"], `${path}.score`),
    maxScore: number(entry["maxScore"], `${path}.maxScore`),
    ...(entry["grade"] === undefined ? {} : { grade: text(entry["grade"], `${path}.grade`) }),
    ...(entry["tier"] === undefined ? {} : { tier: text(entry["tier"], `${path}.tier`) }),
    dimensionScores,
  };
}

function parseEvaluatorMeta(value: unknown, path: string): EvaluationEvaluatorMetaView {
  const entry = object(value, path);
  return {
    evaluatorId: text(entry["evaluatorId"], `${path}.evaluatorId`),
    displayName: text(entry["displayName"], `${path}.displayName`),
    supportedSources: parseArray(
      entry["supportedSources"],
      `${path}.supportedSources`,
      (item, itemPath) => oneOf(item, itemPath, EVAL_SOURCES)
    ),
    ...(entry["saveFileExtensions"] === undefined
      ? {}
      : {
          saveFileExtensions: parseArray(
            entry["saveFileExtensions"],
            `${path}.saveFileExtensions`,
            text
          ),
        }),
  };
}

export function parseSessionEvaluation(value: unknown): SessionEvaluationView {
  const entry = object(value, "sessionEvaluation");
  return {
    sessionKey: text(entry["sessionKey"], "sessionEvaluation.sessionKey"),
    supported: boolean(entry["supported"], "sessionEvaluation.supported"),
    ...(entry["evaluator"] === undefined
      ? {}
      : { evaluator: parseEvaluatorMeta(entry["evaluator"], "sessionEvaluation.evaluator") }),
    latest:
      entry["latest"] === null
        ? null
        : parseEvaluationReport(entry["latest"], "sessionEvaluation.latest"),
    history: parseArray(
      entry["history"],
      "sessionEvaluation.history",
      parseEvaluationHistoryPoint
    ),
    updatedAt:
      entry["updatedAt"] === null
        ? null
        : number(entry["updatedAt"], "sessionEvaluation.updatedAt"),
  };
}
