// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useResource } from "@ludensagent/console/api/use-resource";
import { newWriteKey, useAction, type ActionController } from "@ludensagent/console/pages/use-action";
import { useConsole } from "@ludensagent/console/console-context";
import {
  createStreamStore,
  type EventSourceLike,
  type StreamStore,
} from "@ludensagent/console/stream/store";
import { useGapReload } from "@ludensagent/console/stream/use-gap-reload";
import { useStreamSnapshot } from "@ludensagent/console/stream/use-stream";

const globalWithAct = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
globalWithAct.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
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
  });
}

function ResourceView({
  load,
  version = 0,
}: {
  readonly load: (signal: AbortSignal) => Promise<string>;
  readonly version?: number;
}) {
  const resource = useResource(load, [version]);
  return (
    <div>
      <span data-testid="data">{resource.data ?? "-"}</span>
      <span data-testid="error">
        {resource.error === undefined
          ? "-"
          : resource.error instanceof Error
            ? resource.error.message
            : String(resource.error)}
      </span>
      <span data-testid="loading">{resource.loading ? "loading" : "done"}</span>
      <button type="button" onClick={resource.reload}>
        reload
      </button>
    </div>
  );
}

function text(testId: string): string | null {
  return container.querySelector(`[data-testid="${testId}"]`)?.textContent ?? null;
}

describe("useResource", () => {
  it("loads data and clears the loading flag", async () => {
    act(() => {
      root.render(<ResourceView load={async () => "value"} />);
    });
    expect(text("loading")).toBe("loading");
    await flush();
    expect(text("data")).toBe("value");
    expect(text("error")).toBe("-");
    expect(text("loading")).toBe("done");
  });

  it("keeps previous data when a reload fails", async () => {
    let fail = false;
    const load = async (): Promise<string> => {
      if (fail) {
        throw new Error("boom");
      }
      return "first";
    };
    act(() => {
      root.render(<ResourceView load={load} />);
    });
    await flush();
    expect(text("data")).toBe("first");

    fail = true;
    act(() => {
      container.querySelector("button")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );
    });
    await flush();
    expect(text("data")).toBe("first");
    expect(text("error")).toBe("boom");
    expect(text("loading")).toBe("done");
  });

  it("aborts the in-flight read on unmount", async () => {
    let signal: AbortSignal | undefined;
    act(() => {
      root.render(
        <ResourceView
          load={(nextSignal) => {
            signal = nextSignal;
            return new Promise(() => undefined);
          }}
        />
      );
    });
    expect(signal?.aborted).toBe(false);
    act(() => root.unmount());
    expect(signal?.aborted).toBe(true);
    root = createRoot(container);
  });

  it("ignores a resolution that arrives after unmount", async () => {
    let resolveLoad: ((value: string) => void) | undefined;
    act(() => {
      root.render(
        <ResourceView
          load={() =>
            new Promise<string>((resolve) => {
              resolveLoad = resolve;
            })
          }
        />
      );
    });
    act(() => root.unmount());
    act(() => resolveLoad?.("late"));
    await flush();
    expect(container.textContent).not.toContain("late");
    root = createRoot(container);
  });

  it("aborts the previous read when its dependencies change", async () => {
    const signals: AbortSignal[] = [];
    const load = (signal: AbortSignal): Promise<string> => {
      signals.push(signal);
      return new Promise(() => undefined);
    };
    act(() => {
      root.render(<ResourceView load={load} version={1} />);
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    act(() => {
      root.render(<ResourceView load={load} version={2} />);
    });
    expect(signals).toHaveLength(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
  });

  it("reports a non-abort DOM exception", async () => {
    act(() => {
      root.render(
        <ResourceView
          load={async () => {
            throw new DOMException("quota exceeded", "QuotaExceededError");
          }}
        />
      );
    });
    await flush();
    expect(text("error")).toContain("quota exceeded");
    expect(text("loading")).toBe("done");
  });

  it("ignores an abort rejection without publishing an error", async () => {
    act(() => {
      root.render(
        <ResourceView
          load={(signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => {
                reject(new DOMException("aborted", "AbortError"));
              });
            })
          }
        />
      );
    });
    act(() => root.unmount());
    await flush();
    expect(container.textContent).not.toContain("aborted");
    root = createRoot(container);
  });
});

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

function StreamView({ store }: { readonly store: StreamStore }) {
  const snapshot = useStreamSnapshot(store);
  return (
    <span data-testid="stream">
      {snapshot.status}:{snapshot.events.length}:{snapshot.lastEventId}
    </span>
  );
}

describe("useStreamSnapshot", () => {
  it("re-renders from immutable snapshots", async () => {
    let source: FakeSource | undefined;
    const store = createStreamStore({
      issueTicket: async () => ({ ticket: "t", expiresAt: 1, sessions: ["alpha"] }),
      createEventSource: () => {
        source = new FakeSource();
        return source;
      },
      clock: () => 1,
    });
    act(() => {
      root.render(<StreamView store={store} />);
    });
    await act(async () => {
      store.start(["alpha"]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(text("stream")).toBe("connecting:0:0");

    act(() => {
      source!.onopen?.(new Event("open"));
      source!.emit("run.started", 3, { runId: "run-3" });
    });
    expect(text("stream")).toBe("open:1:3");
    act(() => store.stop());
    expect(text("stream")).toBe("idle:0:0");
  });
});

function GapView({
  store,
  reload,
}: {
  readonly store: StreamStore;
  readonly reload: () => void;
}) {
  useGapReload(store, reload);
  return <span>gap</span>;
}

describe("useGapReload", () => {
  it("reloads on a new gap and not on ordinary events", async () => {
    let source: FakeSource | undefined;
    const store = createStreamStore({
      issueTicket: async () => ({ ticket: "t", expiresAt: 1, sessions: ["alpha"] }),
      createEventSource: () => {
        source = new FakeSource();
        return source;
      },
      clock: () => 1,
    });
    const reload = vi.fn();
    act(() => {
      root.render(<GapView store={store} reload={reload} />);
    });
    await act(async () => {
      store.start(["alpha"]);
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      source!.emit("gap", 5, { since: 2, reason: "buffer_overflow" });
    });
    expect(reload).toHaveBeenCalledTimes(1);

    act(() => {
      source!.emit("run.started", 6, { runId: "run-6" });
    });
    expect(reload).toHaveBeenCalledTimes(1);

    act(() => {
      source!.emit("gap", 7, { since: 6, reason: "buffer_overflow" });
    });
    expect(reload).toHaveBeenCalledTimes(2);
    act(() => store.stop());
  });
});

function ActionProbe({
  onReady,
}: {
  readonly onReady: (controller: ActionController) => void;
}) {
  const action = useAction();
  useEffect(() => {
    onReady(action);
  }, [action, onReady]);
  return <span>{action.busy ? "busy" : "idle"}</span>;
}

describe("useAction", () => {
  it("creates write keys with a fallback when randomUUID is unavailable", () => {
    expect(newWriteKey()).toMatch(/^[0-9a-f-]{36}$/);
    vi.stubGlobal("crypto", undefined);
    try {
      expect(newWriteKey()).toMatch(/^console-\d+-[0-9a-f]+$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("tracks success, failure, duplicate submits and clearing", async () => {
    let controller: ActionController | undefined;
    act(() => {
      root.render(<ActionProbe onReady={(next) => { controller = next; }} />);
    });
    expect(controller).toBeDefined();

    let result: string | undefined;
    await act(async () => {
      result = await controller!.run(async () => "value");
    });
    expect(result).toBe("value");
    expect(controller!.error).toBeUndefined();

    await act(async () => {
      await controller!.run(async () => {
        throw new Error("boom");
      });
    });
    expect(controller!.error).toBeInstanceOf(Error);
    act(() => controller!.clearError());
    expect(controller!.error).toBeUndefined();

    let release: ((value: string) => void) | undefined;
    let second: string | undefined;
    await act(async () => {
      const first = controller!.run(
        () =>
          new Promise<string>((resolve) => {
            release = resolve;
          })
      );
      second = await controller!.run(async () => "duplicate");
      release?.("first");
      await first;
    });
    expect(second).toBeUndefined();
    expect(controller!.busy).toBe(false);
  });
});

describe("useConsole", () => {
  it("fails loudly outside the provider", () => {
    function Probe() {
      try {
        useConsole();
        return <span>inside</span>;
      } catch (error) {
        return <span>{error instanceof Error ? error.message : "unknown"}</span>;
      }
    }
    act(() => {
      root.render(<Probe />);
    });
    expect(container.textContent).toContain("ConsoleProvider");
  });
});
