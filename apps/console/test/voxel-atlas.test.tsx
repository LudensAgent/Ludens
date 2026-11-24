// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConsoleApp, type ConsoleBackend } from "@ludens/console/app";
import { createApiClient } from "@ludens/console/api/client";
import { createAuthStore } from "@ludens/console/auth/store";
import { createStreamStore, type EventSourceLike } from "@ludens/console/stream/store";
import { createDatabaseClient } from "../src/voxel-atlas/data/client";
import type { WorkerRequest, WorkerResponse } from "../src/voxel-atlas/data/protocol";
import {
  bitsRequired,
  getBit,
  readCell,
  setBit,
  writeCell,
} from "../src/voxel-atlas/palette-bits";
import { collisionProvider } from "../src/voxel-atlas/pathfinding/collision";
import { simulateRoute } from "../src/voxel-atlas/pathfinding/simulate";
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
  window.location.hash = "#/voxel-atlas";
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

    // Sidebar has the "工具" group with the "体素地图" link.
    const sidebar = container.querySelector("#console-sidebar")!;
    expect(sidebar.textContent).toContain("工具");
    const toolLink = sidebar.querySelector<HTMLAnchorElement>(
      'a[href="#/voxel-atlas"]'
    );
    expect(toolLink).not.toBeNull();
    expect(toolLink!.textContent).toContain("体素地图");

    // Sessions list row has a direct link to the session's voxel map.
    const rowLink = container.querySelector<HTMLAnchorElement>(
      'a[href="#/voxel-atlas?session=alpha"]'
    );
    expect(rowLink).not.toBeNull();
    expect(rowLink!.textContent).toContain("体素地图");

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
    expect(container.textContent).toContain("体素地图");
    expect(container.textContent).toContain("alpha · spatial.sqlite");
    expect(container.textContent).toContain("iron_ore");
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
