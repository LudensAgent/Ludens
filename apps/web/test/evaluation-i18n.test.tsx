// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionEvaluationView } from "@ludensagent/control-plane/api-types";
import { createApiClient } from "@ludensagent/web/api/client";
import { createAuthStore } from "@ludensagent/web/auth/store";
import { ConsoleProvider } from "@ludensagent/web/console-context";
import { setLocale } from "@ludensagent/web/i18n";
import {
  EvaluationPage,
  SessionScoreCapsule,
  resolveReportLocaleOverlay,
} from "@ludensagent/web/pages/evaluation";
import { createStreamStore, type EventSourceLike } from "@ludensagent/web/stream/store";
import { sessionEvaluationSample, sessionStateSample } from "./api-samples";

const globalWithAct = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
globalWithAct.IS_REACT_ACT_ENVIRONMENT = true;

class NoopEventSource implements EventSourceLike {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  addEventListener(): void {}
  close(): void {}
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("zh-CN");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setLocale("zh-CN");
});

describe("resolveReportLocaleOverlay", () => {
  it("resolves exact tag, case-insensitive tag, primary subtag fallback, and missing locales", () => {
    const cases: readonly {
      readonly name: string;
      readonly locales:
        | Readonly<Record<string, { readonly overallLabel?: string }>>
        | undefined;
      readonly locale: "zh-CN" | "en";
      readonly expected: string | undefined;
    }[] = [
      { name: "omitted locales", locales: undefined, locale: "zh-CN", expected: undefined },
      {
        name: "exact zh-CN beats zh fallback",
        locales: {
          zh: { overallLabel: "通用中文" },
          "zh-CN": { overallLabel: "简体中文" },
        },
        locale: "zh-CN",
        expected: "简体中文",
      },
      {
        name: "case-insensitive exact match",
        locales: {
          zh: { overallLabel: "fallback" },
          "ZH-cn": { overallLabel: "大小写匹配" },
        },
        locale: "zh-CN",
        expected: "大小写匹配",
      },
      {
        name: "primary subtag fallback zh-CN -> zh",
        locales: { zh: { overallLabel: "中文兜底" } },
        locale: "zh-CN",
        expected: "中文兜底",
      },
      {
        name: "en returns undefined when only zh provided",
        locales: { zh: { overallLabel: "仅中文" } },
        locale: "en",
        expected: undefined,
      },
      {
        name: "en matches explicit en overlay",
        locales: { en: { overallLabel: "Custom EN" } },
        locale: "en",
        expected: "Custom EN",
      },
    ];

    for (const row of cases) {
      const overlay = resolveReportLocaleOverlay(
        row.locales === undefined ? {} : { locales: row.locales },
        row.locale
      );
      expect(overlay?.overallLabel, row.name).toBe(row.expected);
    }
  });
});

describe("Score Analyzer bilingual rendering", () => {
  it("renders adapter locales.zh in zh-CN and switches instantaneously to English on toggle", async () => {
    const multiLayoutSample: SessionEvaluationView = {
      ...sessionEvaluationSample,
      history: [
        ...sessionEvaluationSample.history,
        {
          ...sessionEvaluationSample.history[0]!,
          evaluatedAt: 1_700_000_000_100, gameTimeNumeric: 16, gameTimeLabel: "2216.01.01",
          sourceKind: "live_memory", sourceRef: "live", provenance: "viewer_scoped", score: 34.1,
        },
        {
          ...sessionEvaluationSample.history[0]!,
          evaluatedAt: 1_700_000_000_200, gameTimeNumeric: 17, gameTimeLabel: "2217.01.01",
          sourceKind: "live_memory", sourceRef: "live", provenance: "viewer_scoped", score: 35.2,
        },
      ],
      latest: {
        ...sessionEvaluationSample.latest!,
        dimensions: [
          ...sessionEvaluationSample.latest!.dimensions,
          {
            id: "milestones",
            label: "Era Milestones",
            score: 72,
            maxScore: 100,
            tier: "custom_tier",
            status: "ok",
            note: "All targets on track",
            metrics: [
              { id: "m1", label: "Metric One", value: 10, formattedValue: "10", targetLabel: "target 10", status: "ok" },
              { id: "m2", label: "Metric Two", value: 20, formattedValue: "20", targetLabel: "target 20", status: "ok" },
              { id: "m3", label: "Metric Three", value: 30, formattedValue: "30", percentile: 65, targetLabel: "med 25", status: "ok" },
              { id: "m4", label: "Metric Four", value: 40, formattedValue: "40", targetLabel: "target 40", status: "ok" },
              { id: "m5", label: "Metric Five", value: 50, formattedValue: "+50/mo", status: "ok" },
            ],
          },
        ],
        locales: {
          zh: {
            ...sessionEvaluationSample.latest!.locales!["zh"],
            gameTimeLabel: "2215 年 1 月",
            dimensions: {
              ...sessionEvaluationSample.latest!.locales!["zh"]!.dimensions,
              milestones: { label: "年代标杆", note: "全部达标" },
            },
            metrics: {
              ...sessionEvaluationSample.latest!.locales!["zh"]!.metrics,
              m1: { label: "指标一", formattedValue: "10 个", targetLabel: "目标 10" },
              m5: { label: "月净产出", formattedValue: "+50/月" },
            },
            tierLabels: {
              competent: "合格",
              custom_tier: "自定义段位",
            },
          },
        },
      },
    };

    let evalFetches = 0;
    const auth = createAuthStore();
    const api = createApiClient({
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/stream-ticket")) {
          return json({ ticket: "t1", expiresAt: 1, sessions: [] });
        }
        if (url.includes("/evaluation")) {
          evalFetches += 1;
          return json(multiLayoutSample);
        }
        if (url.includes("/sessions")) {
          return json({
            items: [{ ...sessionStateSample, sessionKey: "alpha", supportsEvaluation: true }],
          });
        }
        return json({}, 404);
      }) as typeof fetch,
      onUnauthorized: () => auth.signOut(),
    });
    const stream = createStreamStore({
      issueTicket: (sessions) => api.issueStreamTicket(sessions),
      createEventSource: () => new NoopEventSource(),
      baseRetryMs: 1,
      maxRetryMs: 1,
    });

    await act(async () => {
      root.render(
        <ConsoleProvider
          services={{
            api,
            auth,
            stream,
            setStreamSession: () => {},
          }}
        >
          <SessionScoreCapsule sessionKey="alpha" supportsEvaluation />
          <EvaluationPage sessionKey="alpha" />
        </ConsoleProvider>
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const zhText = container.textContent ?? "";
    expect(zhText).toContain("实时得分分析台");
    expect(zhText).toContain("综合分");
    const trend = container.querySelector('[aria-label="得分演进与维度总览"]');
    expect(trend?.textContent).toContain("来源或可见范围变化时断开曲线");
    expect(trend?.querySelector('path[fill="url(#ludensEvalArea)"]')).toBeNull();
    expect(trend?.querySelector("path[stroke-width='2.4']")?.getAttribute("d"))
      .toMatch(/^M[^ML]+ M[^ML]+ L[^ML]+$/);
    expect(zhText).toContain("示例综合评分器");
    expect(zhText).toContain("扩张稳健，科研略有滞后");
    expect(zhText).toContain("执行健康度");
    expect(zhText).toContain("同图对比分位");
    expect(zhText).toContain("实时模式暂不可用");
    expect(zhText).toContain("操作成功率");
    expect(zhText).toContain("年代标杆");
    expect(zhText).toContain("自定义段位");
    expect(zhText).toContain("指标一");
    expect(zhText).toContain("月净产出");
    expect(zhText).toContain("+50/月");
    expect(zhText).toContain("科研落后于基准");
    expect(zhText).toContain("游戏难度");
    expect(zhText).toContain("少尉");
    expect(zhText).toContain("2215 年 1 月");

    const fetchesBeforeToggle = evalFetches;

    await act(async () => {
      setLocale("en");
    });

    const enText = container.textContent ?? "";
    expect(enText).toContain("Live Score Analyzer");
    expect(enText).toContain("Stellaris SPI");
    expect(enText).toContain("Solid expansion with slight science deficit");
    expect(enText).toContain("Execution Health");
    expect(enText).toContain("Galaxy AI Standing");
    expect(enText).toContain("Unavailable in live mode");
    expect(enText).toContain("Success Rate");
    expect(enText).toContain("Era Milestones");
    expect(enText).toContain("Metric One");
    expect(enText).toContain("+50/mo");
    expect(enText).toContain("Research behind era benchmark");
    expect(enText).toContain("Difficulty");
    expect(enText).toContain("ensign");
    expect(enText).not.toContain("示例综合评分器");
    expect(enText).not.toContain("游戏难度");
    expect(evalFetches).toBe(fetchesBeforeToggle);
  });
});
