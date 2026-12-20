// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConsoleApp } from "@ludensagent/web/app";
import { createAuthStore } from "@ludensagent/web/auth/store";
import { createStreamStore } from "@ludensagent/web/stream/store";
import { createApiClient } from "@ludensagent/web/api/client";
import { parseSessionBlueprintDetail, parseSessionBlueprintsList, ResponseValidationError } from "@ludensagent/web/api/validate";
import { blueprintDetailSample, blueprintListSample, sampleBodyFor, sessionStateSample, voxelRegionSample, voxelSummarySample } from "./api-samples";
import { jsonResponse, recorder } from "./api-helpers";
import { decodeLocalBlueprint } from "../src/blueprint-studio/local-import";
import { selectVisibleBlueprintCells } from "../src/blueprint-studio/scene";

describe("blueprint scene selection", () => {
  const { cells, route, progress } = blueprintDetailSample.blueprint;
  const select = (mode: "all" | "only" | "up_to", phaseIndex: number, minY: number, maxY: number, showEmpty: boolean) =>
    selectVisibleBlueprintCells({ cells, route, progress, heightRange: { minY, maxY }, phaseFilter: { mode, phaseIndex }, showEmpty });

  it.each([
    ["all", 0, 64, 65, false, ["bricks", "oak_slab"], []],
    ["up_to", 0, 64, 65, true, ["bricks", "oak_slab"], []],
    ["up_to", 1, 64, 65, true, ["bricks", "oak_slab"], ["empty"]],
    ["only", 1, 64, 65, true, [], ["empty"]],
    ["all", 0, 65, 65, true, [], ["empty"]],
  ] as const)("%s phase %i, Y %i..%i with clearance %s", (mode, i, minY, maxY, show, solid, empty) => {
    const result = select(mode, i, minY, maxY, show);
    expect(result.solidCells.map((c) => c.expect)).toEqual(solid);
    expect(result.emptyCells.map((c) => c.expect)).toEqual(empty);
  });

  it("resolves all three palettes, architectural geometry and observed clearance", () => {
    const { solidCells, emptyCells } = select("all", 0, 64, 65, true);
    expect(solidCells[0]).toMatchObject({ phaseId: "base", status: "matched", colors: { progress: 0x22c55e } });
    expect(solidCells[1]).toMatchObject({ status: "missing", colors: { progress: 0x38bdf8 }, parts: [{ size: [1, 0.5, 1], center: [0.5, 0.25, 0.5] }] });
    expect(emptyCells[0]).toMatchObject({ phaseId: "p5_cleanup_scaffolding", status: "misplaced", colors: { progress: 0xef4444 } });
    expect(solidCells[0].colors.material).not.toBe(solidCells[1].colors.material);
    expect(solidCells[0].colors.phase).not.toBe(emptyCells[0].colors.phase);
    const plain = selectVisibleBlueprintCells({ cells: [{ x: 0, y: 1, z: 2, expect: "oak_slab", properties: { type: "top" } }],
      heightRange: null, phaseFilter: { mode: "all" }, showEmpty: false }).solidCells;
    expect(plain[0]).toMatchObject({ status: "unobserved", colors: { progress: 0x64748b }, parts: [{ center: [0.5, 0.75, 0.5] }] });
  });

  it("shows a shared cell in each owning phase without duplicating the cumulative view", () => {
    const shared = { phases: [route.phases[0], { ...route.phases[1], cells: [cells[1], cells[2]] }] };
    const options = { cells, route: shared, heightRange: null, showEmpty: true };
    expect(selectVisibleBlueprintCells({ ...options, phaseFilter: { mode: "only", phaseIndex: 1 } }).solidCells)
      .toMatchObject([{ expect: "oak_slab", phaseId: "p5_cleanup_scaffolding" }]);
    expect(selectVisibleBlueprintCells({ ...options, phaseFilter: { mode: "up_to", phaseIndex: 1 } }).solidCells).toHaveLength(2);
  });

  it("distinguishes masonry, timber, utility blocks, crops, liquids and lighting in the material palette", () => {
    const names = ["stone", "cobblestone", "stone_bricks", "bricks", "nether_bricks", "oak_log", "birch_log", "oak_planks",
      "spruce_planks", "birch_planks", "cherry_planks", "mangrove_planks", "glass", "torch", "soul_lantern",
      "crafting_table", "furnace", "chest", "red_bed", "water", "lava", "dirt", "grass_block", "farmland", "wheat", "carrots"];
    const { solidCells } = selectVisibleBlueprintCells({ cells: names.map((expect, x) => ({ x, y: 0, z: 0, expect: `minecraft:${expect}` })),
      heightRange: null, phaseFilter: { mode: "all" }, showEmpty: false });
    expect(new Set(solidCells.map((cell) => cell.colors.material)).size).toBe(names.length);
    expect(solidCells.every((cell) => cell.phaseId === undefined && cell.status === "unobserved")).toBe(true);
  });

  it("renders stairs, doors, fence connections and fixtures with partial-cell geometry", () => {
    const shapes = (expect: string, properties: Record<string, string | boolean> = {}) => selectVisibleBlueprintCells({
      cells: [{ x: 0, y: 0, z: 0, expect, properties }], heightRange: null, phaseFilter: { mode: "all" }, showEmpty: false,
    }).solidCells[0].parts;
    for (const facing of ["east", "west", "north", "south"]) {
      for (const half of ["top", "bottom"]) {
        const steps = shapes("stone_stairs", { facing, half });
        expect(steps, facing).toHaveLength(2);
        expect(steps[0].size[1]).toBe(0.5);
        expect(steps[0].center[1]).not.toBe(steps[1].center[1]);
      }
      const door = shapes("oak_door", { facing, half: "lower" });
      expect(door[0].size[1]).toBe(1);
      expect(Math.min(...door[0].size)).toBeLessThan(0.25);
      expect(shapes("oak_door", { facing, half: "upper" }).length).toBeGreaterThan(door.length);
      for (const hinge of ["left", "right"]) expect(shapes("oak_door", { facing, open: true, hinge })[0].size).not.toEqual(door[0].size);
    }
    expect(shapes("oak_slab", { type: "double" })[0].size).toEqual([1, 1, 1]);
    expect(shapes("oak_trapdoor", { half: "top" })[0].center[1]).toBeGreaterThan(0.75);
    expect(shapes("oak_trapdoor", { half: "bottom" })[0].center[1]).toBeLessThan(0.25);
    expect(shapes("oak_trapdoor", { open: "true" })[0].size[1]).toBe(1);
    expect(shapes("oak_fence")).toHaveLength(1);
    expect(shapes("oak_fence", { west: true, east: "true", north: true, south: true })).toHaveLength(9);
    for (const name of ["torch", "lantern", "chest", "red_bed", "wheat"]) {
      expect(shapes(name)[0].size[1], name).toBeLessThan(1);
    }
  });
});

const origin = [-3, 64, 9];
const schematic = { blueprintId: "porch", title: "门廊", origin, size: [2, 3, 2] };
const properties = { type: "top", waterlogged: false, level: 3 };
const minecraftFile = {
  ...schematic, format: "minecraft.palette-rle.v1", schemaVersion: 1,
  palette: [{ name: "ludens:unspecified" }, { name: "minecraft:air" }, { name: "minecraft:oak_slab", properties }, { name: "mod:jade" }],
  layers: [{ y: 66, runs: [[0, 1], [2, 1], [1, 1], [3, 1]] }],
};
const genericFile = {
  ...schematic, format: "ludens.voxel-rle.v1", version: 1,
  palette: [{ expect: "empty" }, { expect: "oak_slab", properties }, { expect: "mod:jade" }],
  layers: [{ y: 66, rle: [[0, 1], [2, 1], [1, 1], [3, 1]] }],
};

describe("local blueprint import", () => {
  it.each([["porch.mcschem.json", minecraftFile], ["porch.blueprint.json", genericFile]] as const)(
    "decodes %s, preserving world coordinates, typed states, explicit clearance and omitted space", (_name, payload) => {
      const doc = decodeLocalBlueprint(JSON.stringify(payload));
      expect(doc.bounds).toEqual({ min: { x: -3, y: 64, z: 9 }, max: { x: -2, y: 66, z: 10 } });
      expect(doc.cells).toEqual([
        { x: -2, y: 66, z: 9, expect: "oak_slab", properties },
        { x: -3, y: 66, z: 10, expect: "empty" },
        { x: -2, y: 66, z: 10, expect: "mod:jade" },
      ]);
      expect(doc.countsByExpect).toEqual({ oak_slab: 1, empty: 1, "mod:jade": 1 });
    });

  it("retains route, reconciliation and typed properties in a plain JSON record", () => {
    const { blueprint } = blueprintDetailSample;
    const record = { ...blueprint, progress: { ...blueprint.progress, phases: [{ ...blueprint.progress.phases[0], status: "blocked_unobserved" }] } };
    expect(decodeLocalBlueprint(JSON.stringify(record))).toMatchObject(record);
  });

  it("imports local builds larger than an agent design job and rejects oversized runs before expansion", () => {
    const layer = (width: number) => JSON.stringify({ ...genericFile, size: [width, 1, 1], layers: [{ y: 64, rle: [[2, width]] }] });
    const plan = decodeLocalBlueprint(layer(20_000));
    expect(plan.cells).toHaveLength(20_000);
    expect(plan.cells[19_999]).toEqual({ x: 19_996, y: 64, z: 9, expect: "oak_slab", properties });
    expect(() => decodeLocalBlueprint(layer(4_000_000_000))).toThrow(/上限/);
  });

  it.each([
    ["invalid JSON", "{"], ["unknown codec", { ...genericFile, format: "v2" }],
    ["missing palette", { ...genericFile, palette: null }],
    ["fractional origin", { ...genericFile, origin: [1.5, 2, 3] }],
    ["non-object entry", { ...genericFile, palette: [null] }],
    ["wrong block name", { ...minecraftFile, palette: [{ name: 25 }] }],
    ["outside plain bounds", { ...blueprintDetailSample.blueprint, cells: [{ x: -20, y: 64, z: 3, expect: "stone" }] }],
    ["fractional cell coordinate", { ...blueprintDetailSample.blueprint, cells: [{ x: -0.5, y: 64, z: 3, expect: "bricks" }] }],
    ["zero dimension", { ...genericFile, size: [1, 0, 1] }],
    ["out-of-bounds layer", { ...genericFile, layers: [{ y: -1, rle: [[1, 4]] }] }],
    ["nonexistent palette entry", { ...minecraftFile, layers: [{ y: 64, runs: [[4, 4]] }] }],
    ["overlong omitted run", { ...minecraftFile, layers: [{ y: 64, runs: [[0, 5]] }] }],
    ["truncated layer", { ...genericFile, layers: [{ y: 64, rle: [[1, 3]] }] }],
    ["invalid property type", { ...minecraftFile, palette: [{ name: "stone", properties: { bad: null } }] }],
  ])("rejects %s", (_name, payload) => {
    expect(() => decodeLocalBlueprint(typeof payload === "string" ? payload : JSON.stringify(payload))).toThrow();
  });
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.setItem("ludens.console.developerMode", "true");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  localStorage.removeItem("ludens.console.developerMode");
  act(() => root.unmount());
  host.remove();
});

async function openConsole(hash: string, respond?: (url: string) => Response | Promise<Response> | undefined) {
  window.history.replaceState(null, "", hash);
  const calls: string[] = [];
  const api = createApiClient({ fetch: async (input, init) => {
    const url = String(input);
    calls.push(url);
    return await respond?.(url) ?? jsonResponse(/\/sessions\?/.test(url)
      ? { items: [sessionStateSample] } : sampleBodyFor(url, init?.method ?? "GET"));
  } });
  const stream = createStreamStore({
    issueTicket: (sessions) => api.issueStreamTicket(sessions),
    createEventSource: () => ({ onopen: null, onerror: null, addEventListener() {}, close() {} }),
  });
  await act(async () => root.render(<ConsoleApp backend={{ api, auth: createAuthStore(), stream }} />));
  return calls;
}

async function go(hash: string) {
  await act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
}

it("opens the studio from the tools group, command palette and both Session quick links", async () => {
  await openConsole("#/sessions");
  const atlas = host.querySelector('nav a[href="#/voxel-atlas"]')!;
  expect(atlas.parentElement?.textContent).toContain("工具");
  expect(atlas.nextElementSibling?.textContent).toBe("空间蓝图");
  expect(atlas.nextElementSibling?.getAttribute("href")).toBe("#/blueprints");
  const quick = 'main a[href="#/blueprints?session=alpha"]';
  expect(host.querySelector(quick)?.textContent).toBe("空间蓝图");
  await go("#/sessions/alpha");
  expect(host.querySelector(quick)?.textContent).toBe("空间蓝图");
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true })));
  const command = host.querySelector<HTMLButtonElement>('[role="option"][id$="nav-blueprints"]')!;
  expect(command.textContent).toContain("空间蓝图");
  await act(async () => command.click());
  expect(window.location.hash).toBe("#/blueprints");
});

const button = (label: string) => [...host.querySelectorAll("button")].find((el) => el.textContent?.trim() === label)!;
const option = async (label: string, value: string) => {
  const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

it("browses session blueprints, material reconciliation and async jobs with a stable deep link", async () => {
  const calls = await openConsole("#/blueprints?session=alpha");
  expect(host.querySelector('select[data-role="session-select"]')).not.toBeNull();
  expect(host.querySelector('select[data-role="blueprint-select"]')?.textContent).toContain("北门 · 施工中 · 2×2×1 · 1/3");
  for (const fact of ["清拆脚手架", "北侧有坑", "确认门向", "从外侧观察", "2, 65, 4", "job-court", "courtyard", "柱位冲突", "保留通道"]) {
    expect(host.textContent, fact).toContain(fact);
  }
  expect(host.querySelector('table[aria-label="材料对账"]')?.textContent).toContain("oak_slab101");
  expect(window.location.hash).toBe("#/blueprints?session=alpha&id=gate");
  await option("选择蓝图", "east arch");
  expect(window.location.hash).toBe("#/blueprints?session=alpha&id=east%20arch");
  expect(host.querySelector('h2[data-role="blueprint-title"]')?.textContent).toBe("东拱门");
  expect(calls.filter((url) => url.endsWith("/blueprints"))).toHaveLength(1);
  expect(calls.filter((url) => url.endsWith("/blueprints/gate"))).toHaveLength(1);
  expect(calls.filter((url) => url.endsWith("/blueprints/east%20arch"))).toHaveLength(1);
});

it("steps phases, recolors and slices the scene, then reveals and focuses a misplaced clearance cell", async () => {
  await openConsole("#/blueprints?session=alpha&id=gate");
  const count = () => host.querySelector('[aria-label="可见方格"]')?.textContent;
  expect(count()).toContain("实体 2 · 净空 0");
  for (const name of ["施工对账", "阶段着色", "材质原色"]) {
    await act(async () => button(name).click());
    expect(button(name).getAttribute("aria-pressed")).toBe("true");
  }
  await act(async () => host.querySelector<HTMLInputElement>('input[aria-label="显示 empty 净空/清拆格"]')!.click());
  await option("阶段筛选", "only");
  await act(async () => button("下一阶段").click());
  expect(count()).toContain("实体 0 · 净空 1");
  await option("阶段筛选", "up_to");
  expect(count()).toContain("实体 2 · 净空 1");
  await act(async () => host.querySelector('[aria-label="最大渲染高度 Y"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" })));
  expect(count()).toContain("实体 2 · 净空 0");
  await option("阶段筛选", "all");
  await act(async () => button("错放/待拆格 (misplaced)").click());
  await act(async () => button("(0, 65, 3)").click());
  const inspector = host.querySelector('[aria-label="方格检查器"]')!;
  for (const field of ["(0, 65, 3)", "empty", "misplaced", "p5_cleanup_scaffolding"]) expect(inspector.textContent).toContain(field);
  expect(count()).toContain("净空 1");
});

it("requests the expanded observed terrain only on demand and excludes planned solids and air", async () => {
  const calls = await openConsole("#/blueprints?session=alpha&id=gate", (url) => {
    if (!url.includes("/voxel-map/region")) return;
    const stone = voxelRegionSample.cells[0];
    return jsonResponse({ ...voxelRegionSample, cells: [
      { ...stone, x: -1, y: 64, z: 3 }, { ...stone, x: -2, y: 62, z: 3 },
      { ...stone, x: -3, y: 63, z: 3, state: "minecraft:cave_air" },
    ] });
  });
  expect(calls.some((url) => url.includes("/voxel-map/"))).toBe(false);
  const toggle = host.querySelector<HTMLInputElement>('input[aria-label="叠加周边实景地形"]')!;
  await act(async () => toggle.click());
  expect(calls.some((url) => url.endsWith("/voxel-map/summary"))).toBe(true);
  const query = new URL(calls.find((url) => url.includes("/voxel-map/region"))!, "http://localhost").searchParams;
  expect(Object.fromEntries(query)).toEqual({
    worldId: "world", dimension: "overworld", minX: "-4", maxX: "3", minY: "61", maxY: "67", minZ: "0", maxZ: "6", limitPreset: "standard",
  });
  expect(host.textContent).toContain("实景 1 格");
  await act(async () => toggle.click());
  expect(host.textContent).not.toContain("实景 1 格");
});

it("keeps the blueprint available when the Session has no voxel map", async () => {
  await openConsole("#/blueprints?session=alpha", (url) => url.endsWith("/voxel-map/summary")
    ? jsonResponse({ error: { code: "voxel_map_not_found", message: "absent" } }, 404) : undefined);
  await act(async () => host.querySelector<HTMLInputElement>('input[aria-label="叠加周边实景地形"]')!.click());
  expect(host.textContent).toContain("该 Session 尚无空间体素地图数据。");
  expect(host.querySelector('h2[data-role="blueprint-title"]')?.textContent).toBe("北门");
});

it("lets the operator disambiguate terrain dimensions and drops the old region when switching scope", async () => {
  const scopes = [voxelSummarySample.scopes[0], { ...voxelSummarySample.scopes[0], dimension: "nether" }];
  const calls = await openConsole("#/blueprints?session=alpha", (url) => {
    if (url.endsWith("/voxel-map/summary")) return jsonResponse({ ...voxelSummarySample, scopes });
    if (url.includes("dimension=nether")) return jsonResponse({ ...voxelRegionSample, query: { ...voxelRegionSample.query, dimension: "nether" }, cells: [] });
  });
  await act(async () => host.querySelector<HTMLInputElement>('input[aria-label="叠加周边实景地形"]')!.click());
  expect(host.textContent).toContain("请选择实景世界与维度");
  expect(calls.some((url) => url.includes("/voxel-map/region"))).toBe(false);
  await option("实景世界与维度", JSON.stringify(["world", "overworld"]));
  expect(host.textContent).toContain("overworld · 实景 1 格");
  await option("实景世界与维度", JSON.stringify(["world", "nether"]));
  expect(host.textContent).toContain("nether · 实景 0 格");
});

it("inspects typed block properties by coordinate when WebGL is unavailable", async () => {
  await openConsole("#/blueprints?session=alpha");
  const input = host.querySelector<HTMLInputElement>('input[aria-label="方格坐标"]')!;
  const setAddress = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("定位").click());
  };
  await setAddress("3,4,5");
  expect(host.textContent).toContain("蓝图中没有这个坐标");
  await setAddress("0, 64, 3");
  const inspector = host.querySelector('[aria-label="方格检查器"]')!;
  for (const fact of ["oak_slab", "type", "bottom", "waterlogged", "false", "level", "2", "missing"]) expect(inspector.textContent).toContain(fact);
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="关闭方格检查器"]')!.click());
  expect(host.querySelector('[aria-label="方格检查器"]')).toBeNull();
});

it("imports a local schematic from the file picker and a plain record by dropping it, without uploading either", async () => {
  const calls = await openConsole("#/blueprints?session=alpha&id=gate");
  const file = (name: string, data: unknown) => new File([JSON.stringify(data)], name, { type: "application/json" });
  const load = async (name: string, data: unknown, via: "picker" | "drop", expected: string) => {
    const files = [file(name, data)];
    await act(async () => {
      if (via === "picker") {
        const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
        Object.defineProperty(input, "files", { configurable: true, value: files });
        input.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        const drop = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { files, types: ["Files"] } });
        host.querySelector('[aria-label="空间蓝图工具"]')!.dispatchEvent(drop);
      }
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(host.textContent).toContain(expected);
    });
  };
  await load("porch.mcschem.json", minecraftFile, "picker", "门廊");
  expect(window.location.hash).toBe("#/blueprints");
  expect(host.querySelector('h2[data-role="blueprint-title"]')?.textContent).toBe("门廊");
  expect(host.querySelector<HTMLInputElement>('input[aria-label="叠加周边实景地形"]')?.disabled).toBe(true);
  const beforeDrop = [...calls];
  await load("gate.json", blueprintDetailSample.blueprint, "drop", "北门");
  expect(host.querySelector('h2[data-role="blueprint-title"]')?.textContent).toBe("北门");
  await load("bad.blueprint.json", { ...genericFile, version: 3 }, "drop", "无法导入 bad.blueprint.json");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("无法导入 bad.blueprint.json");
  expect(host.querySelector('h2[data-role="blueprint-title"]')?.textContent).toBe("北门");
  expect(calls).toEqual(beforeDrop);
});

it("keeps a newer selection when an older Session detail finishes late and displays jobs before any plan exists", async () => {
  let release!: (response: Response) => void;
  await openConsole("#/blueprints?session=alpha&id=gate", (url) => {
    if (url.endsWith("/blueprints/gate")) return new Promise<Response>((resolve) => { release = resolve; });
    if (url.endsWith("/sessions/beta/blueprints")) return jsonResponse({ ...blueprintListSample, sessionKey: "beta", blueprints: [] });
    if (/\/sessions\?/.test(url)) return jsonResponse({ items: [sessionStateSample, { ...sessionStateSample, sessionKey: "beta" }] });
  });
  await option("选择 Session", "beta");
  expect(window.location.hash).toBe("#/blueprints?session=beta");
  expect(host.textContent).toContain("job-court");
  await act(async () => release(jsonResponse(blueprintDetailSample)));
  expect(host.querySelector('h2[data-role="blueprint-title"]')).toBeNull();
  expect(host.textContent).toContain("此 Session 暂无可显示的蓝图");
});

it("keeps an explicit missing deep link and refreshes it after the blueprint becomes available", async () => {
  let missing = true;
  await openConsole("#/blueprints?session=alpha&id=gate", (url) => url.endsWith("/blueprints/gate") && missing
    ? jsonResponse({ error: { code: "blueprint_not_found", message: "gone" } }, 404) : undefined);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("找不到该空间蓝图，可能已被清理或替换。");
  expect(window.location.hash).toBe("#/blueprints?session=alpha&id=gate");
  missing = false;
  await act(async () => button("刷新").click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector('h2[data-role="blueprint-title"]')?.textContent).toBe("北门");
  missing = true;
  await act(async () => button("刷新").click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("blueprint_not_found");
  expect(host.querySelector('h2[data-role="blueprint-title"]')).toBeNull();
});

describe("blueprint REST boundary", () => {
  it("reads both encoded routes with cancellation and preserves nested blueprint evidence", async () => {
    const { calls, fetchImpl } = recorder(({ url }) => jsonResponse(url.endsWith("/blueprints") ? blueprintListSample : blueprintDetailSample));
    const api = createApiClient({ fetch: fetchImpl });
    const options = { signal: new AbortController().signal };
    expect(await api.listSessionBlueprints("a b", options)).toEqual(blueprintListSample);
    expect(await api.getSessionBlueprint("a b", "arch 50%", options)).toEqual(blueprintDetailSample);
    expect(calls.map(({ url, init }) => [url, init.method, init.signal])).toEqual([
      ["/api/v1/sessions/a%20b/blueprints", "GET", options.signal],
      ["/api/v1/sessions/a%20b/blueprints/arch%2050%25", "GET", options.signal],
    ]);
  });

  it.each([
    ["summary lifecycle", { ...blueprintListSample, blueprints: [{ ...blueprintListSample.blueprints[0], status: "invented" }] }, parseSessionBlueprintsList],
    ["job stage", { ...blueprintListSample, designJobs: [{ ...blueprintListSample.designJobs[0], stage: "unknown" }] }, parseSessionBlueprintsList],
    ...Object.entries({
      "cell property": { cells: [{ x: 1, y: 2, z: 3, expect: "slab", properties: { type: [] } }] },
      "route coordinate": { route: { phases: [{ phaseId: "a", title: "A", cells: [{ x: "0", y: 1, z: 2 }] }] } },
      "material counts": { progress: { ...blueprintDetailSample.blueprint.progress, materialProgress: { slab: { total: 1, matched: 0 } } } },
      "cell evidence": { progress: { ...blueprintDetailSample.blueprint.progress, observedCellStatuses: { "1,2,3": "unknown" } } },
      "API phase status": { progress: { ...blueprintDetailSample.blueprint.progress, phases: [{ ...blueprintDetailSample.blueprint.progress.phases[0], status: "blocked_unobserved" }] } },
    }).map(([label, change]) => [label, { ...blueprintDetailSample, blueprint: { ...blueprintDetailSample.blueprint, ...change } }, parseSessionBlueprintDetail] as const),
  ] as const)("rejects malformed %s", (_label, payload, parse) => {
    expect(() => parse(payload)).toThrow(ResponseValidationError);
  });
});

it("hides blueprint links for non-blueprint sessions and handles unsupported sessions in Blueprint Studio", async () => {
  const supported = { ...sessionStateSample, sessionKey: "mc-1", supportsBlueprints: true };
  const unsupported = { ...sessionStateSample, sessionKey: "stellaris-1", supportsBlueprints: false };
  const respond = (url: string) => {
    if (/\/sessions\?/.test(url)) return jsonResponse({ items: [supported, unsupported] });
    if (url.endsWith("/sessions/stellaris-1")) {
      const detail = sampleBodyFor("/api/v1/sessions/alpha", "GET") as { state: typeof sessionStateSample };
      return jsonResponse({ ...detail, state: unsupported });
    }
    if (url.endsWith("/sessions/stellaris-1/blueprints")) {
      return jsonResponse({ error: { code: "blueprints_unsupported", message: "unsupported" } }, 422);
    }
    return undefined;
  };
  const calls = await openConsole("#/sessions", respond);
  expect(host.querySelector('main a[href="#/blueprints?session=mc-1"]')).not.toBeNull();
  expect(host.querySelector('main a[href="#/blueprints?session=stellaris-1"]')).toBeNull();

  await go("#/sessions/stellaris-1");
  expect(host.querySelector('main a[href="#/blueprints?session=stellaris-1"]')).toBeNull();

  await go("#/blueprints");
  const options = [...host.querySelectorAll<HTMLOptionElement>('select[data-role="session-select"] option')]
    .map((el) => el.value);
  expect(options).toContain("mc-1");
  expect(options).not.toContain("stellaris-1");

  const callsBeforeDeepLink = calls.length;
  await go("#/blueprints?session=stellaris-1");
  expect(host.textContent).toContain("该 Session 使用的游戏适配器未启用空间蓝图功能");
  expect(
    calls.slice(callsBeforeDeepLink).filter((url) => url.endsWith("/sessions/stellaris-1/blueprints"))
  ).toHaveLength(0);
});

it("skips blueprint API requests on a cold deep link to an unsupported session", async () => {
  const unsupported = { ...sessionStateSample, sessionKey: "stellaris-1", supportsBlueprints: false };
  const calls = await openConsole("#/blueprints?session=stellaris-1&id=bp-1", (url) => {
    if (/\/sessions\?/.test(url)) return jsonResponse({ items: [unsupported] });
    if (url.includes("/sessions/stellaris-1/blueprints")) {
      return jsonResponse({ error: { code: "blueprints_unsupported", message: "unsupported" } }, 422);
    }
    return undefined;
  });
  expect(host.textContent).toContain("该 Session 使用的游戏适配器未启用空间蓝图功能");
  expect(calls.filter((url) => url.includes("/sessions/stellaris-1/blueprints"))).toHaveLength(0);
});

it("renders a localized error when a direct blueprints request returns 422 blueprints_unsupported", async () => {
  await openConsole("#/blueprints?session=ghost", (url) => {
    if (url.endsWith("/sessions/ghost/blueprints")) {
      return jsonResponse({ error: { code: "blueprints_unsupported", message: "not supported" } }, 422);
    }
    return undefined;
  });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("该 Session 使用的游戏适配器未启用空间蓝图功能");
});
