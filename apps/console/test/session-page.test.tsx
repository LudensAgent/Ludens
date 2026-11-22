// @vitest-environment jsdom
import { StrictMode, act, type ReactNode } from "react";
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
