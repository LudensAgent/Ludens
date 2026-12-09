// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, ConsoleApp, type ConsoleBackend } from "@ludensagent/console/app";
import { ApiError, createApiClient } from "@ludensagent/console/api/client";
import { authStore } from "@ludensagent/console/auth/session";
import { createAuthStore } from "@ludensagent/console/auth/store";
import {
  createStreamStore,
  type EventSourceLike,
} from "@ludensagent/console/stream/store";
import { healthSample, sampleBodyFor } from "./api-samples";

const globalWithAct = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
globalWithAct.IS_REACT_ACT_ENVIRONMENT = true;

class FakeSource implements EventSourceLike {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly listeners = new Map<string, (event: Event) => void>();

  addEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.set(type, listener);
  }

  close(): void {
    this.listeners.clear();
  }

  emit(type: string, id: number, data: unknown): void {
    this.listeners.get(type)?.({
      type,
      lastEventId: String(id),
      data: JSON.stringify(data),
    } as unknown as Event);
  }
}

type Responder = (url: string, init: RequestInit) => Response | Promise<Response>;

function createBackend(
  respond: Responder,
  onSource?: (source: FakeSource) => void
): ConsoleBackend {
  const auth = createAuthStore();
  const api = createApiClient({
    fetch: (async (input: string | URL | Request, init?: RequestInit) =>
      respond(String(input), init ?? {})) as typeof fetch,
    onUnauthorized: () => auth.signOut(),
  });
  const stream = createStreamStore({
    issueTicket: (sessions) => api.issueStreamTicket(sessions),
    createEventSource: () => {
      const source = new FakeSource();
      onSource?.(source);
      return source;
    },
    baseRetryMs: 1,
    maxRetryMs: 1,
  });
  return { api, auth, stream };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function healthy(): Response {
  return json(healthSample);
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.removeItem("ludens.console.developerMode");
  window.location.hash = "#/overview";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(backend: ConsoleBackend): Promise<void> {
  await act(async () => {
    root.render(<ConsoleApp backend={backend} />);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("console shell", () => {
  it.each([
    ["#/sessions", "新建 Session"],
    ["#/sessions/new", "档案与适配器"],
    ["#/adapters", "游戏包目录"],
    ["#/models", "Provider"],
    ["#/profiles", "档案列表"],
    ["#/audit", "操作记录"],
  ])("renders the %s view", async (hash, expected) => {
    window.location.hash = hash;
    const backend = createBackend((url) =>
      url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"))
    );
    await render(backend);
    expect(container.textContent).toContain(expected);
  });

  it("enters local mode when the control plane answers without a token", async () => {
    const backend = createBackend((url) =>
      url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"))
    );
    await render(backend);

    expect(container.textContent).toContain("本地无鉴权模式");
    expect(container.textContent).toContain("总览");
    expect(container.textContent).not.toContain("退出登录");
  });

  it("renders the setup wizard without the navigation sidebar", async () => {
    window.location.hash = "#/setup";
    const backend = createBackend((url) =>
      url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"))
    );
    await render(backend);

    expect(container.querySelector("#console-sidebar")).toBeNull();
    expect(container.textContent).toContain("可视化安装与快速上手");
  });

  it("hides voxel-atlas and blueprints until developer mode is enabled in settings", async () => {
    window.location.hash = "#/settings";
    const backend = createBackend((url) =>
      url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"))
    );
    await render(backend);

    expect(container.querySelector('nav a[href="#/voxel-atlas"]')).toBeNull();
    expect(container.querySelector('nav a[href="#/blueprints"]')).toBeNull();

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="开发者模式"]'
    );
    expect(toggle).not.toBeNull();
    expect(toggle!.getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      toggle!.click();
    });
    await flush();

    expect(toggle!.getAttribute("aria-checked")).toBe("true");
    expect(localStorage.getItem("ludens.console.developerMode")).toBe("true");
    expect(container.querySelector('nav a[href="#/voxel-atlas"]')).not.toBeNull();
    expect(container.querySelector('nav a[href="#/blueprints"]')).not.toBeNull();
  });

  it("gates direct access to voxel-atlas when developer mode is disabled", async () => {
    window.location.hash = "#/voxel-atlas";
    const backend = createBackend((url) =>
      url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"))
    );
    await render(backend);

    expect(container.textContent).toContain("开发者模式");
    expect(container.textContent).toContain("立即开启开发者模式");
  });

  it("redirects configured instances away from #/setup and hides the setup nav link", async () => {
    window.location.hash = "#/setup";
    const setupConfiguredBody = {
      available: true,
      configured: true,
      environment: {
        nodeVersion: "v22.0.0",
        platform: "win32-x64",
        dataDir: "~/.ludens/data",
        pluginsDir: "~/.ludens/plugins",
        listenUrl: "http://127.0.0.1:7778",
      },
      plugins: [],
      memory: { backend: "sqlite", sqliteNote: "per-session" },
      summary: { enabledAdapterCount: 1, providerCount: 1, profileCount: 1, sessionCount: 0 },
    };
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/setup/status")) return json(setupConfiguredBody);
      return json(sampleBodyFor(url, "GET"));
    });
    try {
      const backend = createBackend((url) =>
        url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"))
      );
      await render(backend);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await flush();

      expect(window.location.hash).toBe("#/overview");
      expect(container.querySelector('nav a[href="#/setup"]')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("redirects unconfigured instances from #/overview to #/setup automatically", async () => {
    window.location.hash = "#/overview";
    const setupUnconfiguredBody = {
      available: true,
      configured: false,
      environment: {
        nodeVersion: "v22.0.0",
        platform: "win32-x64",
        dataDir: "~/.ludens/data",
        pluginsDir: "~/.ludens/plugins",
        listenUrl: "http://127.0.0.1:7778",
      },
      plugins: [],
      memory: { backend: "sqlite", sqliteNote: "per-session" },
      summary: { enabledAdapterCount: 0, providerCount: 0, profileCount: 0, sessionCount: 0 },
    };
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/setup/status")) return json(setupUnconfiguredBody);
      return json(sampleBodyFor(url, "GET"));
    });
    try {
      const backend = createBackend((url) =>
        url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"))
      );
      await render(backend);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await flush();

      expect(window.location.hash).toBe("#/setup");
      expect(container.querySelector("#console-sidebar")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("collapses and restores the navigation rail without dropping its labels", async () => {
    const backend = createBackend((url) =>
      url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"))
    );
    await render(backend);

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-controls="console-sidebar"]'
    );
    expect(toggle).not.toBeNull();
    expect(toggle!.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('[data-collapsed="true"]')).toBeNull();

    await act(async () => {
      toggle!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(toggle!.getAttribute("aria-expanded")).toBe("false");
    expect(toggle!.getAttribute("aria-label")).toBe("展开侧边栏");
    expect(container.querySelector('[data-collapsed="true"]')).not.toBeNull();
    // Nav labels stay in the DOM so links keep their accessible name; CSS
    // collapses them visually rather than removing them.
    const overviewLink = [...container.querySelectorAll("nav a")].find(
      (link) => link.getAttribute("href") === "#/overview"
    );
    expect(overviewLink?.textContent).toContain("总览");

    await act(async () => {
      toggle!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(toggle!.getAttribute("aria-expanded")).toBe("true");
    expect(toggle!.getAttribute("aria-label")).toBe("收起侧边栏");
    expect(container.querySelector('[data-collapsed="true"]')).toBeNull();
  });

  it("shows the token login only after a 401 probe", async () => {
    const backend = createBackend((url) =>
      url.endsWith("/health")
        ? json({ error: { code: "unauthorized", message: "token required" } }, 401)
        : json(sampleBodyFor(url, "POST"))
    );
    await render(backend);

    expect(backend.auth.getSnapshot().kind).toBe("required");
    expect(container.textContent).toContain("使用控制台 token 登录");
  });

  it("explains an unreachable control plane and retries", async () => {
    let reachable = false;
    const backend = createBackend((url) => {
      if (url.endsWith("/health")) {
        if (!reachable) {
          throw new TypeError("fetch failed");
        }
        return healthy();
      }
      return json(sampleBodyFor(url, "POST"));
    });
    await render(backend);
    expect(container.textContent).toContain("无法连接控制面");

    reachable = true;
    await act(async () => {
      container.querySelector("button")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );
    });
    await flush();
    expect(container.textContent).toContain("本地无鉴权模式");
  });

  it("renders an unknown route with a way back", async () => {
    window.location.hash = "#/nope";
    const backend = createBackend((url) =>
      url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"))
    );
    await render(backend);

    expect(container.textContent).toContain("页面未找到");
    expect(container.textContent).toContain("返回总览");
  });

  it("redirects a local-mode login route to the overview", async () => {
    const backend = createBackend((url) =>
      url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"))
    );
    await act(async () => {
      backend.auth.useLocal();
      window.location.hash = "#/login";
      root.render(<ConsoleApp backend={backend} />);
      await Promise.resolve();
    });
    await flush();

    expect(window.location.hash).toBe("#/overview");
  });

  it("signs out a token session and returns to login", async () => {
    const backend = createBackend((url) =>
      url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"))
    );
    backend.auth.signIn("token");
    await render(backend);
    expect(container.textContent).toContain("已使用 token 登录");

    await act(async () => {
      const button = [...container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent?.includes("退出登录")
      );
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(backend.auth.getSnapshot().kind).toBe("required");
    expect(container.textContent).toContain("使用控制台 token 登录");
  });

  it("clears the credential when the stream ticket is rejected", async () => {
    const backend = createBackend((url) =>
      url.endsWith("/health")
        ? healthy()
        : json({ error: { code: "unauthorized", message: "invalid token" } }, 401)
    );
    await render(backend);
    await flush();

    expect(backend.auth.getSnapshot().kind).toBe("required");
    expect(container.textContent).toContain("使用控制台 token 登录");
  });

  it("ignores a probe result that arrives after unmount", async () => {
    let resolveHealth: ((response: Response) => void) | undefined;
    const backend = createBackend((url) =>
      url.endsWith("/health")
        ? new Promise<Response>((resolve) => {
            resolveHealth = resolve;
          })
        : json(sampleBodyFor(url, "POST"))
    );
    act(() => {
      root.render(<ConsoleApp backend={backend} />);
    });
    act(() => root.unmount());
    act(() => resolveHealth?.(healthy()));
    await flush();

    expect(container.textContent).toBe("");
    root = createRoot(container);
  });

  it("ignores a probe rejection that arrives after unmount", async () => {
    let rejectHealth: ((error: unknown) => void) | undefined;
    const backend = createBackend((url) =>
      url.endsWith("/health")
        ? new Promise<Response>((_resolve, reject) => {
            rejectHealth = reject;
          })
        : json(sampleBodyFor(url, "POST"))
    );
    act(() => {
      root.render(<ConsoleApp backend={backend} />);
    });
    act(() => root.unmount());
    act(() => rejectHealth?.(new TypeError("fetch failed")));
    await flush();

    expect(container.textContent).toBe("");
    root = createRoot(container);
  });

  it("scopes the SSE ticket to the open Session", async () => {
    const bodies: unknown[] = [];
    window.location.hash = "#/sessions/brave-fox";
    const backend = createBackend((url, init) => {
      if (url.endsWith("/stream-ticket")) {
        bodies.push(JSON.parse(String(init.body)));
      }
      return url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"));
    });
    await render(backend);
    await flush();

    expect(bodies.at(-1)).toEqual({ sessions: ["brave-fox"] });
  });

  it("boots the default services through the App wrapper", async () => {
    class StubEventSource {
      onopen: ((event: Event) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      addEventListener(): void {
        // The default factory only needs to construct the source.
      }
      close(): void {
        // No socket is opened by the stub.
      }
    }
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = String(input);
      return url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"));
    });
    vi.stubGlobal("EventSource", StubEventSource);
    try {
      authStore.probe();
      await act(async () => {
        root.render(<App />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("本地无鉴权模式");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("signs out when the stream itself reports an invalid credential", async () => {
    const auth = createAuthStore();
    auth.useLocal();
    const api = createApiClient({
      fetch: (async () => healthy()) as typeof fetch,
    });
    const stream = createStreamStore({
      issueTicket: async () => {
        throw new ApiError(401, "unauthorized", "bad ticket");
      },
    });
    await render({ api, auth, stream });
    await flush();

    expect(auth.getSnapshot().kind).toBe("required");
    expect(container.textContent).toContain("使用控制台 token 登录");
  });

  it("clears the default credential when the default client sees 401", async () => {
    window.location.hash = "#/sessions/brave-fox";
    class StubEventSource {
      onopen: ((event: Event) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      addEventListener(): void {
        // No socket is opened by the stub.
      }
      close(): void {
        // Nothing to release.
      }
    }
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        return healthy();
      }
      if (url.endsWith("/stream-ticket")) {
        return json(
          { error: { code: "unauthorized", message: "expired" } },
          401
        );
      }
      return json(sampleBodyFor(url, "POST"));
    });
    vi.stubGlobal("EventSource", StubEventSource);
    try {
      await act(async () => {
        root.render(<App />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      await flush();
      expect(authStore.getSnapshot().kind).toBe("required");
      expect(container.textContent).toContain("使用控制台 token 登录");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the connection label across ordinary events", async () => {
    let source: FakeSource | undefined;
    const backend = createBackend(
      (url) =>
        url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST")),
      (created) => {
        source = created;
      }
    );
    await render(backend);
    await flush();
    expect(source).toBeDefined();

    act(() => {
      source!.onopen?.(new Event("open"));
    });
    expect(container.textContent).toContain("已连接");

    act(() => {
      source!.emit?.("run.started", 1, { runId: "run-1" });
    });
    expect(backend.auth.getSnapshot().kind).toBe("local");
    expect(container.textContent).toContain("已连接");
  });

  it("cycles the theme preference between light, dark, and system", async () => {
    localStorage.removeItem("ludens.console.theme");
    document.documentElement.removeAttribute("data-theme");
    const backend = createBackend((url) =>
      url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"))
    );
    await render(backend);

    const themeBtn = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label^="外观主题"]');
    expect(themeBtn()).not.toBeNull();
    expect(themeBtn()!.getAttribute("aria-label")).toBe("外观主题：浅色");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");

    act(() => themeBtn()!.click());
    await flush();
    expect(themeBtn()!.getAttribute("aria-label")).toBe("外观主题：深色");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");

    act(() => themeBtn()!.click());
    await flush();
    expect(themeBtn()!.getAttribute("aria-label")).toBe("外观主题：跟随系统");
    expect(document.documentElement.getAttribute("data-theme")).toBeNull();

    act(() => themeBtn()!.click());
    await flush();
    expect(themeBtn()!.getAttribute("aria-label")).toBe("外观主题：浅色");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });

  it("opens and closes the command palette with Ctrl+K and clears on sign-out", async () => {
    const previousShowModal = Object.getOwnPropertyDescriptor(
      HTMLDialogElement.prototype,
      "showModal"
    );
    const previousClose = Object.getOwnPropertyDescriptor(
      HTMLDialogElement.prototype,
      "close"
    );
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.setAttribute("open", "");
      },
    });
    Object.defineProperty(HTMLDialogElement.prototype, "close", {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.removeAttribute("open");
      },
    });
    try {
      const backend = createBackend((url) =>
        url.endsWith("/health") ? healthy() : json(sampleBodyFor(url, "POST"))
      );
      backend.auth.signIn("token");
      await render(backend);

      act(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true })
        );
      });
      await flush();

      const dialog = container.querySelector<HTMLDialogElement>('dialog[aria-label="命令面板"]');
      expect(dialog).not.toBeNull();
      expect(dialog!.textContent).toContain("审计日志");

      // Signing out resets commandOpen so re-login starts closed.
      act(() => {
        backend.auth.signOut();
      });
      await flush();
      act(() => {
        backend.auth.signIn("token-2");
      });
      await flush();
      expect(container.querySelector('dialog[aria-label="命令面板"]')).toBeNull();
    } finally {
      if (previousShowModal === undefined) {
        delete (HTMLDialogElement.prototype as { showModal?: unknown }).showModal;
      } else {
        Object.defineProperty(HTMLDialogElement.prototype, "showModal", previousShowModal);
      }
      if (previousClose === undefined) {
        delete (HTMLDialogElement.prototype as { close?: unknown }).close;
      } else {
        Object.defineProperty(HTMLDialogElement.prototype, "close", previousClose);
      }
    }
  });
});
