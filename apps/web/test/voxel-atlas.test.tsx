// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConsoleApp, type ConsoleBackend } from "@ludensagent/web/app";
import { createApiClient } from "@ludensagent/web/api/client";
import { createAuthStore } from "@ludensagent/web/auth/store";
import { createStreamStore, type EventSourceLike } from "@ludensagent/web/stream/store";
import { createDatabaseClient } from "../src/voxel-atlas/data/client";
import type { WorkerRequest, WorkerResponse } from "../src/voxel-atlas/data/protocol";
import { createHeightSlider, type HeightRange } from "../src/voxel-atlas/height-slider";
import {
  bitsRequired,
  getBit,
  readCell,
  setBit,
  writeCell,
} from "../src/voxel-atlas/palette-bits";
import { collisionProvider } from "../src/voxel-atlas/pathfinding/collision";
import { simulateRoute } from "../src/voxel-atlas/pathfinding/simulate";
import { isCellVisible, selectVisibleSliceCells } from "../src/voxel-atlas/scene";
import { isDarkTheme, observeTheme } from "../src/voxel-atlas/theme";
import type { RegionData, ViewerCell } from "../src/voxel-atlas/types";
import {
  healthSample,
  sampleBodyFor,
  sessionStateSample,
  voxelRegionSample,
  voxelSummarySample,
} from "./api-samples";

const globalWithAct = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
globalWithAct.IS_REACT_ACT_ENVIRONMENT = true;

class FakeSource implements EventSourceLike {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  addEventListener(): void {}
  close(): void {}
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createBackend(
  respond: (url: string, init: RequestInit) => Response | Promise<Response>
): ConsoleBackend {
  const auth = createAuthStore();
  const api = createApiClient({
    fetch: (async (input: string | URL | Request, init?: RequestInit) =>
      respond(String(input), init ?? {})) as typeof fetch,
    onUnauthorized: () => auth.signOut(),
  });
  const stream = createStreamStore({
    issueTicket: (sessions) => api.issueStreamTicket(sessions),
    createEventSource: () => new FakeSource(),
    baseRetryMs: 1,
    maxRetryMs: 1,
  });
  return { api, auth, stream };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.setItem("ludens.console.developerMode", "true");
  window.location.hash = "#/voxel-atlas";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  localStorage.removeItem("ludens.console.developerMode");
  act(() => root.unmount());
  container.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

describe("Voxel Atlas integration in Ludens Console", () => {
  it("shows Voxel Atlas under the Tools sidebar group and adds entries on Sessions and Session pages", async () => {
    window.location.hash = "#/sessions";
    const backend = createBackend((url) => {
      if (url.endsWith("/health")) return json(healthSample);
      if (url.includes("/api/v1/sessions") && !url.includes("/sessions/")) {
        return json({ items: [sessionStateSample] });
      }
      return json(sampleBodyFor(url, "GET"));
    });

    await act(async () => {
      root.render(<ConsoleApp backend={backend} />);
    });
    await flush();

    // Sidebar has the "工具" group with the "Voxel Atlas" link.
    const sidebar = container.querySelector("#console-sidebar")!;
    expect(sidebar.textContent).toContain("工具");
    const toolLink = sidebar.querySelector<HTMLAnchorElement>(
      'a[href="#/voxel-atlas"]'
    );
    expect(toolLink).not.toBeNull();
    expect(toolLink!.textContent).toContain("Voxel Atlas");

    // Sessions list row has a direct link to the session's voxel map.
    const rowLink = container.querySelector<HTMLAnchorElement>(
      'a[href="#/voxel-atlas?session=alpha"]'
    );
    expect(rowLink).not.toBeNull();
    expect(rowLink!.textContent).toContain("Voxel Atlas");

    // Session detail page header also has a direct link to the session's voxel map.
    await act(async () => {
      window.location.hash = "#/sessions/alpha";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await flush();
    const detailLink = container.querySelector<HTMLAnchorElement>(
      'a[href="#/voxel-atlas?session=alpha"]'
    );
    expect(detailLink).not.toBeNull();
  });

  it("auto-loads a Session voxel map when navigating to #/voxel-atlas?session=<key>", async () => {
    const requestedUrls: string[] = [];
    window.location.hash = "#/voxel-atlas?session=alpha";
    const backend = createBackend((url) => {
      requestedUrls.push(url);
      if (url.endsWith("/health")) return json(healthSample);
      if (url.includes("/api/v1/sessions") && !url.includes("/sessions/")) {
        return json({ items: [sessionStateSample] });
      }
      if (url.endsWith("/voxel-map/summary")) return json(voxelSummarySample);
      if (url.includes("/voxel-map/region")) return json(voxelRegionSample);
      return json(sampleBodyFor(url, "GET"));
    });

    await act(async () => {
      root.render(<ConsoleApp backend={backend} />);
    });
    await flush();

    expect(
      requestedUrls.some((url) => url.endsWith("/api/v1/sessions/alpha/voxel-map/summary"))
    ).toBe(true);
    expect(
      requestedUrls.some((url) => url.includes("/api/v1/sessions/alpha/voxel-map/region?"))
    ).toBe(true);
    expect(container.textContent).toContain("工具");
    expect(container.textContent).toContain("Voxel Atlas");
    expect(container.textContent).toContain("alpha · spatial.sqlite");
    expect(container.textContent).toContain("iron_ore");
  });

  it("defaults the path heatmap layer off, toggles its legend, and reports loaded counts", async () => {
    window.location.hash = "#/voxel-atlas?session=alpha";
    const backend = createBackend((url) => {
      if (url.endsWith("/health")) return json(healthSample);
      if (url.includes("/api/v1/sessions") && !url.includes("/sessions/")) {
        return json({ items: [sessionStateSample] });
      }
      if (url.endsWith("/voxel-map/summary")) return json(voxelSummarySample);
      if (url.includes("/voxel-map/region")) return json(voxelRegionSample);
      return json(sampleBodyFor(url, "GET"));
    });

    await act(async () => {
      root.render(<ConsoleApp backend={backend} />);
    });
    await flush();

    const checkbox = container.querySelector<HTMLInputElement>(
      '[data-role="layer-heatmap"]'
    )!;
    const legend = container.querySelector<HTMLElement>(
      '[data-role="heatmap-legend"]'
    )!;
    const count = container.querySelector<HTMLElement>(
      '[data-role="heatmap-legend-count"]'
    )!;
    expect(checkbox.checked).toBe(false);
    expect(legend.hidden).toBe(true);

    await act(async () => {
      checkbox.checked = true;
      checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(legend.hidden).toBe(false);
    expect(count.textContent).toContain("2 个热点格");
    expect(count.textContent).toContain("1 条走廊连线");

    await act(async () => {
      checkbox.checked = false;
      checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(legend.hidden).toBe(true);
  });

  it("toggles voxel display visibility via the viewport button without affecting the path heatmap layer", async () => {
    window.location.hash = "#/voxel-atlas";
    const backend = createBackend((url) => {
      if (url.endsWith("/health")) return json(healthSample);
      if (url.includes("/api/v1/sessions") && !url.includes("/sessions/")) {
        return json({ items: [sessionStateSample] });
      }
      if (url.endsWith("/voxel-map/summary")) return json(voxelSummarySample);
      if (url.includes("/voxel-map/region")) return json(voxelRegionSample);
      return json(sampleBodyFor(url, "GET"));
    });

    await act(async () => {
      root.render(<ConsoleApp backend={backend} />);
    });
    await flush();

    const toggleVoxels = container.querySelector<HTMLButtonElement>(
      '[data-role="toggle-voxels"]'
    )!;
    expect(toggleVoxels).not.toBeNull();
    expect(toggleVoxels.disabled).toBe(true);
    expect(toggleVoxels.getAttribute("aria-pressed")).toBe("false");
    expect(toggleVoxels.textContent).toBe("隐藏体素");

    // Load session alpha -> toggle button becomes enabled.
    const select = container.querySelector<HTMLSelectElement>(
      '[data-role="session-select"]'
    )!;
    await act(async () => {
      select.value = "alpha";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(toggleVoxels.disabled).toBe(false);

    // Enable path heatmap, then hide voxels to inspect hotspots & corridor links cleanly.
    const heatmapCheckbox = container.querySelector<HTMLInputElement>(
      '[data-role="layer-heatmap"]'
    )!;
    const heatmapLegend = container.querySelector<HTMLElement>(
      '[data-role="heatmap-legend"]'
    )!;
    await act(async () => {
      heatmapCheckbox.checked = true;
      heatmapCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
      toggleVoxels.click();
    });
    expect(toggleVoxels.getAttribute("aria-pressed")).toBe("true");
    expect(toggleVoxels.textContent).toBe("显示体素");
    expect(heatmapCheckbox.checked).toBe(true);
    expect(heatmapLegend.hidden).toBe(false);

    // Clicking again restores voxel visibility.
    await act(async () => {
      toggleVoxels.click();
    });
    expect(toggleVoxels.getAttribute("aria-pressed")).toBe("false");
    expect(toggleVoxels.textContent).toBe("隐藏体素");

    // Clearing disables the button again.
    const clearButton = container.querySelector<HTMLButtonElement>(
      '[data-role="clear-file"]'
    )!;
    await act(async () => {
      clearButton.click();
    });
    await flush();
    expect(toggleVoxels.disabled).toBe(true);
  });

  it("loads the full scope Y range initially and on 2D chunk box-selection so underground tunnels are not clipped", async () => {
    const requestedUrls: string[] = [];
    const deepSummary = {
      ...voxelSummarySample,
      scopes: [
        {
          ...voxelSummarySample.scopes[0]!,
          bounds: { minX: -128, maxX: 191, minY: -64, maxY: 111, minZ: -496, maxZ: -49 },
          suggestedCenter: { x: 25, y: 21, z: -242 },
          chunks: [
            { cx: 1, cz: -16, sections: 2, observedCells: 29 },
            { cx: 5, cz: -18, sections: 3, observedCells: 1800 },
          ],
        },
      ],
    };
    window.location.hash = "#/voxel-atlas?session=alpha";
    const backend = createBackend((url) => {
      requestedUrls.push(url);
      if (url.endsWith("/health")) return json(healthSample);
      if (url.includes("/api/v1/sessions") && !url.includes("/sessions/")) {
        return json({ items: [sessionStateSample] });
      }
      if (url.endsWith("/voxel-map/summary")) return json(deepSummary);
      if (url.includes("/voxel-map/region")) return json(voxelRegionSample);
      return json(sampleBodyFor(url, "GET"));
    });

    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = ((contextId: string) => {
      if (contextId !== "2d") return null;
      return {
        setTransform() {},
        fillRect() {},
        strokeRect() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
        save() {},
        restore() {},
        rect() {},
        clip() {},
        fillText() {},
      } as unknown as CanvasRenderingContext2D;
    }) as typeof HTMLCanvasElement.prototype.getContext;

    try {
      await act(async () => {
        root.render(<ConsoleApp backend={backend} />);
      });
      await flush();

      const initialRegionUrl = requestedUrls.find((url) =>
        url.includes("/api/v1/sessions/alpha/voxel-map/region?")
      )!;
      expect(initialRegionUrl).toBeDefined();
      const initialParams = new URL(initialRegionUrl, "http://localhost").searchParams;
      expect(initialParams.get("minX")).toBe("1");
      expect(initialParams.get("maxX")).toBe("49");
      expect(initialParams.get("minZ")).toBe("-266");
      expect(initialParams.get("maxZ")).toBe("-218");
      expect(initialParams.get("minY")).toBe("-64");
      expect(initialParams.get("maxY")).toBe("111");

      // Narrow Y inputs manually to surface 56..88, then click/drag on the 2D region map:
      // 2D map selection must expand minY..maxY back to full scope Y (-64..111).
      const minYInput = container.querySelector<HTMLInputElement>('[data-role="min-y"]')!;
      const maxYInput = container.querySelector<HTMLInputElement>('[data-role="max-y"]')!;
      await act(async () => {
        minYInput.value = "56";
        minYInput.dispatchEvent(new Event("input", { bubbles: true }));
        maxYInput.value = "88";
        maxYInput.dispatchEvent(new Event("input", { bubbles: true }));
      });

      const regionCanvas = container.querySelector<HTMLCanvasElement>('[data-role="region-map"]')!;
      regionCanvas.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 300, height: 270, right: 300, bottom: 270, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
      regionCanvas.setPointerCapture = () => {};
      requestedUrls.length = 0;

      await act(async () => {
        regionCanvas.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 120, clientY: 120 }));
        regionCanvas.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, button: 0, clientX: 160, clientY: 160 }));
        regionCanvas.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 160, clientY: 160 }));
      });
      await flush();

      const boxedRegionUrl = requestedUrls.find((url) =>
        url.includes("/api/v1/sessions/alpha/voxel-map/region?")
      )!;
      expect(boxedRegionUrl).toBeDefined();
      const boxedParams = new URL(boxedRegionUrl, "http://localhost").searchParams;
      expect(boxedParams.get("minY")).toBe("-64");
      expect(boxedParams.get("maxY")).toBe("111");
      expect(minYInput.value).toBe("-64");
      expect(maxYInput.value).toBe("111");
    } finally {
      HTMLCanvasElement.prototype.getContext = originalGetContext;
    }
  });

  it("displays a clear message when the selected Session has no voxel map yet", async () => {
    window.location.hash = "#/voxel-atlas?session=alpha";
    const backend = createBackend((url) => {
      if (url.endsWith("/health")) return json(healthSample);
      if (url.includes("/api/v1/sessions") && !url.includes("/sessions/")) {
        return json({ items: [sessionStateSample] });
      }
      if (url.endsWith("/voxel-map/summary")) {
        return json(
          {
            error: {
              code: "voxel_map_not_found",
              message: "this session has no spatial voxel map database yet",
            },
          },
          404
        );
      }
      return json(sampleBodyFor(url, "GET"));
    });

    await act(async () => {
      root.render(<ConsoleApp backend={backend} />);
    });
    await flush();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("该 Session 尚无空间体素地图数据");
  });

  it("supports switching sessions via dropdown, inspecting facts, toggling HUD panels, and clearing", async () => {
    window.location.hash = "#/voxel-atlas";
    const secondSession = {
      ...sessionStateSample,
      sessionKey: "beta",
      worldKey: "world-2",
    };
    const backend = createBackend((url) => {
      if (url.endsWith("/health")) return json(healthSample);
      if (url.includes("/api/v1/sessions") && !url.includes("/sessions/")) {
        return json({ items: [sessionStateSample, secondSession] });
      }
      if (url.endsWith("/voxel-map/summary")) return json(voxelSummarySample);
      if (url.includes("/voxel-map/region")) return json(voxelRegionSample);
      return json(sampleBodyFor(url, "GET"));
    });

    await act(async () => {
      root.render(<ConsoleApp backend={backend} />);
    });
    await flush();

    // Select "beta" from toolbar dropdown -> updates hash and loads voxel map.
    const select = container.querySelector<HTMLSelectElement>(
      '[data-role="session-select"]'
    )!;
    expect(select).not.toBeNull();
    await act(async () => {
      select.value = "beta";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(window.location.hash).toBe("#/voxel-atlas?session=beta");
    expect(container.textContent).toContain("iron_ore");

    // Open facts panel, click a fact row, verify observation inspector opens with details.
    const factsToggle = container.querySelector<HTMLButtonElement>(
      '[data-role="facts-toggle"]'
    )!;
    await act(async () => {
      factsToggle.click();
    });
    expect(factsToggle.getAttribute("aria-expanded")).toBe("true");
    const factRow = container.querySelector<HTMLButtonElement>(".va-fact-row")!;
    await act(async () => {
      factRow.click();
    });
    const obsPanel = container.querySelector<HTMLElement>(
      '[data-role="observation-panel"]'
    )!;
    expect(obsPanel.hidden).toBe(false);
    expect(obsPanel.textContent).toContain("iron_ore");

    // Press Escape to close the active HUD panel.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(obsPanel.hidden).toBe(true);

    // Clear the loaded data source.
    const clearButton = container.querySelector<HTMLButtonElement>(
      '[data-role="clear-file"]'
    )!;
    await act(async () => {
      clearButton.click();
    });
    await flush();
    expect(window.location.hash).toBe("#/voxel-atlas");
    expect(container.textContent).toContain("未加载数据源");
  });

  it("displays entity markers with a dedicated layer toggle and UUID details in the inspector", async () => {
    const entityMarker = {
      id: "mob:overworld:11111111-1111-1111-1111-111111111111",
      type: "entity" as const,
      kind: "tracked_mob",
      label: "villager",
      worldId: "world",
      dimension: "overworld",
      pos: { x: 4, y: 65, z: 5 },
      locationKind: "exact" as const,
      observedAt: 1_700_000_010_000,
      source: "vision",
      gone: false,
      data: {
        id: "mob:overworld:11111111-1111-1111-1111-111111111111",
        label: "villager",
        hostData: {
          kind: "tracked_mob",
          uuid: "11111111-1111-1111-1111-111111111111",
          note: "village square",
        },
      },
    };
    const regionWithEntity: RegionData = {
      ...voxelRegionSample,
      markers: [...voxelRegionSample.markers, entityMarker],
    };
    window.location.hash = "#/voxel-atlas?session=alpha";
    const backend = createBackend((url) => {
      if (url.endsWith("/health")) return json(healthSample);
      if (url.includes("/api/v1/sessions") && !url.includes("/sessions/")) {
        return json({ items: [sessionStateSample] });
      }
      if (url.endsWith("/voxel-map/summary")) return json(voxelSummarySample);
      if (url.includes("/voxel-map/region")) return json(regionWithEntity);
      return json(sampleBodyFor(url, "GET"));
    });

    await act(async () => {
      root.render(<ConsoleApp backend={backend} />);
    });
    await flush();

    const entityCheckbox = container.querySelector<HTMLInputElement>(
      '[data-role="layer-entities"]'
    )!;
    const factsList = container.querySelector<HTMLElement>('[data-role="facts-list"]')!;
    expect(entityCheckbox).not.toBeNull();
    expect(entityCheckbox.checked).toBe(true);
    expect(factsList.textContent).toContain("villager");
    expect(factsList.textContent).toContain("实体");

    // Clicking the entity row opens the inspector with UUID, note, and moving-entity disclaimer.
    const entityRow = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".va-fact-row")
    ).find((button) => button.textContent?.includes("villager"))!;
    expect(entityRow).toBeDefined();
    await act(async () => {
      entityRow.click();
    });
    const obsPanel = container.querySelector<HTMLElement>('[data-role="observation-panel"]')!;
    expect(obsPanel.hidden).toBe(false);
    expect(obsPanel.textContent).toContain("实体 UUID");
    expect(obsPanel.textContent).toContain("11111111-1111-1111-1111-111111111111");
    expect(obsPanel.textContent).toContain("village square");
    expect(obsPanel.textContent).toContain("移动实体最后观测位置");

    // Unchecking the entity layer hides entity markers while keeping resource markers visible.
    await act(async () => {
      entityCheckbox.checked = false;
      entityCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(factsList.textContent).not.toContain("villager");
    expect(factsList.textContent).toContain("iron_ore");
  });

  it("slices rendered facts and bounds in real time via the right-side height slider", async () => {
    const layeredRegion: RegionData = {
      ...voxelRegionSample,
      bounds: { minX: -16, maxX: 16, minY: 60, maxY: 80, minZ: -16, maxZ: 16 },
      markers: [
        {
          ...voxelRegionSample.markers[0]!,
          id: "res-low",
          label: "copper_vein",
          pos: { x: 2, y: 64, z: 2 },
        },
        {
          ...voxelRegionSample.markers[0]!,
          id: "res-high",
          label: "sky_beacon",
          pos: { x: 3, y: 78, z: 3 },
        },
      ],
    };
    window.location.hash = "#/voxel-atlas?session=alpha";
    const backend = createBackend((url) => {
      if (url.endsWith("/health")) return json(healthSample);
      if (url.includes("/api/v1/sessions") && !url.includes("/sessions/")) {
        return json({ items: [sessionStateSample] });
      }
      if (url.endsWith("/voxel-map/summary")) return json(voxelSummarySample);
      if (url.includes("/voxel-map/region")) return json(layeredRegion);
      return json(sampleBodyFor(url, "GET"));
    });

    await act(async () => {
      root.render(<ConsoleApp backend={backend} />);
    });
    await flush();

    const sliderCard = container.querySelector<HTMLElement>(".va-height-slider-card")!;
    const maxThumb = container.querySelector<HTMLButtonElement>('[data-role="hs-thumb-max"]')!;
    const resetBtn = container.querySelector<HTMLButtonElement>('[data-role="hs-reset"]')!;
    const loadedBounds = container.querySelector<HTMLElement>('[data-role="loaded-bounds"]')!;
    const factsList = container.querySelector<HTMLElement>('[data-role="facts-list"]')!;
    const factsCount = container.querySelector<HTMLElement>('[data-role="facts-count"]')!;

    expect(sliderCard.dataset.disabled).toBe("false");
    expect(maxThumb.getAttribute("aria-valuenow")).toBe("80");
    expect(resetBtn.disabled).toBe(true);
    expect(factsCount.textContent).toBe("2");
    expect(factsList.textContent).toContain("copper_vein");
    expect(factsList.textContent).toContain("sky_beacon");

    // Slice upper height down by 10 blocks (80 -> 70) via PageDown on max thumb.
    await act(async () => {
      maxThumb.dispatchEvent(
        new KeyboardEvent("keydown", { key: "PageDown", bubbles: true })
      );
    });

    expect(maxThumb.getAttribute("aria-valuenow")).toBe("70");
    expect(resetBtn.disabled).toBe(false);
    expect(loadedBounds.textContent).toContain("渲染 Y 60..70");
    expect(factsCount.textContent).toBe("1");
    expect(factsList.textContent).toContain("copper_vein");
    expect(factsList.textContent).not.toContain("sky_beacon");

    // Reset restores full Y bounds and both facts.
    await act(async () => {
      resetBtn.click();
    });
    expect(maxThumb.getAttribute("aria-valuenow")).toBe("80");
    expect(resetBtn.disabled).toBe(true);
    expect(factsCount.textContent).toBe("2");
    expect(factsList.textContent).toContain("sky_beacon");

    // Only the right-side navigation panel shifts the height slider; left observation panel does not.
    const atlasRoot = container.querySelector<HTMLElement>(".voxel-atlas-root")!;
    const obsToggle = container.querySelector<HTMLButtonElement>(
      '[data-role="observation-toggle"]'
    )!;
    const navToggle = container.querySelector<HTMLButtonElement>(
      '[data-role="navigation-toggle"]'
    )!;
    await act(async () => {
      obsToggle.click();
    });
    expect(atlasRoot.dataset.rightPanelOpen).toBe("false");
    await act(async () => {
      navToggle.click();
    });
    expect(atlasRoot.dataset.rightPanelOpen).toBe("true");
    await act(async () => {
      navToggle.click();
    });
    expect(atlasRoot.dataset.rightPanelOpen).toBe("false");

    // Clearing the data source disables the height slider again.
    const clearButton = container.querySelector<HTMLButtonElement>(
      '[data-role="clear-file"]'
    )!;
    await act(async () => {
      clearButton.click();
    });
    await flush();
    expect(sliderCard.dataset.disabled).toBe("true");
    expect(maxThumb.disabled).toBe(true);
  });
});

describe("Voxel Atlas theme sync and vertical height slider", () => {
  afterEach(() => {
    document.documentElement.removeAttribute("data-theme");
  });

  it("tracks Ludens data-theme light/dark attribute changes and cleans up observer", async () => {
    document.documentElement.setAttribute("data-theme", "light");
    expect(isDarkTheme()).toBe(false);

    const seen: boolean[] = [];
    const stop = observeTheme((dark) => seen.push(dark));

    document.documentElement.setAttribute("data-theme", "dark");
    await Promise.resolve();
    expect(isDarkTheme()).toBe(true);
    expect(seen).toEqual([true]);

    // Redundant dark write does not re-emit.
    document.documentElement.setAttribute("data-theme", "dark");
    await Promise.resolve();
    expect(seen).toEqual([true]);

    document.documentElement.setAttribute("data-theme", "light");
    await Promise.resolve();
    expect(isDarkTheme()).toBe(false);
    expect(seen).toEqual([true, false]);

    stop();
    document.documentElement.setAttribute("data-theme", "dark");
    await Promise.resolve();
    expect(seen).toEqual([true, false]);
  });

  it("falls back to prefers-color-scheme media query when data-theme is unset and listens for changes", () => {
    const originalMatchMedia = window.matchMedia;
    let matches = false;
    const listeners = new Set<() => void>();
    window.matchMedia = (() =>
      ({
        get matches() {
          return matches;
        },
        addEventListener: (_type: string, cb: () => void) => listeners.add(cb),
        removeEventListener: (_type: string, cb: () => void) => listeners.delete(cb),
      }) as unknown as MediaQueryList) as typeof window.matchMedia;

    try {
      document.documentElement.removeAttribute("data-theme");
      expect(isDarkTheme()).toBe(false);

      const seen: boolean[] = [];
      const stop = observeTheme((dark) => seen.push(dark));

      matches = true;
      for (const cb of listeners) cb();
      expect(isDarkTheme()).toBe(true);
      expect(seen).toEqual([true]);

      stop();
      matches = false;
      for (const cb of listeners) cb();
      expect(seen).toEqual([true]);
      expect(listeners.size).toBe(0);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("supports pointer dragging, panning, track clicks, collapsed-thumb separation, keyboard steps, single-layer bounds, and disposal", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const changes: HeightRange[] = [];
    const slider = createHeightSlider(host, (range) => changes.push(range));

    const track = host.querySelector<HTMLElement>('[data-role="hs-track"]')!;
    const fill = host.querySelector<HTMLElement>('[data-role="hs-fill"]')!;
    const thumbMax = host.querySelector<HTMLButtonElement>('[data-role="hs-thumb-max"]')!;
    const thumbMin = host.querySelector<HTMLButtonElement>('[data-role="hs-thumb-min"]')!;
    const resetBtn = host.querySelector<HTMLButtonElement>('[data-role="hs-reset"]')!;

    // Track geometry: top=100, height=200 => clientY=100 is maxY, clientY=300 is minY.
    track.getBoundingClientRect = () =>
      ({
        top: 100,
        bottom: 300,
        left: 0,
        right: 24,
        width: 24,
        height: 200,
        x: 0,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;

    const pointerEvent = (type: string, clientY: number) =>
      new MouseEvent(type, { bubbles: true, button: 0, clientY });

    // Disabled initially.
    expect(slider.getRange()).toBeNull();
    expect(thumbMax.disabled).toBe(true);

    // Enable with Y 40..80 (span=40 -> 5px per block).
    slider.setBounds({ minY: 40, maxY: 80 });
    expect(slider.getRange()).toEqual({ minY: 40, maxY: 80 });
    expect(thumbMax.disabled).toBe(false);
    expect(resetBtn.disabled).toBe(true);

    // Non-finite values are ignored by setRange and setBounds.
    slider.setRange(Number.NaN, 70);
    slider.setBounds({ minY: Number.NaN, maxY: 80 });
    expect(slider.getRange()).toEqual({ minY: 40, maxY: 80 });

    // Programmatic setRange clamps and emits.
    slider.setRange(30, 75);
    expect(slider.getRange()).toEqual({ minY: 40, maxY: 75 });

    // Drag upper thumb to clientY=150 (ratio 0.75 -> Y=70), cancelled via pointercancel.
    thumbMax.dispatchEvent(pointerEvent("pointerdown", 100));
    window.dispatchEvent(pointerEvent("pointermove", 150));
    window.dispatchEvent(pointerEvent("pointercancel", 150));
    expect(slider.getRange()).toEqual({ minY: 40, maxY: 70 });

    // Drag lower thumb to clientY=250 (ratio 0.25 -> Y=50).
    thumbMin.dispatchEvent(pointerEvent("pointerdown", 300));
    window.dispatchEvent(pointerEvent("pointermove", 250));
    window.dispatchEvent(pointerEvent("pointerup", 250));
    expect(slider.getRange()).toEqual({ minY: 50, maxY: 70 });

    // Drag middle fill bar up by 25px (+5 blocks) keeping thickness 20: 50..70 -> 55..75.
    fill.dispatchEvent(pointerEvent("pointerdown", 200));
    window.dispatchEvent(pointerEvent("pointermove", 175));
    window.dispatchEvent(pointerEvent("pointerup", 175));
    expect(slider.getRange()).toEqual({ minY: 55, maxY: 75 });

    // Table-driven keyboard adjustments covering all supported keys on both thumbs.
    const keyCases: readonly {
      readonly label: string;
      readonly target: HTMLButtonElement;
      readonly key: string;
      readonly shiftKey?: boolean;
      readonly expected: HeightRange;
    }[] = [
      {
        label: "min ArrowUp +1",
        target: thumbMin,
        key: "ArrowUp",
        expected: { minY: 56, maxY: 75 },
      },
      {
        label: "min Shift+ArrowRight +5",
        target: thumbMin,
        key: "ArrowRight",
        shiftKey: true,
        expected: { minY: 61, maxY: 75 },
      },
      {
        label: "min ArrowLeft -1",
        target: thumbMin,
        key: "ArrowLeft",
        expected: { minY: 60, maxY: 75 },
      },
      {
        label: "min PageUp +10",
        target: thumbMin,
        key: "PageUp",
        expected: { minY: 70, maxY: 75 },
      },
      {
        label: "min End -> current.maxY (collapse)",
        target: thumbMin,
        key: "End",
        expected: { minY: 75, maxY: 75 },
      },
      {
        label: "max End -> bounds.maxY",
        target: thumbMax,
        key: "End",
        expected: { minY: 75, maxY: 80 },
      },
      {
        label: "max ArrowDown -1",
        target: thumbMax,
        key: "ArrowDown",
        expected: { minY: 75, maxY: 79 },
      },
      {
        label: "max Home -> current.minY",
        target: thumbMax,
        key: "Home",
        expected: { minY: 75, maxY: 75 },
      },
      {
        label: "min Home -> bounds.minY",
        target: thumbMin,
        key: "Home",
        expected: { minY: 40, maxY: 75 },
      },
      {
        label: "max PageDown -10",
        target: thumbMax,
        key: "PageDown",
        expected: { minY: 40, maxY: 65 },
      },
      {
        label: "unhandled key does nothing",
        target: thumbMax,
        key: "Tab",
        expected: { minY: 40, maxY: 65 },
      },
    ];
    for (const c of keyCases) {
      c.target.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: c.key,
          shiftKey: c.shiftKey ?? false,
          bubbles: true,
        })
      );
      expect(slider.getRange(), c.label).toEqual(c.expected);
    }

    // Track click near bottom jumps min thumb; click near top jumps max thumb.
    track.dispatchEvent(pointerEvent("pointerdown", 275));
    window.dispatchEvent(pointerEvent("pointerup", 275));
    expect(slider.getRange()).toEqual({ minY: 45, maxY: 65 });

    track.dispatchEvent(pointerEvent("pointerdown", 125));
    window.dispatchEvent(pointerEvent("pointerup", 125));
    expect(slider.getRange()).toEqual({ minY: 45, maxY: 75 });

    // Collapsed thumbs at Y=80: clicking below separates min thumb downward.
    slider.setRange(80, 80);
    track.dispatchEvent(pointerEvent("pointerdown", 200));
    window.dispatchEvent(pointerEvent("pointerup", 200));
    expect(slider.getRange()).toEqual({ minY: 60, maxY: 80 });

    // Collapsed thumbs at Y=40: clicking above separates max thumb upward.
    slider.setRange(40, 40);
    track.dispatchEvent(pointerEvent("pointerdown", 200));
    window.dispatchEvent(pointerEvent("pointerup", 200));
    expect(slider.getRange()).toEqual({ minY: 40, maxY: 60 });

    // Reset restores full bounds.
    resetBtn.click();
    expect(slider.getRange()).toEqual({ minY: 40, maxY: 80 });
    expect(resetBtn.disabled).toBe(true);

    // Single-layer bounds (span === 0) render safely without NaN and ignore pan.
    slider.setBounds({ minY: 64, maxY: 64 });
    expect(slider.getRange()).toEqual({ minY: 64, maxY: 64 });
    fill.dispatchEvent(pointerEvent("pointerdown", 200));
    window.dispatchEvent(pointerEvent("pointermove", 150));
    window.dispatchEvent(pointerEvent("pointerup", 150));
    expect(slider.getRange()).toEqual({ minY: 64, maxY: 64 });

    // setBounds(null) disables slider cleanly.
    slider.setBounds(null);
    expect(slider.getRange()).toBeNull();
    expect(thumbMax.disabled).toBe(true);

    // After dispose, pointer events no longer emit changes.
    slider.setBounds({ minY: 40, maxY: 80 });
    const countBeforeDispose = changes.length;
    slider.dispose();
    thumbMax.dispatchEvent(pointerEvent("pointerdown", 100));
    window.dispatchEvent(pointerEvent("pointermove", 200));
    window.dispatchEvent(pointerEvent("pointerup", 200));
    expect(changes.length).toBe(countBeforeDispose);

    host.remove();
  });

  it("re-evaluates solid surface culling inside the active Y slice to expose cross-sections", () => {
    const makeSolid = (x: number, y: number, z: number, state = "minecraft:stone"): ViewerCell => ({
      x,
      y,
      z,
      state,
      observedAt: 1_700_000_000_000,
      source: "vision",
      evidence: "seen",
      stateComplete: true,
      freshness: "FRESH",
      sessionId: "sess-1",
      traversed: false,
      modified: false,
      risk: false,
    });

    // Build a solid 3x3x3 cube centered at (0, 64, 0) plus one air cell at (0, 66, 0).
    const cells: ViewerCell[] = [];
    for (let x = -1; x <= 1; x += 1) {
      for (let y = 63; y <= 65; y += 1) {
        for (let z = -1; z <= 1; z += 1) {
          cells.push(makeSolid(x, y, z));
        }
      }
    }
    cells.push(makeSolid(0, 66, 0, "minecraft:air"));

    // Full range: interior center cell (0, 64, 0) is completely occluded (26 of 27 solids visible).
    const full = selectVisibleSliceCells(cells, null);
    expect(full.airCells).toHaveLength(1);
    expect(full.surfaceCells).toHaveLength(26);
    expect(
      full.surfaceCells.some((c) => c.x === 0 && c.y === 64 && c.z === 0)
    ).toBe(false);

    // Slicing off the top layer (maxY = 64) excludes Y=65 & Y=66 and exposes (0, 64, 0) on the cut plane.
    const sliced = selectVisibleSliceCells(cells, { minY: 63, maxY: 64 });
    expect(sliced.airCells).toHaveLength(0);
    expect(sliced.surfaceCells.every((c) => c.y >= 63 && c.y <= 64)).toBe(true);
    expect(
      sliced.surfaceCells.some((c) => c.x === 0 && c.y === 64 && c.z === 0)
    ).toBe(true);
    expect(sliced.surfaceCells).toHaveLength(18);
  });

  it.each([
    {
      label: "solid cell visible when showVoxels=true inside range",
      state: "minecraft:stone",
      y: 64,
      visibility: { showVoxels: true, showAir: false },
      heightRange: { minY: 60, maxY: 70 },
      expected: true,
    },
    {
      label: "solid cell hidden when showVoxels=false",
      state: "minecraft:stone",
      y: 64,
      visibility: { showVoxels: false, showAir: true },
      heightRange: null,
      expected: false,
    },
    {
      label: "air cell stays visible when showAir=true and showVoxels=false",
      state: "minecraft:air",
      y: 64,
      visibility: { showVoxels: false, showAir: true },
      heightRange: null,
      expected: true,
    },
    {
      label: "air cell hidden when showAir=false even if showVoxels=true",
      state: "minecraft:cave_air",
      y: 64,
      visibility: { showVoxels: true, showAir: false },
      heightRange: null,
      expected: false,
    },
    {
      label: "solid cell outside Y height range is hidden even when showVoxels=true",
      state: "minecraft:stone",
      y: 75,
      visibility: { showVoxels: true, showAir: false },
      heightRange: { minY: 60, maxY: 70 },
      expected: false,
    },
  ])("isCellVisible: $label", ({ state, y, visibility, heightRange, expected }) => {
    expect(isCellVisible(state, y, visibility, heightRange)).toBe(expected);
  });
});

describe("collision provider and local database worker client", () => {
  it("resolves Minecraft 1.20.1 blockstate collision shapes and rejects incomplete or unsupported blocks", () => {
    const pos = { x: 0, y: 64, z: 0 };
    const noNeighbors = {
      cell: (x: number, y: number, z: number) => ({
        pos: { x, y, z },
        kind: "unobserved" as const,
      }),
    };

    const stone = collisionProvider.resolve(
      { name: "minecraft:stone", properties: {} },
      pos,
      noNeighbors
    );
    expect(stone.kind).toBe("shape");
    if (stone.kind === "shape") {
      expect(stone.shape.boxes).toHaveLength(1);
    }

    const slab = collisionProvider.resolve(
      {
        name: "minecraft:oak_slab",
        properties: { type: "bottom", waterlogged: "false" },
      },
      pos,
      noNeighbors
    );
    expect(slab.kind).toBe("shape");
    if (slab.kind === "shape") {
      expect(slab.shape.supportFaces[0]?.top).toBe(0.5);
    }

    const unsupportedCases: readonly {
      readonly name: string;
      readonly properties: Record<string, string>;
    }[] = [
      { name: "minecraft:nether_portal", properties: { axis: "x" } },
      { name: "minecraft:oak_slab", properties: {} },
      { name: "minecraft:nonexistent_block", properties: {} },
      {
        name: "minecraft:oak_fence",
        properties: {
          east: "false",
          north: "false",
          south: "false",
          waterlogged: "false",
          west: "false",
        },
      },
    ];
    for (const block of unsupportedCases) {
      expect(collisionProvider.resolve(block, pos, noNeighbors).kind).toBe(
        "unsupported_shape"
      );
    }
  });

  it("drives database worker open, progress, region, clear, and error responses", async () => {
    const progressEvents: string[] = [];
    const OriginalWorker = globalThis.Worker;
    class FakeDatabaseWorker {
      private listeners = new Map<string, ((event: MessageEvent<WorkerResponse>) => void)[]>();
      addEventListener(type: string, cb: (event: MessageEvent<WorkerResponse>) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      }
      private emit(data: WorkerResponse) {
        for (const cb of this.listeners.get("message") ?? []) {
          cb({ data } as MessageEvent<WorkerResponse>);
        }
      }
      postMessage(request: WorkerRequest) {
        if (request.type === "open") {
          this.emit({ type: "progress", id: request.id, stage: "importing", progress: 0.5 });
          this.emit({ type: "opened", id: request.id, summary: voxelSummarySample });
        } else if (request.type === "loadRegion") {
          this.emit({ type: "region", id: request.id, data: voxelRegionSample });
        } else if (request.type === "clear") {
          this.emit({ type: "cleared", id: request.id });
        }
      }
      terminate() {}
    }

    globalThis.Worker = FakeDatabaseWorker as unknown as typeof Worker;
    try {
      const client = createDatabaseClient((p) => progressEvents.push(p.stage));
      await expect(
        client.loadRegion(voxelRegionSample.query)
      ).rejects.toThrow("尚未打开");

      const file = new File(["SQLite format 3\0"], "test.sqlite");
      const summary = await client.open(file);
      expect(summary.fileName).toBe(voxelSummarySample.fileName);
      expect(progressEvents).toEqual(["importing"]);

      const region = await client.loadRegion(voxelRegionSample.query);
      expect(region.stats.observedCells).toBe(1);

      await client.clear();
      await expect(
        client.loadRegion(voxelRegionSample.query)
      ).rejects.toThrow("尚未打开");
      client.dispose();
    } finally {
      globalThis.Worker = OriginalWorker;
    }
  });
});

describe("palette-bits and 3D A* pathfinding simulation", () => {
  it("round-trips packed palette cells and section bitmaps", () => {
    expect(bitsRequired(1)).toBe(1);
    expect(bitsRequired(2)).toBe(1);
    expect(bitsRequired(5)).toBe(3);

    const cells = new Uint8Array((4096 * 3) / 8);
    writeCell(cells, 3, 17, 5);
    writeCell(cells, 3, 4095, 7);
    expect(readCell(cells, 3, 17)).toBe(5);
    expect(readCell(cells, 3, 4095)).toBe(7);
    expect(readCell(cells, 3, 0)).toBe(0);

    const bitmap = new Uint8Array(512);
    setBit(bitmap, 123, true);
    expect(getBit(bitmap, 123)).toBe(true);
    setBit(bitmap, 123, false);
    expect(getBit(bitmap, 123)).toBe(false);
  });

  it("finds a land route across observed stone floor and stops at unknown gaps", () => {
    const makeCell = (x: number, y: number, z: number, state: string): ViewerCell => ({
      x,
      y,
      z,
      state,
      observedAt: 1_700_000_000_000,
      source: "vision",
      evidence: "seen",
      stateComplete: true,
      freshness: "FRESH",
      sessionId: "sess-1",
      traversed: false,
      modified: false,
      risk: false,
      snapshotEvidence: {
        stateComplete: true,
        evidence: "seen",
        observedAt: 1_700_000_000_000,
        source: "vision",
        sessionId: "sess-1",
        sequence: 1,
        revision: 1,
        freshness: "FRESH",
        validUntil: 1_700_000_060_000,
      },
    });

    const cells: ViewerCell[] = [];
    for (let x = 0; x <= 4; x += 1) {
      for (let z = 0; z <= 2; z += 1) {
        cells.push(makeCell(x, 63, z, "minecraft:stone"));
        cells.push(makeCell(x, 64, z, "minecraft:air"));
        cells.push(makeCell(x, 65, z, "minecraft:air"));
      }
    }

    const region: RegionData = {
      query: {
        worldId: "world",
        dimension: "overworld",
        bounds: { minX: 0, maxX: 6, minY: 63, maxY: 66, minZ: 0, maxZ: 2 },
      },
      bounds: { minX: 0, maxX: 6, minY: 63, maxY: 66, minZ: 0, maxZ: 2 },
      cells,
      markers: [],
      stats: {
        sections: 1,
        observedCells: cells.length,
        airCells: 30,
        solidCells: 15,
        staleCells: 0,
        latestObservedAt: 1_700_000_000_000,
      },
    };

    const found = simulateRoute(region, {
      from: { x: 0, y: 64, z: 1 },
      to: { x: 4, y: 64, z: 1 },
      evidenceMode: "remembered",
      maxDrop: 3,
    });
    expect(found.route.status).toBe("FOUND");
    expect(found.path.length).toBeGreaterThanOrEqual(2);

    // Goal in unobserved territory must never fabricate air or succeed.
    const unknownGap = simulateRoute(region, {
      from: { x: 0, y: 64, z: 1 },
      to: { x: 6, y: 64, z: 1 },
      evidenceMode: "remembered",
      maxDrop: 3,
    });
    expect(unknownGap.route.status).not.toBe("FOUND");
  });
});
