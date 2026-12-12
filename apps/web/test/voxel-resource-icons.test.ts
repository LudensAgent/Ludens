// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import manifest from "../src/voxel-atlas/mc-resource-icons.json";
import type { FactMarker } from "../src/voxel-atlas/types";

function makeFact(
  overrides: Partial<FactMarker> & Pick<FactMarker, "type" | "label">
): FactMarker {
  return {
    id: `fact:${overrides.label}`,
    kind: overrides.kind ?? overrides.type,
    worldId: "minecraft:test@default",
    dimension: "overworld",
    pos: { x: 0, y: 64, z: 0 },
    locationKind: "exact",
    observedAt: 1_700_000_000_000,
    source: "vision",
    gone: false,
    data: {},
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("voxel-atlas Minecraft resource block icons", () => {
  it("normalizes namespaced, blockstate-annotated, and formatted resource labels", async () => {
    const { normalizeResourceBlockId } = await import("../src/voxel-atlas/icons");
    const cases: readonly { readonly input: string; readonly expected: string }[] = [
      { input: "acacia_log", expected: "acacia_log" },
      { input: "minecraft:deepslate_diamond_ore", expected: "deepslate_diamond_ore" },
      { input: "MINECRAFT:Oak_Log[axis=y]", expected: "oak_log" },
      { input: "polished-blackstone-brick-stairs[facing=north]", expected: "polished_blackstone_brick_stairs" },
      { input: "  nether quartz ore  ", expected: "nether_quartz_ore" },
      { input: "   ", expected: "" },
    ];
    for (const c of cases) {
      expect(normalizeResourceBlockId(c.input), c.input).toBe(c.expected);
    }
  });

  it("maps every observed Minecraft resource block category to the sprite sheet and falls back cleanly for unmapped labels", async () => {
    const { resolveResourceBlockIcon } = await import("../src/voxel-atlas/icons");
    const mappedLabels = [
      "acacia_log",
      "oak_log",
      "crimson_stem",
      "warped_stem",
      "nether_quartz_ore",
      "nether_gold_ore",
      "coal_ore",
      "copper_ore",
      "iron_ore",
      "gold_ore",
      "lapis_ore",
      "deepslate_diamond_ore",
      "deepslate_redstone_ore",
      "deepslate_lapis_ore",
      "deepslate_iron_ore",
      "deepslate_gold_ore",
      "deepslate_copper_ore",
      "emerald_ore",
      "ancient_debris",
      "magma_block",
      "shroomlight",
      "glowstone",
      "gravel",
      "clay",
      "soul_sand",
      "obsidian",
      "crying_obsidian",
      "pumpkin",
      "carved_pumpkin",
      "gold_block",
      "crimson_fungus",
      "warped_fungus",
      "red_mushroom",
      "brown_mushroom",
      "polished_blackstone_brick_stairs",
      "nether_brick_stairs",
      "nether_brick_slab",
      "nether_brick_fence",
      "oak_fence_gate",
      "wheat",
      "sugar_cane",
      "rail",
      "powered_rail",
      "amethyst_cluster",
      "cobweb",
      "spawner",
      "beehive",
      "tnt",
    ];
    for (const label of mappedLabels) {
      const resolved = resolveResourceBlockIcon({ label, kind: "resource" });
      expect(resolved, label).not.toBeNull();
      expect(resolved!.blockId, label).toBe(label);
      expect(resolved!.index, label).toBe(
        (manifest.icons as Record<string, number>)[label]
      );
    }

    // Falls back to `kind` when `label` is a human display name.
    expect(
      resolveResourceBlockIcon({ label: "North Vein", kind: "minecraft:iron_ore" })
    ).toEqual({
      blockId: "iron_ore",
      index: (manifest.icons as Record<string, number>)["iron_ore"],
    });

    // Unmapped or non-Minecraft resource labels return null for procedural fallback.
    expect(
      resolveResourceBlockIcon({ label: "alien_crystal_deposit", kind: "resource" })
    ).toBeNull();
  });

  it("hydrates resource canvases, updates img elements, and notifies subscribers when the sprite sheet loads", async () => {
    const drawCalls: Array<{
      readonly sx: number;
      readonly sy: number;
      readonly sw: number;
      readonly sh: number;
      readonly dw: number;
      readonly dh: number;
    }> = [];
    let urlCounter = 0;

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () =>
        ({
          imageSmoothingEnabled: true,
          fillStyle: "",
          fillRect: () => undefined,
          clearRect: () => undefined,
          drawImage: (
            _source: unknown,
            a: number,
            b: number,
            c?: number,
            d?: number,
            _e?: number,
            _f?: number,
            g?: number,
            h?: number
          ) => {
            if (typeof g === "number" && typeof h === "number" && typeof c === "number" && typeof d === "number") {
              drawCalls.push({ sx: a, sy: b, sw: c, sh: d, dw: g, dh: h });
            }
          },
        }) as unknown as CanvasRenderingContext2D
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(() => {
      urlCounter += 1;
      return `data:image/png;base64,frame-${urlCounter}`;
    });

    let loadedImageInstance: {
      src: string;
      decoding: string;
      onload: (() => void) | null;
      onerror: (() => void) | null;
    } | null = null;

    class MockImage {
      src = "";
      decoding = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        loadedImageInstance = this;
      }
    }
    vi.stubGlobal("Image", MockImage);

    const { factIconImage, factVisual, onFactIconsUpdated } = await import(
      "../src/voxel-atlas/icons"
    );

    const updates: number[] = [];
    const unsubscribe = onFactIconsUpdated(() => updates.push(1));

    const acaciaFact = makeFact({ type: "resource", label: "acacia_log" });
    const unknownFact = makeFact({ type: "resource", label: "mystery_mineral" });
    const containerFact = makeFact({ type: "container", label: "chest" });

    const acaciaVisual = factVisual(acaciaFact);
    expect(acaciaVisual.key).toBe("resource:mc:acacia_log");
    expect(acaciaVisual.canvas.width).toBe(manifest.cellSize);
    expect(acaciaVisual.canvas.height).toBe(manifest.cellSize);

    const acaciaImg = factIconImage(acaciaFact);
    const initialSrc = acaciaImg.src;
    expect(initialSrc).toContain("data:image/png;base64,frame-");

    // Unknown resource stays on procedural fallback; non-resource fact stays on its own sprite.
    expect(factVisual(unknownFact).key).toBe("resource:default");
    expect(factVisual(containerFact).key).toBe("container");

    // Simulate sprite sheet load completion.
    expect(loadedImageInstance).not.toBeNull();
    expect(loadedImageInstance!.src).toBeTruthy();
    loadedImageInstance!.onload?.();

    const acaciaIndex = (manifest.icons as Record<string, number>)["acacia_log"]!;
    const expectedCol = acaciaIndex % manifest.columns;
    const expectedRow = Math.floor(acaciaIndex / manifest.columns);
    expect(drawCalls).toContainEqual({
      sx: expectedCol * manifest.cellSize,
      sy: expectedRow * manifest.cellSize,
      sw: manifest.cellSize,
      sh: manifest.cellSize,
      dw: manifest.cellSize,
      dh: manifest.cellSize,
    });
    expect(acaciaImg.src).not.toBe(initialSrc);
    expect(updates).toEqual([1]);

    // Subsequent icons requested after atlas load draw synchronously without waiting.
    const drawCountBefore = drawCalls.length;
    const shroomlightVisual = factVisual(
      makeFact({ type: "resource", label: "shroomlight" })
    );
    expect(shroomlightVisual.key).toBe("resource:mc:shroomlight");
    expect(drawCalls.length).toBe(drawCountBefore + 1);

    unsubscribe();
  });

  it("keeps procedural fallback intact without throwing if the sprite sheet fails to load", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () =>
        ({
          imageSmoothingEnabled: true,
          fillStyle: "",
          fillRect: () => undefined,
          clearRect: () => undefined,
          drawImage: () => undefined,
        }) as unknown as CanvasRenderingContext2D
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,fallback"
    );

    let failedImageInstance: {
      onload: (() => void) | null;
      onerror: (() => void) | null;
    } | null = null;
    class FailingImage {
      src = "";
      decoding = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        failedImageInstance = this;
      }
    }
    vi.stubGlobal("Image", FailingImage);

    const { factVisual, onFactIconsUpdated } = await import(
      "../src/voxel-atlas/icons"
    );
    const updates: number[] = [];
    const unsubscribe = onFactIconsUpdated(() => updates.push(1));

    const visual = factVisual(makeFact({ type: "resource", label: "iron_ore" }));
    expect(visual.key).toBe("resource:mc:iron_ore");
    failedImageInstance!.onerror?.();

    expect(updates).toEqual([]);
    // Further mapped resource requests after failure still succeed cleanly.
    const next = factVisual(makeFact({ type: "resource", label: "coal_ore" }));
    expect(next.key).toBe("resource:mc:coal_ore");
    unsubscribe();
  });
});

describe("voxel-atlas Minecraft entity icons", () => {
  it("normalizes namespaced, annotated, alias, and wood-boat entity labels", async () => {
    const { normalizeEntityIconId } = await import("../src/voxel-atlas/icons");
    const cases: readonly { readonly input: string; readonly expected: string }[] = [
      { input: "pig", expected: "pig" },
      { input: "minecraft:iron_golem", expected: "iron_golem" },
      { input: "Villager (librarian)", expected: "villager" },
      { input: "oak_boat", expected: "boat" },
      { input: "spruce_chest_boat", expected: "chest_boat" },
      { input: "bamboo_raft", expected: "boat" },
      { input: "bamboo_chest_raft", expected: "chest_boat" },
      { input: "zombie_pigman", expected: "zombified_piglin" },
      { input: "mushroom_cow", expected: "mooshroom" },
      { input: "   ", expected: "" },
    ];
    for (const c of cases) {
      expect(normalizeEntityIconId(c.input), c.input).toBe(c.expected);
    }
  });

  it("maps observed Minecraft mobs and vehicles to the entity sprite sheet and returns null for unknown labels", async () => {
    const { resolveEntityIcon } = await import("../src/voxel-atlas/icons");
    const mapped = [
      "pig",
      "cow",
      "sheep",
      "chicken",
      "villager",
      "wandering_trader",
      "iron_golem",
      "wolf",
      "fox",
      "horse",
      "zombie",
      "skeleton",
      "creeper",
      "spider",
      "enderman",
      "oak_boat",
      "minecart",
    ];
    for (const label of mapped) {
      const hit = resolveEntityIcon({ label, kind: "tracked_mob" });
      expect(hit, label).not.toBeNull();
      expect(typeof hit!.index).toBe("number");
    }
    expect(
      resolveEntityIcon({ label: "custom_mystery_npc", kind: "tracked_mob" })
    ).toBeNull();
  });
});
