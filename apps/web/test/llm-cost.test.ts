// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  LLM_PRICING_PRESETS,
  TOKEN_USAGE_GRANULARITIES,
  buildTokenBucketChartSeries,
  calculateLlmCost,
  calculateSingleCallCost,
  calculateTokenTotalsCost,
  clearSavedPricing,
  defaultPricingForModel,
  extractSessionTokenTotals,
  formatBucketLabel,
  formatCompactTokens,
  formatCurrency,
  formatGranularityLabel,
  loadSavedPricing,
  savePricing,
  tokenUsageRangeFromMs,
  tokenUsageTotalsToSessionTotals,
} from "@ludensagent/web/pages/llm-cost";
import type { LiveModelCall } from "@ludensagent/web/stream/session-model";

afterEach(() => {
  clearSavedPricing();
});

describe("llm-cost helpers", () => {
  it("matches model pricing presets and persists/clears custom pricing safely", () => {
    expect(defaultPricingForModel("deepseek-flash").presetId).toBe("deepseek-flash-offpeak");
    expect(defaultPricingForModel("deepseek-v4-pro").presetId).toBe("deepseek-v4-pro-offpeak");
    expect(defaultPricingForModel("gpt-6.2-sol").currency).toBe("USD");
    expect(defaultPricingForModel("claude-sonnet-5.5").currency).toBe("USD");
    expect(defaultPricingForModel("gemini-4-neon").currency).toBe("USD");
    expect(defaultPricingForModel("qwen3.5:9b").cacheMissPerMillion).toBe(0);
    expect(defaultPricingForModel("unknown-custom-model").presetId).toBe(
      LLM_PRICING_PRESETS[0]!.presetId
    );

    // Falls back to default when nothing saved
    expect(loadSavedPricing("gpt-6.2-sol").presetId).toBe("gpt-6.2-sol");

    // Saves & reloads valid custom USD config
    savePricing({
      presetId: "custom",
      currency: "USD",
      cacheHitPerMillion: 0.1,
      cacheMissPerMillion: 1.2,
      outputPerMillion: 3.5,
    });
    const loaded = loadSavedPricing("deepseek-flash");
    expect(loaded).toEqual({
      presetId: "custom",
      currency: "USD",
      cacheHitPerMillion: 0.1,
      cacheMissPerMillion: 1.2,
      outputPerMillion: 3.5,
    });

    // Rejects corrupted JSON & negative numbers cleanly
    localStorage.setItem("ludens.console.llmPricing.v1", "{bad-json");
    expect(loadSavedPricing("deepseek-flash").presetId).toBe("deepseek-flash-offpeak");

    localStorage.setItem(
      "ludens.console.llmPricing.v1",
      JSON.stringify({ currency: "CNY", cacheHitPerMillion: -1, cacheMissPerMillion: 1, outputPerMillion: 4 })
    );
    expect(loadSavedPricing("deepseek-flash").presetId).toBe("deepseek-flash-offpeak");

    clearSavedPricing();
    expect(localStorage.getItem("ludens.console.llmPricing.v1")).toBeNull();
  });

  it("reconstructs cumulative tokens and cache savings from persisted steh windows and tail calls", () => {
    const pricing = defaultPricingForModel("deepseek-flash");
    const steh = {
      sealedWindows: [
        {
          endAt: 120_000,
          actionsPerHour: 300,
          callsPerHour: 300,
          eTokPerHour: 45_000,
          eTokPerCall: 1_500,
          breakdown: {
            hitBase: 80,
            hitGrowth: 20,
            missBreak: 200,
            missDelta: 300,
            missTail: 500,
            out: 400,
          },
        },
      ],
      tailCalls: [
        {
          at: 130_000,
          eTok: 1_500,
          operationId: "op-1",
          runId: "run-1",
          inputTokens: 6_000,
          cacheReadTokens: 5_000,
          cacheMissTokens: 1_000,
          outputTokens: 100,
        },
      ],
      tailActions: [],
      weights: { hit: 0.02, miss: 1, out: 4, model: "deepseek-flash" },
    };

    const liveCalls: LiveModelCall[] = [
      // Duplicate op-1 should be skipped
      {
        id: 1,
        at: 130_000,
        paired: true,
        operationId: "op-1",
        model: "deepseek-flash",
        inputTokens: 6_000,
        cacheReadTokens: 5_000,
        cacheMissTokens: 1_000,
        outputTokens: 100,
      },
      // Older than latestPersistedAt (130_000) should be skipped
      {
        id: 2,
        at: 125_000,
        paired: true,
        operationId: "op-old",
        inputTokens: 3_000,
        outputTokens: 50,
      },
      // Zero input should be skipped
      {
        id: 3,
        at: 140_000,
        paired: true,
        operationId: "op-zero",
        inputTokens: 0,
      },
      // Genuine newer call should merge
      {
        id: 4,
        at: 150_000,
        paired: true,
        operationId: "op-2",
        runId: "run-2",
        model: "deepseek-flash",
        inputTokens: 10_000,
        cacheReadTokens: 8_000,
        outputTokens: 200,
      },
    ];

    const totals = extractSessionTokenTotals(steh as never, liveCalls);
    expect(totals.source).toBe("persisted_exact");
    expect(totals.callCount).toBe(12);
    expect(totals.cacheHitTokens).toBe(63_000);
    expect(totals.cacheMissTokens).toBe(13_000);
    expect(totals.inputTokens).toBe(76_000);
    expect(totals.outputTokens).toBe(1_300);
    expect(totals.hitRate).toBeCloseTo(63_000 / 76_000, 6);
    expect(totals.recentCalls.map((c) => c.id)).toEqual(["op-2", "op-1"]);

    const cost = calculateLlmCost(totals, pricing, 2.5);
    expect(cost.hitCost).toBeCloseTo((63_000 / 1_000_000) * 0.02, 8);
    expect(cost.missCost).toBeCloseTo((13_000 / 1_000_000) * 1.0, 8);
    expect(cost.outputCost).toBeCloseTo((1_300 / 1_000_000) * 4.0, 8);
    expect(cost.totalCost).toBeCloseTo(cost.hitCost + cost.missCost + cost.outputCost, 8);
    expect(cost.savedByCache).toBeGreaterThan(0.05);
    expect(cost.hourlyCost).toBeCloseTo(2.5, 6);

    const single = calculateSingleCallCost(
      { cacheHitTokens: 50_000, cacheMissTokens: 5_000, outputTokens: 500 },
      pricing
    );
    expect(single).toBeCloseTo(0.001 + 0.005 + 0.002, 8);
  });

  it("handles live_only, etok_only, and empty telemetry sources cleanly", () => {
    const pricing = defaultPricingForModel("deepseek-flash");

    // Empty source
    const empty = extractSessionTokenTotals(null, []);
    expect(empty.source).toBe("empty");
    expect(empty.hitRate).toBeUndefined();
    expect(calculateLlmCost(empty, pricing).totalCost).toBe(0);

    // Live-only source (no persisted steh)
    const liveOnly = extractSessionTokenTotals(undefined, [
      {
        id: 1,
        at: 1000,
        paired: true,
        model: "gpt-6.2-sol",
        inputTokens: 20_000,
        cacheReadTokens: 15_000,
        outputTokens: 500,
      },
    ]);
    expect(liveOnly.source).toBe("live_only");
    expect(liveOnly.modelHint).toBe("gpt-6.2-sol");
    expect(liveOnly.inputTokens).toBe(20_000);
    expect(liveOnly.cacheHitTokens).toBe(15_000);
    expect(liveOnly.cacheMissTokens).toBe(5_000);
    expect(liveOnly.outputTokens).toBe(500);
    expect(liveOnly.hitRate).toBeCloseTo(0.75, 6);

    // ETok-only persisted windows without breakdown (legacy / 0.11.8 basic steh)
    const etokOnly = extractSessionTokenTotals(
      {
        sealedWindows: [
          { endAt: 120_000, actionsPerHour: 120, eTokPerHour: 300_000, eTokPerCall: 5_000 },
        ],
        tailCalls: [{ at: 130_000, eTok: 5_000, operationId: "op-t" }],
        tailActions: [],
      },
      []
    );
    expect(etokOnly.source).toBe("etok_only");
    expect(etokOnly.callCount).toBe(3); // 10,000 / 5,000 + 1 tail call
    expect(etokOnly.totalETok).toBe(15_000);
    const etokCost = calculateLlmCost(etokOnly, pricing);
    expect(etokCost.totalCost).toBeCloseTo((15_000 / 1_000_000) * pricing.cacheMissPerMillion, 8);
    expect(etokCost.savedByCache).toBe(0);
  });

  it("uses v2.1 paced windowMs, direct rawTokens (even when hitWeight=0), and folds subagent totals", () => {
    const steh = {
      windowMs: 300_000, // 5-minute windows => 12 windows/hour
      sealedWindows: [
        {
          endAt: 300_000,
          actionsPerHour: 48,
          callsPerHour: 24, // 2 calls in 5m window
          eTokPerHour: 120_000, // 10,000 ETok in 5m window
          eTokPerCall: 5_000,
          rawTokens: { cacheHit: 40_000, cacheMiss: 4_000, output: 1_500 },
        },
      ],
      tailCalls: [],
      tailActions: [],
      weights: { hit: 0, miss: 1, out: 4, model: "local-free-cache" },
      subagent: {
        calls: 1,
        totalETok: 3_000,
        eTokShare: 0.23,
        rawTokens: { cacheHit: 2_000, cacheMiss: 1_000, output: 500 },
        latestAt: 350_000,
      },
    };
    const liveCalls: LiveModelCall[] = [
      // Already folded into persisted steh.subagent (at <= subagent.latestAt): must NOT double-count!
      {
        id: 10,
        at: 350_000,
        paired: true,
        scope: "subagent",
        operationId: "sub-persisted",
        inputTokens: 3_000,
        cacheReadTokens: 2_000,
        cacheMissTokens: 1_000,
        outputTokens: 500,
      },
      // Newer live subagent call strictly after subagent.latestAt: must merge once.
      {
        id: 11,
        at: 360_000,
        paired: true,
        scope: "subagent",
        operationId: "sub-newer",
        inputTokens: 1_000,
        cacheReadTokens: 0,
        cacheMissTokens: 1_000,
        outputTokens: 100,
      },
    ];
    const totals = extractSessionTokenTotals(steh as never, liveCalls);
    expect(totals.source).toBe("persisted_exact");
    expect(totals.callCount).toBe(4); // 2 main + 1 persisted subagent + 1 newer live subagent
    expect(totals.cacheHitTokens).toBe(42_000);
    expect(totals.cacheMissTokens).toBe(6_000);
    expect(totals.outputTokens).toBe(2_100);
    expect(totals.totalETok).toBe(14_400); // 10,000 + 3,000 + (0*0 + 1*1000 + 4*100)
    expect(totals.hitRate).toBeCloseTo(42_000 / 48_000, 6);
  });

  it("formats currencies and compact token counts cleanly", () => {
    expect(formatCurrency(0, "CNY")).toBe("¥0.00");
    expect(formatCurrency(-5, "CNY")).toBe("¥0.00");
    expect(formatCurrency(0.0042, "CNY")).toBe("¥0.0042");
    expect(formatCurrency(34.99, "CNY")).toBe("¥34.99");
    expect(formatCurrency(1234.5, "CNY")).toBe("¥1,234.50");
    expect(formatCurrency(12.5, "USD")).toBe("$12.50");

    expect(formatCompactTokens(0)).toBe("0");
    expect(formatCompactTokens(850)).toBe("850");
    expect(formatCompactTokens(15_400)).toBe("15.4K");
    expect(formatCompactTokens(212_871_889)).toBe("212.87M");
    expect(formatCompactTokens(1_500_000_000)).toBe("1.50B");
  });

  it("builds bucketed token, cost, and cache hit-rate series and range/granularity helpers", () => {
    expect(TOKEN_USAGE_GRANULARITIES).toEqual([1, 5, 15, 30, 60]);
    expect(formatGranularityLabel(1)).toBe("1min");
    expect(formatGranularityLabel(15)).toBe("15min");
    expect(formatGranularityLabel(60)).toBe("1h");

    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    expect(tokenUsageRangeFromMs("1h", now)).toBe(now - 3_600_000);
    expect(tokenUsageRangeFromMs("24h", now)).toBe(now - 86_400_000);
    expect(tokenUsageRangeFromMs("7d", now)).toBe(now - 7 * 86_400_000);
    expect(tokenUsageRangeFromMs("30d", now)).toBe(now - 30 * 86_400_000);
    expect(tokenUsageRangeFromMs("all", now)).toBeUndefined();

    expect(formatBucketLabel(now, "1h")).toMatch(/^\d{2}:\d{2}$/);
    expect(formatBucketLabel(now, "7d")).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);

    const pricing = defaultPricingForModel("deepseek-flash");
    const totals = {
      callCount: 4,
      errorCount: 1,
      inputTokens: 100_000,
      cacheHitTokens: 80_000,
      cacheMissTokens: 20_000,
      outputTokens: 5_000,
      reasoningTokens: 1_000,
      totalDurationMs: 2_000,
    };
    const cost = calculateTokenTotalsCost(totals, pricing);
    expect(cost.hitCost).toBeCloseTo(0.0016, 8);
    expect(cost.missCost).toBeCloseTo(0.02, 8);
    expect(cost.outputCost).toBeCloseTo(0.02, 8);
    expect(cost.totalCost).toBeCloseTo(0.0416, 8);
    expect(cost.savedByCache).toBeCloseTo(0.0784, 8);

    const sessionTotals = tokenUsageTotalsToSessionTotals(totals, {
      modelHint: "deepseek-flash",
    });
    expect(sessionTotals.source).toBe("persisted_exact");
    expect(sessionTotals.hitRate).toBeCloseTo(0.8, 6);

    const emptyTotals = tokenUsageTotalsToSessionTotals({
      callCount: 0,
      errorCount: 0,
      inputTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalDurationMs: 0,
    });
    expect(emptyTotals.source).toBe("empty");
    expect(emptyTotals.hitRate).toBeUndefined();

    const series = buildTokenBucketChartSeries(
      [
        {
          bucketStartMs: now - 3_600_000,
          bucketMinutes: 60,
          ...totals,
        },
        {
          bucketStartMs: now,
          bucketMinutes: 60,
          callCount: 1,
          errorCount: 1,
          inputTokens: 0,
          cacheHitTokens: 0,
          cacheMissTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          totalDurationMs: 50,
        },
      ],
      pricing,
      "24h"
    );

    expect(series.tokenRows).toHaveLength(2);
    expect(series.tokenRows[0]?.value).toBe(105_000);
    expect(series.tokenRows[0]?.hit).toBe(80_000);
    expect(series.costRows[0]?.value).toBeCloseTo(0.0416, 4);
    expect(series.hitRateRows).toHaveLength(1);
    expect(series.hitRateRows[0]?.value).toBe(80);
  });
});
