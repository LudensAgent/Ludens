/**
 * Pure Token & Cost estimation helpers for the operator console.
 *
 * Computes session-level and all-session-aggregate token totals and reference
 * costs strictly from lightweight telemetry (`steh` + live `model:after`
 * frames), without requiring full `debug.llmTrace` request/response logs.
 */

import type {
  SessionStehTelemetryView,
  TokenUsageBucketMinutesView,
  TokenUsageBucketView,
  TokenUsageTotalsView,
} from "@ludensagent/control-plane/api-types";
import type { LiveModelCall } from "@ludensagent/web/stream/session-model";
import { getLocale, tr } from "@ludensagent/web/i18n";

export type CurrencyCode = "CNY" | "USD";

export interface LlmPricingConfig {
  readonly presetId: string;
  readonly currency: CurrencyCode;
  /** Price per 1,000,000 cached input tokens. */
  readonly cacheHitPerMillion: number;
  /** Price per 1,000,000 uncached (cache-miss) input tokens. */
  readonly cacheMissPerMillion: number;
  /** Price per 1,000,000 output tokens. */
  readonly outputPerMillion: number;
}

export interface LlmPricingPreset extends LlmPricingConfig {
  readonly label: string;
  readonly note: string;
  readonly matchPatterns: readonly string[];
}

export const LLM_PRICING_PRESETS: readonly LlmPricingPreset[] = [
  {
    presetId: "deepseek-flash-offpeak",
    get label() {
      return tr("DeepSeek Flash · 空闲时段（官方）", "DeepSeek Flash · Off-peak (Official)");
    },
    get note() {
      return tr(
        "¥0.02 命中 / ¥1.00 未命中 / ¥4.00 输出（每百万 Token）",
        "¥0.02 hit / ¥1.00 miss / ¥4.00 output (per 1M tokens)"
      );
    },
    currency: "CNY",
    cacheHitPerMillion: 0.02,
    cacheMissPerMillion: 1.0,
    outputPerMillion: 4.0,
    matchPatterns: ["deepseek-flash", "deepseek-v4.1-flash", "deepseek-v4-flash"],
  },
  {
    presetId: "deepseek-flash-peak",
    get label() {
      return tr("DeepSeek Flash · 高峰时段（官方）", "DeepSeek Flash · Peak (Official)");
    },
    get note() {
      return tr(
        "¥0.04 命中 / ¥2.00 未命中 / ¥8.00 输出（每百万 Token）",
        "¥0.04 hit / ¥2.00 miss / ¥8.00 output (per 1M tokens)"
      );
    },
    currency: "CNY",
    cacheHitPerMillion: 0.04,
    cacheMissPerMillion: 2.0,
    outputPerMillion: 8.0,
    matchPatterns: [],
  },
  {
    presetId: "deepseek-v4-pro-offpeak",
    get label() {
      return tr("DeepSeek V4 Pro · 空闲时段（参考）", "DeepSeek V4 Pro · Off-peak (Reference)");
    },
    get note() {
      return tr(
        "¥0.16 命中 / ¥4.80 未命中 / ¥14.40 输出（每百万 Token）",
        "¥0.16 hit / ¥4.80 miss / ¥14.40 output (per 1M tokens)"
      );
    },
    currency: "CNY",
    cacheHitPerMillion: 0.16,
    cacheMissPerMillion: 4.8,
    outputPerMillion: 14.4,
    matchPatterns: ["deepseek-v4-pro", "deepseek-pro"],
  },
  {
    presetId: "gpt-6.2-sol",
    get label() {
      return tr("OpenAI GPT-6.2 Sol（参考）", "OpenAI GPT-6.2 Sol (Reference)");
    },
    get note() {
      return tr(
        "$0.25 命中 / $2.50 未命中 / $10.00 输出（每百万 Token）",
        "$0.25 hit / $2.50 miss / $10.00 output (per 1M tokens)"
      );
    },
    currency: "USD",
    cacheHitPerMillion: 0.25,
    cacheMissPerMillion: 2.5,
    outputPerMillion: 10.0,
    matchPatterns: ["gpt-6.2-sol", "gpt-6"],
  },
  {
    presetId: "claude-sonnet-5.5",
    get label() {
      return tr("Anthropic Claude Sonnet 5.5（参考）", "Anthropic Claude Sonnet 5.5 (Reference)");
    },
    get note() {
      return tr(
        "$0.30 命中 / $3.00 未命中 / $15.00 输出（每百万 Token）",
        "$0.30 hit / $3.00 miss / $15.00 output (per 1M tokens)"
      );
    },
    currency: "USD",
    cacheHitPerMillion: 0.3,
    cacheMissPerMillion: 3.0,
    outputPerMillion: 15.0,
    matchPatterns: ["claude-sonnet", "claude-opus"],
  },
  {
    presetId: "gemini-4-neon",
    get label() {
      return tr("Google Gemini 4 Neon（参考）", "Google Gemini 4 Neon (Reference)");
    },
    get note() {
      return tr(
        "$0.15 命中 / $1.25 未命中 / $5.00 输出（每百万 Token）",
        "$0.15 hit / $1.25 miss / $5.00 output (per 1M tokens)"
      );
    },
    currency: "USD",
    cacheHitPerMillion: 0.15,
    cacheMissPerMillion: 1.25,
    outputPerMillion: 5.0,
    matchPatterns: ["gemini-4"],
  },
  {
    presetId: "local-free",
    get label() {
      return tr("本地模型（Ollama · 免费）", "Local Model (Ollama · Free)");
    },
    get note() {
      return tr("本地推理不产生 API 费用", "Local inference incurs no API cost");
    },
    currency: "CNY",
    cacheHitPerMillion: 0,
    cacheMissPerMillion: 0,
    outputPerMillion: 0,
    matchPatterns: ["ollama", "qwen", "gemma", "llama"],
  },
];

const PRICING_STORAGE_KEY = "ludens.console.llmPricing.v1";
const DEFAULT_STEH_WINDOW_MS = 120_000;

export function defaultPricingForModel(modelHint?: string): LlmPricingConfig {
  const normalized = (modelHint ?? "").toLowerCase();
  if (normalized.length > 0) {
    const matched = LLM_PRICING_PRESETS.find((preset) =>
      preset.matchPatterns.some((pattern) => normalized.includes(pattern))
    );
    if (matched !== undefined) {
      return {
        presetId: matched.presetId,
        currency: matched.currency,
        cacheHitPerMillion: matched.cacheHitPerMillion,
        cacheMissPerMillion: matched.cacheMissPerMillion,
        outputPerMillion: matched.outputPerMillion,
      };
    }
  }
  const fallback = LLM_PRICING_PRESETS[0]!;
  return {
    presetId: fallback.presetId,
    currency: fallback.currency,
    cacheHitPerMillion: fallback.cacheHitPerMillion,
    cacheMissPerMillion: fallback.cacheMissPerMillion,
    outputPerMillion: fallback.outputPerMillion,
  };
}

export function loadSavedPricing(modelHint?: string): LlmPricingConfig {
  try {
    const raw = localStorage.getItem(PRICING_STORAGE_KEY);
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null) {
        const rec = parsed as Record<string, unknown>;
        const currency = rec["currency"] === "USD" ? "USD" : "CNY";
        const hit = Number(rec["cacheHitPerMillion"]);
        const miss = Number(rec["cacheMissPerMillion"]);
        const out = Number(rec["outputPerMillion"]);
        if (
          Number.isFinite(hit) && hit >= 0 &&
          Number.isFinite(miss) && miss >= 0 &&
          Number.isFinite(out) && out >= 0
        ) {
          return {
            presetId: typeof rec["presetId"] === "string" ? rec["presetId"] : "custom",
            currency,
            cacheHitPerMillion: hit,
            cacheMissPerMillion: miss,
            outputPerMillion: out,
          };
        }
      }
    }
  } catch {
    // Ignore storage failures in restricted browsers / tests.
  }
  return defaultPricingForModel(modelHint);
}

export function savePricing(config: LlmPricingConfig): void {
  try {
    localStorage.setItem(PRICING_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage failures.
  }
}

export function clearSavedPricing(): void {
  try {
    localStorage.removeItem(PRICING_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

interface ExtendedStehWindow {
  readonly endAt: number;
  readonly actionsPerHour: number;
  readonly eTokPerHour: number;
  readonly eTokPerCall: number;
  readonly callsPerHour?: number;
  readonly breakdown?: {
    readonly hitBase?: number;
    readonly hitGrowth?: number;
    readonly missBreak?: number;
    readonly missDelta?: number;
    readonly missTail?: number;
    readonly out?: number;
  };
  readonly rawTokens?: {
    readonly cacheHit: number;
    readonly cacheMiss: number;
    readonly output: number;
  };
}

interface ExtendedStehTailCall {
  readonly at: number;
  readonly eTok: number;
  readonly operationId?: string;
  readonly runId?: string;
  readonly inputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheMissTokens?: number;
  readonly outputTokens?: number;
}

interface ExtendedStehTelemetry
  extends Omit<
    SessionStehTelemetryView,
    "weights" | "sealedWindows" | "tailCalls"
  > {
  readonly weights?: {
    readonly hit?: number;
    readonly miss?: number;
    readonly out?: number;
    readonly model?: string;
  };
  readonly sealedWindows: readonly ExtendedStehWindow[];
  readonly tailCalls: readonly ExtendedStehTailCall[];
}

export interface SessionTokenTotals {
  readonly callCount: number;
  readonly inputTokens: number;
  readonly cacheHitTokens: number;
  readonly cacheMissTokens: number;
  readonly outputTokens: number;
  readonly totalETok: number;
  readonly hitRate: number | undefined;
  readonly cacheKnown: boolean;
  readonly windowCount: number;
  readonly modelHint: string | undefined;
  /**
   * `persisted_exact`: reconstructed from persisted sealed windows + tail calls
   * `live_only`: only from currently observed SSE calls (or tail calls)
   * `etok_only`: persisted telemetry has only ETok windows without token breakdown
   * `empty`: no model calls observed yet
   */
  readonly source: "persisted_exact" | "live_only" | "etok_only" | "empty";
  readonly recentCalls: readonly RecentTokenCall[];
}

export interface RecentTokenCall {
  readonly id: string;
  readonly at: number;
  readonly runId?: string;
  readonly model?: string;
  readonly inputTokens: number;
  readonly cacheHitTokens: number;
  readonly cacheMissTokens: number;
  readonly outputTokens: number;
}

export function extractSessionTokenTotals(
  persistedSteh?: SessionStehTelemetryView | null,
  liveModelCalls: readonly LiveModelCall[] = [],
  fallbackModelHint?: string
): SessionTokenTotals {
  const steh = (persistedSteh ?? undefined) as ExtendedStehTelemetry | undefined;
  const hitWeight =
    typeof steh?.weights?.hit === "number" &&
    Number.isFinite(steh.weights.hit) &&
    steh.weights.hit >= 0
      ? steh.weights.hit
      : 0.1;
  const missWeight =
    typeof steh?.weights?.miss === "number" &&
    Number.isFinite(steh.weights.miss) &&
    steh.weights.miss > 0
      ? steh.weights.miss
      : 1.0;
  const outWeight =
    typeof steh?.weights?.out === "number" &&
    Number.isFinite(steh.weights.out) &&
    steh.weights.out >= 0
      ? steh.weights.out
      : 1.5;

  let modelHint =
    typeof steh?.weights?.model === "string" && steh.weights.model.length > 0
      ? steh.weights.model
      : fallbackModelHint;

  let callCount = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let outputTokens = 0;
  let totalETok = 0;
  let hasPersistedBreakdown = false;
  let hasAnyCacheInfo = false;
  const windowCount = steh?.sealedWindows.length ?? 0;

  if (steh !== undefined) {
    const windowMs =
      typeof steh.windowMs === "number" &&
      Number.isFinite(steh.windowMs) &&
      steh.windowMs > 0
        ? steh.windowMs
        : DEFAULT_STEH_WINDOW_MS;
    const windowsPerHour = 3_600_000 / windowMs;
    for (const win of steh.sealedWindows) {
      const winETok = (win.eTokPerHour || 0) / windowsPerHour;
      totalETok += winETok;
      const winCalls =
        typeof win.callsPerHour === "number" && Number.isFinite(win.callsPerHour)
          ? win.callsPerHour / windowsPerHour
          : win.eTokPerCall > 0
            ? winETok / win.eTokPerCall
            : 0;
      callCount += winCalls;

      if (win.rawTokens !== undefined) {
        hasPersistedBreakdown = true;
        hasAnyCacheInfo = true;
        cacheHitTokens += win.rawTokens.cacheHit;
        cacheMissTokens += win.rawTokens.cacheMiss;
        outputTokens += win.rawTokens.output;
      } else {
        const b = win.breakdown;
        if (b !== undefined && winCalls > 0) {
          hasPersistedBreakdown = true;
          hasAnyCacheInfo = true;
          const hitETokPerCall = (b.hitBase ?? 0) + (b.hitGrowth ?? 0);
          const missETokPerCall =
            (b.missBreak ?? 0) + (b.missDelta ?? 0) + (b.missTail ?? 0);
          const outETokPerCall = b.out ?? 0;
          if (hitWeight > 0) {
            cacheHitTokens += (hitETokPerCall / hitWeight) * winCalls;
          }
          if (missWeight > 0) {
            cacheMissTokens += (missETokPerCall / missWeight) * winCalls;
          }
          if (outWeight > 0) {
            outputTokens += (outETokPerCall / outWeight) * winCalls;
          }
        }
      }
    }
    if (steh.subagent !== undefined) {
      hasPersistedBreakdown = true;
      hasAnyCacheInfo = true;
      callCount += steh.subagent.calls;
      totalETok += steh.subagent.totalETok;
      cacheHitTokens += steh.subagent.rawTokens.cacheHit;
      cacheMissTokens += steh.subagent.rawTokens.cacheMiss;
      outputTokens += steh.subagent.rawTokens.output;
    }
  }

  const seenOpIds = new Set<string>();
  const recentCalls: RecentTokenCall[] = [];

  if (steh !== undefined) {
    for (let idx = 0; idx < steh.tailCalls.length; idx += 1) {
      const tc = steh.tailCalls[idx]!;
      if (tc.operationId !== undefined) seenOpIds.add(tc.operationId);
      callCount += 1;
      totalETok += tc.eTok || 0;
      if (typeof tc.inputTokens === "number" && tc.inputTokens >= 0) {
        const hit = typeof tc.cacheReadTokens === "number" ? Math.max(0, tc.cacheReadTokens) : 0;
        const miss =
          typeof tc.cacheMissTokens === "number"
            ? Math.max(0, tc.cacheMissTokens)
            : Math.max(0, tc.inputTokens - hit);
        const out = typeof tc.outputTokens === "number" ? Math.max(0, tc.outputTokens) : 0;
        if (typeof tc.cacheReadTokens === "number" || typeof tc.cacheMissTokens === "number") {
          hasAnyCacheInfo = true;
        }
        cacheHitTokens += hit;
        cacheMissTokens += miss;
        outputTokens += out;
        recentCalls.push({
          id: tc.operationId ?? `tail-${idx}-${tc.at}`,
          at: tc.at,
          ...(tc.runId === undefined ? {} : { runId: tc.runId }),
          ...(modelHint === undefined ? {} : { model: modelHint }),
          inputTokens: tc.inputTokens,
          cacheHitTokens: hit,
          cacheMissTokens: miss,
          outputTokens: out,
        });
      }
    }
  }

  // Merge deduplicated live SSE calls that happened after persisted snapshot
  // (including persisted subagent calls via `subagent.latestAt`).
  const latestPersistedAt = Math.max(
    steh?.sealedWindows[steh.sealedWindows.length - 1]?.endAt ?? 0,
    steh?.tailCalls[steh.tailCalls.length - 1]?.at ?? 0,
    steh?.subagent?.latestAt ?? 0
  );

  for (const call of liveModelCalls) {
    if (modelHint === undefined && call.model !== undefined && call.model.length > 0) {
      modelHint = call.model;
    }
    if (call.operationId !== undefined && seenOpIds.has(call.operationId)) {
      continue;
    }
    if (latestPersistedAt > 0 && call.at <= latestPersistedAt) {
      continue;
    }
    if (call.inputTokens === undefined || call.inputTokens <= 0) {
      continue;
    }
    if (call.operationId !== undefined) seenOpIds.add(call.operationId);
    const hit = call.cacheReadTokens ?? 0;
    const miss = call.cacheMissTokens ?? Math.max(0, call.inputTokens - hit);
    const out = call.outputTokens ?? 0;
    if (call.cacheReadTokens !== undefined || call.cacheMissTokens !== undefined) {
      hasAnyCacheInfo = true;
    }
    callCount += 1;
    cacheHitTokens += hit;
    cacheMissTokens += miss;
    outputTokens += out;
    totalETok += hitWeight * hit + missWeight * miss + outWeight * out;
    recentCalls.push({
      id: call.operationId ?? `live-${call.id}`,
      at: call.at,
      ...(call.runId === undefined ? {} : { runId: call.runId }),
      ...(call.model === undefined ? {} : { model: call.model }),
      inputTokens: call.inputTokens,
      cacheHitTokens: hit,
      cacheMissTokens: miss,
      outputTokens: out,
    });
  }

  const roundedCalls = Math.round(callCount);
  const roundedHit = Math.round(cacheHitTokens);
  const roundedMiss = Math.round(cacheMissTokens);
  const roundedOut = Math.round(outputTokens);
  const inputTokens = roundedHit + roundedMiss;
  const hitRate = hasAnyCacheInfo && inputTokens > 0 ? roundedHit / inputTokens : undefined;

  let source: SessionTokenTotals["source"] = "empty";
  if (hasPersistedBreakdown) {
    source = "persisted_exact";
  } else if (inputTokens > 0 || roundedOut > 0) {
    source = "live_only";
  } else if (totalETok > 0) {
    source = "etok_only";
  }

  recentCalls.sort((a, b) => b.at - a.at);

  return {
    callCount: roundedCalls,
    inputTokens,
    cacheHitTokens: roundedHit,
    cacheMissTokens: roundedMiss,
    outputTokens: roundedOut,
    totalETok,
    hitRate,
    cacheKnown: hasAnyCacheInfo,
    windowCount,
    modelHint,
    source,
    recentCalls: recentCalls.slice(0, 30),
  };
}

export interface LlmCostBreakdown {
  readonly currency: CurrencyCode;
  readonly totalCost: number;
  readonly hitCost: number;
  readonly missCost: number;
  readonly outputCost: number;
  readonly uncachedCost: number;
  readonly savedByCache: number;
  readonly hourlyCost: number | undefined;
}

export function calculateLlmCost(
  totals: SessionTokenTotals,
  pricing: LlmPricingConfig,
  averageMegaETokPerHour?: number
): LlmCostBreakdown {
  const M = 1_000_000;
  let hitCost: number;
  let missCost: number;
  let outputCost: number;
  let totalCost: number;
  let uncachedCost: number;
  let savedByCache: number;

  if (totals.source === "etok_only") {
    // Fallback when only ETok is persisted (1 ETok ≈ 1 cache-miss token equivalent).
    hitCost = 0;
    missCost = (totals.totalETok / M) * pricing.cacheMissPerMillion;
    outputCost = 0;
    totalCost = missCost;
    uncachedCost = missCost;
    savedByCache = 0;
  } else {
    hitCost = (totals.cacheHitTokens / M) * pricing.cacheHitPerMillion;
    missCost = (totals.cacheMissTokens / M) * pricing.cacheMissPerMillion;
    outputCost = (totals.outputTokens / M) * pricing.outputPerMillion;
    totalCost = hitCost + missCost + outputCost;
    uncachedCost = (totals.inputTokens / M) * pricing.cacheMissPerMillion + outputCost;
    savedByCache = Math.max(0, uncachedCost - totalCost);
  }

  const hourlyCost =
    averageMegaETokPerHour !== undefined && Number.isFinite(averageMegaETokPerHour)
      ? averageMegaETokPerHour * pricing.cacheMissPerMillion
      : undefined;

  return {
    currency: pricing.currency,
    totalCost,
    hitCost,
    missCost,
    outputCost,
    uncachedCost,
    savedByCache,
    hourlyCost,
  };
}

export function calculateSingleCallCost(
  call: Pick<RecentTokenCall, "cacheHitTokens" | "cacheMissTokens" | "outputTokens">,
  pricing: LlmPricingConfig
): number {
  const M = 1_000_000;
  return (
    (call.cacheHitTokens / M) * pricing.cacheHitPerMillion +
    (call.cacheMissTokens / M) * pricing.cacheMissPerMillion +
    (call.outputTokens / M) * pricing.outputPerMillion
  );
}

export function formatCurrency(amount: number, currency: CurrencyCode): string {
  const symbol = currency === "USD" ? "$" : "¥";
  if (!Number.isFinite(amount) || amount <= 0) return `${symbol}0.00`;
  if (amount < 0.01) return `${symbol}${amount.toFixed(4)}`;
  if (amount < 100) return `${symbol}${amount.toFixed(2)}`;
  return `${symbol}${amount.toLocaleString(getLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 10_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return Math.round(tokens).toLocaleString(getLocale());
}

export const TOKEN_USAGE_GRANULARITIES: readonly TokenUsageBucketMinutesView[] = [
  1, 5, 15, 30, 60,
];

export type TokenUsageRangeKey = "1h" | "24h" | "7d" | "30d" | "all";

const RANGE_DURATION_MS: Readonly<Record<Exclude<TokenUsageRangeKey, "all">, number>> = {
  "1h": 60 * 60 * 1_000,
  "24h": 24 * 60 * 60 * 1_000,
  "7d": 7 * 24 * 60 * 60 * 1_000,
  "30d": 30 * 24 * 60 * 60 * 1_000,
};

export function tokenUsageRangeFromMs(
  range: TokenUsageRangeKey,
  nowMs = Date.now()
): number | undefined {
  if (range === "all") return undefined;
  return Math.max(0, nowMs - RANGE_DURATION_MS[range]);
}

export function formatGranularityLabel(minutes: TokenUsageBucketMinutesView): string {
  return minutes === 60 ? "1h" : `${minutes}min`;
}

export function formatBucketLabel(
  bucketStartMs: number,
  range: TokenUsageRangeKey
): string {
  const date = new Date(bucketStartMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (range === "1h" || range === "24h") {
    return `${hh}:${mm}`;
  }
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}-${day} ${hh}:${mm}`;
}

export function calculateTokenTotalsCost(
  totals: Pick<
    TokenUsageTotalsView,
    "inputTokens" | "cacheHitTokens" | "cacheMissTokens" | "outputTokens"
  >,
  pricing: LlmPricingConfig
): Omit<LlmCostBreakdown, "hourlyCost"> {
  const M = 1_000_000;
  const hitCost = (totals.cacheHitTokens / M) * pricing.cacheHitPerMillion;
  const missCost = (totals.cacheMissTokens / M) * pricing.cacheMissPerMillion;
  const outputCost = (totals.outputTokens / M) * pricing.outputPerMillion;
  const totalCost = hitCost + missCost + outputCost;
  const uncachedCost =
    (totals.inputTokens / M) * pricing.cacheMissPerMillion + outputCost;
  const savedByCache = Math.max(0, uncachedCost - totalCost);
  return {
    currency: pricing.currency,
    totalCost,
    hitCost,
    missCost,
    outputCost,
    uncachedCost,
    savedByCache,
  };
}

export function tokenUsageTotalsToSessionTotals(
  totals: TokenUsageTotalsView,
  options?: {
    readonly modelHint?: string;
    readonly recentCalls?: readonly RecentTokenCall[];
    readonly windowCount?: number;
    readonly totalETok?: number;
  }
): SessionTokenTotals {
  const hasCalls =
    totals.callCount > 0 || totals.inputTokens > 0 || totals.outputTokens > 0;
  const hitRate =
    totals.inputTokens > 0 ? totals.cacheHitTokens / totals.inputTokens : undefined;
  return {
    callCount: totals.callCount,
    inputTokens: totals.inputTokens,
    cacheHitTokens: totals.cacheHitTokens,
    cacheMissTokens: totals.cacheMissTokens,
    outputTokens: totals.outputTokens,
    totalETok: options?.totalETok ?? 0,
    hitRate,
    cacheKnown: totals.inputTokens > 0,
    windowCount: options?.windowCount ?? 0,
    modelHint: options?.modelHint,
    source: hasCalls ? "persisted_exact" : "empty",
    recentCalls: options?.recentCalls ?? [],
  };
}

export interface TokenBucketChartRow {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly hit?: number;
  readonly miss?: number;
}

export interface TokenBucketChartSeries {
  readonly tokenRows: readonly TokenBucketChartRow[];
  readonly costRows: readonly TokenBucketChartRow[];
  readonly hitRateRows: readonly TokenBucketChartRow[];
}

export function buildTokenBucketChartSeries(
  buckets: readonly TokenUsageBucketView[],
  pricing: LlmPricingConfig,
  range: TokenUsageRangeKey
): TokenBucketChartSeries {
  const tokenRows: TokenBucketChartRow[] = [];
  const costRows: TokenBucketChartRow[] = [];
  const hitRateRows: TokenBucketChartRow[] = [];

  for (const bucket of buckets) {
    const id = String(bucket.bucketStartMs);
    const label = formatBucketLabel(bucket.bucketStartMs, range);
    const cost = calculateTokenTotalsCost(bucket, pricing);
    const totalTokens = bucket.inputTokens + bucket.outputTokens;
    tokenRows.push({
      id,
      label,
      value: totalTokens,
      hit: bucket.cacheHitTokens,
      miss: bucket.cacheMissTokens,
    });
    costRows.push({
      id,
      label,
      value: Number(cost.totalCost.toFixed(4)),
    });
    if (bucket.inputTokens > 0) {
      hitRateRows.push({
        id,
        label,
        value: Number(((bucket.cacheHitTokens / bucket.inputTokens) * 100).toFixed(1)),
      });
    }
  }

  return { tokenRows, costRows, hitRateRows };
}
