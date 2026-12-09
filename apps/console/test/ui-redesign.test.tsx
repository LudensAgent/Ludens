// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "@ludensagent/console/api/client";
import { createAuthStore } from "@ludensagent/console/auth/store";
import { AreaSparkline, InteractiveAreaChart, InteractiveBarChart } from "@ludensagent/console/charts";
import { CommandPalette } from "@ludensagent/console/command-palette";
import { ConsoleProvider, type ConsoleServices } from "@ludensagent/console/console-context";
import { createStreamStore } from "@ludensagent/console/stream/store";
import { ToastProvider, useToast, type ToastTone } from "@ludensagent/console/toast";
import { Badge, CopyButton, EmptyState, ErrorNote, JsonBlock, Modal, PageHeader } from "@ludensagent/console/ui";
import { sessionStateSample } from "./api-samples";

const globalWithAct = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
globalWithAct.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("interactive SVG charts", () => {
  it("renders stacked bars, hover/focus/blur tooltips, and handles shrinking rows", () => {
    function ChartHarness() {
      const [rows, setRows] = useState([
        { id: "c1", label: "01:02", value: 1_500_000, hit: 1_200_000, miss: 300_000 },
        { id: "c2", label: "01:05", value: 12_000, hit: 0, miss: 12_000 },
        { id: "c3", value: 8_000, hit: 8_000, miss: 0 },
      ]);
      return (
        <>
          <button type="button" onClick={() => setRows(rows.slice(0, 1))}>
            shrink
          </button>
          <InteractiveBarChart
            unit="输入 token"
            legend={["缓存命中", "缓存未命中"]}
            rows={rows}
            dataLabel="用量数据"
            empty="无数据"
          />
        </>
      );
    }

    act(() => {
      root.render(<ChartHarness />);
    });

    const groups = () => container.querySelectorAll("g.chart-bar-group");
    expect(groups()).toHaveLength(3);
    expect(container.textContent).toContain("1.5M");

    act(() => {
      groups()[2]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(container.textContent).toContain("命中 100%");

    // Shrinking rows below hovered index safely clears tooltip instead of dimming all bars.
    act(() => {
      container.querySelector("button")!.click();
    });
    expect(container.querySelector(".chart-tooltip-card")).toBeNull();

    // Focus + blur resets hover state.
    act(() => {
      groups()[0]!.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    expect(container.textContent).toContain("命中 80%");
    act(() => {
      groups()[0]!.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(container.querySelector(".chart-tooltip-card")).toBeNull();

    // Mouseleave on container clears hover.
    act(() => {
      groups()[0]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(container.querySelector(".chart-tooltip-card")).not.toBeNull();
    act(() => {
      container.querySelector(".chart-svg-wrap")!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expect(container.querySelector(".chart-tooltip-card")).toBeNull();
  });

  it("renders smooth InteractiveAreaChart with floating tooltip, secondary dashed series, and accents", () => {
    function AreaHarness() {
      const [rows, setRows] = useState([
        { id: "a1", label: "01:00", value: 12_500, hit: 9_000, miss: 3_500 },
        { id: "a2", label: "01:04", value: 24_000, hit: 18_000, miss: 6_000 },
        { id: "a3", value: 19_200, hit: 15_360, miss: 3_840 },
      ]);
      return (
        <>
          <button type="button" onClick={() => setRows(rows.slice(0, 1))}>
            shrink-area
          </button>
          <InteractiveAreaChart
            unit="输入 token"
            legend={["输入 token", "缓存命中"]}
            rows={rows}
            dataLabel="用量趋势"
            empty="暂无用量"
            accent="sky"
          />
          <InteractiveAreaChart
            unit="分"
            legend={[]}
            rows={Array.from({ length: 10 }, (_, idx) => ({
              id: `p-${idx + 1}`,
              label: `#${idx + 1}`,
              value: (idx + 1) * 1.5,
            }))}
            dataLabel="延迟曲线"
            empty="无数据"
            accent="emerald"
          />
          <InteractiveAreaChart
            unit="%"
            legend={[]}
            rows={[]}
            dataLabel="空曲线"
            empty="暂无曲线样本"
            accent="coral"
          />
        </>
      );
    }

    act(() => {
      root.render(<AreaHarness />);
    });

    const points = () => container.querySelectorAll("g.chart-point-group");
    expect(points()).toHaveLength(13);
    expect(container.textContent).toContain("24.0k");
    expect(container.textContent).toContain("暂无曲线样本");

    // Hover first point -> floating tooltip anchored to right side.
    act(() => {
      points()[0]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(container.querySelector(".chart-tooltip-card")?.getAttribute("data-side")).toBe("right");

    // Hover third point on sky area chart -> floating tooltip anchored to left side with hit rate.
    act(() => {
      points()[2]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const tip = container.querySelector(".chart-tooltip-card");
    expect(tip?.textContent).toContain("命中 80%");
    expect(tip?.getAttribute("data-side")).toBe("left");

    // Verify contiguous midpoint hit-target bands stay strictly within [padLeft=48, padLeft+plotW=498]
    const skyRects = Array.from(points()).slice(0, 3).map((g) => {
      const rect = g.querySelector("rect")!;
      return { x: Number(rect.getAttribute("x")), w: Number(rect.getAttribute("width")) };
    });
    expect(skyRects[0]!.x).toBeCloseTo(48, 1);
    expect(skyRects[0]!.x + skyRects[0]!.w).toBeCloseTo(skyRects[1]!.x, 1);
    expect(skyRects[1]!.x + skyRects[1]!.w).toBeCloseTo(skyRects[2]!.x, 1);
    expect(skyRects[2]!.x + skyRects[2]!.w).toBeCloseTo(498, 1);

    // Shrink rows to 1 point -> out-of-range hovered index clears tooltip cleanly.
    act(() => {
      container.querySelector("button")!.click();
    });
    expect(container.querySelector(".chart-tooltip-card")).toBeNull();

    // Focus, blur, and mouseleave on remaining point.
    act(() => {
      points()[0]!.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    expect(container.querySelector(".chart-tooltip-card")?.textContent).toContain("12,500");
    act(() => {
      points()[0]!.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(container.querySelector(".chart-tooltip-card")).toBeNull();
    act(() => {
      points()[0]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    act(() => {
      container.querySelector(".chart-svg-wrap")!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expect(container.querySelector(".chart-tooltip-card")).toBeNull();
  });

  it("renders single-series cyan latency chart with decimal values and empty states", () => {
    act(() => {
      root.render(
        <>
          <InteractiveBarChart
            unit="秒"
            legend={[]}
            rows={Array.from({ length: 12 }, (_, idx) => ({
              id: `r-${idx + 1}`,
              label: `#${idx + 1}`,
              value: idx === 0 ? 1.25 : 2.5,
            }))}
            dataLabel="耗时数据"
            empty="暂无已完成的 Run。"
            accent="cyan"
          />
          <InteractiveBarChart
            unit="秒"
            legend={[]}
            rows={[]}
            dataLabel="空耗时"
            empty="暂无已完成的 Run。"
          />
          <AreaSparkline samples={[]} />
        </>
      );
    });
    const firstBar = container.querySelector("g.chart-bar-group")!;
    act(() => {
      firstBar.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(container.textContent).toContain("1.25 秒");
    expect(container.textContent).toContain("暂无已完成的 Run。");
    expect(container.textContent).toContain("暂无样本");
  });

  it("adapts SVG viewBox 1:1 via ResizeObserver across empty-to-populated and resize transitions", () => {
    const callbacks = new Map<Element, ResizeObserverCallback>();
    const disconnect = vi.fn();
    class FakeResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        callbacks.set(target, this.cb);
      }
      unobserve() {}
      disconnect() {
        disconnect();
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    function ResponsiveHarness() {
      const [populated, setPopulated] = useState(false);
      const rows = populated
        ? Array.from({ length: 10 }, (_, idx) => ({
            id: `r${idx + 1}`,
            label: `#${idx + 1}`,
            value: idx + 1.2,
          }))
        : [];
      return (
        <>
          <button type="button" onClick={() => setPopulated(true)}>
            populate
          </button>
          <InteractiveAreaChart
            unit="token"
            legend={[]}
            rows={rows}
            dataLabel="自适应面积图"
            empty="空"
          />
          <InteractiveBarChart
            unit="秒"
            legend={[]}
            rows={rows}
            dataLabel="自适应柱图"
            empty="空"
            accent="lavender"
          />
        </>
      );
    }

    try {
      act(() => {
        root.render(<ResponsiveHarness />);
      });
      expect(callbacks.size).toBe(0);

      // Populate rows -> ResizeObserver attaches to both newly mounted chart wrappers.
      act(() => {
        container.querySelector("button")!.click();
      });
      const wraps = container.querySelectorAll(".chart-svg-wrap");
      expect(wraps).toHaveLength(2);
      expect(callbacks.size).toBe(2);

      // Trigger wide resize (840x260) and narrow resize (300x175).
      const areaWrap = wraps[0]!;
      const barWrap = wraps[1]!;
      const fireResize = (el: Element, width: number, height: number) => {
        const cb = callbacks.get(el)!;
        act(() => {
          cb([{ contentRect: { width, height } } as ResizeObserverEntry], {} as ResizeObserver);
        });
      };

      fireResize(areaWrap, 840, 260);
      fireResize(barWrap, 300, 175);
      // Duplicate size, zero width/height, and empty entries are ignored cleanly.
      fireResize(areaWrap, 840, 260);
      fireResize(areaWrap, 0, 200);
      fireResize(areaWrap, 300, 0);
      act(() => {
        callbacks.get(areaWrap)!([], {} as ResizeObserver);
      });

      const svgs = container.querySelectorAll("svg.chart-svg");
      expect(svgs[0]!.getAttribute("viewBox")).toBe("0 0 840 260");
      expect(svgs[1]!.getAttribute("viewBox")).toBe("0 0 300 175");

      // Post-resize hit-target bands stay strictly within [padLeft=48, width-padRight=818].
      const areaGroups = svgs[0]!.querySelectorAll("g.chart-point-group");
      const firstBand = areaGroups[0]!.querySelector("rect")!;
      const lastBand = areaGroups[areaGroups.length - 1]!.querySelector("rect")!;
      expect(Number(firstBand.getAttribute("x"))).toBeCloseTo(48, 1);
      expect(Number(lastBand.getAttribute("x")) + Number(lastBand.getAttribute("width"))).toBeCloseTo(818, 1);
      // Rightmost area label anchors "end" to prevent right-edge SVG clipping.
      expect(areaGroups[areaGroups.length - 1]!.querySelector("text")?.getAttribute("text-anchor")).toBe("end");

      // Narrow 300px bar chart (plotW=240, 10 rows): penultimate label #9 is skipped so #10 never collides.
      const barLabels = Array.from(svgs[1]!.querySelectorAll("g.chart-bar-group text")).map(
        (node) => node.textContent
      );
      expect(barLabels).toContain("#1");
      expect(barLabels).toContain("#10");
      expect(barLabels).not.toContain("#9");

      // Narrow clamp floors at 160x160.
      fireResize(barWrap, 120, 90);
      expect(svgs[1]!.getAttribute("viewBox")).toBe("0 0 160 160");

      act(() => {
        root.unmount();
      });
      expect(disconnect).toHaveBeenCalledTimes(2);
      // Re-create root so afterEach unmount stays clean.
      root = createRoot(container);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders interactive AreaSparkline for single and multiple samples with tooltips", () => {
    act(() => {
      root.render(
        <>
          <AreaSparkline samples={[250]} />
          <AreaSparkline samples={[100, 450, 300]} />
        </>
      );
    });
    const points = container.querySelectorAll("g.sparkline-point");
    expect(points).toHaveLength(4);
    act(() => {
      points[2]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(container.textContent).toContain("#2 · 450 token");
    act(() => {
      points[2]!.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(container.querySelector(".sparkline-tip")).toBeNull();
  });
});

describe("syntax-highlighted JsonBlock & shared UI primitives", () => {
  it("tokenizes JSON values, falls back on large or plain strings, and copies", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      act(() => {
        root.render(
          <>
            <PageHeader title="标题" description="描述" eyebrow="面包屑" actions={<span>动作</span>} />
            <Badge tone="positive" dot live>运行中</Badge>
            <ErrorNote error={undefined} />
            <ErrorNote error={new Error("boom")} />
            <EmptyState title="空态" description="说明" />
            <JsonBlock
              label="测试载荷"
              maxHeight="10rem"
              value={{ ok: true, off: false, count: 42, item: "oak_log", extra: null }}
            />
            <JsonBlock value="plain text value" />
            <JsonBlock value={{ big: "x".repeat(25_000) }} />
            <CopyButton text="copy-me" />
          </>
        );
      });
      expect(container.querySelector(".tok-key")?.textContent).toContain('"ok":');
      expect(container.querySelector(".tok-bool")?.textContent).toBe("true");
      expect(container.querySelector(".tok-num")?.textContent).toBe("42");
      expect(container.querySelector(".tok-str")?.textContent).toBe('"oak_log"');
      expect(container.querySelector(".tok-null")?.textContent).toBe("null");
      expect(container.textContent).toContain("plain text value");

      const copyBtns = container.querySelectorAll<HTMLButtonElement>('button[aria-label="复制"]');
      await act(async () => {
        copyBtns[0]!.click();
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("handles Modal backdrop pointer-down guard and close callback", () => {
    const previousShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
    const previousClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value(this: HTMLDialogElement) { this.setAttribute("open", ""); },
    });
    Object.defineProperty(HTMLDialogElement.prototype, "close", {
      configurable: true,
      value(this: HTMLDialogElement) { this.removeAttribute("open"); },
    });
    const onClose = vi.fn();
    try {
      act(() => {
        root.render(
          <Modal title="测试弹窗" subtitle="副标题" closeLabel="取消" onClose={onClose}>
            <p>正文</p>
          </Modal>
        );
      });
      const dialog = container.querySelector("dialog")!;
      // Clicking dialog after mousedown on child does not close.
      act(() => {
        dialog.querySelector("p")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        dialog.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(onClose).not.toHaveBeenCalled();

      // Both mousedown and click on backdrop closes.
      act(() => {
        dialog.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        dialog.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);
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

describe("toast notifications", () => {
  it("keeps live region mounted, handles all tones, max-4 eviction, manual and auto dismiss", () => {
    vi.useFakeTimers();
    function Trigger() {
      const toast = useToast();
      return (
        <div>
          {(["info", "positive", "warning", "critical"] as const).map((tone: ToastTone) => (
            <button key={tone} type="button" data-tone={tone} onClick={() => toast.push(`msg-${tone}`, tone)}>
              {tone}
            </button>
          ))}
          <button type="button" data-tone="extra" onClick={() => toast.push("msg-fifth")}>
            fifth
          </button>
        </div>
      );
    }

    act(() => {
      root.render(
        <ToastProvider>
          <Trigger />
        </ToastProvider>
      );
    });

    const viewport = container.querySelector('.toast-viewport[aria-live="polite"]');
    expect(viewport).not.toBeNull();
    expect(viewport!.getAttribute("data-empty")).toBe("true");

    const clickTone = (tone: string) => {
      act(() => {
        container.querySelector<HTMLButtonElement>(`button[data-tone="${tone}"]`)!.click();
      });
    };

    clickTone("info");
    clickTone("positive");
    clickTone("warning");
    clickTone("critical");
    clickTone("extra");

    // Max 4 toasts retained: oldest ("msg-info") was evicted.
    expect(container.textContent).not.toContain("msg-info");
    expect(container.textContent).toContain("msg-positive");
    expect(container.textContent).toContain("msg-fifth");

    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]')!;
    act(() => closeBtn.click());
    expect(container.textContent).not.toContain("msg-positive");

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(viewport!.getAttribute("data-empty")).toBe("true");
  });
});

describe("command palette", () => {
  it("filters entries, supports keyboard navigation, runs actions, and restores focus on close", async () => {
    const previousShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
    const previousClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value(this: HTMLDialogElement) { this.setAttribute("open", ""); },
    });
    Object.defineProperty(HTMLDialogElement.prototype, "close", {
      configurable: true,
      value(this: HTMLDialogElement) { this.removeAttribute("open"); },
    });

    const api = createApiClient({
      fetch: (async () =>
        new Response(JSON.stringify({ items: [{ ...sessionStateSample, sessionKey: "brave-fox", phase: "running" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });
    const services: ConsoleServices = {
      api,
      auth: createAuthStore(),
      stream: createStreamStore({
        issueTicket: async () => ({ ticket: "t", expiresAt: 1, sessions: [] }),
      }),
      setStreamSession: () => undefined,
    };
    const onCycleTheme = vi.fn();
    const onToggleRail = vi.fn();

    function PaletteHost() {
      const [open, setOpen] = useState(false);
      return (
        <ConsoleProvider services={services}>
          <button id="open-palette" type="button" onClick={() => setOpen(true)}>
            Open
          </button>
          <CommandPalette
            open={open}
            onClose={() => setOpen(false)}
            onCycleTheme={onCycleTheme}
            onToggleRail={onToggleRail}
          />
        </ConsoleProvider>
      );
    }

    try {
      act(() => {
        root.render(<PaletteHost />);
      });
      const trigger = container.querySelector<HTMLButtonElement>("#open-palette")!;
      trigger.focus();
      act(() => trigger.click());
      await flush();

      const input = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      expect(document.activeElement).toBe(input);
      expect(container.textContent).toContain("brave-fox");

      // Arrow down / up navigation + Enter to navigate to Session
      act(() => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      await flush();
      expect(window.location.hash).toBe("#/sessions/brave-fox");
      expect(document.activeElement).toBe(trigger);

      // Reopen, filter to theme action, execute it
      act(() => trigger.click());
      await flush();
      const input2 = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      act(() => setInputValue(input2, "外观主题"));
      act(() => {
        input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      await flush();
      expect(onCycleTheme).toHaveBeenCalledTimes(1);

      // Reopen, test rail toggle & empty filter & backdrop close
      act(() => trigger.click());
      await flush();
      const input3 = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      act(() => setInputValue(input3, "侧边导航"));
      act(() => {
        input3.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      await flush();
      expect(onToggleRail).toHaveBeenCalledTimes(1);

      // Reopen, test clicking a page entry and mouseover highlight
      act(() => trigger.click());
      await flush();
      const auditBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="option"]')).find(
        (btn) => btn.textContent?.includes("审计日志")
      )!;
      act(() => {
        auditBtn.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        auditBtn.click();
      });
      await flush();
      expect(window.location.hash).toBe("#/audit");

      act(() => trigger.click());
      await flush();
      const input4 = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      act(() => setInputValue(input4, "zzz-no-match"));
      expect(container.textContent).toContain("没有匹配的页面");
      act(() => {
        input4.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        input4.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
        input4.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      const dialog = container.querySelector("dialog")!;
      act(() => {
        dialog.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        dialog.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await flush();
      expect(container.querySelector("dialog")).toBeNull();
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
