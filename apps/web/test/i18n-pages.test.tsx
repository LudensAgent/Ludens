// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "@ludensagent/web/api/client";
import { createAuthStore } from "@ludensagent/web/auth/store";
import { ConsoleProvider } from "@ludensagent/web/console-context";
import { setLocale } from "@ludensagent/web/i18n";
import { LoginPage } from "@ludensagent/web/pages/login";
import { AdaptersPage, AuditPage, ModelsPage, ProfilesPage } from "@ludensagent/web/pages/management";
import { OverviewPage } from "@ludensagent/web/pages/overview";
import { SessionMindPanel } from "@ludensagent/web/pages/session-mind-panel";
import { SessionUsagePanel } from "@ludensagent/web/pages/session-usage-panel";
import { SettingsPage } from "@ludensagent/web/pages/settings";
import { SetupPage } from "@ludensagent/web/pages/setup";
import { reduceSessionEvents } from "@ludensagent/web/stream/session-model";
import { createStreamStore } from "@ludensagent/web/stream/store";
import { ToastProvider } from "@ludensagent/web/toast";
import {
  affectStatusSample,
  agendaListSample,
  sampleBodyFor,
  sessionDetailSample,
  sessionStateSample,
} from "./api-samples";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  setLocale("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setLocale("zh-CN");
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function renderInEnglish(node: ReactElement) {
  const fakeFetch: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, "http://127.0.0.1:7777");
    const method = (init?.method ?? "GET").toUpperCase();
    let payload: unknown;
    if (url.pathname.endsWith("/sessions") && method === "GET") {
      payload = { items: [sessionStateSample] };
    } else if (url.pathname.endsWith("/sessions/alpha") && method === "GET") {
      payload = sessionDetailSample;
    } else {
      payload = sampleBodyFor(url.pathname, method);
    }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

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
}

function assertNoLeakedChinese(text: string, label: string, allowedNative: readonly string[] = []) {
  let cleaned = text;
  for (const token of allowedNative) {
    cleaned = cleaned.replaceAll(token, "");
  }
  const match = cleaned.match(/[\u4e00-\u9fff]{1,20}/);
  expect(match, `${label} leaked Chinese text in EN mode: ${match?.[0]}`).toBeNull();
}

describe("English locale rendering coverage", () => {
  it("renders Settings, Overview, Login, Management, and Session panels in English without leaked Chinese", async () => {
    await renderInEnglish(
      <SettingsPage
        developerMode
        onSetDeveloperMode={() => undefined}
        theme="system"
        onSetTheme={() => undefined}
      />
    );
    expect(container.textContent).toContain("Token Bucket Statistics");
    expect(container.textContent).toContain("Voxel Atlas");
    assertNoLeakedChinese(container.textContent ?? "", "SettingsPage", ["简体中文"]);

    await renderInEnglish(<OverviewPage />);
    expect(container.textContent).toContain("Overview");
    expect(container.textContent).toContain("LLM Cost & Tokens");
    assertNoLeakedChinese(container.textContent ?? "", "OverviewPage");

    await renderInEnglish(<LoginPage />);
    expect(container.textContent).toContain("Sign in with access token");
    assertNoLeakedChinese(container.textContent ?? "", "LoginPage");

    await renderInEnglish(<AdaptersPage />);
    expect(container.textContent).toContain("Adapters");
    assertNoLeakedChinese(container.textContent ?? "", "AdaptersPage");

    await renderInEnglish(<ModelsPage />);
    assertNoLeakedChinese(container.textContent ?? "", "ModelsPage");

    await renderInEnglish(<ProfilesPage />);
    assertNoLeakedChinese(container.textContent ?? "", "ProfilesPage");

    await renderInEnglish(<AuditPage />);
    assertNoLeakedChinese(container.textContent ?? "", "AuditPage");

    await renderInEnglish(
      <SessionUsagePanel sessionKey="alpha" live={reduceSessionEvents([])} />
    );
    expect(container.textContent).toContain("Estimated Total Cost");
    assertNoLeakedChinese(container.textContent ?? "", "SessionUsagePanel");

    await renderInEnglish(
      <SessionMindPanel
        sessionKey="alpha"
        affectEnabled
        affect={affectStatusSample}
        affectLoading={false}
        affectError={undefined}
        agenda={agendaListSample.items}
        agendaLoading={false}
        agendaError={undefined}
        workspaces={[]}
        workspaceLoading={false}
        workspaceError={undefined}
        onRefresh={() => undefined}
        onAffectUpdated={() => undefined}
      />
    );
    expect(container.textContent).toContain("Affect");
    expect(container.textContent).toContain("Agenda");
    assertNoLeakedChinese(container.textContent ?? "", "SessionMindPanel");

    // Verify reactive live switching from EN -> zh-CN -> EN on a mounted component
    act(() => {
      setLocale("zh-CN");
    });
    expect(container.textContent).toContain("情绪状态");
    act(() => {
      setLocale("en");
    });
    assertNoLeakedChinese(container.textContent ?? "", "SessionMindPanel after toggle");
  });

  it("renders the deployment security warning in SetupPage in both English and Simplified Chinese", async () => {
    const setupFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          available: true,
          environment: {
            nodeVersion: "v24.0.0",
            platform: "win32",
            dataDir: "~/.ludens",
            pluginsDir: "~/.ludens/plugins",
            listenUrl: "http://127.0.0.1:7777",
          },
          plugins: [],
          memory: { backend: "sqlite", sqliteNote: "Local SQLite" },
          summary: {
            enabledAdapterCount: 0,
            providerCount: 0,
            profileCount: 0,
            sessionCount: 0,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    vi.stubGlobal("fetch", setupFetch);

    await renderInEnglish(<SetupPage />);
    const enBanner = container.querySelector('[aria-label="Deployment security warning"]');
    expect(enBanner).not.toBeNull();
    expect(enBanner?.textContent).toContain("Security Warning: Local Use Only");
    expect(enBanner?.textContent).toContain("built-in authentication component");
    expect(enBanner?.textContent).toContain("public internet");
    assertNoLeakedChinese(container.textContent ?? "", "SetupPage");

    act(() => {
      setLocale("zh-CN");
    });
    const zhBanner = container.querySelector('[aria-label="部署安全警告"]');
    expect(zhBanner).not.toBeNull();
    expect(zhBanner?.textContent).toContain("安全警告：仅限本机使用，严禁公网部署");
    expect(zhBanner?.textContent).toContain("未内置身份鉴权组件");
    expect(zhBanner?.textContent).toContain("公网");
  });
});
