// @vitest-environment jsdom
import { StrictMode, act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiClient } from "@ludensagent/web/api/client";
import { createAuthStore } from "@ludensagent/web/auth/store";
import {
  ConsoleProvider,
  type ConsoleServices,
} from "@ludensagent/web/console-context";
import { OverviewPage } from "@ludensagent/web/pages/overview";
import { SessionMindPanel } from "@ludensagent/web/pages/session-mind-panel";
import { SessionPage } from "@ludensagent/web/pages/sessions";
import {
  createStreamStore,
  type EventSourceLike,
  type StreamStore,
} from "@ludensagent/web/stream/store";
import {
  affectStatusSample,
  agendaListSample,
  runSample,
  sampleBodyFor,
  sessionDetailSample,
  sessionStateSample,
  skillMetricsSample,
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
  readonly developerMode?: boolean;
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
      if (body instanceof Response) return body;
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
      developerMode: options.developerMode ?? true,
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
    expect(container.textContent).toContain("工作区与 Driver");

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

  it("opens Session settings in a modal and deletes after confirmation", async () => {
    const calls: Array<{ path: string; method: string }> = [];
    const { services } = createServices({
      onCall: (path, method) => {
        calls.push({ path, method });
      },
    });
    await render(<SessionPage sessionKey="alpha" />, services);

    const button = (label: string): HTMLButtonElement | undefined =>
      Array.from(container.querySelectorAll("button")).find(
        (candidate) => candidate.textContent === label
      );
    expect(button("Session 设置")).toBeDefined();
    act(() => button("Session 设置")!.click());
    await flush();
    expect(container.querySelector("dialog")).not.toBeNull();
    expect(container.textContent).toContain("保存设置");
    act(() => button("取消")!.click());
    await flush();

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

  it("submits edited Session settings from the modal without a redacted connection", async () => {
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
    const openBtn = Array.from(container.querySelectorAll("button")).find(
      (candidate) => candidate.textContent === "Session 设置"
    );
    act(() => openBtn!.click());
    await flush();

    const form = container.querySelector("dialog form")!;
    const inputs = Array.from(form.querySelectorAll("input"));
    const nsInput = inputs.find((el) => el.value === "gridworld") as HTMLInputElement;
    act(() => setValue(nsInput, "gridworld, minecraft.java"));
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

  it("rejects invalid JSON, non-object JSON, and blank numeric limits in Session settings", async () => {
    const calls: string[] = [];
    const { services } = createServices({
      onCall: (_path, method) => calls.push(method),
    });
    await render(<SessionPage sessionKey="alpha" />, services);
    const openBtn = Array.from(container.querySelectorAll("button")).find(
      (candidate) => candidate.textContent === "Session 设置"
    );
    act(() => openBtn!.click());
    await flush();

    const form = container.querySelector("dialog form")!;
    const textarea = form.querySelector("textarea") as HTMLTextAreaElement;
    act(() => setValue(textarea, "{not json"));
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
    });
    await flush();
    expect(container.textContent).toContain("连接参数必须是合法 JSON");

    act(() => setValue(textarea, "null"));
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
    });
    await flush();
    expect(container.textContent).toContain("连接参数必须是 JSON 对象");

    act(() => setValue(textarea, ""));
    const maxRunsInput = form.querySelector('input[type="number"]') as HTMLInputElement;
    act(() => setValue(maxRunsInput, ""));
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
    });
    await flush();
    expect(container.textContent).toContain("请填写「每小时 Run 上限」");
    expect(calls).not.toContain("PUT");
  });

  it("clears connection secret draft after a successful save", async () => {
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
    const openBtn = Array.from(container.querySelectorAll("button")).find(
      (candidate) => candidate.textContent === "Session 设置"
    );
    act(() => openBtn!.click());
    await flush();

    const form = container.querySelector("dialog form")!;
    const textarea = form.querySelector("textarea") as HTMLTextAreaElement;
    act(() => setValue(textarea, '{"password":"secret"}'));
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
    });
    await flush();
    await flush();

    expect(bodies).toHaveLength(1);
    expect((bodies[0]!.session as Record<string, unknown>).connection).toEqual({
      password: "secret",
    });
    expect(textarea.value).toBe("");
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
    const openBtn = Array.from(container.querySelectorAll("button")).find(
      (candidate) => candidate.textContent === "Session 设置"
    );
    act(() => openBtn!.click());
    await flush();

    const form = container.querySelector("dialog form")!;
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

  it("disables editing and hides deletion while the Session is running", async () => {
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
    const labels = Array.from(container.querySelectorAll("button")).map(
      (candidate) => candidate.textContent
    );
    expect(labels).not.toContain("删除");
    expect(labels).not.toContain("Session 设置");
    expect(labels).toContain("查看配置");

    const viewBtn = Array.from(container.querySelectorAll("button")).find(
      (candidate) => candidate.textContent === "查看配置"
    );
    act(() => viewBtn!.click());
    await flush();
    expect(container.textContent).toContain("Session 配置（只读）");
    expect(container.textContent).not.toContain("保存设置");
  });

  it("auto-selects and renders LLM trace input and output side by side", async () => {
    const { services } = createServices();
    await render(<SessionPage sessionKey="alpha" tab="llm" />, services);
    expect(container.textContent).toContain("fast-model");
    expect(container.textContent).toContain("想法 / reasoning");
    expect(container.textContent).toContain("Look around and decide.");
    expect(container.textContent).toContain("The player is idle");
  });

  it("displays paired tool results and execution journal details in Run view", async () => {
    const { services } = createServices({
      respond: (path, method) => {
        if (path.endsWith("/sessions/alpha/runs")) {
          return { items: [{ ...runSample, id: "run-1", toolCallCount: 1 }] };
        }
        if (path.endsWith("/sessions/alpha/runs/run-1")) {
          return {
            run: { ...runSample, id: "run-1", toolCallCount: 1 },
            transcriptScope: "run",
            contextSnapshot: null,
            contextTrace: { available: false, reason: "x" },
            transcript: [
              {
                sequence: 1,
                appendedAt: 10,
                message: {
                  role: "assistant",
                  content: "Inspecting inventory",
                  toolCalls: [{ id: "tc-1", name: "inventory__read", arguments: { slot: 0 } }],
                },
              },
              {
                sequence: 2,
                appendedAt: 15,
                message: {
                  role: "tool",
                  toolCallId: "tc-1",
                  content: '{"ok":true,"items":["oak_log"]}',
                },
              },
            ],
          };
        }
        if (path.endsWith("/sessions/alpha/executions")) {
          return {
            items: [
              {
                ref: {
                  externalExecutionId: "exec-1",
                  runId: "run-1",
                  toolCallId: "tc-1",
                  capability: "inventory__read",
                  status: "completed",
                  startedAt: 10,
                  updatedAt: 15,
                },
                journal: {
                  phase: "terminal",
                  lastKnown: { slotsChecked: 1 },
                },
              },
            ],
          };
        }
        return sampleBodyFor(path, method);
      },
    });
    await render(<SessionPage sessionKey="alpha" />, services);
    expect(container.textContent).toContain("inventory__read");
    expect(container.textContent).toContain("oak_log");
    expect(container.textContent).toContain("slotsChecked");
  });

  it("shows unmatched Run executions and progressHistory even without transcript tool calls", async () => {
    const { services } = createServices({
      respond: (path, method) => {
        if (path.endsWith("/sessions/alpha/runs")) {
          return { items: [{ ...runSample, id: "run-1" }] };
        }
        if (path.endsWith("/sessions/alpha/runs/run-1")) {
          return {
            run: { ...runSample, id: "run-1" },
            transcriptScope: "run",
            contextSnapshot: null,
            contextTrace: { available: false, reason: "x" },
            transcript: [],
          };
        }
        if (path.endsWith("/sessions/alpha/executions")) {
          return {
            items: [
              {
                ref: {
                  externalExecutionId: "exec-unmatched",
                  runId: "run-1",
                  capability: "walk_path",
                  status: "completed",
                  startedAt: 10,
                  updatedAt: 20,
                },
                journal: {
                  phase: "terminal",
                  progressHistory: [{ stage: "arrived", fraction: 1 }],
                },
              },
            ],
          };
        }
        return sampleBodyFor(path, method);
      },
    });
    await render(<SessionPage sessionKey="alpha" />, services);
    expect(container.textContent).toContain("walk_path");
    expect(container.textContent).toContain("执行进度历史");
    expect(container.textContent).not.toContain("本次 Run 没有工具调用记录");
  });

  it("exposes clear-filter button when LLM status filter yields zero matches", async () => {
    const { services } = createServices();
    await render(<SessionPage sessionKey="alpha" tab="llm" />, services);
    const failedBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "失败"
    );
    act(() => failedBtn!.click());
    await flush();
    const clearBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "清除筛选"
    );
    expect(clearBtn).toBeDefined();
    act(() => clearBtn!.click());
    await flush();
    expect(container.textContent).toContain("fast-model");
  });

  it("keeps Modal open under React StrictMode when dialog.close queues an async close event", async () => {
    const previousClose = Object.getOwnPropertyDescriptor(
      HTMLDialogElement.prototype,
      "close"
    );
    Object.defineProperty(HTMLDialogElement.prototype, "close", {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.removeAttribute("open");
        queueMicrotask(() => {
          this.dispatchEvent(new Event("close"));
        });
      },
    });
    try {
      const { services } = createServices();
      act(() => {
        root.render(
          <StrictMode>
            <ConsoleProvider services={services}>
              <SessionPage sessionKey="alpha" />
            </ConsoleProvider>
          </StrictMode>
        );
      });
      await flush();
      await flush();

      const openBtn = Array.from(container.querySelectorAll("button")).find(
        (candidate) => candidate.textContent === "Session 设置"
      );
      act(() => openBtn!.click());
      await flush();
      await flush();

      expect(container.querySelector("dialog")).not.toBeNull();
      expect(container.textContent).toContain("保存设置");
    } finally {
      if (previousClose === undefined) {
        delete (HTMLDialogElement.prototype as { close?: unknown }).close;
      } else {
        Object.defineProperty(HTMLDialogElement.prototype, "close", previousClose);
      }
    }
  });

  it("switches tool workbench selection and right context dock tabs without vertical bloat", async () => {
    const { services } = createServices({
      respond: (path, method) => {
        if (path.endsWith("/sessions/alpha/runs")) {
          return { items: [{ ...runSample, id: "run-1", toolCallCount: 3 }] };
        }
        if (path.endsWith("/sessions/alpha/runs/run-1")) {
          return {
            run: { ...runSample, id: "run-1", toolCallCount: 3 },
            transcriptScope: "run",
            contextSnapshot: null,
            contextTrace: { available: false, reason: "snapshot_disabled" },
            transcript: [
              {
                sequence: 1,
                appendedAt: 10,
                message: {
                  role: "assistant",
                  content: "Checking",
                  toolCalls: [
                    { id: "tc-1", name: "first_tool", arguments: { step: 1 } },
                    { id: "tc-2", name: "second_tool", arguments: { step: 2 } },
                    { id: "tc-3", name: "pending_tool", arguments: { step: 3 } },
                  ],
                },
              },
              {
                sequence: 2,
                appendedAt: 11,
                message: { role: "tool", toolCallId: "tc-1", content: '{"ok":true,"msg":"one"}' },
              },
              {
                sequence: 3,
                appendedAt: 12,
                message: { role: "tool", toolCallId: "tc-2", content: '{"ok":false,"error":"two_failed"}' },
              },
            ],
          };
        }
        if (path.endsWith("/sessions/alpha/executions")) {
          return {
            items: Array.from({ length: 7 }, (_, idx) => ({
              ref: {
                externalExecutionId: `exec-dock-${idx + 1}`,
                runId: "run-1",
                capability: idx === 0 ? "dock_cap" : `cap_${idx + 1}`,
                status: idx === 0 ? "completed" : "running",
                startedAt: 10 + idx,
                updatedAt: 20 + idx,
              },
              journal: {
                phase: idx === 0 ? "terminal" : "active",
                lastKnown: { summary: idx === 0 ? "dock finished" : `step ${idx + 1}` },
              },
            })),
          };
        }
        return sampleBodyFor(path, method);
      },
    });
    await render(<SessionPage sessionKey="alpha" />, services);

    expect(container.textContent).toContain("来源 trace：snapshot_disabled");

    // tc-1 (completed) + exec-dock-1 (completed) = 2 ok; tc-2 = 1 failed; tc-3 (unknown) + 6 running executions excluded from ok count
    const okFilterBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="筛选工具调用"] button')
    ).find((btn) => btn.textContent?.includes("完成 / 已返回"));
    expect(okFilterBtn?.textContent).toBe("完成 / 已返回 (2)");

    const moreExecBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="执行证据"] button')
    ).find((btn) => btn.textContent?.includes("+1 更多"));
    expect(moreExecBtn).toBeDefined();
    act(() => moreExecBtn!.click());
    await flush();
    expect(container.querySelector('[aria-label="执行证据"]')!.textContent).toContain(
      "cap_7"
    );

    const inspector = container.querySelector('[aria-label="工具调用详情"]')!;
    expect(inspector.textContent).toContain("first_tool");
    expect(inspector.textContent).toContain("one");

    const secondBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="工具调用列表"] button')
    ).find((btn) => btn.textContent?.includes("second_tool"));
    expect(secondBtn).toBeDefined();
    act(() => secondBtn!.click());
    await flush();
    expect(inspector.textContent).toContain("second_tool");
    expect(inspector.textContent).toContain("two_failed");

    const execDockBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[aria-label="世界与执行面板切换"] button')
    ).find((btn) => btn.textContent?.includes("执行记录"));
    expect(execDockBtn).toBeDefined();
    act(() => execDockBtn!.click());
    await flush();
    expect(container.querySelector('[aria-label="最新世界观测与执行"]')!.textContent).toContain(
      "dock finished"
    );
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

  it("switches to live calls stream in the LLM tab without inventing a Run association", async () => {
    const { services } = createServices();
    await render(<SessionPage sessionKey="alpha" tab="llm" />, services);
    const liveBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("实时调用流")
    );
    expect(liveBtn).toBeDefined();
    act(() => liveBtn!.click());
    await flush();
    expect(container.textContent).toContain("缺少关联时显示未知");
    expect(container.textContent).toContain("本次观察尚无模型调用");
  });

  it("separates skill metrics into its own skill-metrics tab, keeping skills tab clean, and links per-Run from Run detail", async () => {
    const requestedUrls: string[] = [];
    const putBodies: Array<Record<string, unknown>> = [];
    const api = createApiClient({
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const path = url.split("?", 2)[0] ?? "";
        const method = init?.method ?? "GET";
        requestedUrls.push(`${method} ${url}`);
        if (method === "PUT" && path === "/api/v1/sessions/alpha" && init?.body !== undefined) {
          putBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        }
        if (path === "/api/v1/sessions/alpha" && method === "GET") {
          return new Response(
            JSON.stringify({
              ...sessionDetailSample,
              spec: {
                ...sessionDetailSample.spec,
                debug: { skillMetrics: true },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (path.endsWith("/sessions/alpha/runs")) {
          return new Response(
            JSON.stringify({ items: [{ ...runSample, id: "run-1" }] }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(JSON.stringify(sampleBodyFor(path, method)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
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
      developerMode: true,
    };

    await render(<SessionPage sessionKey="alpha" />, services);

    // Overview must NOT request /skill-metrics
    expect(requestedUrls.some((u) => u.includes("/skill-metrics"))).toBe(false);
    expect(container.textContent).toContain("Skill 指标已开");

    // Top Skills & Skill-Metrics tab links must NOT carry sticky ?run=run-1 from overview
    const skillsTabLink = [...container.querySelectorAll("nav a")].find(
      (a) => a.textContent?.trim() === "技能"
    );
    expect(skillsTabLink?.getAttribute("href")).toBe("#/sessions/alpha?tab=skills");

    const metricsTabLink = [...container.querySelectorAll("nav a")].find((a) =>
      a.textContent?.includes("Skill 异常统计")
    );
    expect(metricsTabLink?.getAttribute("href")).toBe(
      "#/sessions/alpha?tab=skill-metrics"
    );

    // Run detail header provides a direct deep-link to this Run's skill-metrics tab
    const runSkillLink = [...container.querySelectorAll("a")].find((a) =>
      a.textContent?.includes("Skill 统计")
    );
    expect(runSkillLink?.getAttribute("href")).toBe(
      "#/sessions/alpha?tab=skill-metrics&run=run-1"
    );

    // Rendering the `skills` tab must NOT fetch /skill-metrics or crowd skills with error tables
    await render(<SessionPage sessionKey="alpha" tab="skills" />, services);
    expect(requestedUrls.some((u) => u.includes("/skill-metrics"))).toBe(false);
    expect(container.textContent).toContain("可见 Skill 目录");
    expect(container.textContent).not.toContain("按 Skill 统计失败率");
    expect(container.textContent).not.toContain("具体失败与异常调用明细");

    // Toggling skillMetrics in SessionSettingsModal persists debug.skillMetrics
    const openBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent === "Session 设置"
    );
    act(() => openBtn!.click());
    await flush();
    const form = container.querySelector("dialog form")!;
    const checkbox = form.querySelector(
      'input[name="skillMetrics"]'
    ) as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(true);
    act(() => checkbox.click());
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    await flush();

    expect(putBodies).toHaveLength(1);
    expect((putBodies[0]!.session as Record<string, unknown>).debug).toEqual({
      llmTrace: false,
      skillMetrics: false,
    });
  });

  it("renders per-Run breakdown, per-Skill failure rates, and exact failed skill invocations on skill-metrics tab with filtering and disabled guidance", async () => {
    const metricQueries: string[] = [];
    let collectionEnabled = true;
    const api = createApiClient({
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const [path = "", query = ""] = url.split("?", 2);
        const method = init?.method ?? "GET";
        if (path.endsWith("/skill-metrics")) {
          metricQueries.push(query);
          if (!collectionEnabled) {
            return new Response(
              JSON.stringify({
                ...skillMetricsSample,
                enabled: false,
                totalRecorded: 0,
                summary: {
                  total: 0,
                  decided: 0,
                  completed: 0,
                  failed: 0,
                  rejected: 0,
                  unknown: 0,
                  cancelled: 0,
                  failureCount: 0,
                  failureRate: null,
                },
                runs: [],
                skills: [],
                failures: [],
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            );
          }
          const params = new URLSearchParams(query);
          const runFilter = params.get("runId");
          if (runFilter === "run-1") {
            return new Response(
              JSON.stringify({
                ...skillMetricsSample,
                scope: params.get("scope") ?? "all",
                runId: "run-1",
                summary: {
                  total: 2,
                  decided: 2,
                  completed: 1,
                  failed: 1,
                  rejected: 0,
                  unknown: 0,
                  cancelled: 0,
                  failureCount: 1,
                  failureRate: 0.5,
                },
                skills: skillMetricsSample.skills.filter(
                  (s) => s.skillId === "move.step"
                ),
                failures: skillMetricsSample.failures.filter(
                  (f) => f.runId === "run-1"
                ),
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            );
          }
          return new Response(
            JSON.stringify({
              ...skillMetricsSample,
              scope: params.get("scope") ?? "all",
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(JSON.stringify(sampleBodyFor(path, method)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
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
      developerMode: true,
    };

    await render(<SessionPage sessionKey="alpha" tab="skill-metrics" />, services);

    expect(metricQueries.some((q) => q.includes("scope=all"))).toBe(true);
    // Overall KPI failure rate (2/3 = 66.7%) and distinct counts
    expect(container.textContent).toContain("66.7%");
    expect(container.textContent).toContain("gridworld.craft.table@1.0.0");
    expect(container.textContent).toContain("gridworld.move.step@1.0.0");
    expect(container.textContent).toContain("invalid_input");
    expect(container.textContent).toContain("blocked");

    // Exact failed skill invocations (stepCallId, errorMessage, executionId/toolCallId)
    const invSection = container.querySelector(
      '[aria-label="具体失败与异常调用明细"]'
    );
    expect(invSection).not.toBeNull();
    expect(invSection!.textContent).toContain("missing wood planks");
    expect(invSection!.textContent).toContain("s2");
    expect(invSection!.textContent).toContain("tc_2");
    expect(invSection!.textContent).toContain("socket dropped during swing");
    expect(invSection!.textContent).toContain("exec_9");
    expect(invSection!.textContent).toContain("target cell is blocked by wall");
    expect(invSection!.textContent).toContain("exec_1");

    // Filter invocations by status = rejected ("拒绝")
    const rejectedFilterBtn = Array.from(
      invSection!.querySelectorAll<HTMLButtonElement>("button")
    ).find((b) => b.textContent?.includes("拒绝"));
    expect(rejectedFilterBtn).toBeDefined();
    act(() => rejectedFilterBtn!.click());
    await flush();
    expect(invSection!.textContent).toContain("missing wood planks");
    expect(invSection!.textContent).not.toContain("target cell is blocked by wall");

    // Reset status filter back to all
    const allStatusBtn = Array.from(
      invSection!.querySelectorAll<HTMLButtonElement>("button")
    ).find((b) => b.textContent?.includes("全部异常"));
    act(() => allStatusBtn!.click());
    await flush();

    // Filter invocations by clicking a Skill button in the per-Skill table
    const skillTable = container.querySelector('[aria-label="按 Skill 统计失败率"]')!;
    const craftSkillBtn = Array.from(
      skillTable.querySelectorAll<HTMLButtonElement>("button")
    ).find((b) => b.textContent?.includes("gridworld.craft.table@1.0.0"));
    expect(craftSkillBtn).toBeDefined();
    act(() => craftSkillBtn!.click());
    await flush();
    expect(invSection!.textContent).toContain("missing wood planks");
    expect(invSection!.textContent).not.toContain("exec_9");

    // Clear selected skill filter
    act(() => craftSkillBtn!.click());
    await flush();

    // Drill down into Run #run-1
    const runStrip = container.querySelector('[aria-label="按 Run 拆分查看 Skill 指标"]')!;
    const run1Btn = Array.from(
      runStrip.querySelectorAll<HTMLButtonElement>("button")
    ).find((b) => b.textContent?.includes("#run-1"));
    expect(run1Btn).toBeDefined();
    act(() => run1Btn!.click());
    await flush();
    await flush();

    expect(metricQueries.some((q) => q.includes("runId=run-1"))).toBe(true);
    expect(container.textContent).toContain("50.0%");
    expect(invSection!.textContent).toContain("target cell is blocked by wall");
    expect(invSection!.textContent).not.toContain("missing wood planks");

    // Switch scope to "current" ("当前运行实例")
    const currentScopeBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button")
    ).find((b) => b.textContent === "当前运行实例");
    expect(currentScopeBtn).toBeDefined();
    act(() => currentScopeBtn!.click());
    await flush();
    await flush();
    expect(metricQueries.some((q) => q.includes("scope=current"))).toBe(true);

    // Disabled collection state renders operator guidance and opens SessionSettingsModal
    collectionEnabled = false;
    const refreshMetricsBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button")
    ).find((b) => b.textContent?.includes("刷新指标"));
    expect(refreshMetricsBtn).toBeDefined();
    act(() => refreshMetricsBtn!.click());
    await flush();
    await flush();

    expect(container.textContent).toContain("未开启采集");
    const openSettingsFromBanner = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button")
    ).find((b) => b.textContent?.includes("前往开启采集"));
    expect(openSettingsFromBanner).toBeDefined();
    act(() => openSettingsFromBanner!.click());
    await flush();
    expect(container.querySelector("dialog")).not.toBeNull();
  });

  it("paginates per-Skill failure rates and failed invocations with selectable page sizes", async () => {
    const manySkills = Array.from({ length: 12 }, (_, idx) => {
      const n = idx + 1;
      const padded = String(n).padStart(2, "0");
      return {
        namespace: "gw",
        skillId: `skill_${padded}`,
        version: "1.0.0",
        kind: "base" as const,
        total: 20 - idx,
        decided: 20 - idx,
        completed: 5,
        failed: 15 - idx,
        rejected: 0,
        unknown: 0,
        cancelled: 0,
        failureCount: 15 - idx,
        failureRate: (15 - idx) / (20 - idx),
        topErrors: [{ code: `err_${padded}`, count: 15 - idx }],
        lastInvokedAt: 10_000 - idx,
        lastFailedAt: 10_000 - idx,
      };
    });
    const manyFailures = Array.from({ length: 14 }, (_, idx) => {
      const n = idx + 1;
      const padded = String(n).padStart(2, "0");
      return {
        id: `inv_${padded}`,
        atMs: 50_000 - idx * 100,
        runId: "run-1",
        executionId: `exec_${padded}`,
        namespace: "gw",
        skillId: n <= 6 ? "skill_01" : "skill_02",
        version: "1.0.0",
        kind: "base" as const,
        source: "execute" as const,
        status: "failed" as const,
        errorCode: "blocked",
        errorMessage: `failure_reason_${padded}`,
      };
    });

    const { services } = createServices({
      respond: (path, method) => {
        if (path.endsWith("/skill-metrics")) {
          return {
            ...skillMetricsSample,
            totalRecorded: 50,
            skills: manySkills,
            failures: manyFailures,
          };
        }
        return sampleBodyFor(path, method);
      },
    });

    await render(<SessionPage sessionKey="alpha" tab="skill-metrics" />, services);

    const skillSection = container.querySelector('[aria-label="按 Skill 统计失败率"]')!;
    const invSection = container.querySelector('[aria-label="具体失败与异常调用明细"]')!;

    // Default page size is 10: page 1 of 2 for both tables
    expect(skillSection.textContent).toContain("gw.skill_01@1.0.0");
    expect(skillSection.textContent).toContain("gw.skill_10@1.0.0");
    expect(skillSection.textContent).not.toContain("gw.skill_11@1.0.0");
    expect(skillSection.textContent).toContain("第 1 / 2 页");

    expect(invSection.textContent).toContain("failure_reason_01");
    expect(invSection.textContent).toContain("failure_reason_10");
    expect(invSection.textContent).not.toContain("failure_reason_11");
    expect(invSection.textContent).toContain("第 1 / 2 页");

    // Navigate per-Skill table to page 2
    const skillNextBtn = skillSection.querySelector<HTMLButtonElement>(
      '[aria-label="按 Skill 统计分页"] button[data-page-action="next"]'
    );
    expect(skillNextBtn).not.toBeNull();
    act(() => skillNextBtn!.click());
    await flush();
    expect(skillSection.textContent).toContain("gw.skill_11@1.0.0");
    expect(skillSection.textContent).toContain("gw.skill_12@1.0.0");
    expect(skillSection.textContent).not.toContain("gw.skill_01@1.0.0");
    expect(skillSection.textContent).toContain("第 2 / 2 页");

    // Filtering while on page 2 clamps back to page 1 without empty table
    const searchInput = skillSection.querySelector<HTMLInputElement>(
      'input[aria-label="搜索统计技能"]'
    )!;
    act(() => setValue(searchInput, "skill_01"));
    await flush();
    expect(skillSection.textContent).toContain("gw.skill_01@1.0.0");
    expect(skillSection.textContent).toContain("第 1 / 1 页");
    act(() => setValue(searchInput, ""));
    await flush();

    // Change failed invocations page size from 10 to 5 (14 items -> 3 pages)
    const invPageSizeSelect = invSection.querySelector<HTMLSelectElement>(
      'select[aria-label="异常调用明细分页每页条数"]'
    );
    expect(invPageSizeSelect).not.toBeNull();
    act(() => {
      invPageSizeSelect!.value = "5";
      invPageSizeSelect!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(invSection.textContent).toContain("failure_reason_05");
    expect(invSection.textContent).not.toContain("failure_reason_06");
    expect(invSection.textContent).toContain("第 1 / 3 页");

    // Navigate invocations to page 2 (items 6..10), then last (page 3), prev (page 2), first (page 1)
    const invPager = invSection.querySelector('[aria-label="异常调用明细分页"]')!;
    const invFirstBtn = invPager.querySelector<HTMLButtonElement>(
      'button[data-page-action="first"]'
    )!;
    const invPrevBtn = invPager.querySelector<HTMLButtonElement>(
      'button[data-page-action="prev"]'
    )!;
    const invNextBtn = invPager.querySelector<HTMLButtonElement>(
      'button[data-page-action="next"]'
    )!;
    const invLastBtn = invPager.querySelector<HTMLButtonElement>(
      'button[data-page-action="last"]'
    )!;

    expect(invFirstBtn.disabled).toBe(true);
    expect(invPrevBtn.disabled).toBe(true);
    expect(invNextBtn.disabled).toBe(false);
    expect(invLastBtn.disabled).toBe(false);

    act(() => invNextBtn.click());
    await flush();
    expect(invSection.textContent).toContain("failure_reason_06");
    expect(invSection.textContent).toContain("failure_reason_10");
    expect(invSection.textContent).not.toContain("failure_reason_05");
    expect(invSection.textContent).toContain("第 2 / 3 页");

    act(() => invLastBtn.click());
    await flush();
    expect(invSection.textContent).toContain("failure_reason_14");
    expect(invSection.textContent).toContain("第 3 / 3 页");
    expect(invNextBtn.disabled).toBe(true);
    expect(invLastBtn.disabled).toBe(true);

    act(() => invPrevBtn.click());
    await flush();
    expect(invSection.textContent).toContain("第 2 / 3 页");

    act(() => invFirstBtn.click());
    await flush();
    expect(invSection.textContent).toContain("failure_reason_01");
    expect(invSection.textContent).toContain("第 1 / 3 页");

    // Change per-Skill page size as well to verify both page-size selectors
    const skillPageSizeSelect = skillSection.querySelector<HTMLSelectElement>(
      'select[aria-label="按 Skill 统计分页每页条数"]'
    )!;
    act(() => {
      skillPageSizeSelect.value = "5";
      skillPageSizeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(skillSection.textContent).toContain("第 1 / 3 页");

    // Change invocations page size to 20 -> all 14 items fit on page 1
    act(() => {
      invPageSizeSelect!.value = "20";
      invPageSizeSelect!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(invSection.textContent).toContain("failure_reason_01");
    expect(invSection.textContent).toContain("failure_reason_14");
    expect(invSection.textContent).toContain("第 1 / 1 页");
  });

  it("shows disabled affect state and agenda queue on the mind tab when affect is off", async () => {
    const { services } = createServices();
    await render(<SessionPage sessionKey="alpha" tab="mind" />, services);

    expect(container.textContent).toContain("当前 Session 未启用情绪认知模块");
    expect(container.querySelector('form[aria-label="控制台情绪数值调节"]')).toBeNull();
    expect(container.textContent).toContain("Explore the northern valley");
    expect(container.textContent).toContain("Check eastern cave entrance");
  });

  it("shows recorded goals below Affect and Agenda and filters workspace lifecycles", async () => {
    const base = { sessionId: "core", revision: 1, updatedAt: 1000 };
    const project = {
      ...base, workspaceId: "ws_project", horizon: "project", lifecycle: "open", goal: "Map the valley",
      milestones: [{ id: "ms_1", status: "deferred", title: "Find the crossing", successCriterion: "A verified route" }],
      constraints: [
        { id: "c1", text: "Stay on the trail", appliesWhen: "Heavy rain", revisitWhen: "Trail reopens" },
        { id: "old-rule", text: "Respect markers" },
      ],
    };
    const active = {
      ...base, workspaceId: "ws_active", horizon: "stage", lifecycle: "open", goal: "Inspect markers",
      exitCriterion: "Three confirmed markers", currentMethod: "Walk the ridge",
      parentWorkspaceId: "ws_project", parentMilestoneId: "ms_1",
      checklist: [{ id: "step_1", status: "done", text: "Check the sign", evidence: "Red mark", note: "Worn paint" }],
      anchors: [{ id: "anc_1", label: "Trailhead", location: "East ridge", note: "Stone gate" }],
      findings: [{ kind: "extracted", statement: "Gate is open" }, { kind: "inferred", statement: "Trail may continue" }],
      uncertainties: ["Unclear distance"], conflicts: ["Maps disagree"],
      detour: { reason: "Seek shelter", resumeAnchorId: "anc_1", note: "Return after dark" },
      needs: [{ resource: "rope", quantity: 2, note: "For descent" }],
    };
    const suspended = {
      ...base, workspaceId: "ws_paused", horizon: "stage", lifecycle: "suspended",
      goal: "Inspect bridge", switchKind: "blocked", switchReason: "Waiting for boards",
    };
    const closed = { ...base, workspaceId: "ws_closed", horizon: "stage", lifecycle: "closed", summary: "Previous survey" };
    let reads = 0;
    const { services } = createServices({ respond: (path, method) => {
      if (!path.endsWith("/workspace")) return sampleBodyFor(path, method);
      reads++;
      return { workspace: active, workspaces: [project, active, suspended, closed] };
    } });
    await render(<SessionPage sessionKey="alpha" tab="mind" />, services);
    const affect = container.querySelector('section[aria-label="情绪状态与调节"]')!;
    const agenda = container.querySelector('section[aria-label="跨阶段议程队列"]')!;
    const section = container.querySelector('section[aria-label="Agent 目标与工作区记录"]');
    expect(section).not.toBeNull();
    expect(section!.querySelector("h2")?.textContent).toBe("目标与工作区记录（Goals & Workspaces）");
    expect(section!.previousElementSibling).toBe(affect.parentElement);
    expect(agenda.parentElement).toBe(affect.parentElement);
    const cards = () => Array.from(section!.querySelectorAll("article"));
    const goals = () => cards().map(card => card.querySelector("h3")?.textContent);
    const filter = (name: string) => Array.from(section!.querySelectorAll("button")).find(button => button.textContent === name)!;
    expect(filter("活跃与挂起").getAttribute("aria-pressed")).toBe("true");
    expect(goals()).toEqual(["Map the valley", "Inspect markers", "Inspect bridge"]);
    const [projectCard, activeCard, suspendedCard] = cards();
    for (const value of ["长期项目", "进行中", "Find the crossing", "A verified route", "已延后", "c1", "Stay on the trail", "Heavy rain", "Trail reopens", "old-rule", "无重评条件"]) {
      expect(projectCard.textContent, value).toContain(value);
    }
    expect(projectCard.textContent?.match(/无重评条件/g)).toHaveLength(1);
    expect(Array.from(section!.querySelectorAll('[aria-label="工作区统计"] .badge'), badge => badge.textContent))
      .toEqual(["长期项目 1", "进行中 2", "已挂起 1", "已关闭 1"]);
    for (const value of ["阶段目标", "当前活跃", "ws_active", "Three confirmed markers", "Walk the ridge", "Check the sign",
      "已完成", "Red mark", "Worn paint", "anc_1", "Trailhead", "East ridge", "Stone gate", "extracted", "Gate is open",
      "inferred", "Trail may continue", "Unclear distance", "Maps disagree", "Seek shelter", "Return after dark", "rope", "For descent"]) {
      expect(activeCard.textContent, value).toContain(value);
    }
    expect(suspendedCard.textContent).toContain("已挂起");
    expect(suspendedCard.textContent).toContain("blocked");
    expect(suspendedCard.textContent).toContain("Waiting for boards");
    act(() => filter("已挂起").click());
    expect(goals()).toEqual(["Inspect bridge"]);
    act(() => filter("全部").click());
    expect(goals()).toEqual(["Map the valley", "Inspect markers", "Inspect bridge", "Previous survey"]);
    expect(cards()[3].textContent).toContain("已关闭");
    expect(reads).toBe(1);
    act(() => Array.from(affect.querySelectorAll("button")).find(button => button.textContent === "刷新")!.click());
    await flush();
    expect(reads).toBe(2);
  });

  it("distinguishes loading, errors, empty filters and legacy workspace records", async () => {
    const { services } = createServices();
    const show = (overrides: Partial<ComponentProps<typeof SessionMindPanel>>) =>
      render(<SessionMindPanel sessionKey="alpha" affectEnabled={false} affect={null} affectLoading={false}
        affectError={undefined} agenda={[]} agendaLoading={false} agendaError={undefined} workspaces={[]}
        workspaceLoading={false} workspaceError={undefined} onRefresh={() => {}} onAffectUpdated={() => {}} {...overrides} />, services);
    await show({ workspaceLoading: true });
    const section = container.querySelector('section[aria-label="Agent 目标与工作区记录"]')!;
    expect(section.querySelector('[role="status"]')?.textContent).toContain("正在读取工作区记录");
    await show({ workspaceError: new Error("workspace unavailable") });
    expect(section.querySelector('[role="alert"]')?.textContent).toContain("workspace unavailable");
    expect(section.textContent).not.toContain("暂无目标与工作区记录");
    await show({});
    expect(section.textContent).toContain("暂无目标与工作区记录");
    await show({
      activeWorkspaceId: "legacy",
      workspaces: [
        { workspaceId: "legacy", sessionId: "core", revision: 1, summary: "Old goal",
          constraints: [{ text: "Legacy rule" }], findings: [{ statement: "Older finding" }] },
        { workspaceId: "unknown", sessionId: "core", revision: 1 },
        { workspaceId: "other", sessionId: "core", revision: 1, lifecycle: "archived", goal: "Old title", summary: "Old summary", switchKind: "operator_import",
          findings: [{ kind: "imported", statement: "Imported note" }] },
      ],
      workspaceError: new Error("Refresh failed"),
    });
    expect(section.textContent).toContain("Old goal");
    expect(section.textContent).toContain("当前活跃");
    expect(section.textContent).toContain("Refresh failed");
    expect(section.textContent).not.toContain("无重评条件");
    const button = (name: string) => Array.from(section.querySelectorAll("button")).find(item => item.textContent === name)!;
    act(() => button("已挂起").click());
    expect(section.textContent).toContain("当前筛选条件下没有工作区");
    act(() => button("全部").click());
    for (const value of ["未记录目标", "状态未知", "archived", "Old title", "Old summary", "imported", "operator_import"]) {
      expect(section.textContent, value).toContain(value);
    }
  });

  it("renders affect state, filters agenda items, and edits affect values on the mind tab", async () => {
    const puts: Array<{ path: string; body: unknown }> = [];
    const { services } = createServices({
      onCall: (path, method, init) => {
        if (method === "PUT") {
          puts.push({
            path,
            body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          });
        }
      },
      respond: (path, method) => {
        if (path.endsWith("/sessions/alpha") && method === "GET") {
          return {
            ...sessionDetailSample,
            spec: { ...sessionDetailSample.spec, affect: { enabled: true } },
            affectStatus: affectStatusSample,
          };
        }
        if (path.endsWith("/sessions/alpha/affect")) {
          if (method === "PUT") {
            return {
              affect: {
                ...affectStatusSample,
                vector: { ...affectStatusSample.vector, frustration: 0.8 },
                labels: ["frustrated"],
                summary: "frustrated (0.80)",
              },
            };
          }
          return { affect: affectStatusSample };
        }
        if (path.endsWith("/sessions/alpha/agenda")) {
          return {
            items: [
              ...agendaListSample.items,
              {
                id: "ag_3",
                text: "Finished old milestone",
                kind: "goal",
                horizon: "soon",
                status: "done",
                attempts: 2,
                createdAt: 500,
                updatedAt: 900,
              },
            ],
          };
        }
        return sampleBodyFor(path, method);
      },
    });
    await render(<SessionPage sessionKey="alpha" tab="mind" />, services);

    expect(container.textContent).toContain("情绪认知已开");
    expect(container.textContent).toContain("curious (0.70)");
    expect(container.textContent).toContain("12 分钟");

    // Filter agenda to closed items only
    const closedFilter = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("已完成/放弃")
    )!;
    act(() => closedFilter.click());
    await flush();
    expect(container.textContent).toContain("Finished old milestone");
    expect(container.textContent).not.toContain("Explore the northern valley");

    // Reject invalid out-of-range affect value before network call
    const frustrationInput = container.querySelector<HTMLInputElement>(
      'input[name="affect-frustration"]'
    )!;
    const frustrationSlider = container.querySelector<HTMLInputElement>(
      'input[aria-label="烦躁 (frustration)滑块"]'
    )!;
    const form = container.querySelector<HTMLFormElement>(
      'form[aria-label="控制台情绪数值调节"]'
    )!;
    act(() => setValue(frustrationInput, ""));
    await flush();
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(container.textContent).toContain("请填写");

    act(() => setValue(frustrationInput, "1.5"));
    await flush();
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(container.textContent).toContain("必须是 0 到 1 之间的有限数字");
    expect(puts).toHaveLength(0);

    // Exercise default fill, revert, slider change, and pending agenda filter
    const defaultsBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "填入默认值"
    )!;
    const revertBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "撤销改动"
    )!;
    act(() => defaultsBtn.click());
    await flush();
    expect(frustrationInput.value).toBe("0.00");
    act(() => revertBtn.click());
    await flush();
    expect(frustrationInput.value).toBe("0.15");

    const pendingFilter = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("进行中与待选")
    )!;
    act(() => pendingFilter.click());
    await flush();
    expect(container.textContent).toContain("Explore the northern valley");
    expect(container.textContent).not.toContain("Finished old milestone");

    // Save valid affect values via slider + PUT /affect
    act(() => setValue(frustrationSlider, "0.8"));
    await flush();
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(puts).toEqual([
      {
        path: "/api/v1/sessions/alpha/affect",
        body: {
          vector: {
            energy: 0.85,
            boredom: 0.25,
            frustration: 0.8,
            satisfaction: 0.5,
            curiosity: 0.7,
          },
        },
      },
    ]);
    expect(container.textContent).toContain("frustrated (0.80)");
  });

  it("displays stalled/reviewDue affect facts and empty agenda state", async () => {
    const { services } = createServices({
      respond: (path, method) => {
        if (path.endsWith("/sessions/alpha") && method === "GET") {
          return {
            ...sessionDetailSample,
            spec: { ...sessionDetailSample.spec, affect: { enabled: true } },
            affectStatus: {
              ...affectStatusSample,
              stalled: true,
              reviewDue: true,
              stalledOnlineMinutes: 18,
              runsSinceLastProgress: 6,
              lastReviewAt: 1_700_000_000_000,
              labels: ["steady"],
              summary: "steady — 18m online / 6 runs without checklist progress",
            },
          };
        }
        if (path.endsWith("/sessions/alpha/affect")) {
          return {
            affect: {
              ...affectStatusSample,
              stalled: true,
              reviewDue: true,
              stalledOnlineMinutes: 18,
              runsSinceLastProgress: 6,
              lastReviewAt: 1_700_000_000_000,
              labels: ["steady"],
              summary: "steady — 18m online / 6 runs without checklist progress",
            },
          };
        }
        if (path.endsWith("/sessions/alpha/agenda")) {
          return { items: [] };
        }
        return sampleBodyFor(path, method);
      },
    });
    await render(<SessionPage sessionKey="alpha" tab="mind" />, services);

    expect(container.textContent).toContain("已停滞");
    expect(container.textContent).toContain("待阶段复盘");
    expect(container.textContent).toContain("暂无议程条目");
  });

  it("toggles affect.enabled in Session settings modal and saves via PUT", async () => {
    const savedBodies: unknown[] = [];
    const { services } = createServices({
      onCall: (path, method, init) => {
        if (method === "PUT" && path.endsWith("/sessions/alpha")) {
          savedBodies.push(
            typeof init?.body === "string" ? JSON.parse(init.body) : undefined
          );
        }
      },
    });
    await render(<SessionPage sessionKey="alpha" />, services);

    const openBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Session 设置"
    )!;
    act(() => openBtn.click());
    await flush();

    const affectCheckbox = container.querySelector<HTMLInputElement>(
      'input[name="affectEnabled"]'
    )!;
    expect(affectCheckbox.checked).toBe(false);
    act(() => affectCheckbox.click());
    await flush();
    expect(affectCheckbox.checked).toBe(true);

    const settingsForm = container.querySelector<HTMLFormElement>(
      "#session-settings-form"
    )!;
    act(() => {
      settingsForm.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true })
      );
    });
    await flush();

    expect(savedBodies).toHaveLength(1);
    expect(savedBodies[0]).toMatchObject({
      revision: 1,
      session: { affect: { enabled: true } },
    });
  });

  it("renders effectiveDriver defaults for sparse spec.driver and preserves sparse driver overrides on unrelated saves", async () => {
    const savedBodies: Array<{ session?: { driver?: Record<string, unknown>; affect?: { enabled: boolean } } }> = [];
    let phase: "running" | "stopped" = "running";
    const sparseDetail = () => ({
      ...sessionDetailSample,
      state: { ...sessionStateSample, phase },
      spec: { ...sessionDetailSample.spec, driver: {} },
      effectiveDriver: {
        idleHeartbeatSeconds: 10,
        reflexEnabled: false,
      },
    });
    const { services } = createServices({
      onCall: (path, method, init) => {
        if (method === "PUT" && path.endsWith("/sessions/alpha")) {
          savedBodies.push(
            typeof init?.body === "string"
              ? (JSON.parse(init.body) as { session?: { driver?: Record<string, unknown>; affect?: { enabled: boolean } } })
              : {}
          );
        }
      },
      respond: (path, method) => {
        if (path.endsWith("/sessions/alpha") && method === "GET") {
          return sparseDetail();
        }
        return sampleBodyFor(path, method);
      },
    });

    // 1. Workspace tab reflects effectiveDriver.reflexEnabled === false.
    await render(<SessionPage sessionKey="alpha" tab="workspace" />, services);
    const reflexSection = container.querySelector(
      'section[aria-label="常备响应（Reflex）"]'
    )!;
    expect(reflexSection.textContent).toContain("常备响应已关闭");

    // 2. Read-only settings modal (while running) renders effectiveDriver values (10 秒 / 关闭).
    const openReadOnlyBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "查看配置"
    )!;
    act(() => openReadOnlyBtn.click());
    await flush();
    const readOnlyModal = container.querySelector("dialog")!;
    expect(readOnlyModal.textContent).toContain("10 秒");
    expect(readOnlyModal.textContent).toContain("关闭");

    // 3. Editable modal (while stopped) prefills effectiveDriver values, yet keeps driver: {} sparse on unrelated save.
    phase = "stopped";
    await render(<SessionPage key="stopped" sessionKey="alpha" />, services);
    const openEditBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Session 设置"
    )!;
    act(() => openEditBtn.click());
    await flush();

    const modal = container.querySelector("dialog")!;
    const numberInputs = Array.from(
      modal.querySelectorAll<HTMLInputElement>('input[type="number"]')
    );
    const heartbeatInput = numberInputs.find((input) => input.min === "0")!;
    const reflexCheckbox = Array.from(
      modal.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    ).find((input) => input.closest("label")?.textContent?.includes("常备响应"))!;
    expect(heartbeatInput.value).toBe("10");
    expect(reflexCheckbox.checked).toBe(false);

    // Toggle only affectEnabled and submit — spec.driver must remain {} (no adapter defaults baked in!).
    const affectCheckbox = modal.querySelector<HTMLInputElement>(
      'input[name="affectEnabled"]'
    )!;
    act(() => affectCheckbox.click());
    await flush();
    const form = modal.querySelector<HTMLFormElement>("#session-settings-form")!;
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(savedBodies).toHaveLength(1);
    expect(savedBodies[0]?.session?.driver).toEqual({});
    expect(savedBodies[0]?.session?.affect).toEqual({ enabled: true });

    // 4. Explicitly editing heartbeat and reflex writes those overrides to session.driver.
    act(() => setValue(heartbeatInput, "25"));
    act(() => reflexCheckbox.click());
    await flush();
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(savedBodies).toHaveLength(2);
    expect(savedBodies[1]?.session?.driver).toEqual({
      idleHeartbeatSeconds: 25,
      reflexEnabled: true,
    });
  });
});

const catalogEntry = {
  packageId: "ludens.gridworld",
  packageVersion: "1.0.0",
  adapterId: "gridworld",
  gameId: "gridworld",
  moduleId: "@ludensagent/gridworld-adapter",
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

  it("renders Session-lifetime average STEH across Session observatory, LLM tab, and Overview even without llmTrace or SSE calls", async () => {
    const persistedSteh = {
      firstAtMs: 0,
      latestSegmentStartAt: 0,
      tailWindowStartAt: 1_440_000,
      sealedWindows: Array.from({ length: 12 }, (_, idx) => {
        const tier = idx % 3;
        return {
          endAt: (idx + 1) * 120_000 - 1,
          actionsPerHour: tier === 0 ? 180 : tier === 1 ? 360 : 900,
          eTokPerHour: tier === 0 ? 480_000 : tier === 1 ? 720_000 : 960_000,
          eTokPerCall: 6_000,
        };
      }),
      tailCalls: [{ at: 1_450_000, eTok: 6_000, operationId: "mcall_tail" }],
      tailActions: [{ at: 1_451_000, count: 1, operationId: "tb_tail" }],
    };
    const detailWithSteh = { ...sessionDetailSample, steh: persistedSteh };
    const { services } = createServices({
      respond: (path) => {
        if (path.endsWith("/sessions")) return { items: [sessionStateSample] };
        if (path.endsWith("/sessions/alpha")) return detailWithSteh;
        if (path.endsWith("/sessions/alpha/runs")) return { items: [] };
        if (path.endsWith("/adapters")) return { items: [catalogEntry] };
        return { items: [] };
      },
    });

    await render(<SessionPage sessionKey="alpha" />, services);
    expect(container.textContent).toContain("平均 / 瞬时 STEH");
    expect(container.textContent).toContain("0.71 M/h");
    expect(container.textContent).toContain("创建至今 12 活跃窗 (正式)");

    await render(<SessionPage sessionKey="alpha" tab="llm" />, services);
    expect(container.textContent).toContain("创建至今平均 STEH");
    expect(container.textContent).toContain("0.71 M/h");

    await render(<OverviewPage />, services);
    expect(container.textContent).toContain("平均 0.71 M/h");
  });

  it("renders STEA and CBI diagnostics from v2.0 telemetry in the LLM panel and Overview", async () => {
    const persistedSteh = {
      firstAtMs: 0,
      latestSegmentStartAt: 0,
      tailWindowStartAt: 1_080_000,
      sealedWindows: Array.from({ length: 9 }, (_, idx) => {
        const tier = idx % 3;
        return {
          endAt: (idx + 1) * 120_000 - 1,
          actionsPerHour: tier === 0 ? 180 : tier === 1 ? 360 : 900,
          eTokPerHour: tier === 0 ? 480_000 : tier === 1 ? 720_000 : 960_000,
          eTokPerCall: 6_000,
          callsPerHour: [100, 110, 120, 130, 140, 150, 160, 170, 180][idx]!,
          runsPerHour: [10, 10, 10, 15, 15, 15, 20, 20, 20][idx]!,
          eTokPerAction: tier === 0 ? 4_000 : tier === 1 ? 6_000 : 8_000,
        };
      }),
      tailCalls: [],
      tailActions: [],
      weights: { hit: 0.02, miss: 1, out: 4, model: "deepseek-flash" },
      breakdown: {
        hitBase: 1,
        hitGrowth: 2,
        missBreak: 3,
        missDelta: 4,
        missTail: 5,
        out: 6,
      },
      epochBalance: {
        epochs: 4,
        observedLength: 12,
        optimalLength: 10,
        balanceIndex: 1.25,
        excessETokPerCall: 3.5,
        breakEvenVsShort5: 20,
        balanceZone: "balanced",
      },
    };
    const detailWithSteh = { ...sessionDetailSample, steh: persistedSteh };
    const { services } = createServices({
      respond: (path) => {
        if (path.endsWith("/sessions")) return { items: [sessionStateSample] };
        if (path.endsWith("/sessions/alpha")) return detailWithSteh;
        if (path.endsWith("/sessions/alpha/runs")) return { items: [] };
        if (path.endsWith("/adapters")) return { items: [catalogEntry] };
        return { items: [] };
      },
    });

    await render(<SessionPage sessionKey="alpha" tab="llm" />, services);
    expect(container.textContent).toContain("STEA (单动作)");
    expect(container.textContent).toContain("5.90 k/act");
    expect(container.textContent).toContain("缓存平衡 CBI");
    expect(container.textContent).toContain("1.25 (平衡)");

    await render(<OverviewPage />, services);
    const stehTab = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "STEH"
    );
    expect(stehTab).toBeDefined();
    act(() => {
      stehTab!.click();
    });
    await flush();
    expect(container.textContent).toContain("STEA 5.90 k/act");
    expect(container.textContent).toContain("Calls/h 140");
    expect(container.textContent).toContain("AvgRL 9.3");
    expect(container.textContent).toContain("CBI 1.25");
    expect(container.textContent).toContain("平衡");
    expect(container.textContent).toContain("K/K* 1.20");
  });

  it("degrades STEA and CBI diagnostics to dashes when v2.0 telemetry is absent", async () => {
    const persistedSteh = {
      firstAtMs: 0,
      latestSegmentStartAt: 0,
      tailWindowStartAt: 240_000,
      sealedWindows: [
        {
          endAt: 120_999,
          actionsPerHour: 180,
          eTokPerHour: 480_000,
          eTokPerCall: 6_000,
        },
      ],
      tailCalls: [],
      tailActions: [],
    };
    const detailWithSteh = { ...sessionDetailSample, steh: persistedSteh };
    const { services } = createServices({
      respond: (path) => {
        if (path.endsWith("/sessions")) return { items: [sessionStateSample] };
        if (path.endsWith("/sessions/alpha")) return detailWithSteh;
        if (path.endsWith("/sessions/alpha/runs")) return { items: [] };
        if (path.endsWith("/adapters")) return { items: [catalogEntry] };
        return { items: [] };
      },
    });

    const kpiValue = (label: string): string | undefined => {
      const labelElement = Array.from(container.querySelectorAll("span")).find(
        (element) => element.textContent === label
      );
      return labelElement?.parentElement?.querySelector("strong")?.textContent ??
        undefined;
    };

    await render(<SessionPage sessionKey="alpha" tab="llm" />, services);
    expect(kpiValue("STEA (单动作)")).toBe("—");
    expect(kpiValue("缓存平衡 CBI")).toBe("—");

    await render(<OverviewPage />, services);
    const stehTab = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "STEH"
    );
    expect(stehTab).toBeDefined();
    act(() => {
      stehTab!.click();
    });
    await flush();
    expect(container.textContent).not.toContain("CBI");
  });

  it("gates LLM trace and skill-metrics tabs behind developer mode while keeping LLM cost tab accessible", async () => {
    const { services } = createServices({ developerMode: false });

    await render(<SessionPage sessionKey="alpha" tab="usage" />, services);
    const navLinks = Array.from(container.querySelectorAll("nav a")).map((a) =>
      a.textContent?.trim()
    );
    expect(navLinks.some((t) => t?.includes("LLM 费用"))).toBe(true);
    expect(navLinks.some((t) => t?.includes("LLM 追踪"))).toBe(false);
    expect(navLinks.some((t) => t?.includes("Skill 异常统计"))).toBe(false);
    expect(container.textContent).toContain("参考预估总费用");
    expect(container.textContent).toContain("不记录完整提示词与模型回复");
    expect(container.textContent).not.toContain("STEH");

    await render(<SessionPage sessionKey="alpha" />, services);
    expect(container.textContent).toContain("LLM 参考费用");
    expect(container.textContent).not.toContain("STEH");

    await render(<SessionPage sessionKey="alpha" tab="llm" />, services);
    expect(container.textContent).toContain("LLM 完整请求追踪属于开发者模式");

    await render(<SessionPage sessionKey="alpha" tab="skill-metrics" />, services);
    expect(container.textContent).toContain("Skill 异常统计属于开发者模式");
  });

  it("allows sending operator messages while a Run is active with interrupt: true", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    const { services } = createServices({
      onCall: (path, method, init) => {
        if (path.endsWith("/sessions/alpha/messages") && method === "POST" && init?.body !== undefined) {
          sentPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        }
      },
      respond: (path, method) => {
        if (path.endsWith("/sessions/alpha") && method === "GET") {
          return {
            ...sessionDetailSample,
            state: { ...sessionStateSample, phase: "running" },
            counters: {
              runsThisWindow: 3,
              activeRun: { runId: "run-active-99", turnId: "turn-99" },
              openExecutions: 0,
            },
          };
        }
        if (path.endsWith("/sessions/alpha/messages") && method === "POST") {
          return {
            accepted: true,
            trigger: "user_input",
            annotation: "operator_message",
            interruptedRunId: "run-active-99",
          };
        }
        if (path.endsWith("/sessions/alpha/runs")) return { items: [] };
        return { items: [], workspace: null };
      },
    });

    await render(<SessionPage sessionKey="alpha" />, services);
    const input = container.querySelector<HTMLInputElement>('input[name="message"]');
    expect(input).not.toBeNull();
    expect(input!.disabled).toBe(false);

    const submitButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("中断并发送")
    );
    expect(submitButton).toBeDefined();
    expect(submitButton!.disabled).toBe(false);

    act(() => {
      setValue(input!, "先回基地补充食物");
    });
    const form = input!.closest("form")!;
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(sentPayloads).toEqual([
      { content: "先回基地补充食物", interrupt: true },
    ]);
    expect(container.textContent).toContain("已中断 Run #");
  });

  it("places Workspace above Reflexes on the workspace tab, renders human-readable IR and reflex__design jobs, and paginates multi-item lists at 10 per page", async () => {
    const workspaces = Array.from({ length: 12 }, (_, idx) => ({
      workspaceId: `ws_${idx + 1}`,
      sessionId: "ses_1",
      revision: 1,
      horizon: idx === 0 ? ("project" as const) : ("stage" as const),
      lifecycle: "open",
      goal: `Workspace Goal #${idx + 1}`,
      ...(idx === 0
        ? {
            findings: Array.from({ length: 12 }, (__, fIdx) => ({
              statement: `Finding Entry #${fIdx + 1}`,
              kind: "extracted",
            })),
          }
        : {}),
    }));

    const orders = Array.from({ length: 12 }, (_, idx) => ({
      id: `ord_${idx + 1}`,
      eventType: idx === 0 ? "player.hurt" : "entity.approached",
      conditions:
        idx === 0
          ? [
              { field: "payload.health", op: "lt", value: 16 },
              { field: "payload.sourceEntityId", op: "exists", value: true },
            ]
          : [],
      program: {
        format: "ludens.skill-ir",
        schemaVersion: 1,
        root: {
          type: "sequence",
          steps: [
            {
              type: "call",
              callId: `equip_${idx + 1}`,
              target: {
                namespace: "game.ns",
                skillId: "item.equip",
                version: "1.0.1",
              },
              inputs: {
                item: { type: "literal", value: "stone_sword" },
              },
            },
            {
              type: "call",
              callId: `retreat_${idx + 1}`,
              target: {
                namespace: "game.ns",
                skillId: "move.retreat",
                version: "1.0.1",
              },
              inputs: {
                fromEntityId: {
                  type: "ref",
                  source: "input",
                  path: ["payload", "sourceEntityId"],
                },
                maxDurationMs: { type: "literal", value: 6000 },
              },
            },
          ],
        },
      },
      summarySkills: ["item.equip", "move.retreat"],
      interruptActive: idx === 0,
      note: `Reflex Note #${idx + 1}`,
      createdAt: 1_000,
      expiresAt: Date.now() + 3_600_000,
      maxTriggers: 30,
      cooldownSeconds: 8,
      triggerCount: idx === 0 ? 5 : 0,
      preemptedCount: idx === 0 ? 1 : 0,
      rejectedCount: idx === 0 ? 2 : 0,
    }));

    const designJobs = Array.from({ length: 11 }, (_, idx) => ({
      jobId: `rflxdes_${idx + 1}`,
      sessionId: "ses_1",
      intent: `Design Intent #${idx + 1}`,
      status: idx === 1 ? "cannot_fulfill" : "completed",
      attempts: 2,
      createdAt: 1_000 + idx * 10,
      updatedAt: 2_000 + idx * 10,
      completedAt: 2_000 + idx * 10,
      summary: `Compiler Summary #${idx + 1}`,
      ...(idx === 1
        ? { missingFacts: ["missing shield"] }
        : { mountedOrderIds: [`ord_${idx + 1}`] }),
    }));

    const { services } = createServices({
      respond: (path, method) => {
        if (path.endsWith("/workspace")) {
          return { workspace: workspaces[0], workspaces };
        }
        if (path.endsWith("/reflexes")) {
          return { items: orders };
        }
        if (path.endsWith("/reflex-activity")) {
          return { designJobs };
        }
        return sampleBodyFor(path, method);
      },
    });

    await render(<SessionPage sessionKey="alpha" tab="workspace" />, services);

    const workspaceSection = container.querySelector(
      'section[aria-label="Agent 工作区"]'
    )!;
    const driverSection = container.querySelector(
      'section[aria-label="Driver 运行状态"]'
    )!;
    const reflexSection = container.querySelector(
      'section[aria-label="常备响应（Reflex）"]'
    )!;
    const designJobsSection = container.querySelector(
      'section[aria-label="后台反射编译任务"]'
    )!;

    expect(workspaceSection).not.toBeNull();
    expect(driverSection).not.toBeNull();
    expect(reflexSection).not.toBeNull();
    expect(designJobsSection).not.toBeNull();

    // Layout order: Workspace on top -> Driver -> Reflexes -> Reflex Design Jobs below
    expect(
      workspaceSection.compareDocumentPosition(driverSection) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      driverSection.compareDocumentPosition(reflexSection) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      reflexSection.compareDocumentPosition(designJobsSection) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    // Workspace outer list pagination (10 per page) AND inner findings list pagination (10 per page)
    expect(workspaceSection.textContent).toContain("Workspace Goal #1");
    expect(workspaceSection.textContent).toContain("Workspace Goal #10");
    expect(workspaceSection.textContent).not.toContain("Workspace Goal #11");
    expect(workspaceSection.textContent).toContain("Finding Entry #10");
    expect(workspaceSection.textContent).not.toContain("Finding Entry #11");

    const wsNavs = Array.from(
      workspaceSection.querySelectorAll('[role="navigation"]')
    );
    const innerFindingsNext = Array.from(
      wsNavs[0]!.querySelectorAll("button")
    ).find((b) => b.textContent === "下一页")!;
    act(() => innerFindingsNext.click());
    expect(workspaceSection.textContent).toContain("Finding Entry #11");
    expect(workspaceSection.textContent).toContain("Finding Entry #12");
    expect(workspaceSection.textContent).not.toContain("Finding Entry #10");

    const outerWsNext = Array.from(
      wsNavs[1]!.querySelectorAll("button")
    ).find((b) => b.textContent === "下一页")!;
    act(() => outerWsNext.click());
    expect(workspaceSection.textContent).toContain("Workspace Goal #11");
    expect(workspaceSection.textContent).toContain("Workspace Goal #12");
    expect(workspaceSection.textContent).not.toContain("Workspace Goal #2");

    // Human-readable IR & trigger conditions in Reflex section
    for (const phrase of [
      "Reflex Note #1",
      "事件数据 health 小于 16",
      "事件数据 sourceEntityId 存在",
      "步骤 1 · 调用技能",
      "执行技能 item.equip（步骤标识：equip_1）",
      "步骤 2 · 调用技能",
      "执行技能 move.retreat（步骤标识：retreat_1）",
      "触发事件的 sourceEntityId",
      "6000（6 秒）",
      "可打断当前动作",
      "触发 5/30",
    ]) {
      expect(reflexSection.textContent, phrase).toContain(phrase);
    }

    // Reflex list pagination (10 items per page)
    expect(reflexSection.textContent).toContain("Reflex Note #10");
    expect(reflexSection.textContent).not.toContain("Reflex Note #11");
    const reflexNext = Array.from(
      reflexSection.querySelectorAll<HTMLButtonElement>('[role="navigation"] button')
    ).find((b) => b.textContent === "下一页")!;
    act(() => reflexNext.click());
    expect(reflexSection.textContent).toContain("Reflex Note #11");
    expect(reflexSection.textContent).toContain("Reflex Note #12");
    expect(reflexSection.textContent).not.toContain("Reflex Note #2");

    // reflex__design jobs section + 10-per-page pagination
    expect(designJobsSection.textContent).toContain("Design Intent #1");
    expect(designJobsSection.textContent).toContain("前置条件不足");
    expect(designJobsSection.textContent).toContain("missing shield");
    expect(designJobsSection.textContent).toContain("Design Intent #10");
    expect(designJobsSection.textContent).not.toContain("Design Intent #11");
    const jobNext = Array.from(
      designJobsSection.querySelectorAll<HTMLButtonElement>('[role="navigation"] button')
    ).find((b) => b.textContent === "下一页")!;
    act(() => jobNext.click());
    expect(designJobsSection.textContent).toContain("Design Intent #11");
    expect(designJobsSection.textContent).not.toContain("Design Intent #2");
  });

  it("degrades gracefully when /reflex-activity returns 404 on an un-restarted backend", async () => {
    const { services } = createServices({
      respond: (path, method) => {
        if (path.endsWith("/reflexes")) {
          return {
            items: [
              {
                id: "ord_live",
                eventType: "player.hurt",
                note: "Live retreat reflex",
                createdAt: 1,
                expiresAt: Date.now() + 60_000,
                maxTriggers: 10,
                cooldownSeconds: 5,
                triggerCount: 1,
              },
            ],
          };
        }
        if (path.endsWith("/reflex-activity")) {
          return new Response(
            JSON.stringify({
              error: { code: "not_found", message: "route not found" },
            }),
            { status: 404, headers: { "content-type": "application/json" } }
          );
        }
        return sampleBodyFor(path, method);
      },
    });

    await render(<SessionPage sessionKey="alpha" tab="workspace" />, services);
    const reflexSection = container.querySelector(
      'section[aria-label="常备响应（Reflex）"]'
    )!;
    const designJobsSection = container.querySelector(
      'section[aria-label="后台反射编译任务"]'
    )!;
    expect(reflexSection.textContent).toContain("Live retreat reflex");
    expect(designJobsSection.querySelector('[role="alert"]')).toBeNull();
  });
});
