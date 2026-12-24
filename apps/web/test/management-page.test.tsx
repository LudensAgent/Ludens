// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiClient } from "@ludensagent/web/api/client";
import { createAuthStore } from "@ludensagent/web/auth/store";
import {
  ConsoleProvider,
  type ConsoleServices,
} from "@ludensagent/web/console-context";
import {
  AdaptersPage,
  AuditPage,
  DEFAULT_DELIBERATE_THINKING_GUIDANCE,
  DEFAULT_FAST_THINKING_GUIDANCE,
  ModelsPage,
  ProfilesPage,
} from "@ludensagent/web/pages/management";
import {
  createStreamStore,
  type EventSourceLike,
} from "@ludensagent/web/stream/store";
import { healthSample, profileSample, providerSample } from "./api-samples";

const globalWithAct = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
globalWithAct.IS_REACT_ACT_ENVIRONMENT = true;

class FakeSource implements EventSourceLike {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  addEventListener(): void {
    // No events are needed for this page test.
  }
  close(): void {
    // Nothing to release.
  }
}

const catalogEntry = {
  packageId: "ludens.gridworld",
  packageVersion: "1.0.0",
  adapterId: "gridworld",
  gameId: "gridworld",
  moduleId: "@ludensagent/gridworld-adapter",
  runtimeVersion: "1.0.0",
  moduleDigest: "module-digest",
  manifestDigest: "manifest-digest",
  state: "installed",
  allowlist: null,
  upgradeAvailable: false,
};

const detail = {
  packageId: "ludens.gridworld",
  record: {
    ...catalogEntry,
    allowlist: undefined,
    steps: [{ step: "precheck", status: "done", at: "t" }],
    knowledgeDomains: ["gridworld"],
    contractRefs: [],
    baseRegistrations: [],
    history: [],
  },
  catalog: catalogEntry,
  plan: {
    ok: false,
    code: "manifest_invalid",
    step: "precheck",
    reason: "sample",
  },
  registrations: [],
  affectedDerivedSkills: 2,
};

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

type Responder = (path: string, url: string, init: RequestInit) => Response;

function renderWith(element: ReactNode, respond: Responder): void {
  const api = createApiClient({
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const path = url.split("?", 2)[0] ?? "";
      return respond(path, url, init ?? {});
    }) as typeof fetch,
  });
  const stream = createStreamStore({
    issueTicket: (sessions) => api.issueStreamTicket(sessions),
    createEventSource: () => new FakeSource(),
  });
  const services: ConsoleServices = {
    api,
    auth: createAuthStore(),
    stream,
    setStreamSession: () => undefined,
  };
  act(() => {
    root.render(<ConsoleProvider services={services}>{element}</ConsoleProvider>);
  });
}

function setValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = input instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function submitForm(form: HTMLFormElement): Promise<void> {
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("adapter management page", () => {
  it("shows the persisted state and the enable confirmation identity", async () => {
    renderWith(<AdaptersPage />, (path) => {
      if (path.endsWith("/health")) return json(healthSample);
      if (path.endsWith("/stream-ticket")) {
        return json({ ticket: "t", expiresAt: 1, sessions: [] });
      }
      if (path.endsWith("/adapters")) return json({ items: [catalogEntry] });
      if (path.includes("/adapters/ludens.gridworld")) return json(detail);
      return json({ items: [] });
    });
    await flush();
    await flush();

    expect(container.textContent).toContain("已安装");
    const enable = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("启用")
    );
    expect(enable).toBeDefined();

    act(() => {
      enable!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(container.textContent).toContain("确认启用");
    expect(container.textContent).toContain("module-digest");
    expect(container.textContent).toContain("manifest-digest");

    const close = [...container.querySelectorAll("button")].find((button) =>
      button.textContent === "关闭"
    );
    act(() => close!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flush();

    const uninstall = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("卸载")
    );
    expect(uninstall).toBeDefined();
    act(() => uninstall!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flush();

    expect(container.textContent).toContain("数据保留，不物理删除");
    expect(container.textContent).toContain("退出新 Session 的可见集合");
    expect(container.textContent).toContain("受影响的派生 skill：2 个");
  });

  it("offers in-place upgrade for an installed package when catalog digests changed", async () => {
    const upgradeEntry = {
      ...catalogEntry,
      state: "installed",
      upgradeAvailable: true,
    };
    const upgradeDetail = {
      ...detail,
      catalog: upgradeEntry,
    };
    const posted: string[] = [];
    renderWith(<AdaptersPage />, (path, _url, init) => {
      if (path.endsWith("/health")) return json(healthSample);
      if (path.endsWith("/stream-ticket")) {
        return json({ ticket: "t", expiresAt: 1, sessions: [] });
      }
      if (path.endsWith("/adapters")) return json({ items: [upgradeEntry] });
      if (path.endsWith("/adapters/ludens.gridworld/upgrade") && init.method === "POST") {
        posted.push(path);
        return new Response(
          JSON.stringify({ operationId: "op-upgrade-1", status: "running" }),
          { status: 202, headers: { "content-type": "application/json" } }
        );
      }
      if (path.includes("/adapters/ludens.gridworld")) return json(upgradeDetail);
      return json({ items: [] });
    });
    await flush();
    await flush();

    expect(container.textContent).toContain("有更新（可升级）");
    const buttons = [...container.querySelectorAll("button")];
    const upgrade = buttons.find((button) => button.textContent?.includes("升级…"));
    const enable = buttons.find((button) => button.textContent?.includes("启用…"));
    expect(upgrade).toBeDefined();
    expect(enable?.disabled).toBe(true);

    act(() => upgrade!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flush();

    expect(container.textContent).toContain("确认升级");
    const confirm = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "确认升级"
    );
    expect(confirm).toBeDefined();
    act(() => confirm!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flush();

    expect(posted).toEqual(["/api/v1/adapters/ludens.gridworld/upgrade"]);
  });

  it("prompts to disable before upgrading an enabled package with catalog changes", async () => {
    const enabledUpgradeEntry = {
      ...catalogEntry,
      state: "enabled",
      upgradeAvailable: true,
    };
    const enabledUpgradeDetail = {
      ...detail,
      record: { ...detail.record, state: "enabled" },
      catalog: enabledUpgradeEntry,
    };
    renderWith(<AdaptersPage />, (path) => {
      if (path.endsWith("/health")) return json(healthSample);
      if (path.endsWith("/stream-ticket")) {
        return json({ ticket: "t", expiresAt: 1, sessions: [] });
      }
      if (path.endsWith("/adapters")) return json({ items: [enabledUpgradeEntry] });
      if (path.includes("/adapters/ludens.gridworld")) return json(enabledUpgradeDetail);
      return json({ items: [] });
    });
    await flush();
    await flush();

    expect(container.textContent).toContain("有更新（请先停用再升级）");
    expect(container.textContent).toContain("请先停用该包");
  });
});

describe("model management page", () => {
  it("creates a provider and sends the secret once", async () => {
    let created = false;
    const posts: unknown[] = [];
    renderWith(<ModelsPage />, (path, _url, init) => {
      if (path.endsWith("/stream-ticket")) {
        return json({ ticket: "t", expiresAt: 1, sessions: [] });
      }
      if (path.endsWith("/providers") && init.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        created = true;
        return new Response(JSON.stringify(providerSample), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (path.endsWith("/providers")) {
        return json({ items: created ? [providerSample] : [] });
      }
      return json({ items: [] });
    });
    await flush();
    expect(container.textContent).toContain("尚未配置 Provider");

    const add = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("添加 Provider")
    );
    act(() => add!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flush();

    const form = container.querySelector("form")!;
    setValue(form.querySelector('input[name="providerId"]')! as HTMLInputElement, "local");
    setValue(form.querySelector('input[name="baseUrl"]')! as HTMLInputElement, "https://example.test/v1");
    setValue(form.querySelector('input[name="apiKey"]')! as HTMLInputElement, "sk-test");
    await submitForm(form);
    await flush();

    expect(posts).toEqual([
      {
        provider: {
          providerId: "local",
          kind: "openai-compatible",
          baseUrl: "https://example.test/v1",
        },
        secret: { apiKey: "sk-test" },
      },
    ]);
    expect(container.textContent).toContain("local");
  });
});

describe("profile management page", () => {
  it("creates a profile with both minds from the form", async () => {
    let created = false;
    const posts: unknown[] = [];
    renderWith(<ProfilesPage profileId="new" />, (path, _url, init) => {
      if (path.endsWith("/stream-ticket")) {
        return json({ ticket: "t", expiresAt: 1, sessions: [] });
      }
      if (path.endsWith("/providers")) return json({ items: [providerSample] });
      if (path.endsWith("/profiles") && init.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        created = true;
        return new Response(JSON.stringify(profileSample), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (path.endsWith("/profiles")) {
        return json({ items: created ? [profileSample] : [] });
      }
      return json({ items: [] });
    });
    await flush();
    await flush();

    const form = container.querySelector("form")!;
    expect(
      (form.querySelector('textarea[name="fast-thinkingGuidance"]') as HTMLTextAreaElement).value
    ).toBe(DEFAULT_FAST_THINKING_GUIDANCE);
    expect(
      (form.querySelector('textarea[name="deliberate-thinkingGuidance"]') as HTMLTextAreaElement).value
    ).toBe(DEFAULT_DELIBERATE_THINKING_GUIDANCE);
    setValue(form.querySelector('input[name="profileId"]')! as HTMLInputElement, "alpha");
    setValue(form.querySelector('input[name="displayName"]')! as HTMLInputElement, "Alpha");
    setValue(form.querySelector('textarea[name="persona"]')! as HTMLTextAreaElement, "Calm.");
    setValue(form.querySelector('input[name="model-fast"]')! as HTMLInputElement, "fast-model");
    setValue(form.querySelector('input[name="model-deliberate"]')! as HTMLInputElement, "deep-model");
    await submitForm(form);
    await flush();

    expect(posts).toHaveLength(1);
    const body = posts[0] as {
      profile: {
        profileId: string;
        displayName: string;
        persona: string;
        memoryScope: string;
        models: {
          provider: { providerId: string };
          fast: string;
          deliberate: string;
          fastTemplate: {
            thinkingGuidance?: string;
            maxModelCalls: number;
            maxToolCalls: number;
            maxDurationMs: number;
          };
          deliberateTemplate: {
            thinkingGuidance?: string;
            maxModelCalls: number;
            maxDurationMs: number;
          };
        };
      };
    };
    expect(body.profile).toMatchObject({
      profileId: "alpha",
      displayName: "Alpha",
      persona: "Calm.",
      memoryScope: "per_session",
      models: {
        provider: { providerId: "local" },
        fast: "fast-model",
        deliberate: "deep-model",
        fastTemplate: {
          thinkingGuidance: DEFAULT_FAST_THINKING_GUIDANCE,
          maxModelCalls: 2,
          maxToolCalls: 8,
          maxDurationMs: 30_000,
          maxOutputTokens: 2_048,
        },
        deliberateTemplate: {
          maxModelCalls: 6,
          maxDurationMs: 120_000,
          maxOutputTokens: 4_000,
        },
      },
    });
    expect(body.profile.models.deliberateTemplate.thinkingGuidance).toBe(
      DEFAULT_DELIBERATE_THINKING_GUIDANCE
    );
  });

  it("loads, edits, and clears thinkingGuidance on an existing profile while preserving template effort and context", async () => {
    const puts: unknown[] = [];
    const richProfile = {
      ...profileSample,
      models: {
        ...profileSample.models,
        fastTemplate: {
          reasoning: { enabled: true, effort: "low" },
          thinkingGuidance: "Existing fast guidance.",
          maxModelCalls: 50,
          maxToolCalls: 40,
          maxDurationMs: 120_000,
          maxOutputTokens: 4_000,
          context: {
            mode: "fast",
            budget: { maxInputTokens: 256_000, maxOutputTokens: 4_000 },
            maxHistoryMessages: 140,
          },
        },
        deliberateTemplate: {
          reasoning: { enabled: true, effort: "low" },
          maxModelCalls: 12,
          maxToolCalls: 24,
          maxDurationMs: 120_000,
          maxOutputTokens: 8_000,
        },
        retrospectiveTemplate: {
          reasoning: { enabled: true, effort: "max" },
          thinkingGuidance: "Keep macro reviews concise.",
          maxModelCalls: 6,
          maxToolCalls: 20,
          maxDurationMs: 180_000,
          maxOutputTokens: 16_000,
        },
      },
    };
    renderWith(<ProfilesPage profileId="alpha" />, (path, _url, init) => {
      if (path.endsWith("/stream-ticket")) {
        return json({ ticket: "t", expiresAt: 1, sessions: [] });
      }
      if (path.endsWith("/providers")) return json({ items: [providerSample] });
      if (path.endsWith("/profiles/alpha") && init.method === "PUT") {
        puts.push(JSON.parse(String(init.body)));
        return json({ ...richProfile, revision: 2 });
      }
      if (path.endsWith("/profiles")) return json({ items: [richProfile] });
      return json({ items: [] });
    });
    await flush();
    await flush();

    const form = container.querySelector("form")!;
    const fastGuidanceInput = form.querySelector(
      'textarea[name="fast-thinkingGuidance"]'
    ) as HTMLTextAreaElement;
    const deepGuidanceInput = form.querySelector(
      'textarea[name="deliberate-thinkingGuidance"]'
    ) as HTMLTextAreaElement;
    expect(fastGuidanceInput.value).toBe("Existing fast guidance.");
    expect(deepGuidanceInput.value).toBe("");

    // Clear fast guidance, set deliberate guidance, and adjust fast output tokens.
    setValue(fastGuidanceInput, "   ");
    setValue(deepGuidanceInput, "Custom deep guidance.");
    setValue(
      form.querySelector('input[name="fast-output"]') as HTMLInputElement,
      "5000"
    );
    await submitForm(form);
    await flush();

    expect(puts).toHaveLength(1);
    const updated = (puts[0] as { profile: typeof richProfile }).profile;
    expect(updated.models.fastTemplate.thinkingGuidance).toBeUndefined();
    expect(updated.models.fastTemplate.reasoning).toEqual({
      enabled: true,
      effort: "low",
    });
    expect(updated.models.fastTemplate.context.budget.maxOutputTokens).toBe(5_000);
    expect(
      (updated.models.deliberateTemplate as { thinkingGuidance?: string }).thinkingGuidance
    ).toBe("Custom deep guidance.");
    expect(updated.models.retrospectiveTemplate).toEqual(
      richProfile.models.retrospectiveTemplate
    );
  });

  it("keeps the draft and shows the reloaded server value after a revision conflict", async () => {
    let revision = 1;
    renderWith(<ProfilesPage profileId="alpha" />, (path, _url, init) => {
      if (path.endsWith("/stream-ticket")) {
        return json({ ticket: "t", expiresAt: 1, sessions: [] });
      }
      if (path.endsWith("/providers")) return json({ items: [providerSample] });
      if (path.endsWith("/profiles/alpha") && init.method === "PUT") {
        return new Response(
          JSON.stringify({
            error: {
              code: "revision_conflict",
              message: "profile alpha is at revision 2",
            },
          }),
          { status: 409, headers: { "content-type": "application/json" } }
        );
      }
      if (path.endsWith("/profiles")) {
        return json({ items: [{ ...profileSample, revision }] });
      }
      return json({ items: [] });
    });
    await flush();
    await flush();

    const form = container.querySelector("form")!;
    setValue(
      form.querySelector('textarea[name="persona"]')! as HTMLTextAreaElement,
      "Draft persona."
    );
    await submitForm(form);
    await flush();

    expect(container.textContent).toContain("revision_conflict");
    const reload = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("重新加载档案")
    );
    expect(reload).toBeDefined();

    revision = 2;
    act(() => reload!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flush();
    await flush();

    expect(container.textContent).toContain("服务端当前值（revision 2）");
    expect(
      (form.querySelector('textarea[name="persona"]') as HTMLTextAreaElement).value
    ).toBe("Draft persona.");
  });
});

describe("audit page", () => {
  it("loads later pages and keeps the entries", async () => {
    const entryA = {
      at: "2026-11-20T10:00:00.000Z",
      actor: "operator",
      action: "install package",
      target: "ludens.gridworld",
      params: {},
      result: { ok: true },
      requestId: "r1",
    };
    const entryB = {
      at: "2026-11-20T11:00:00.000Z",
      actor: "operator",
      action: "enable package",
      target: "ludens.gridworld",
      params: {},
      result: { ok: false, code: "gate_timeout" },
      requestId: "r2",
    };
    renderWith(<AuditPage />, (path, url) => {
      if (path.endsWith("/stream-ticket")) {
        return json({ ticket: "t", expiresAt: 1, sessions: [] });
      }
      if (path.endsWith("/audit")) {
        return url.includes("cursor=offset%3A1")
          ? json({ items: [entryB], skipped: 0 })
          : json({ items: [entryA], nextCursor: "offset:1", skipped: 0 });
      }
      return json({ items: [] });
    });
    await flush();
    expect(container.textContent).toContain("install package");
    expect(container.textContent).toContain("成功");

    const more = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("加载更多")
    );
    act(() => more!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flush();

    expect(container.textContent).toContain("enable package");
    expect(container.textContent).toContain("gate_timeout");
    expect(container.textContent).toContain("已显示全部记录");
  });
});

describe("adapters lifecycle completion", () => {
  it("transitions out of running when a later package.lifecycle SSE event completes the same operationId", async () => {
    let sourceRef:
      | {
          readonly emit: (type: string, id: number, data: unknown) => void;
        }
      | undefined;
    let adapterStateValue: "installed" | "enabled" = "installed";
    let detailCalls = 0;

    const api = createApiClient({
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const path = url.split("?", 2)[0] ?? "";
        const method = init?.method ?? "GET";
        if (path.endsWith("/stream-ticket")) {
          return json({ ticket: "t", expiresAt: 1, sessions: [] });
        }
        if (path.endsWith("/health")) {
          return json(healthSample);
        }
        if (path.endsWith("/sessions")) {
          return json({ items: [] });
        }
        if (path.endsWith("/adapters")) {
          return json({
            items: [{ ...catalogEntry, state: adapterStateValue }],
          });
        }
        if (path.endsWith("/adapters/ludens.gridworld") && method === "GET") {
          detailCalls += 1;
          return json({
            ...detail,
            catalog: { ...catalogEntry, state: adapterStateValue },
            record: { ...detail.record, state: adapterStateValue },
          });
        }
        if (path.endsWith("/adapters/ludens.gridworld/enable")) {
          return json({ operationId: "op-enable-1", status: "running" });
        }
        return json({});
      }) as typeof fetch,
    });

    const stream = createStreamStore({
      issueTicket: (sessions) => api.issueStreamTicket(sessions),
      createEventSource: () => {
        const listeners = new Map<string, (event: Event) => void>();
        const source: EventSourceLike = {
          onopen: null,
          onerror: null,
          addEventListener(type, listener) {
            listeners.set(type, listener);
          },
          close() {
            listeners.clear();
          },
        };
        sourceRef = {
          emit(type, id, data) {
            listeners.get(type)?.({
              type,
              lastEventId: String(id),
              data: JSON.stringify(data),
            } as unknown as Event);
          },
        };
        return source;
      },
    });
    stream.start([]);

    const services: ConsoleServices = {
      api,
      auth: createAuthStore(),
      stream,
      setStreamSession: () => undefined,
      developerMode: true,
    };

    act(() => {
      root.render(
        <ConsoleProvider services={services}>
          <AdaptersPage />
        </ConsoleProvider>
      );
    });
    await flush();
    await flush();

    // Open enable confirmation modal and trigger Enable.
    const enableOpen = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("启用…")
    );
    expect(enableOpen).toBeDefined();
    act(() => enableOpen!.click());
    await flush();

    const confirmEnable = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("确认启用")
    );
    expect(confirmEnable).toBeDefined();
    act(() => confirmEnable!.click());
    await flush();

    // Emit initial "running" event first, then "completed" event for the SAME operationId.
    act(() => {
      sourceRef!.emit("package.lifecycle", 1, {
        operationId: "op-enable-1",
        kind: "package.enable",
        packageId: "ludens.gridworld",
        actor: "operator",
        status: "running",
        startedAt: 1,
        finishedAt: null,
        error: null,
        result: null,
      });
    });
    await flush();
    expect(container.textContent).toContain("正在执行 启用");

    const callsBeforeComplete = detailCalls;
    adapterStateValue = "enabled";
    act(() => {
      sourceRef!.emit("package.lifecycle", 2, {
        operationId: "op-enable-1",
        kind: "package.enable",
        packageId: "ludens.gridworld",
        actor: "operator",
        status: "completed",
        startedAt: 1,
        finishedAt: 2,
        error: null,
        result: { ok: true, code: null, step: null },
      });
    });
    await flush();
    await flush();

    expect(container.textContent).not.toContain("正在执行 启用");
    expect(detailCalls).toBeGreaterThan(callsBeforeComplete);
    stream.stop();
  });
});
