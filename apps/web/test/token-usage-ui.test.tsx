// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "@ludensagent/web/api/client";
import {
  parseTokenUsageClear,
  parseTokenUsageQuery,
  parseTokenUsageSettings,
} from "@ludensagent/web/api/validate";
import { createAuthStore } from "@ludensagent/web/auth/store";
import { ConsoleProvider } from "@ludensagent/web/console-context";
import { OverviewPage } from "@ludensagent/web/pages/overview";
import { SessionUsagePanel } from "@ludensagent/web/pages/session-usage-panel";
import { SettingsPage } from "@ludensagent/web/pages/settings";
import { reduceSessionEvents } from "@ludensagent/web/stream/session-model";
import { createStreamStore } from "@ludensagent/web/stream/store";
import { ToastProvider } from "@ludensagent/web/toast";
import {
  sampleBodyFor,
  sessionDetailSample,
  sessionStateSample,
} from "./api-samples";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeFakeFetch(
  overrides?: (
    method: string,
    url: URL,
    body?: unknown
  ) => unknown | undefined
) {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, "http://127.0.0.1:7777");
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? JSON.parse(init.body)
        : undefined;
    calls.push({ method, url: `${url.pathname}${url.search}`, body });

    const custom = overrides?.(method, url, body);
    const payload =
      custom !== undefined ? custom : sampleBodyFor(url.pathname, method);
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fakeFetch, calls };
}

async function renderWithConsole(
  node: ReactElement,
  fakeFetch: typeof fetch
) {
  const api = createApiClient({ fetch: fakeFetch });
  const services = {
    api,
    auth: createAuthStore(),
    stream: createStreamStore({ issueTicket: api.issueStreamTicket }),
    setStreamSession: () => undefined,
  };
  act(() => {
    root.render(
      <ConsoleProvider services={services}>
        <ToastProvider>{node}</ToastProvider>
      </ConsoleProvider>
    );
  });
  await flush();
  return services;
}

describe("token usage API boundary validation", () => {
  it("parses valid settings, query, and clear responses and rejects invalid fields", () => {
    expect(parseTokenUsageSettings({ enabled: true, bucketMinutes: 15 })).toEqual({
      enabled: true,
      bucketMinutes: 15,
    });
    expect(() =>
      parseTokenUsageSettings({ enabled: true, bucketMinutes: 7 })
    ).toThrow(/bucketMinutes/);

    const query = parseTokenUsageQuery({
      enabled: true,
      bucketMinutes: 60,
      granularityMinutes: 5,
      scope: "session",
      sessionKey: "alpha",
      fromMs: 1_000,
      toMs: 2_000,
      totals: {
        callCount: 2,
        errorCount: 0,
        inputTokens: 1000,
        cacheHitTokens: 600,
        cacheMissTokens: 400,
        outputTokens: 200,
        reasoningTokens: 50,
        totalDurationMs: 500,
      },
      buckets: [
        {
          bucketStartMs: 1_000,
          bucketMinutes: 5,
          callCount: 2,
          errorCount: 0,
          inputTokens: 1000,
          cacheHitTokens: 600,
          cacheMissTokens: 400,
          outputTokens: 200,
          reasoningTokens: 50,
          totalDurationMs: 500,
        },
      ],
      bySession: [
        {
          sessionKey: "alpha",
          lastActiveAt: 1_000,
          callCount: 2,
          errorCount: 0,
          inputTokens: 1000,
          cacheHitTokens: 600,
          cacheMissTokens: 400,
          outputTokens: 200,
          reasoningTokens: 50,
          totalDurationMs: 500,
        },
      ],
      byModel: [
        {
          providerId: "deepseek",
          model: "deepseek-flash",
          callCount: 2,
          errorCount: 0,
          inputTokens: 1000,
          cacheHitTokens: 600,
          cacheMissTokens: 400,
          outputTokens: 200,
          reasoningTokens: 50,
          totalDurationMs: 500,
        },
      ],
    });
    expect(query.granularityMinutes).toBe(5);
    expect(query.buckets).toHaveLength(1);

    expect(parseTokenUsageClear({ cleared: true, deleted: 3 })).toEqual({
      cleared: true,
      deleted: 3,
    });
    expect(() =>
      parseTokenUsageClear({ cleared: false, deleted: 0 })
    ).toThrow(/cleared/);
  });

  it("encodes from, to, and granularity query params in ApiClient", async () => {
    const { fakeFetch, calls } = makeFakeFetch();
    const api = createApiClient({ fetch: fakeFetch });

    await api.getTokenUsage({
      scope: "session",
      sessionKey: "alpha",
      fromMs: 1_000,
      toMs: 5_000,
      granularityMinutes: 15,
    });
    await api.clearTokenUsage("alpha");

    expect(calls[0]?.url).toContain("scope=session");
    expect(calls[0]?.url).toContain("sessionKey=alpha");
    expect(calls[0]?.url).toContain("from=1000");
    expect(calls[0]?.url).toContain("to=5000");
    expect(calls[0]?.url).toContain("granularity=15");
    expect(calls[1]?.method).toBe("DELETE");
    expect(calls[1]?.url).toContain("sessionKey=alpha");
  });
});

describe("SettingsPage token usage controls", () => {
  it("loads settings, updates granularity, toggles enabled, and clears history", async () => {
    let settings = { enabled: true, bucketMinutes: 60 as 1 | 5 | 15 | 30 | 60 };
    const { fakeFetch, calls } = makeFakeFetch((method, url, body) => {
      if (url.pathname.endsWith("/settings/token-usage")) {
        if (method === "PUT") {
          const patch = body as Partial<typeof settings>;
          settings = {
            enabled: patch.enabled ?? settings.enabled,
            bucketMinutes: patch.bucketMinutes ?? settings.bucketMinutes,
          };
        }
        return settings;
      }
      if (url.pathname.endsWith("/token-usage") && method === "DELETE") {
        return { cleared: true, deleted: 12 };
      }
      return undefined;
    });

    await renderWithConsole(
      <SettingsPage
        developerMode={false}
        onSetDeveloperMode={() => undefined}
        theme="system"
        onSetTheme={() => undefined}
      />,
      fakeFetch
    );

    const bucketGroup = container.querySelector('[aria-label="Token 统计分桶粒度"]');
    expect(bucketGroup).not.toBeNull();
    const btn5m = Array.from(bucketGroup!.querySelectorAll("button")).find(
      (b) => b.textContent === "5min"
    );
    expect(btn5m).toBeDefined();

    await act(async () => {
      btn5m!.click();
    });
    await flush();

    const putGranularity = calls.find(
      (c) => c.method === "PUT" && c.url.includes("/settings/token-usage")
    );
    expect(putGranularity?.body).toEqual({ bucketMinutes: 5 });

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="启用 Token 分桶统计"]'
    );
    expect(toggle?.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      toggle!.click();
    });
    await flush();

    expect(settings.enabled).toBe(false);

    const clearBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "清空历史统计"
    );
    expect(clearBtn).toBeDefined();
    await act(async () => {
      clearBtn!.click();
    });
    const confirmBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "确认清空全部"
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
    });
    await flush();

    expect(calls.some((c) => c.method === "DELETE" && c.url.includes("/token-usage"))).toBe(true);
  });

  it("requires explicit confirmation before resetting demo setup to replay installation", async () => {
    const { fakeFetch } = makeFakeFetch();
    const onReset = vi.fn(async () => undefined);

    await renderWithConsole(
      <SettingsPage
        developerMode={false}
        onSetDeveloperMode={() => undefined}
        theme="system"
        onSetTheme={() => undefined}
        setupConfigured
        setupMockMode
        onResetMockSetup={onReset}
      />,
      fakeFetch
    );

    const resetBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("重置演示并重走安装")
    );
    expect(resetBtn).toBeDefined();

    await act(async () => {
      resetBtn!.click();
    });
    expect(onReset).not.toHaveBeenCalled();

    // Canceling closes confirmation without resetting
    const cancelBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "取消"
    );
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.click();
    });
    expect(onReset).not.toHaveBeenCalled();

    // Clicking again and confirming triggers reset once
    const resetBtnAgain = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("重置演示并重走安装")
    );
    await act(async () => {
      resetBtnAgain!.click();
    });
    const confirmBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("确认重置并重走安装")
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
    });
    await flush();

    expect(onReset).toHaveBeenCalledTimes(1);
  });
});

describe("OverviewPage and SessionUsagePanel token bucket integration", () => {
  const sampleUsage = {
    enabled: false,
    bucketMinutes: 60,
    granularityMinutes: 60,
    scope: "all",
    totals: {
      callCount: 10,
      errorCount: 0,
      inputTokens: 200_000,
      cacheHitTokens: 160_000,
      cacheMissTokens: 40_000,
      outputTokens: 10_000,
      reasoningTokens: 0,
      totalDurationMs: 4_000,
    },
    buckets: [
      {
        bucketStartMs: Date.UTC(2026, 11, 10, 10, 0, 0),
        bucketMinutes: 60,
        callCount: 6,
        errorCount: 0,
        inputTokens: 120_000,
        cacheHitTokens: 96_000,
        cacheMissTokens: 24_000,
        outputTokens: 6_000,
        reasoningTokens: 0,
        totalDurationMs: 2_400,
      },
      {
        bucketStartMs: Date.UTC(2026, 11, 10, 11, 0, 0),
        bucketMinutes: 60,
        callCount: 4,
        errorCount: 0,
        inputTokens: 80_000,
        cacheHitTokens: 64_000,
        cacheMissTokens: 16_000,
        outputTokens: 4_000,
        reasoningTokens: 0,
        totalDurationMs: 1_600,
      },
    ],
    bySession: [
      {
        sessionKey: "alpha",
        lastActiveAt: Date.UTC(2026, 11, 10, 11, 0, 0),
        callCount: 6,
        errorCount: 0,
        inputTokens: 120_000,
        cacheHitTokens: 96_000,
        cacheMissTokens: 24_000,
        outputTokens: 6_000,
        reasoningTokens: 0,
        totalDurationMs: 2_400,
      },
      {
        sessionKey: "retired-session",
        lastActiveAt: Date.UTC(2026, 11, 10, 10, 0, 0),
        callCount: 4,
        errorCount: 0,
        inputTokens: 80_000,
        cacheHitTokens: 64_000,
        cacheMissTokens: 16_000,
        outputTokens: 4_000,
        reasoningTokens: 0,
        totalDurationMs: 1_600,
      },
    ],
    byModel: [
      {
        providerId: "deepseek",
        model: "deepseek-flash",
        callCount: 10,
        errorCount: 0,
        inputTokens: 200_000,
        cacheHitTokens: 160_000,
        cacheMissTokens: 40_000,
        outputTokens: 10_000,
        reasoningTokens: 0,
        totalDurationMs: 4_000,
      },
    ],
  };

  it("renders cross-session totals, archived session breakdown, and disabled banner in OverviewPage", async () => {
    const { fakeFetch, calls } = makeFakeFetch((method, url) => {
      if (url.pathname.endsWith("/sessions") && method === "GET") {
        return { items: [sessionStateSample] };
      }
      if (url.pathname.endsWith("/sessions/alpha") && method === "GET") {
        return sessionDetailSample;
      }
      if (url.pathname.endsWith("/token-usage") && method === "GET") {
        return sampleUsage;
      }
      return undefined;
    });

    await renderWithConsole(<OverviewPage />, fakeFetch);

    expect(container.textContent).toContain("Token 分桶统计当前已在设置中关闭");
    expect(container.textContent).toContain("全部 2 个 Session 累计开销");
    expect(container.textContent).toContain("200.0K");

    const bySessionBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "各 Session"
    );
    expect(bySessionBtn).toBeDefined();
    await act(async () => {
      bySessionBtn!.click();
    });
    expect(container.textContent).toContain("retired-session");
    expect(container.textContent).toContain("已删除");

    const currentScopeBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "当前 Session"
    );
    expect(currentScopeBtn).toBeDefined();
    await act(async () => {
      currentScopeBtn!.click();
    });
    await flush();

    expect(
      calls.some((c) => c.url.includes("/token-usage") && c.url.includes("scope=session"))
    ).toBe(true);
  });

  it("renders per-session bucketed charts and granularity switching in SessionUsagePanel", async () => {
    const { fakeFetch, calls } = makeFakeFetch((method, url) => {
      if (url.pathname.endsWith("/token-usage") && method === "GET") {
        return { ...sampleUsage, scope: "session", sessionKey: "alpha" };
      }
      return undefined;
    });

    await renderWithConsole(
      <SessionUsagePanel
        sessionKey="alpha"
        live={reduceSessionEvents([])}
      />,
      fakeFetch
    );

    expect(container.textContent).toContain("2 个时间桶");
    expect(container.textContent).toContain("Token 分桶统计当前已在设置中关闭");

    const granGroup = container.querySelector('[aria-label="图表展示粒度"]');
    expect(granGroup).not.toBeNull();
    const btn15m = Array.from(granGroup!.querySelectorAll("button")).find(
      (b) => b.textContent === "15min"
    );
    expect(btn15m).toBeDefined();
    await act(async () => {
      btn15m!.click();
    });
    await flush();

    expect(
      calls.some((c) => c.url.includes("/token-usage") && c.url.includes("granularity=15"))
    ).toBe(true);
  });
});
