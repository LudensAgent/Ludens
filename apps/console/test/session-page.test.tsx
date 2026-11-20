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
} = {}): { services: ConsoleServices; stream: StreamStore } {
  const api = createApiClient({
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const path = url.split("?", 2)[0] ?? "";
      const method = init?.method ?? "GET";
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
