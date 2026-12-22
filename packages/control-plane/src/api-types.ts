/**
 * Wire types shared by the control plane and the web console.
 *
 * The shapes here are transport contracts only. They carry no gameplay
 * decisions and never contain credentials. They are intentionally
 * self-contained: importing composition source types would drag Node-only
 * modules into the browser type check.
 */

import packageJson from "../package.json" with { type: "json" };

export const API_PREFIX = "/api/v1";
export const CONTROL_PLANE_VERSION = packageJson.version;

export interface ApiErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: unknown;
  };
}

export interface Paginated<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
}

export interface StreamTicketResponse {
  readonly ticket: string;
  readonly expiresAt: number;
  readonly sessions: readonly string[];
}

export interface HealthSessionSummary {
  readonly sessionKey: string;
  readonly phase: string;
  readonly packageId: string;
}

export interface ProcessSupervisionHealthView {
  readonly supervised: boolean;
  readonly supervisorPid?: number;
  readonly restartCount: number;
  readonly lastCrashAt?: number;
  readonly lastCrashKind?: string;
}

export interface HealthResponse {
  readonly status: "ok";
  readonly version: string;
  readonly uptimeMs: number;
  /** Per-Session summaries supplied by the composition layer (F4-T3). */
  readonly sessions: readonly HealthSessionSummary[];
  readonly packages?: number;
  readonly sessionCount?: number;
  readonly gate?: string;
  readonly activeRuns?: number;
  readonly supervision?: ProcessSupervisionHealthView;
}

export interface AuditEntryBody {
  readonly at: string;
  readonly actor: string;
  readonly action: string;
  readonly target?: string;
  readonly params?: unknown;
  readonly result: { readonly ok: boolean; readonly code?: string };
  readonly requestId?: string;
}

export interface AuditPageResponse {
  readonly items: readonly AuditEntryBody[];
  readonly nextCursor?: string;
  /** Audit lines that were not valid entries and were skipped. */
  readonly skipped?: number;
}

export type PackageStateView =
  | "available"
  | "installing"
  | "install_failed"
  | "installed"
  | "enabled"
  | "uninstalling"
  | "uninstall_failed";

export interface PackageAllowlistEntryView {
  readonly approvedAt: string;
  readonly approvedBy: string;
  readonly digest: string;
}

export interface PackageStepView {
  readonly step: string;
  readonly status: "done" | "skipped" | "failed";
  readonly at: string;
  readonly evidenceRef?: string;
  readonly error?: string;
}

export interface PackageBaseRegistrationView {
  readonly skillRef: {
    readonly namespace: string;
    readonly skillId: string;
    readonly version: string;
  };
  readonly registrationId: string;
  readonly releaseStatus: string;
}

export interface PackageRecordView {
  readonly packageId: string;
  readonly packageVersion: string;
  readonly adapterId: string;
  readonly moduleId: string;
  readonly runtimeVersion: string;
  readonly moduleDigest: string;
  readonly manifestDigest: string;
  readonly state: PackageStateView;
  readonly steps: readonly PackageStepView[];
  readonly allowlist?: PackageAllowlistEntryView;
  readonly knowledgeDomains: readonly string[];
  readonly contractRefs: readonly string[];
  readonly baseRegistrations: readonly PackageBaseRegistrationView[];
  readonly history: readonly {
    readonly action: string;
    readonly at: string;
    readonly by: string;
    readonly result: string;
  }[];
}

export interface CatalogEntryView {
  readonly packageId: string;
  readonly packageVersion: string;
  readonly slotKey?: string;
  readonly isDefault?: boolean;
  readonly boundSessionCount?: number;
  readonly backupRefCount?: number;
  readonly hostCompatible?: boolean;
  readonly sourceKind?: "npm" | "local" | "builtin";
  readonly adapterId: string;
  readonly gameId: string;
  readonly moduleId: string;
  readonly runtimeVersion: string;
  readonly moduleDigest: string;
  readonly manifestDigest: string;
  readonly state: PackageStateView;
  readonly allowlist: PackageAllowlistEntryView | null;
  readonly upgradeAvailable: boolean;
  readonly supportsBlueprints?: boolean;
  readonly supportsEvaluation?: boolean;
}

export interface PluginUpdateInfoView {
  readonly pluginId: string;
  readonly packageId: string;
  readonly npmPackage: string;
  readonly checked: boolean;
  readonly latestVersion?: string;
  readonly installedVersions: readonly string[];
  readonly highestInstalledVersion?: string;
  readonly hasUpdate: boolean;
  readonly ignoredVersion?: string;
  readonly isIgnored: boolean;
  readonly checkedAt?: string;
}

export interface SessionBackupSummaryView {
  readonly backupId: string;
  readonly sessionKey: string;
  readonly kind: "manual" | "pre_upgrade";
  readonly label?: string;
  readonly createdAt: string;
  readonly ludensVersion: string;
  readonly packageId: string;
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly worldKey: string;
  readonly memoryPartition: MemoryPartitionView;
  readonly memoryBackend: "sqlite" | "hindsight";
  readonly sharedPartition: boolean;
  readonly includesTraces: boolean;
  readonly upgradeFromVersion?: string;
  readonly upgradeToVersion?: string;
  readonly totalBytes: number;
  readonly backupPath: string;
  readonly canRollback: boolean;
  readonly missingAdapterVersion: boolean;
}

export interface SessionBackupListView {
  readonly sessionKey: string;
  readonly totalBytes: number;
  readonly tracesBytes?: number;
  readonly availableDiskBytes?: number | null;
  readonly backups: readonly SessionBackupSummaryView[];
}

export interface CloneFromBackupResultView {
  readonly sourceSessionKey: string;
  readonly backupId: string;
  readonly clonedSessionKey: string;
  readonly clonedWorldKey: string;
  readonly adapterVersion: string;
  readonly clonedStarted: boolean;
  readonly clonedStartError?: string;
}

export interface CreateSessionBackupResultView {
  readonly backup: SessionBackupSummaryView;
  readonly stoppedForBackup: boolean;
  readonly resumed: boolean;
  readonly resumeError?: string;
}

export interface RestoreSessionBackupResultView {
  readonly sessionKey: string;
  readonly backupId: string;
  readonly restoredAdapterVersion: string;
  readonly restoredSharedMemory: boolean;
  readonly resumed: boolean;
  readonly resumeError?: string;
}

export interface SessionMigrationPlanView {
  readonly sessionKey: string;
  readonly packageId: string;
  readonly mode: "in_place" | "clone";
  readonly currentVersion: string;
  readonly targetVersion: string;
  readonly targetEnabled: boolean;
  readonly isLive: boolean;
  readonly estimatedBackupBytes: number;
  readonly tracesBytes: number;
  readonly availableDiskBytes: number | null;
  readonly memoryPartition: MemoryPartitionView;
  readonly memoryBackend: "sqlite" | "hindsight";
  readonly sharedPartition: boolean;
  readonly baseSkillDiff: {
    readonly added: readonly string[];
    readonly changed: readonly string[];
    readonly removed: readonly string[];
  };
  readonly affectedDerivedSkills: readonly {
    readonly namespace: string;
    readonly skillId: string;
    readonly version: string;
    readonly dependsOn: readonly string[];
  }[];
  readonly connectionConflictSessions: readonly string[];
  readonly warnings: readonly string[];
}

export type ExecuteSessionMigrationResultView =
  | {
      readonly mode: "in_place";
      readonly sessionKey: string;
      readonly fromVersion: string;
      readonly toVersion: string;
      readonly backup: SessionBackupSummaryView;
      readonly resumed: boolean;
      readonly resumeError?: string;
    }
  | {
      readonly mode: "clone";
      readonly sourceSessionKey: string;
      readonly clonedSessionKey: string;
      readonly clonedWorldKey: string;
      readonly fromVersion: string;
      readonly toVersion: string;
      readonly sourceStoppedForSnapshot: boolean;
      readonly sourceResumed: boolean;
      readonly sourceResumeError?: string;
      readonly clonedStarted: boolean;
      readonly clonedStartError?: string;
    };

export interface InstallPlanView {
  readonly packageId: string;
  readonly packageVersion: string;
  readonly adapterId: string;
  readonly gameId: string;
  readonly moduleId: string;
  readonly runtimeVersion: string;
  readonly moduleDigest: string;
  readonly manifestDigest: string;
  readonly manifest: {
    readonly skillNamespace?: string;
    readonly game?: { readonly gameId?: string };
    readonly assets?: {
      readonly knowledge?: readonly unknown[];
      readonly contracts?: readonly unknown[];
      readonly skills?: {
        readonly base?: readonly unknown[];
        readonly derived?: readonly unknown[];
      };
      readonly observationContracts?: readonly unknown[];
      readonly eventContracts?: readonly unknown[];
    };
    readonly provenance?: {
      readonly publisher?: string;
      readonly source?: string;
      readonly builtAt?: string;
    };
  };
  readonly knowledgeDomains: readonly {
    readonly domainId: string;
    readonly title?: string;
    readonly description?: string;
  }[];
  readonly knowledge: readonly unknown[];
  readonly contracts: readonly unknown[];
  readonly baseSkills: readonly unknown[];
  readonly observationContracts: readonly unknown[];
  readonly eventContracts: readonly unknown[];
  readonly integrity: { readonly files: number; readonly verified: number };
  readonly allowlist: {
    readonly runtimeTrusted: boolean;
    readonly approved: boolean;
    readonly digest?: string;
  };
}

export type PlanOutcomeView =
  | { readonly ok: true; readonly plan: InstallPlanView }
  | {
      readonly ok: false;
      readonly code: string;
      readonly step: string;
      readonly reason: string;
    };

export interface PackageRegistrationView {
  readonly ref: {
    readonly namespace: string;
    readonly skillId: string;
    readonly version: string;
  };
  readonly registrationId: string;
  readonly recordedReleaseStatus: string;
  readonly currentReleaseStatus: string;
}

export interface PackageDetailView {
  readonly packageId: string;
  readonly record: PackageRecordView | null;
  readonly catalog: CatalogEntryView | null;
  readonly plan: PlanOutcomeView;
  readonly registrations: readonly PackageRegistrationView[];
  /** `null` means the Registry read failed; never reported as zero. */
  readonly affectedDerivedSkills: number | null;
}

export interface ConnectionSchemaResponse {
  readonly packageId: string;
  readonly adapterId: string;
  readonly schema: Readonly<Record<string, unknown>>;
  readonly secretFields: readonly string[];
}

export interface AdapterOperationAccepted {
  readonly operationId: string;
  readonly status: string;
}

export type ProviderKindView = "openai-compatible" | "deepseek";

export interface ProviderWireView {
  readonly providerId: string;
  readonly kind: ProviderKindView;
  readonly baseUrl: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly reasoningEffort?: "low" | "medium" | "high" | "max";
  readonly createdAt: string;
  readonly revision: number;
  readonly hasApiKey: boolean;
  /** Display-only mask; never the full credential. */
  readonly apiKeyMask?: string;
}

export interface ProviderDraftWireView {
  readonly providerId: string;
  readonly kind: ProviderKindView;
  readonly baseUrl: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly reasoningEffort?: "low" | "medium" | "high" | "max";
}

export type ProviderCheckResultWire =
  | {
      readonly ok: true;
      readonly latencyMs: number;
      readonly finishReason: string;
      readonly usage?: unknown;
    }
  | {
      readonly ok: false;
      readonly latencyMs: number;
      readonly code: string;
      readonly message: string;
      readonly retryable?: boolean;
    };

export type MemoryScopeView = "per_session" | "per_world" | "shared_across_worlds";

export interface ProviderConfigRefView {
  readonly providerId: string;
  readonly baseUrl?: string;
}

export interface ReasoningTemplateView {
  readonly reasoning?: { readonly enabled: boolean; readonly effort?: string };
  readonly thinkingGuidance?: string;
  readonly maxModelCalls?: number;
  readonly maxToolCalls?: number;
  readonly maxDurationMs?: number;
  readonly maxOutputTokens?: number;
  readonly [key: string]: unknown;
}

export interface AgentProfileView {
  readonly profileId: string;
  readonly displayName: string;
  /** Identity and temperament only; never parsed or rewritten. */
  readonly persona: string;
  readonly locale?: string;
  readonly models: {
    readonly provider: ProviderConfigRefView;
    readonly fast: string;
    readonly deliberate: string;
    readonly fastTemplate?: ReasoningTemplateView;
    readonly deliberateTemplate?: ReasoningTemplateView;
    readonly retrospectiveTemplate?: ReasoningTemplateView;
  };
  readonly memoryScope: MemoryScopeView;
  readonly createdAt: string;
  readonly revision: number;
  readonly hasApiKey: boolean;
}

export interface AgentProfileDraftView {
  readonly profileId: string;
  readonly displayName: string;
  readonly persona: string;
  readonly locale?: string;
  readonly models: {
    readonly provider: ProviderConfigRefView;
    readonly fast: string;
    readonly deliberate: string;
    readonly fastTemplate?: ReasoningTemplateView;
    readonly deliberateTemplate?: ReasoningTemplateView;
    readonly retrospectiveTemplate?: ReasoningTemplateView;
  };
  readonly memoryScope: MemoryScopeView;
}

export interface TimeIntervalView {
  readonly from: number;
  readonly to?: number;
}

export type MemoryPartitionView =
  | { readonly kind: "session"; readonly sessionKey: string }
  | { readonly kind: "world"; readonly profileId: string; readonly worldKey: string }
  | { readonly kind: "shared"; readonly profileId: string };

export interface AdapterWorldIdentityView {
  readonly worldKey: string;
  readonly worldId: string;
  readonly generation: string;
}

export interface SessionStateView {
  readonly sessionKey: string;
  readonly phase: string;
  readonly coreSessionId?: string;
  readonly profileId: string;
  readonly profileRevision: number;
  readonly packageId: string;
  readonly adapterVersion?: string;
  readonly worldKey: string;
  readonly memoryPartition: MemoryPartitionView;
  readonly world: AdapterWorldIdentityView;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastObservedAt?: number;
  readonly pausedIntervals: readonly TimeIntervalView[];
  readonly offlineIntervals: readonly TimeIntervalView[];
  readonly briefDelivered: boolean;
  readonly lastRunEndedAt?: number;
  readonly lastError?: string;
  /** True when the Session's adapter opts into spatial blueprints. */
  readonly supportsBlueprints?: boolean;
  /** True when the Session's adapter opts into developer evaluation. */
  readonly supportsEvaluation?: boolean;
}

export interface SessionBriefView {
  readonly goal?: {
    readonly description: string;
    readonly constraints?: readonly string[];
  };
  readonly note?: string;
}

export interface SessionLimitsView {
  readonly maxRunsPerHour?: number;
  readonly maxTokensPerHour?: number;
  readonly maxCostPerDay?: number;
  readonly maxConsecutiveFailedRuns?: number;
  readonly maxPendingEvents?: number;
}

export interface SessionGrantsView {
  readonly allowedNamespaces: readonly string[];
  readonly effectLimits?: Readonly<Record<string, number>>;
}

export interface DriverConfigView {
  readonly idleHeartbeatSeconds?: number;
  readonly maxIdleHeartbeatSeconds?: number;
  readonly activeWorkspaceFollowupSeconds?: number;
  readonly activeWorkspaceMaxIdleSeconds?: number;
  readonly maxScheduleWakeupSeconds?: number;
  readonly shortActionWaitMs?: number;
  readonly prePlanDelayMs?: number;
  readonly modeDefaults?: Readonly<Record<string, "fast" | "deliberate">>;
  readonly reflexEnabled?: boolean;
  readonly reflexCooldownSeconds?: number;
  readonly skillDerivationEnabled?: boolean;
  readonly idleWakeupEscalateConsecutive?: number;
  readonly idleWakeupEscalateWindowSeconds?: number;
  readonly emergencyFastRouting?: boolean;
  readonly hazardQuietMs?: number;
  readonly hazardRecoveryFallbackMs?: number;
  readonly sequenceDefaultOnError?: "stop" | "continue";
}

export interface SessionRetrospectiveBuiltInThresholdsView {
  readonly minOnlineMs?: number;
  readonly cooldownOnlineMs?: number;
  readonly stageStalledMs?: number;
}

export interface SessionRetrospectiveConfigView {
  readonly enabled?: boolean;
  readonly items?: Readonly<Record<string, boolean>>;
  readonly minIntervalMs?: number;
  readonly builtInThresholds?: SessionRetrospectiveBuiltInThresholdsView;
}

export interface AgendaItemView {
  readonly id: string;
  readonly text: string;
  readonly kind: "goal" | "idea" | "question";
  readonly horizon: "soon" | "later";
  readonly status: "open" | "active" | "done" | "dropped";
  readonly note?: string;
  readonly workspaceId?: string;
  readonly attempts: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface AgendaListResponse {
  readonly items: readonly AgendaItemView[];
}

export interface SessionAffectConfigView {
  readonly enabled: boolean;
  readonly stallOnlineMinutes?: number;
  readonly stallRuns?: number;
  readonly frustrationReviewThreshold?: number;
  readonly boredomReviewThreshold?: number;
  readonly reviewCooldownMinMinutes?: number;
  readonly reviewCooldownMaxMinutes?: number;
  readonly reviewCooldownRuns?: number;
  readonly overdueStageMinutes?: number;
}

export type AffectVectorView = Readonly<Record<"energy" | "boredom" | "frustration" | "satisfaction" | "curiosity", number>>;

export interface SessionAffectStatusView {
  readonly enabled: true;
  readonly vector: AffectVectorView;
  readonly labels: readonly string[];
  readonly summary: string;
  readonly stalled: boolean;
  readonly reviewDue: boolean;
  readonly stageOnlineMinutes: number;
  readonly stalledOnlineMinutes: number;
  readonly runsSinceLastProgress: number;
  readonly lastReviewAt?: number;
}

export interface SessionActionThoughtConfigView {
  readonly enabled: boolean;
  readonly maxChars?: number;
  readonly promptGuidance?: string;
  readonly emitOnTextOnlyStep?: boolean;
}

export interface SessionExternalSignalsConfigView {
  readonly enabled: boolean;
  readonly channelId?: string;
  readonly promptGuidance?: string;
  readonly sampleIntervalSeconds?: number;
  readonly maxItemsPerSample?: number;
  readonly itemTtlSeconds?: number;
  readonly maxBufferSize?: number;
  readonly channelConfig?: Readonly<Record<string, unknown>>;
}

export interface SessionSupervisionConfigView {
  readonly enabled: boolean;
  readonly healthCheckIntervalSeconds?: number;
  readonly initialBackoffSeconds?: number;
  readonly maxBackoffSeconds?: number;
  readonly maxAttempts?: number;
  readonly stableResetSeconds?: number;
  readonly restartOnDriverLimit?: boolean;
}

export type SessionSupervisionStateView =
  | "idle"
  | "monitoring"
  | "backoff"
  | "recovering"
  | "exhausted";

export interface SessionSupervisionStatusView {
  readonly enabled: boolean;
  readonly state: SessionSupervisionStateView;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly nextRetryAt: number | null;
  readonly lastFailure: string | null;
  readonly lastRecoveryAt: number | null;
  readonly totalRecoveries: number;
  readonly nonRetryable?: boolean;
}

export interface ExternalSignalChannelDescriptorView {
  readonly channelId: string;
  readonly description: string;
  readonly pushable: boolean;
  readonly configSchema?: Readonly<Record<string, unknown>>;
}

export interface ExternalSignalChannelStatsView {
  readonly channelId: string;
  readonly bufferedCount: number;
  readonly receivedTotal: number;
  readonly droppedOverflow: number;
  readonly droppedExpired: number;
  readonly droppedBySampling: number;
}

export interface ExternalSignalSamplerStatusView {
  readonly enabled: boolean;
  readonly channelId: string | null;
  readonly running: boolean;
  readonly pendingBatchItems: number;
  readonly sampledBatches: number;
  readonly deliveredBatches: number;
  readonly lastSampledAt: number | null;
  readonly lastDeliveredAt: number | null;
  readonly channel: ExternalSignalChannelStatsView | null;
}

export interface SessionSpecView {
  readonly sessionKey: string;
  readonly profileId: string;
  readonly profileRevision: number;
  readonly packageId: string;
  readonly adapterVersion?: string;
  readonly connection: unknown;
  readonly worldKey: string;
  readonly brief?: SessionBriefView;
  readonly limits: SessionLimitsView;
  readonly grants: SessionGrantsView;
  readonly driver: DriverConfigView;
  readonly memoryPartition?: MemoryPartitionView;
  readonly debug?: {
    readonly llmTrace?: boolean;
    readonly skillMetrics?: boolean;
  };
  readonly affect?: SessionAffectConfigView;
  readonly actionThought?: SessionActionThoughtConfigView;
  readonly externalSignals?: SessionExternalSignalsConfigView;
  readonly supervision?: SessionSupervisionConfigView;
  readonly retrospective?: SessionRetrospectiveConfigView;
  readonly createdAt?: string;
  readonly revision?: number;
}

export interface DriverStatusView {
  readonly active: boolean;
  readonly limited: boolean;
  readonly lastRunEndedAt: number | null;
  readonly pendingMissedWakeups: number;
  readonly runsThisWindow: number;
  readonly lastError: string | null;
}

export interface ActiveRunView {
  readonly runId: string;
  readonly turnId?: string;
  readonly reasoningMode?: string;
  readonly status?: string;
}

export interface LlmTraceUsageView {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheMissTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface LlmTraceSummaryView {
  readonly callId: string;
  readonly at: string;
  readonly atMs: number;
  readonly model: string;
  readonly messageCount: number;
  readonly toolCount: number;
  readonly maxOutputTokens: number;
  readonly durationMs: number;
  readonly status: "success" | "error" | "cancelled";
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly runId?: string;
  readonly turnId?: string;
  readonly usage?: LlmTraceUsageView;
}

export interface LlmTraceDetailView {
  readonly summary: LlmTraceSummaryView;
  readonly input: unknown;
  readonly output: unknown;
}

/**
 * Model-aware pricing weights used to fold provider-reported token usage into
 * equivalent tokens. `hit` maps cache-read tokens, `miss` maps cache-miss
 * input tokens, and `out` maps output tokens. `model` is the label the weights
 * were resolved from, when one was supplied.
 */
export interface StehPricingWeightsView {
  readonly hit: number;
  readonly miss: number;
  readonly out: number;
  readonly model?: string;
}

/**
 * Exact additive decomposition of per-call ETok, in ETok units. The six terms
 * always sum to the call's total ETok.
 */
export interface StehETokBreakdownView {
  /** Cached prefix anchored to the epoch's first-call input size. */
  readonly hitBase: number;
  /** Cache-read tokens above the epoch's first-call input size. */
  readonly hitGrowth: number;
  /** Misses attributed to compaction/eviction or a dropped prompt prefix. */
  readonly missBreak: number;
  /** Misses caused by genuinely new input beyond the previous call. */
  readonly missDelta: number;
  /** Misses caused by unchanged prefix input not covered by cache reads. */
  readonly missTail: number;
  /** Output token cost. */
  readonly out: number;
}

export type StehEpochBalanceZone =
  | "under_cached"
  | "balanced"
  | "over_retained";

/**
 * Generalized EOQ context-cache equilibrium view. `observedLength` is the mean
 * calls per epoch; `optimalLength` is the cost-minimizing epoch length.
 */
export interface StehEpochBalanceView {
  readonly epochs: number;
  readonly observedLength: number;
  readonly optimalLength: number;
  readonly balanceIndex: number;
  readonly excessETokPerCall: number;
  readonly breakEvenVsShort5?: number;
  readonly balanceZone: StehEpochBalanceZone;
}

export interface StehRawTokensView {
  readonly cacheHit: number;
  readonly cacheMiss: number;
  readonly output: number;
}

export interface StehActionQualityView {
  readonly dispatches: number;
  readonly units: number;
  readonly rejected: number;
  readonly stepsPerDispatch?: number;
  readonly rejectRate?: number;
}

export interface StehSubagentUsageView {
  readonly calls: number;
  readonly totalETok: number;
  readonly eTokShare: number;
  readonly rawTokens: StehRawTokensView;
  readonly latestAt?: number;
}

export interface StehSealedWindowView {
  readonly endAt: number;
  readonly actionsPerHour: number;
  readonly eTokPerHour: number;
  readonly eTokPerCall: number;
  readonly callsPerHour?: number;
  readonly runsPerHour?: number;
  readonly eTokPerAction?: number;
  readonly breakdown?: StehETokBreakdownView;
  readonly rawTokens?: StehRawTokensView;
  /** Full zero-call online windows inside the same segment immediately preceding this window. */
  readonly quietBefore?: number;
}

export interface StehTailCallView {
  readonly at: number;
  readonly eTok: number;
  readonly operationId?: string;
  readonly runId?: string;
  readonly inputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheMissTokens?: number;
  readonly outputTokens?: number;
}

export interface StehTailActionView {
  readonly at: number;
  readonly count: number;
  readonly dispatches?: number;
  readonly rejected?: number;
  readonly operationId?: string;
}

export interface SessionStehTelemetryView {
  readonly firstAtMs?: number;
  readonly latestSegmentStartAt?: number;
  readonly tailWindowStartAt?: number;
  readonly windowMs?: number;
  readonly tailSlackMs?: number;
  readonly maxGapMs?: number;
  readonly quietWindows?: number;
  readonly onlineMs?: number;
  readonly sealedWindows: readonly StehSealedWindowView[];
  readonly tailCalls: readonly StehTailCallView[];
  readonly tailActions: readonly StehTailActionView[];
  readonly weights?: StehPricingWeightsView;
  readonly breakdown?: StehETokBreakdownView;
  readonly rawTokens?: StehRawTokensView;
  readonly actionQuality?: StehActionQualityView;
  readonly subagent?: StehSubagentUsageView;
  readonly epochBalance?: StehEpochBalanceView;
}

export interface SessionDetailView {
  readonly state: SessionStateView;
  readonly spec: SessionSpecView | null;
  readonly effectiveDriver?: DriverConfigView | null;
  readonly driver: DriverStatusView | null;
  readonly mode: "fast" | "deliberate" | null;
  readonly counters: {
    readonly runsThisWindow: number;
    readonly activeRun: ActiveRunView | null;
    readonly openExecutions: number;
  };
  readonly limits: {
    readonly maxRunsPerHour: number;
    readonly maxTokensPerHour: number | null;
    readonly maxCostPerDay: number | null;
  } | null;
  readonly affectStatus?: SessionAffectStatusView;
  readonly externalSignalsStatus?: ExternalSignalSamplerStatusView | null;
  readonly supervision?: SessionSupervisionStatusView | null;
  readonly steh?: SessionStehTelemetryView;
}

export interface RunTriggerView {
  readonly type: string;
  readonly reason?: string | null;
  readonly annotation?: string;
  readonly externalExecutionId?: string;
  readonly event?: unknown;
}

export interface RunUsageView {
  readonly available: boolean;
  readonly reason?: string;
}

export interface RunView {
  readonly id: string;
  readonly sessionId?: string;
  readonly turnId: string;
  readonly reasoningMode: string;
  readonly modeDecisionSource?: string;
  readonly status: string;
  readonly modelCallCount: number;
  readonly toolCallCount: number;
  readonly createdAt: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly failure?: { readonly code?: string; readonly message?: string };
  readonly trigger: RunTriggerView | null;
  readonly usage: RunUsageView;
}

export interface TranscriptToolCallView {
  readonly id: string;
  readonly name: string;
  readonly arguments?: unknown;
}

export interface TranscriptMessageView {
  readonly id?: string;
  readonly role: string;
  readonly content?: string;
  readonly createdAt?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly toolCalls?: readonly TranscriptToolCallView[];
  readonly toolCallId?: string;
}

export interface TranscriptEntryView {
  readonly sequence: number;
  readonly message: TranscriptMessageView;
  readonly appendedAt: number;
}

export interface RunDetailView {
  readonly run: RunView;
  readonly transcript: readonly TranscriptEntryView[];
  readonly transcriptScope: "run" | "session_recent";
  readonly contextSnapshot: unknown;
  readonly contextTrace:
    | { readonly available: true }
    | { readonly available: false; readonly reason: string };
}

export interface ExecutionRefView {
  readonly externalExecutionId: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly runId?: string;
  readonly toolCallId?: string;
  readonly capability?: string;
  readonly status?: string;
  readonly startedAt?: number;
  readonly updatedAt?: number;
}

export interface ExecutionJournalView {
  readonly phase?: string;
  readonly capability?: string;
  readonly version?: number;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly lastKnown?: unknown;
  readonly lastIssue?: { readonly code: string; readonly message: string };
  readonly progressHistory?: unknown;
}

export interface ExecutionView {
  readonly ref: ExecutionRefView;
  readonly journal: ExecutionJournalView | null;
}

export interface ResourceIssueView {
  readonly code: string;
  readonly message: string;
}

export interface ResourceDiagnosticsView {
  readonly completeness?: string;
  readonly failedProviderIds?: readonly string[];
  readonly notQueriedProviderIds?: readonly string[];
  readonly truncated?: boolean;
  readonly issues?: readonly ResourceIssueView[];
  readonly nextCursor?: string;
}

export interface WorldStateItemView {
  readonly subject?: Readonly<Record<string, unknown>>;
  readonly property?: {
    readonly namespace: string;
    readonly name: string;
  };
  readonly state?: Readonly<Record<string, unknown>>;
  readonly ref?: unknown;
}

export interface WorldStateView {
  readonly worldId: string;
  readonly generation: string;
  readonly revision: string;
  readonly items: readonly WorldStateItemView[];
  readonly summary: string;
  readonly diagnostics?: ResourceDiagnosticsView;
}

export interface SkillReleaseView {
  readonly releaseId: string;
  readonly status: string;
  readonly publishedAt: string;
}

export interface SkillSummaryView {
  readonly kind?: string;
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly contentHash: string;
  readonly candidateRevision?: number;
  readonly releases: readonly SkillReleaseView[] | null;
}

export interface SkillRefView {
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly contentHash: string;
}

export interface SkillAuthorJobView {
  readonly jobId: string;
  readonly sessionId: string;
  readonly mode: string;
  readonly intent: string;
  readonly targetSkills: readonly string[];
  readonly desiredSkillId?: string;
  readonly status: string;
  readonly stage: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt?: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly candidateRef?: SkillRefView;
  readonly validationStatus?: string;
  readonly summary?: string;
  readonly inputHint?: string;
  readonly trialSuggestion?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly sourceRunId?: string;
}

export interface SkillManageCallView {
  readonly callId: string;
  readonly runId?: string;
  readonly turnId?: string;
  readonly at: number;
  readonly toolName: string;
  readonly operation: string;
  readonly targetSkill?: string;
  readonly status: string;
  readonly summary?: string;
}

export interface SkillLearningTriggerView {
  readonly runId: string;
  readonly at: number;
  readonly event: string;
  readonly reasoningMode: string;
  readonly status: string;
  readonly summary?: string;
}

export interface SkillActivityResponse {
  readonly authorJobs: readonly SkillAuthorJobView[];
  readonly manageCalls: readonly SkillManageCallView[];
  readonly learningTriggers: readonly SkillLearningTriggerView[];
}

export type SkillMetricStatusView =
  | "completed"
  | "failed"
  | "rejected"
  | "unknown"
  | "cancelled";

export type SkillMetricSourceView =
  | "execute"
  | "sequence"
  | "queued"
  | "standing_order";

export interface SkillMetricCountsView {
  readonly total: number;
  readonly decided: number;
  readonly completed: number;
  readonly failed: number;
  readonly rejected: number;
  readonly unknown: number;
  readonly cancelled: number;
  readonly failureCount: number;
  readonly failureRate: number | null;
}

export interface SkillMetricErrorCountView {
  readonly code: string;
  readonly count: number;
}

export interface SkillMetricSkillView extends SkillMetricCountsView {
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly kind: "base" | "derived" | "unknown";
  readonly topErrors: readonly SkillMetricErrorCountView[];
  readonly lastInvokedAt: number | null;
  readonly lastFailedAt: number | null;
}

export interface SkillMetricRunView extends SkillMetricCountsView {
  readonly runId: string;
  readonly firstAtMs: number;
  readonly lastAtMs: number;
  readonly failedSkills: readonly string[];
}

export interface SkillFailedInvocationView {
  readonly id: string;
  readonly atMs: number;
  readonly runId?: string;
  readonly turnId?: string;
  readonly toolCallId?: string;
  readonly executionId?: string;
  readonly stepCallId?: string;
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly kind: "base" | "derived" | "unknown";
  readonly source: SkillMetricSourceView;
  readonly status: "failed" | "rejected" | "unknown";
  readonly durationMs?: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly summary?: string;
}

export interface SkillMetricsResponse {
  readonly enabled: boolean;
  readonly scope: "all" | "current";
  readonly runId: string | null;
  readonly coreSessionId: string | null;
  readonly totalRecorded: number;
  readonly summary: SkillMetricCountsView;
  readonly runs: readonly SkillMetricRunView[];
  readonly skills: readonly SkillMetricSkillView[];
  readonly failures: readonly SkillFailedInvocationView[];
}

export interface WorkingContextFindingView {
  readonly statement: string;
  readonly kind?: string;
  readonly evidenceRefs?: readonly string[];
}

export interface WorkingContextConstraintView {
  readonly id?: string;
  readonly text: string;
  readonly appliesWhen?: string;
  readonly revisitWhen?: string;
  readonly evidenceRefs?: readonly string[];
}

export interface WorkingContextMilestoneView {
  readonly id: string;
  readonly title: string;
  readonly status: "pending" | "active" | "done" | "deferred" | "dropped";
  readonly successCriterion?: string;
  readonly evidence?: string;
  readonly note?: string;
  readonly updatedAt?: number;
}

export interface WorkingContextChecklistItemView {
  readonly id: string;
  readonly text: string;
  readonly status: "pending" | "active" | "done" | "blocked" | "dropped";
  readonly evidence?: string;
  readonly note?: string;
  readonly updatedAt?: number;
}

export interface WorkingContextAnchorView {
  readonly id: string;
  readonly label: string;
  readonly location: string;
  readonly note?: string;
  readonly createdAt?: number;
}

export interface WorkingContextNeedView {
  readonly resource: string;
  readonly quantity: number;
  readonly note?: string;
}

export interface WorkingContextDetourView {
  readonly reason: string;
  readonly resumeAnchorId?: string;
  readonly note?: string;
  readonly startedAt?: number;
}

export interface WorkingContextView {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly revision: number;
  readonly taskRef?: string;
  readonly lifecycle?: string;
  readonly summary?: string;
  readonly horizon?: "project" | "stage";
  readonly goal?: string;
  readonly exitCriterion?: string;
  readonly parentWorkspaceId?: string;
  readonly parentMilestoneId?: string;
  readonly switchKind?: string;
  readonly switchReason?: string;
  readonly currentMethod?: string;
  readonly milestones?: readonly WorkingContextMilestoneView[];
  readonly checklist?: readonly WorkingContextChecklistItemView[];
  readonly anchors?: readonly WorkingContextAnchorView[];
  readonly needs?: readonly WorkingContextNeedView[];
  readonly detour?: WorkingContextDetourView;
  readonly findings?: readonly WorkingContextFindingView[];
  readonly constraints?: readonly WorkingContextConstraintView[];
  readonly uncertainties?: readonly string[];
  readonly conflicts?: readonly string[];
  readonly createdAt?: number;
  readonly updatedAt?: number;
}

export type ReflexOperatorView = "eq" | "ne" | "lt" | "gt" | "in" | "exists";

export interface ReflexConditionView {
  readonly field: string;
  readonly op: ReflexOperatorView;
  readonly value?: string | number | boolean | readonly string[];
}

export type SkillIrValueExpressionView =
  | {
      readonly type: "literal";
      readonly value: string | number | boolean | null;
    }
  | {
      readonly type: "ref";
      readonly source: "input" | "item";
      readonly path: readonly string[];
    }
  | {
      readonly type: "ref";
      readonly source: "call";
      readonly callId: string;
      readonly path: readonly string[];
    }
  | {
      readonly type: "object";
      readonly fields: Readonly<Record<string, SkillIrValueExpressionView>>;
    }
  | {
      readonly type: "array";
      readonly items: readonly SkillIrValueExpressionView[];
    };

export type SkillIrComparisonOperatorView =
  | "eq"
  | "neq"
  | "lt"
  | "lte"
  | "gt"
  | "gte";

export type SkillIrConditionView =
  | {
      readonly op: "compare";
      readonly cmp: SkillIrComparisonOperatorView;
      readonly left: SkillIrValueExpressionView;
      readonly right: SkillIrValueExpressionView;
    }
  | {
      readonly op: "exists";
      readonly value: SkillIrValueExpressionView;
    }
  | {
      readonly op: "not";
      readonly value: SkillIrConditionView;
    }
  | {
      readonly op: "and" | "or";
      readonly values: readonly SkillIrConditionView[];
    };

export type SkillIrNodeView =
  | {
      readonly type: "sequence";
      readonly steps: readonly SkillIrNodeView[];
    }
  | {
      readonly type: "call";
      readonly callId: string;
      readonly target: {
        readonly namespace: string;
        readonly skillId: string;
        readonly version: string;
        readonly contentHash?: string;
      };
      readonly inputs: Readonly<Record<string, SkillIrValueExpressionView>>;
    }
  | {
      readonly type: "if";
      readonly condition: SkillIrConditionView;
      readonly then: SkillIrNodeView;
      readonly else?: SkillIrNodeView;
      readonly unknown?: SkillIrNodeView;
      readonly onFalse?: "continue" | "stop";
      readonly onUnknown?: "continue" | "stop";
    }
  | {
      readonly type: "foreach";
      readonly over: SkillIrValueExpressionView;
      readonly itemAs: string;
      readonly maxItems: number;
      readonly body: SkillIrNodeView;
    }
  | {
      readonly type: "repeat";
      readonly maxIterations: number;
      readonly body: SkillIrNodeView;
      readonly until?: SkillIrConditionView;
    };

export interface SkillIrDocumentView {
  readonly format: "ludens.skill-ir";
  readonly schemaVersion: 1;
  readonly root: SkillIrNodeView;
  readonly outputs?: Readonly<Record<string, SkillIrValueExpressionView>>;
}

export interface StandingOrderView {
  readonly id: string;
  readonly eventType: string;
  readonly conditions?: readonly ReflexConditionView[];
  readonly skill?: {
    readonly namespace: string;
    readonly skillId: string;
    readonly version: string;
    readonly contentHash?: string;
  };
  readonly inputs?: Readonly<Record<string, unknown>>;
  readonly program?: SkillIrDocumentView;
  readonly summarySkills?: readonly string[];
  readonly interruptActive?: boolean;
  readonly note?: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly maxTriggers: number;
  readonly cooldownSeconds: number;
  readonly triggerCount: number;
  readonly preemptedCount?: number;
  readonly lastPreemptedAt?: number;
  readonly rejectedCount?: number;
  readonly lastTriggeredAt?: number;
}

export type ReflexDesignJobStatusView =
  | "running"
  | "completed"
  | "cannot_fulfill"
  | "failed"
  | "cancelled";

export interface ReflexDesignJobView {
  readonly jobId: string;
  readonly sessionId: string;
  readonly intent: string;
  readonly status: ReflexDesignJobStatusView;
  readonly attempts: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt?: number;
  readonly summary?: string;
  readonly mountedOrderIds?: readonly string[];
  readonly reusedOrderIds?: readonly string[];
  readonly replacedOrderIds?: readonly string[];
  readonly missingFacts?: readonly string[];
  readonly errorMessage?: string;
}

export interface ReflexActivityResponse {
  readonly designJobs: readonly ReflexDesignJobView[];
}

export type ControlEventTypeView =
  | "session.state"
  | "run.started"
  | "run.finished"
  | "model.call"
  | "model.output"
  | "context.built"
  | "tool.batch"
  | "execution.progress"
  | "execution.result"
  | "event.decision"
  | "world.ingest"
  | "driver.tick"
  | "package.lifecycle"
  | "gate.state"
  | "adapter.health"
  | "skill.lifecycle"
  | "agent.thought"
  | "session.supervision"
  | "evaluation.updated"
  | "gap";

export interface EvaluationUpdatedEventView {
  readonly sessionKey: string;
  readonly evaluatedAt: number;
  readonly gameTimeLabel: string;
  readonly sourceKind: "save_file" | "live_memory" | "hybrid";
  readonly sourceRef: string;
  readonly provenance: "omniscient_save" | "viewer_scoped";
  readonly score: number;
  readonly maxScore: number;
  readonly grade?: string;
  readonly tier?: string;
  readonly label: string;
}

export interface SessionSupervisionEventView {
  readonly sessionKey: string;
  readonly event:
    | "armed"
    | "disarmed"
    | "degraded"
    | "backoff_scheduled"
    | "recovering"
    | "reconnected"
    | "restarted"
    | "recovery_failed"
    | "stable_reset"
    | "exhausted"
    | "non_retryable";
  readonly status: SessionSupervisionStatusView;
  readonly detail?: string | null;
}

export interface AgentThoughtEventView {
  readonly projectGoal?: string | null;
  readonly affect?: Pick<SessionAffectStatusView, "labels" | "vector"> | null;
  readonly thought: string;
  readonly goal: string | null;
  readonly nextStep: string | null;
  readonly action: string | null;
  readonly source: "tool_thought" | "assistant_content";
  readonly runId?: string;
  readonly turnId?: string;
}

export interface SessionStateEventView {
  readonly sessionKey: string;
  readonly phase: string;
  readonly change: string;
}

export interface RunStartedEventView {
  readonly runId: string;
  readonly turnId: string;
  readonly trigger: RunTriggerView | null;
  readonly reasoningMode: string;
  readonly modeDecisionSource: string | null;
  readonly startedAt: number | null;
}

export interface RunFinishedEventView {
  readonly runId: string;
  readonly status: string;
  readonly modelCallCount: number;
  readonly toolCallCount: number;
  readonly durationMs: number | null;
  readonly failure: { readonly code?: string; readonly message: string } | null;
}

export interface ModelOutputEventView {
  readonly runId: string;
  readonly content?: string;
  readonly toolCalls: readonly { readonly id: string; readonly name: string }[];
}

export interface ModelCallEventView {
  readonly phase: "before" | "after";
  readonly occurredAt?: number;
  readonly model?: string;
  readonly messageCount?: number;
  readonly toolCount?: number;
  readonly maxOutputTokens?: number;
  readonly durationMs?: number;
  readonly outcome?:
    | {
        readonly outcome: "success";
        readonly value: {
          readonly finishReason?: string;
          readonly usage?: {
            readonly inputTokens?: number;
            readonly outputTokens?: number;
            readonly totalTokens?: number;
            readonly cacheReadTokens?: number;
            readonly cacheMissTokens?: number;
            readonly cacheWriteTokens?: number;
          };
        };
      }
    | { readonly outcome: "error"; readonly errorCode: string }
    | { readonly outcome: "cancelled"; readonly reasonCode?: string };
  readonly ttftMs: number | null;
}

export interface ContextBuiltEventView {
  readonly modelCallId?: string;
  readonly durationMs?: number;
  readonly outcome?: unknown;
  readonly perSourceTrace: null;
  readonly selectedEntryCount?: number;
  readonly documentRefCount?: number;
  readonly estimatedInputTokens?: number;
  readonly truncated?: boolean;
}

export interface ToolBatchEventView {
  readonly phase: "before" | "after";
  readonly occurredAt?: number;
  readonly callCount?: number;
  readonly toolNames?: readonly string[];
  readonly durationMs?: number;
  readonly statusCounts?: Readonly<Record<string, number>>;
  readonly argumentSummaries: null;
}

export interface ExecutionEventView {
  readonly eventId?: string;
  readonly executionId: string;
  readonly revision?: number;
  readonly occurredAt?: number;
  readonly type?: string;
  readonly summary?: string;
  readonly status?: string;
  readonly resultRefs?: readonly string[];
}

export interface ExecutionProgressEventView extends ExecutionEventView {
  readonly type: "progress" | "important_event";
}

export interface ExecutionResultEventView extends ExecutionEventView {
  readonly type: "completed" | "failed" | "cancelled";
}

export interface EventDecisionView {
  readonly eventCount: number;
  readonly eventIds: readonly string[];
  readonly handling: string;
  readonly urgency: string;
  readonly wakeup: boolean;
  readonly deferred: boolean;
}

export interface WorldIngestEventView {
  readonly revision?: unknown;
  readonly accepted?: number;
  readonly duplicate?: number;
  readonly late?: number;
  readonly rejected?: number;
  readonly failed?: number;
  readonly conflicts?: number;
  readonly issueCodes?: readonly string[];
  readonly reason?: unknown;
  readonly error?: unknown;
}

export interface DriverTickEventView {
  readonly type: string;
  readonly reason?: string | null;
}

export interface PackageLifecycleEventView {
  readonly operationId: string;
  readonly kind: string;
  readonly packageId: string;
  readonly actor: string;
  readonly status: string;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly error: string | null;
  readonly result: {
    readonly ok: unknown;
    readonly code: unknown;
    readonly step: unknown;
  } | null;
}

export interface GateStateEventView {
  readonly state: string;
  readonly activeRuns: number;
}

export interface AdapterHealthEventView {
  readonly state: string;
  readonly since?: number;
  readonly detail?: string;
}

export interface SkillLifecycleEventView {
  readonly observationId?: string;
  readonly source?: string;
  readonly operation?: string;
  readonly ref?: unknown;
  readonly objectId?: unknown;
  readonly recordedAt?: number;
  readonly status?: string;
  readonly mutationId?: string;
  readonly executionId?: string;
}

export interface GapEventView {
  readonly since: number;
  readonly reason: string;
}

export interface VoxelVec3View {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface VoxelBoundsView {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export type VoxelRegionLimitPreset = "standard" | "expanded";

export interface VoxelCellEvidenceView {
  readonly stateComplete: boolean;
  readonly evidence: "seen" | "contact" | "confirmed_effect";
  readonly observedAt: number;
  readonly observedWorldTick?: number;
  readonly source: "vision" | "agent_action" | "local_rescan";
  readonly sessionId: string;
  readonly originObservationId?: number;
  readonly sequence: number;
  readonly actionId?: string;
  readonly revision: number;
  readonly freshness: "FRESH" | "STALE";
  readonly staleReason?:
    | "unloaded"
    | "observation_gap"
    | "expired"
    | "pending_effect"
    | "conflict";
  readonly validUntil: number;
}

export interface VoxelCellView {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly state: string;
  readonly observedAt: number;
  readonly source: string;
  readonly evidence: string;
  readonly stateComplete: boolean;
  readonly freshness: string;
  readonly staleReason?: string;
  readonly sessionId: string;
  readonly traversed: boolean;
  readonly modified: boolean;
  readonly risk: boolean;
  readonly snapshotEvidence?: VoxelCellEvidenceView;
}

export interface VoxelFactMarkerView {
  readonly id: string;
  readonly type: "resource" | "container" | "portal" | "place" | "anchor" | "entity";
  readonly kind: string;
  readonly label: string;
  readonly worldId: string;
  readonly dimension: string;
  readonly pos: VoxelVec3View;
  readonly locationKind: "exact" | "area";
  readonly radius?: number;
  readonly observedAt: number;
  readonly source: string;
  readonly gone: boolean;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface VoxelChunkTileView {
  readonly cx: number;
  readonly cz: number;
  readonly sections: number;
  readonly observedCells: number;
}

export interface VoxelScopeSummaryView {
  readonly worldId: string;
  readonly dimension: string;
  readonly sections: number;
  readonly observedCells: number;
  readonly bounds: VoxelBoundsView;
  readonly suggestedCenter: VoxelVec3View;
  readonly chunks: readonly VoxelChunkTileView[];
  /** Agent-authored workspace anchors in this dimension, when any are known. */
  readonly markers?: readonly VoxelFactMarkerView[];
}

export interface VoxelDatabaseSummaryView {
  readonly fileName: string;
  readonly fileBytes: number;
  readonly schemaVersion: number;
  readonly scopes: readonly VoxelScopeSummaryView[];
}

export interface VoxelRegionQueryView {
  readonly worldId: string;
  readonly dimension: string;
  readonly bounds: VoxelBoundsView;
  readonly limitPreset?: VoxelRegionLimitPreset;
}

export interface VoxelRegionStatsView {
  readonly sections: number;
  readonly observedCells: number;
  readonly airCells: number;
  readonly solidCells: number;
  readonly staleCells: number;
  readonly latestObservedAt: number | null;
}

/**
 * One corridor-lattice bucket recorded by the game adapter's traversal history.
 * `x/y/z` are the landing coordinates; `bx/by/bz` identify the corridor bucket.
 * `outMask` is a 26-bit neighbor-direction bitmask and `hits` counts observed
 * passages, so the view stays a historical record rather than a live promise.
 */
export interface VoxelPathHeatCellView {
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly outMask: number;
  readonly hits: number;
  readonly lastVisitedAt: number;
  readonly flags: number;
}

export interface VoxelRegionDataView {
  readonly query: VoxelRegionQueryView;
  readonly bounds: VoxelBoundsView;
  readonly cells: readonly VoxelCellView[];
  readonly markers: readonly VoxelFactMarkerView[];
  readonly stats: VoxelRegionStatsView;
  /** Corridor traversal heat within the query bounds; empty for legacy databases. */
  readonly pathHeatmap?: readonly VoxelPathHeatCellView[];
}

export interface BlueprintCellCoordView {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface BlueprintBoundsView {
  readonly min: BlueprintCellCoordView;
  readonly max: BlueprintCellCoordView;
}

export interface BlueprintCellView extends BlueprintCellCoordView {
  readonly expect: string;
  readonly properties?: Readonly<Record<string, string | number | boolean>>;
}

export interface BlueprintPhaseView {
  readonly phaseId: string;
  readonly title: string;
  readonly goal?: string;
  readonly dependsOn?: readonly string[];
  readonly cells: readonly BlueprintCellCoordView[];
  readonly suggestedVantage?: BlueprintCellCoordView;
  readonly note?: string;
}

export interface BlueprintRouteView {
  readonly phases: readonly BlueprintPhaseView[];
  readonly prerequisites?: readonly string[];
  readonly warnings?: readonly string[];
  readonly designedBy?: string;
}

export interface BlueprintPhaseProgressView {
  readonly phaseId: string;
  readonly title: string;
  readonly status: "pending" | "in_progress" | "completed";
  readonly total: number;
  readonly matched: number;
  readonly missing: number;
  readonly misplaced: number;
  readonly unobserved: number;
}

export interface BlueprintMaterialProgressEntryView {
  readonly total: number;
  readonly matched: number;
  readonly remaining: number;
}

export type BlueprintCellObservedStatusView =
  | "matched"
  | "missing"
  | "misplaced"
  | "unobserved";

export interface BlueprintProgressView {
  readonly blueprintId: string;
  readonly revision: number;
  readonly status: string;
  readonly currentPhaseId?: string;
  readonly lastReconciledAt?: number;
  readonly totalCells: number;
  readonly matchedCells: number;
  readonly missingCells: number;
  readonly misplacedCells: number;
  readonly unobservedCells: number;
  readonly phases?: readonly BlueprintPhaseProgressView[];
  readonly materialProgress?: Readonly<Record<string, BlueprintMaterialProgressEntryView>>;
  readonly observedCellStatuses?: Readonly<Record<string, BlueprintCellObservedStatusView>>;
  readonly updatedAt: number;
}

export type BlueprintLifecycleStatusView =
  | "planned"
  | "in_progress"
  | "paused"
  | "completed"
  | "abandoned";

export interface BlueprintSummaryItemView {
  readonly blueprintId: string;
  readonly revision: number;
  readonly title: string;
  readonly note?: string;
  readonly status: BlueprintLifecycleStatusView;
  readonly statusReason?: string;
  readonly bounds: BlueprintBoundsView;
  readonly totalCells: number;
  readonly solidCount: number;
  readonly emptyCount: number;
  readonly countsByExpect: Readonly<Record<string, number>>;
  readonly hasRoute: boolean;
  readonly phaseCount: number;
  readonly designedBy?: string;
  readonly currentPhaseId?: string;
  readonly matchedCells: number;
  readonly missingCells: number;
  readonly misplacedCells: number;
  readonly unobservedCells: number;
  readonly updatedAt: number;
}

export interface BlueprintDesignJobView {
  readonly jobId: string;
  readonly blueprintId: string;
  readonly intent: string;
  readonly siteBounds: BlueprintBoundsView;
  readonly status:
    | "running"
    | "completed"
    | "failed"
    | "disconnected"
    | "cancelled"
    | "unknown";
  readonly stage:
    | "reading_site"
    | "generating"
    | "validating"
    | "repairing"
    | "persisting"
    | "finished";
  readonly attemptsUsed: number;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly endedAt?: number;
  readonly blueprintRevision?: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly errors?: readonly string[];
  readonly warnings?: readonly string[];
  readonly disconnected?: boolean;
  readonly recoveryNote?: string;
}

export interface SessionBlueprintsListView {
  readonly sessionKey: string;
  readonly profileId: string;
  readonly partition: string;
  readonly blueprints: readonly BlueprintSummaryItemView[];
  readonly designJobs: readonly BlueprintDesignJobView[];
}

export interface SessionBlueprintDetailView {
  readonly sessionKey: string;
  readonly profileId: string;
  readonly partition: string;
  readonly blueprint: BlueprintSummaryItemView & {
    readonly cells: readonly BlueprintCellView[];
    readonly route?: BlueprintRouteView;
    readonly progress?: BlueprintProgressView;
  };
}

export type TokenUsageBucketMinutesView = 1 | 5 | 15 | 30 | 60;

export interface TokenUsageSettingsView {
  readonly enabled: boolean;
  readonly bucketMinutes: TokenUsageBucketMinutesView;
}

export interface TokenUsageTotalsView {
  readonly callCount: number;
  readonly errorCount: number;
  readonly inputTokens: number;
  readonly cacheHitTokens: number;
  readonly cacheMissTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalDurationMs: number;
}

export interface TokenUsageBucketView extends TokenUsageTotalsView {
  readonly bucketStartMs: number;
  readonly bucketMinutes: number;
}

export interface TokenUsageSessionBreakdownView extends TokenUsageTotalsView {
  readonly sessionKey: string;
  readonly lastActiveAt: number;
}

export interface TokenUsageModelBreakdownView extends TokenUsageTotalsView {
  readonly providerId: string;
  readonly model: string;
}

export interface EvaluationEvaluatorMetaView {
  readonly evaluatorId: string;
  readonly displayName: string;
  readonly supportedSources: readonly ("save_file" | "live_memory" | "hybrid")[];
  readonly saveFileExtensions?: readonly string[];
}

export interface EvaluationMetricView {
  readonly id: string;
  readonly label: string;
  readonly value: number | null;
  readonly formattedValue: string;
  readonly unit?: string;
  readonly targetLabel?: string;
  readonly percentile?: number | null;
  readonly tier?: string;
  readonly status?: "ok" | "warn" | "bottleneck" | "unavailable";
}

export interface EvaluationDimensionView {
  readonly id: string;
  readonly label: string;
  readonly score: number | null;
  readonly maxScore: number;
  readonly weight?: number;
  readonly grade?: string;
  readonly tier?: string;
  readonly status?: "ok" | "warn" | "bottleneck" | "unavailable";
  readonly note?: string;
  readonly metrics: readonly EvaluationMetricView[];
}

export interface EvaluationDiagnosticView {
  readonly severity: "info" | "warn" | "critical";
  readonly code: string;
  readonly title: string;
  readonly detail: string;
}

export interface EvaluationDimensionLocaleOverlayView {
  readonly label?: string;
  readonly note?: string;
}

export interface EvaluationMetricLocaleOverlayView {
  readonly label?: string;
  readonly formattedValue?: string;
  readonly targetLabel?: string;
}

export interface EvaluationDiagnosticLocaleOverlayView {
  readonly title?: string;
  readonly detail?: string;
}

export interface EvaluationReportLocaleOverlayView {
  readonly evaluatorName?: string;
  readonly gameTimeLabel?: string;
  readonly overallLabel?: string;
  readonly overallSummary?: string;
  readonly dimensions?: Readonly<
    Record<string, EvaluationDimensionLocaleOverlayView>
  >;
  readonly metrics?: Readonly<Record<string, EvaluationMetricLocaleOverlayView>>;
  readonly diagnostics?: Readonly<
    Record<string, EvaluationDiagnosticLocaleOverlayView>
  >;
  readonly metadataLabels?: Readonly<Record<string, string>>;
  readonly metadataValues?: Readonly<Record<string, string>>;
  readonly tierLabels?: Readonly<Record<string, string>>;
}

export interface EvaluationReportView {
  readonly schemaVersion: 1;
  readonly evaluatorId: string;
  readonly evaluatorName: string;
  readonly evaluatedAt: number;
  readonly gameTimeLabel: string;
  readonly gameTimeNumeric: number;
  readonly sourceKind: "save_file" | "live_memory" | "hybrid";
  readonly sourceRef: string;
  readonly provenance: "omniscient_save" | "viewer_scoped";
  readonly overall: {
    readonly score: number;
    readonly maxScore: number;
    readonly grade?: string;
    readonly tier?: string;
    readonly label: string;
    readonly summary?: string;
  };
  readonly dimensions: readonly EvaluationDimensionView[];
  readonly diagnostics: readonly EvaluationDiagnosticView[];
  readonly metadata?: Readonly<Record<string, string | number | boolean | null>>;
  readonly locales?: Readonly<Record<string, EvaluationReportLocaleOverlayView>>;
}

export interface EvaluationHistoryPointView {
  readonly evaluatedAt: number;
  readonly gameTimeLabel: string;
  readonly gameTimeNumeric: number;
  readonly sourceKind: "save_file" | "live_memory" | "hybrid";
  readonly sourceRef: string;
  readonly provenance: "omniscient_save" | "viewer_scoped";
  readonly score: number;
  readonly maxScore: number;
  readonly grade?: string;
  readonly tier?: string;
  readonly dimensionScores: Readonly<Record<string, number | null>>;
}

export interface SessionEvaluationView {
  readonly sessionKey: string;
  readonly supported: boolean;
  readonly evaluator?: EvaluationEvaluatorMetaView;
  readonly latest: EvaluationReportView | null;
  readonly history: readonly EvaluationHistoryPointView[];
  readonly updatedAt: number | null;
}

export interface TokenUsageQueryResponse {
  readonly enabled: boolean;
  readonly bucketMinutes: TokenUsageBucketMinutesView;
  readonly granularityMinutes: TokenUsageBucketMinutesView;
  readonly scope: "all" | "session";
  readonly sessionKey?: string;
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly totals: TokenUsageTotalsView;
  readonly buckets: readonly TokenUsageBucketView[];
  readonly bySession: readonly TokenUsageSessionBreakdownView[];
  readonly byModel: readonly TokenUsageModelBreakdownView[];
}
