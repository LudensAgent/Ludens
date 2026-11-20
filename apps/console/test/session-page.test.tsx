// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiClient } from "@ludens/console/api/client";
import { createAuthStore } from "@ludens/console/auth/store";
import {
  ConsoleProvider,
  type ConsoleServices,
} from "@ludens/console/console-context";
import { OverviewPage } from "@ludens/console/pages/overview";
import { SessionPage } from "@ludens/console/pages/sessions";
import {
  createStreamStore,
  type EventSourceLike,
  type StreamStore,
} from "@ludens/console/stream/store";
import {
  runSample,
  sampleBodyFor,
  sessionDetailSample,
  sessionStateSample,
} from "./api-samples";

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
  open(): void {
    this.onopen?.(new Event("open"));
  }
  emit(type: string, id: number, data: unknown): void {
    this.listeners.get(type)?.({
      type,
      lastEventId: String(id),
      data: JSON.stringify(data),
    } as unknown as Event);
  }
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

function setValue(
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string
): void {
  const prototype =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function createServices(options: {
  readonly onSource?: (source: FakeSource) => void;
  readonly respond?: (path: string, method: string) => unknown;
  readonly onCall?: (path: string, method: string, init?: RequestInit) => void;
} = {}): { services: ConsoleServices; stream: StreamStore } {
  const api = createApiClient({
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const path = url.split("?", 2)[0] ?? "";
      const method = init?.method ?? "GET";
      options.onCall?.(path, method, init);
      const body = options.respond === undefined
        ? sampleBodyFor(path, method)
        : options.respond(path, method);
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });
  const stream = createStreamStore({
    issueTicket: (sessions) => api.issueStreamTicket(sessions),
    createEventSource: () => {
      const source = new FakeSource();
      options.onSource?.(source);
      return source;
    },
  });
  return {
    stream,
    services: {
      api,
      auth: createAuthStore(),
      stream,
      setStreamSession: () => undefined,
    },
  };
}

async function render(element: ReactNode, services: ConsoleServices): Promise<void> {
  act(() => {
    root.render(<ConsoleProvider services={services}>{element}</ConsoleProvider>);
  });
  await flush();
  await flush();
}

describe("session observatory", () => {
  it("renders REST facts and merges a live run", async () => {
    let source: FakeSource | undefined;
    const { services, stream } = createServices({
      onSource: (created) => { source = created; },
    });
    await render(<SessionPage sessionKey="alpha" />, services);

    expect(container.textContent).toContain("alpha @ ludens.gridworld");
    expect(container.textContent).toContain("已创建");
    expect(container.textContent).toContain("尚无 Run 记录");
    expect(container.textContent).toContain("Agent 工作区与 Driver");

    await act(async () => {
      stream.start(["alpha"]);
      await Promise.resolve();
    });
    act(() => {
      source!.open();
      source!.emit("run.started", 1, {
        runId: "run-live",
        turnId: "turn-live",
        trigger: { type: "scheduled", reason: "first_run" },
        reasoningMode: "fast",
        modeDecisionSource: "default",
        startedAt: 10,
      });
    });
    await flush();

    expect(container.textContent).toContain("run-live");
    expect(stream.getSnapshot().events.length).toBeGreaterThan(0);
  });

  it("renders world facts as labeled rows instead of a squeezed table", async () => {
    const { services } = createServices({
      respond: (path, method) => {
        if (path.endsWith("/world")) {
          return {
            worldId: "world",
            generation: "default",
            revision: "r7",
            summary: "测试世界",
            items: [
              {
                subject: { id: "player" },
                property: { namespace: "game", name: "status" },
                state: { status: "alive", value: "healthy" },
              },
              {
                subject: { id: "door" },
                property: { namespace: "game", name: "lock" },
                state: { status: "unknown" },
              },
              ...Array.from({ length: 8 }, (_, index) => ({
                subject: { id: `item-${index}` },
                property: { namespace: "game", name: "index" },
                state: { status: "known", value: String(index) },
              })),
            ],
          };
        }
        return sampleBodyFor(path, method);
      },
    });
    await render(<SessionPage sessionKey="alpha" />, services);

    const list = container.querySelector('[aria-label="世界对象"]');
    expect(list).not.toBeNull();
    expect(list!.textContent).toContain("player");
    expect(list!.textContent).toContain("game.status");
    expect(list!.textContent).toContain("alive");
    expect(list!.textContent).toContain("healthy");
    expect(list!.textContent).toContain("unknown");
    // Screen readers receive the former table headers as field labels.
    expect(list!.textContent).toContain("状态 alive");
    expect(list!.textContent).toContain("属性 game.status");
    // Missing values keep the unknown placeholder instead of disappearing.
    expect(list!.textContent).toContain("—");
    // The panel caps the list at eight rows.
    expect(list!.textContent).toContain("item-5");
    expect(list!.textContent).not.toContain("item-6");
  });

  it("edits a non-live Session and deletes it after confirmation", async () => {
    const calls: Array<{ path: string; method: string }> = [];
    const { services } = createServices({
      onCall: (path, method) => {
        calls.push({ path, method });
      },
    });
    await render(<SessionPage sessionKey="alpha" />, services);
    expect(container.textContent).toContain("Session 设置（停止后可编辑）");

    const button = (label: string): HTMLButtonElement | undefined =>
      Array.from(container.querySelectorAll("button")).find(
        (candidate) => candidate.textContent === label
      );
    act(() => button("删除")!.click());
    await flush();
    expect(container.textContent).toContain("删除 alpha？");
    act(() => button("确认删除")!.click());
    await flush();

    expect(
      calls.filter(
        (call) =>
          call.method === "DELETE" && call.path === "/api/v1/sessions/alpha"
      )
    ).toHaveLength(1);
  });

  it("submits edited Session settings without a redacted connection", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const { services } = createServices({
      onCall: (path, method, init) => {
        if (
          method === "PUT" &&
          path === "/api/v1/sessions/alpha" &&
          init?.body !== undefined
        ) {
          bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        }
      },
    });
    await render(<SessionPage sessionKey="alpha" />, services);
    const form = container.querySelector("details form")!;
    const input = form.querySelector("input") as HTMLInputElement;
    act(() => setValue(input, "gridworld, minecraft.java"));
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
    });
    await flush();
    await flush();

    expect(bodies).toHaveLength(1);
    const session = bodies[0]!.session as Record<string, unknown>;
    expect("connection" in session).toBe(false);
    expect(
      (session.grants as { allowedNamespaces: readonly string[] })
        .allowedNamespaces
    ).toEqual(["gridworld", "minecraft.java"]);
  });

  it("rejects an invalid connection edit without writing", async () => {
    const calls: string[] = [];
    const { services } = createServices({
      onCall: (_path, method) => calls.push(method),
    });
    await render(<SessionPage sessionKey="alpha" />, services);
    const form = container.querySelector("details form")!;
    const textarea = form.querySelector("textarea") as HTMLTextAreaElement;
    act(() => setValue(textarea, "{not json"));
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
    });
    await flush();

    expect(container.textContent).toContain("连接参数必须是合法 JSON");
    expect(calls).not.toContain("PUT");
  });

  it("treats a cleared connection box as keep-the-stored-value", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const { services } = createServices({
      onCall: (path, method, init) => {
        if (
          method === "PUT" &&
          path === "/api/v1/sessions/alpha" &&
          init?.body !== undefined
        ) {
          bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        }
      },
    });
    await render(<SessionPage sessionKey="alpha" />, services);
    const form = container.querySelector("details form")!;
    const textarea = form.querySelector("textarea") as HTMLTextAreaElement;
    act(() => setValue(textarea, "{not json"));
    act(() => setValue(textarea, ""));
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
    });
    await flush();
    await flush();

    expect(bodies).toHaveLength(1);
    const session = bodies[0]!.session as Record<string, unknown>;
    expect("connection" in session).toBe(false);
  });

  it("hides Session settings and deletion while the Session is running", async () => {
    const { services } = createServices({
      respond: (path, method) =>
        path === "/api/v1/sessions/alpha" && method === "GET"
          ? {
              ...sessionDetailSample,
              state: { ...sessionStateSample, phase: "running" },
            }
          : sampleBodyFor(path, method),
    });
    await render(<SessionPage sessionKey="alpha" />, services);
    expect(container.textContent).not.toContain("Session 设置（停止后可编辑）");
    const labels = Array.from(container.querySelectorAll("button")).map(
      (candidate) => candidate.textContent
    );
    expect(labels).not.toContain("删除");
  });


  it("loads an LLM trace input and output on click", async () => {
    const { services } = createServices();
    await render(<SessionPage sessionKey="alpha" tab="llm" />, services);
    expect(container.textContent).toContain("调试记录（LLM 输入/输出）");
    const entry = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("fast-model") === true
    );
    expect(entry).toBeDefined();
    expect(entry!.getAttribute("aria-pressed")).toBe("false");
    act(() => entry!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flush();
    await flush();
    expect(entry!.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("想法 / reasoning");
    expect(container.textContent).toContain("Look around and decide.");
    expect(container.textContent).toContain("The player is idle");
  });

  it("returns to the current Run without keeping the historical run id", async () => {
    const { services } = createServices({
      respond: (path) => {
        if (path.endsWith("/sessions/alpha")) {
          return {
            ...sessionDetailSample,
            counters: {
              runsThisWindow: 2,
              activeRun: null,
              openExecutions: 0,
            },
          };
        }
        if (path.endsWith("/sessions/alpha/runs")) {
          return {
            items: [
              { ...runSample, id: "run-new", startedAt: 200, finishedAt: 210 },
              { ...runSample, id: "run-old", startedAt: 100, finishedAt: 110 },
            ],
          };
        }
        if (path.endsWith("/sessions/alpha/runs/run-old")) {
          return {
            ...runSample,
            id: "run-old",
            run: { ...runSample, id: "run-old" },
            transcript: [],
            transcriptScope: "run",
            contextSnapshot: null,
            contextTrace: { available: false, reason: "x" },
          };
        }
        return { items: [], workspace: null };
      },
    });
    await render(<SessionPage sessionKey="alpha" runId="run-old" />, services);
    const back = [...container.querySelectorAll("a")].find((link) =>
      link.textContent?.includes("回到当前 Run")
    );
    expect(back).toBeDefined();
    expect(back!.getAttribute("href")).toBe("#/sessions/alpha?tab=overview");
  });

  it("switches to the LLM tab without inventing a Run association", async () => {
    const { services } = createServices();
    await render(<SessionPage sessionKey="alpha" tab="llm" />, services);
    expect(container.textContent).toContain("缺少关联时显示未知");
    expect(container.textContent).toContain("本次观察尚无模型调用");
  });
});

const catalogEntry = {
  packageId: "ludens.gridworld",
  packageVersion: "1.0.0",
  adapterId: "gridworld",
  gameId: "gridworld",
  moduleId: "@ludens/gridworld-adapter",
  runtimeVersion: "1.0.0",
  moduleDigest: "md",
  manifestDigest: "fd",
  state: "enabled",
  allowlist: null,
  upgradeAvailable: false,
};

describe("overview", () => {
  it("shows a selected Session and its latest Run", async () => {
    const { services } = createServices({
      respond: (path) => {
        if (path.endsWith("/sessions")) return { items: [sessionStateSample] };
        if (path.endsWith("/sessions/alpha")) return sessionDetailSample;
        if (path.endsWith("/sessions/alpha/runs")) {
          return { items: [{ ...runSample, startedAt: 1, finishedAt: 11 }] };
        }
        if (path.endsWith("/adapters")) return { items: [catalogEntry] };
        return { items: [] };
      },
    });
    await render(<OverviewPage />, services);

    expect(container.textContent).toContain("当前 Session");
    expect(container.textContent).toContain("打开观察台");
    expect(container.textContent).toContain("适配器");
    expect(container.textContent).toContain("#1 · run-1");
  });
});
