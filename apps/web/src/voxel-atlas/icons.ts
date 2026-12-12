import entityAtlasManifest from "./mc-entity-icons.json";
import entityAtlasUrl from "./mc-entity-icons.webp";
import resourceAtlasManifest from "./mc-resource-icons.json";
import resourceAtlasUrl from "./mc-resource-icons.webp";
import type { FactMarker } from "./types";

/** Pixel-art stand-ins for recorded facts, with Minecraft block & entity icons for mapped entries. */
export type IconKind =
  | "resource"
  | "container"
  | "portal"
  | "place"
  | "anchor"
  | "entity"
  | "air"
  | "gone"
  | "redstone"
  | "heatmap";

export type FactVisual = { key: string; canvas: HTMLCanvasElement };

type SpriteSheetManifest = {
  readonly cellSize: number;
  readonly columns: number;
  readonly icons: Readonly<Record<string, number>>;
};

const RESOURCE_ATLAS = resourceAtlasManifest as SpriteSheetManifest;
const ENTITY_ATLAS = entityAtlasManifest as SpriteSheetManifest;

const ICON_SIZE = 16;
const ICON_SCALE = 4;

type Rgb = readonly [number, number, number];
type Sprite = {
  rows: readonly string[];
  palette: Readonly<Record<string, string>>;
};

const ICON_KINDS: readonly IconKind[] = [
  "resource",
  "container",
  "portal",
  "place",
  "anchor",
  "entity",
  "air",
  "gone",
  "redstone",
  "heatmap",
];

const isIconKind = (value: string): value is IconKind =>
  (ICON_KINDS as readonly string[]).includes(value);

function createCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = ICON_SIZE * ICON_SCALE;
  canvas.height = ICON_SIZE * ICON_SCALE;
  return canvas;
}

function paintSprite({ rows, palette }: Sprite): HTMLCanvasElement {
  if (rows.length !== ICON_SIZE) {
    throw new Error(`Icon requires ${ICON_SIZE} rows, got ${rows.length}.`);
  }
  const canvas = createCanvas();
  const context = canvas.getContext("2d");
  if (!context) return canvas;
  context.imageSmoothingEnabled = false;
  rows.forEach((row, y) => {
    if (row.length !== ICON_SIZE) {
      throw new Error(`Icon row ${y} requires ${ICON_SIZE} columns, got ${row.length}.`);
    }
    for (let x = 0; x < ICON_SIZE; x += 1) {
      const color = palette[row[x]!];
      if (!color) continue;
      context.fillStyle = color;
      context.fillRect(x * ICON_SCALE, y * ICON_SCALE, ICON_SCALE, ICON_SCALE);
    }
  });
  return canvas;
}

const CHEST: Sprite = {
  rows: [
    "................",
    "................",
    "................",
    "..oooooooooooo..",
    "..ollllllllllo..",
    "..olwwwwwwwwlo..",
    "..oooooooooooo..",
    "..owwwwwwwwwwo..",
    "..owwwggggwwwo..",
    "..owwggGgggwwo..",
    "..owwwggggwwwo..",
    "..owwwwwwwwwwo..",
    "..oddddddddddo..",
    "..oooooooooooo..",
    "................",
    "................",
  ],
  palette: {
    o: "#2a1a0d",
    d: "#5a3717",
    w: "#8a5a2b",
    l: "#b98245",
    g: "#e7c45a",
    G: "#f7e39a",
  },
};

const PORTAL: Sprite = {
  rows: [
    "................",
    ".oooooooooooooo.",
    ".oOOOOOOOOOOOOo.",
    ".oOppppppppppOo.",
    ".oOppppppppQqOo.",
    ".oOpppppppQqpOo.",
    ".oOppppppQqppOo.",
    ".oOpppppQqpppOo.",
    ".oOppppQqppppOo.",
    ".oOpppQqpppppOo.",
    ".oOppQqppppppOo.",
    ".oOppQqppppppOo.",
    ".oOppppppppppOo.",
    ".oOOOOOOOOOOOOo.",
    ".oooooooooooooo.",
    "................",
  ],
  palette: {
    o: "#100a1e",
    O: "#2b1d4d",
    p: "#2a0a55",
    q: "#8b3bd8",
    Q: "#e2b0ff",
  },
};

const MAP: Sprite = {
  rows: [
    "................",
    "..oooooooooooo..",
    "..ollllllllllo..",
    "..olgllllbbllo..",
    "..olgllllbbllo..",
    "..olllrlllrllo..",
    "..ollllrlrlllo..",
    "..olllllrllllo..",
    "..ollllrlrlllo..",
    "..olllrlllrllo..",
    "..ollllllllllo..",
    "..onnnnnnnnnno..",
    "..oooooooooooo..",
    "................",
    "................",
    "................",
  ],
  palette: {
    o: "#5b4727",
    l: "#e9d9a6",
    n: "#c9b27a",
    g: "#6f9b5a",
    b: "#5a8fb5",
    r: "#b53a2c",
  },
};

const GLASS: Sprite = {
  rows: [
    "................",
    "................",
    "..oooooooooooo..",
    "..occcccccccco..",
    "..ocwcccccccco..",
    "..occwccccccco..",
    "..occcwcccccco..",
    "..occccwccccco..",
    "..occcccwcccco..",
    "..occccccwccco..",
    "..occcccccwcco..",
    "..occccccccwco..",
    "..occcccccccwo..",
    "..oooooooooooo..",
    "................",
    "................",
  ],
  palette: {
    o: "#a9dbe4",
    c: "rgba(205,238,244,0.26)",
    w: "rgba(255,255,255,0.85)",
  },
};

const ANCHOR: Sprite = {
  rows: [
    "................",
    "................",
    ".......oo.......",
    "......oPPo......",
    ".....oPppPo.....",
    "....oPppppPo....",
    "...oPppppppPo...",
    "..oPppppppppPo..",
    "...oPppppppPo...",
    "....oPppppPo....",
    ".....oPppPo.....",
    "......oPPo......",
    ".......oo.......",
    "................",
    "................",
    "................",
  ],
  palette: {
    o: "#4a1029",
    P: "#fbcfe8",
    p: "#ec4899",
  },
};

const REDSTONE: Sprite = {
  rows: [
    "................",
    "................",
    ".......rr.......",
    ".......rr.......",
    ".....r.rr.r.....",
    "......rrrr......",
    "..r...rrrr...r..",
    "..rr..rRRr..rr..",
    "..rr..rRRr..rr..",
    "..r...rrrr...r..",
    "......rrrr......",
    ".....r.rr.r.....",
    ".......rr.......",
    ".......rr.......",
    "................",
    "................",
  ],
  palette: { r: "#d9392b", R: "#8f1c14" },
};

const HEATMAP: Sprite = {
  rows: [
    "................",
    "..........rr....",
    ".........roor...",
    "........oo......",
    ".......oyy......",
    "......yy........",
    ".....yg.........",
    "....gg..........",
    "...gg...........",
    "...cg...........",
    "..cc............",
    "..c.............",
    ".bc.............",
    ".b..............",
    "................",
    "................",
  ],
  palette: {
    b: "#0ea5e9",
    c: "#38bdf8",
    g: "#22c55e",
    y: "#f59e0b",
    o: "#f97316",
    r: "#ef4444",
  },
};

const ENTITY_ROWS: readonly string[] = [
  "................",
  "................",
  "....oo....oo....",
  "...oEEo..oEEo...",
  "...oEEooooEEo...",
  "..oEEEEEEEEEEo..",
  "..oEEhEEEEhEEo..",
  "..oEEwKbbKwEEo..",
  "..oEEwKbbKwEEo..",
  "..oEEEEEEEEEEo..",
  "..oEEEEmmEEEEo..",
  "...oEEmmmmEEo...",
  "....oEEEEEEo....",
  ".....oooooo.....",
  "................",
  "................",
];

function entitySprite(primary: string, highlight: string, muzzle: string): Sprite {
  return {
    rows: ENTITY_ROWS,
    palette: {
      o: "#0f241c",
      E: primary,
      h: highlight,
      w: "#f8fafc",
      K: "#111827",
      b: highlight,
      m: muzzle,
    },
  };
}

const ENTITY: Sprite = entitySprite("#10b981", "#6ee7b7", "#047857");

const ENTITY_PALETTES: readonly (readonly [RegExp, readonly [string, string, string]])[] = [
  [/villager/, ["#10b981", "#6ee7b7", "#92400e"]],
  [/iron_golem/, ["#cbd5e1", "#f1f5f9", "#64748b"]],
  [/pig/, ["#f472b6", "#fbcfe8", "#db2777"]],
  [/sheep/, ["#e2e8f0", "#ffffff", "#94a3b8"]],
  [/cow|mooshroom|horse|donkey|mule|camel/, ["#a16207", "#d97706", "#713f12"]],
  [/chicken|bee/, ["#eab308", "#fef08a", "#d97706"]],
  [/fox|wolf|cat|llama|goat|rabbit/, ["#f97316", "#fed7aa", "#c2410c"]],
];

const ENTITY_ALIASES: Readonly<Record<string, string>> = {
  mushroom_cow: "mooshroom",
  snowman: "snow_golem",
  zombie_pigman: "zombified_piglin",
  villager_golem: "iron_golem",
  enderdragon: "ender_dragon",
};

/** Normalizes an entity label or kind into a bare Minecraft entity icon key. */
export function normalizeEntityIconId(raw: string): string {
  const withoutNamespace = raw.trim().replace(/^minecraft:/i, "");
  // Strip parenthetical annotations such as "villager (librarian)" or "[tag]".
  const withoutNotes = withoutNamespace.split(/[([（]/, 1)[0] ?? withoutNamespace;
  const normalized = withoutNotes
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (!normalized) return "";
  if (normalized in ENTITY_ALIASES) return ENTITY_ALIASES[normalized]!;
  if (normalized.endsWith("_chest_boat")) return "chest_boat";
  if (normalized.endsWith("_boat") || normalized.endsWith("_raft")) {
    return normalized.includes("chest") ? "chest_boat" : "boat";
  }
  return normalized;
}

/** Resolves an entity fact marker to its sprite-sheet entry, or null when unmapped. */
export function resolveEntityIcon(
  fact: Pick<FactMarker, "label" | "kind">
): { readonly entityId: string; readonly index: number } | null {
  for (const candidate of [fact.label, fact.kind]) {
    const entityId = normalizeEntityIconId(candidate);
    if (!entityId) continue;
    const index = ENTITY_ATLAS.icons[entityId];
    if (typeof index === "number") {
      return { entityId, index };
    }
  }
  return null;
}

function entityFallbackCanvas(fact: Pick<FactMarker, "label">): HTMLCanvasElement {
  const label = fact.label.trim().toLowerCase();
  for (const [pattern, [primary, highlight, muzzle]] of ENTITY_PALETTES) {
    if (pattern.test(label)) {
      const key = `entity:fallback:${pattern.source}`;
      return cachedCanvas(key, () => paintSprite(entitySprite(primary, highlight, muzzle)));
    }
  }
  return cachedCanvas("entity:fallback:default", () => paintSprite(ENTITY));
}

function entityVisualFor(fact: Pick<FactMarker, "label" | "kind">): FactVisual {
  const matched = resolveEntityIcon(fact);
  if (matched !== null) {
    const key = `entity:mc:${matched.entityId}`;
    return {
      key,
      canvas: entitySheet.createCanvas(key, matched.index, () =>
        entityFallbackCanvas(fact)
      ),
    };
  }
  const label = fact.label.trim().toLowerCase();
  for (const [pattern] of ENTITY_PALETTES) {
    if (pattern.test(label)) {
      return {
        key: `entity:fallback:${pattern.source}`,
        canvas: entityFallbackCanvas(fact),
      };
    }
  }
  return { key: "entity:fallback:default", canvas: entityFallbackCanvas(fact) };
}

const SPRITES: Record<
  "container" | "portal" | "place" | "anchor" | "entity" | "air" | "redstone" | "heatmap",
  Sprite
> = {
  container: CHEST,
  portal: PORTAL,
  place: MAP,
  anchor: ANCHOR,
  entity: ENTITY,
  air: GLASS,
  redstone: REDSTONE,
  heatmap: HEATMAP,
};

/** Accent colors for an ore block, matched loosely against the recorded label. */
const ORE_ACCENTS: readonly (readonly [RegExp, Rgb])[] = [
  [/diamond/, [79, 216, 214]],
  [/emerald/, [63, 191, 106]],
  [/gold|gilded/, [242, 201, 76]],
  [/iron/, [216, 193, 163]],
  [/copper/, [224, 123, 69]],
  [/redstone/, [214, 58, 47]],
  [/lapis/, [59, 95, 209]],
  [/coal/, [47, 52, 56]],
  [/quartz/, [236, 230, 220]],
  [/obsidian/, [106, 79, 160]],
  [/ancient_debris|netherite/, [120, 86, 68]],
  [/amethyst/, [150, 90, 210]],
];
const DEFAULT_ORE_ACCENT: Rgb = [79, 216, 214];

const hash2 = (x: number, y: number): number => {
  let hash = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  hash = Math.imul(hash ^ (hash >>> 13), 1274126177);
  return (hash ^ (hash >>> 16)) >>> 0;
};

const clamp = (value: number) => Math.max(0, Math.min(255, Math.round(value)));
const color = (rgb: Rgb, factor: number, delta: number) =>
  `rgb(${clamp(rgb[0] * factor + delta)},${clamp(rgb[1] * factor + delta)},${clamp(rgb[2] * factor + delta)})`;

/** Isometric cube used for resource ores; the accent marks the recorded material. */
function paintOre(accent: Rgb): HTMLCanvasElement {
  const canvas = createCanvas();
  const context = canvas.getContext("2d");
  if (!context) return canvas;
  context.imageSmoothingEnabled = false;
  const stone: Rgb = [126, 126, 126];
  const faceAt = (px: number, py: number): 0 | 1 | 2 | 3 => {
    if (py >= 0.5 && py <= 7.5 && Math.abs(px - 7.5) / 7 + Math.abs(py - 4) / 3.5 <= 1) return 1;
    if (px >= 0.5 && px <= 7.5 && py >= 4 + (px - 0.5) * 0.5 && py <= 11 + (px - 0.5) * 0.5) return 2;
    if (px >= 7.5 && px <= 14.5 && py >= 7.5 - (px - 7.5) * 0.5 && py <= 14.5 - (px - 7.5) * 0.5) return 3;
    return 0;
  };
  const faces: (0 | 1 | 2 | 3)[] = [];
  for (let y = 0; y < ICON_SIZE; y += 1) {
    for (let x = 0; x < ICON_SIZE; x += 1) {
      const face = faceAt(x + 0.5, y + 0.5);
      faces[y * ICON_SIZE + x] = face;
      if (!face) continue;
      const speck = hash2(x >> 1, y >> 1) % 17 === 0;
      const base = speck ? accent : stone;
      const factor =
        face === 1
          ? speck
            ? 1.16
            : 1.24
          : face === 2
            ? speck
              ? 0.96
              : 0.92
            : speck
              ? 0.78
              : 0.68;
      const highlight = speck && (x & 1) === 0 && (y & 1) === 0 ? 26 : 0;
      const noise = (hash2(x + 101, y + 57) % 11) - 5 + highlight;
      context.fillStyle = color(base, factor, noise);
      context.fillRect(x * ICON_SCALE, y * ICON_SCALE, ICON_SCALE, ICON_SCALE);
    }
  }
  // A dark silhouette keeps the block readable over bright terrain.
  for (let y = 0; y < ICON_SIZE; y += 1) {
    for (let x = 0; x < ICON_SIZE; x += 1) {
      if (!faces[y * ICON_SIZE + x]) continue;
      const open = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ].some(([dx, dy]) => {
        const nx = x + dx!;
        const ny = y + dy!;
        return (
          nx < 0 ||
          ny < 0 ||
          nx >= ICON_SIZE ||
          ny >= ICON_SIZE ||
          !faces[ny * ICON_SIZE + nx]
        );
      });
      if (!open) continue;
      context.fillStyle = "#33302c";
      context.fillRect(x * ICON_SCALE, y * ICON_SCALE, ICON_SCALE, ICON_SCALE);
    }
  }
  return canvas;
}

/** Red circle with a slash: the barrier sign used for retired or gone records. */
function paintBarrier(): HTMLCanvasElement {
  const canvas = createCanvas();
  const context = canvas.getContext("2d");
  if (!context) return canvas;
  context.imageSmoothingEnabled = false;
  for (let y = 0; y < ICON_SIZE; y += 1) {
    for (let x = 0; x < ICON_SIZE; x += 1) {
      const dx = x + 0.5 - 8;
      const dy = y + 0.5 - 8;
      const distance = Math.hypot(dx, dy);
      const ring = distance <= 7.1 && distance >= 5.1;
      const slash = distance < 5.1 && Math.abs(dx - dy) <= 1.35;
      if (!ring && !slash) continue;
      context.fillStyle =
        ring && distance > 6.55
          ? "#8f1f16"
          : slash && distance > 3.6
            ? "#e04434"
            : "#c92c20";
      context.fillRect(x * ICON_SCALE, y * ICON_SCALE, ICON_SCALE, ICON_SCALE);
    }
  }
  return canvas;
}

const canvasCache = new Map<string, HTMLCanvasElement>();
const urlCache = new Map<string, string>();
const iconUpdateListeners = new Set<() => void>();

type AtlasState = "idle" | "loading" | "loaded" | "failed";

type SpriteSheetLoader = {
  createCanvas: (
    key: string,
    index: number,
    createFallback: () => HTMLCanvasElement
  ) => HTMLCanvasElement;
  trackPendingImage: (img: HTMLImageElement, visual: FactVisual) => void;
};

function createSpriteSheetLoader(
  manifest: SpriteSheetManifest,
  url: string
): SpriteSheetLoader {
  const cellSize = manifest.cellSize;
  const columns = manifest.columns;
  let state: AtlasState = "idle";
  let sheetImage: HTMLImageElement | null = null;
  const pendingCanvases = new Map<
    string,
    { readonly canvas: HTMLCanvasElement; readonly index: number }
  >();
  const pendingImages = new Set<{
    readonly img: HTMLImageElement;
    readonly visual: FactVisual;
  }>();

  function paintCell(
    canvas: HTMLCanvasElement,
    source: HTMLImageElement,
    index: number
  ): void {
    const context = canvas.getContext("2d");
    if (!context) return;
    const col = index % columns;
    const row = Math.floor(index / columns);
    context.imageSmoothingEnabled = false;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(
      source,
      col * cellSize,
      row * cellSize,
      cellSize,
      cellSize,
      0,
      0,
      canvas.width,
      canvas.height
    );
  }

  function ensureLoaded(): void {
    if (state !== "idle" || typeof Image !== "function") return;
    state = "loading";
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      sheetImage = img;
      state = "loaded";
      pendingCanvases.forEach(({ canvas, index }, key) => {
        paintCell(canvas, img, index);
        urlCache.delete(key);
      });
      pendingCanvases.clear();
      pendingImages.forEach(({ img: element, visual }) => {
        element.src = dataUrl(visual);
      });
      pendingImages.clear();
      iconUpdateListeners.forEach((listener) => listener());
    };
    img.onerror = () => {
      state = "failed";
      pendingCanvases.clear();
      pendingImages.clear();
    };
    img.src = url;
  }

  return {
    createCanvas(key, index, createFallback) {
      return cachedCanvas(key, () => {
        const canvas = document.createElement("canvas");
        canvas.width = cellSize;
        canvas.height = cellSize;
        if (state === "loaded" && sheetImage) {
          paintCell(canvas, sheetImage, index);
          return canvas;
        }
        const fallback = createFallback();
        const context = canvas.getContext("2d");
        if (context) {
          context.imageSmoothingEnabled = false;
          context.drawImage(fallback, 0, 0, canvas.width, canvas.height);
        }
        if (state !== "failed") {
          pendingCanvases.set(key, { canvas, index });
          ensureLoaded();
        }
        return canvas;
      });
    },
    trackPendingImage(img, visual) {
      if (pendingCanvases.has(visual.key)) {
        pendingImages.add({ img, visual });
      }
    },
  };
}

const resourceSheet = createSpriteSheetLoader(RESOURCE_ATLAS, resourceAtlasUrl);
const entitySheet = createSpriteSheetLoader(ENTITY_ATLAS, entityAtlasUrl);

/** Normalizes a resource label or kind to a bare Minecraft block identifier. */
export function normalizeResourceBlockId(raw: string): string {
  const withoutNamespace = raw.trim().replace(/^minecraft:/i, "");
  const withoutState = withoutNamespace.split("[", 1)[0] ?? withoutNamespace;
  return withoutState
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

/** Resolves a resource fact marker to its sprite-sheet entry, or null when unmapped. */
export function resolveResourceBlockIcon(
  fact: Pick<FactMarker, "label" | "kind">
): { readonly blockId: string; readonly index: number } | null {
  for (const candidate of [fact.label, fact.kind]) {
    const blockId = normalizeResourceBlockId(candidate);
    if (!blockId) continue;
    const index = RESOURCE_ATLAS.icons[blockId];
    if (typeof index === "number") {
      return { blockId, index };
    }
  }
  return null;
}

/**
 * Subscribes to asynchronous resource/entity icon sheet completion so WebGL
 * textures can refresh and trigger a re-render once authentic icons finish loading.
 */
export function onFactIconsUpdated(listener: () => void): () => void {
  iconUpdateListeners.add(listener);
  return () => {
    iconUpdateListeners.delete(listener);
  };
}

function cachedCanvas(
  key: string,
  create: () => HTMLCanvasElement
): HTMLCanvasElement {
  const existing = canvasCache.get(key);
  if (existing) return existing;
  const canvas = create();
  canvasCache.set(key, canvas);
  return canvas;
}

function createAtlasResourceCanvas(
  key: string,
  index: number,
  fallbackAccent: Rgb
): HTMLCanvasElement {
  return resourceSheet.createCanvas(key, index, () => paintOre(fallbackAccent));
}

function canvasForKind(kind: IconKind): HTMLCanvasElement {
  if (kind === "resource") {
    const legendIndex = RESOURCE_ATLAS.icons["diamond_ore"];
    if (typeof legendIndex === "number") {
      return createAtlasResourceCanvas(
        "resource:mc:diamond_ore",
        legendIndex,
        DEFAULT_ORE_ACCENT
      );
    }
    return cachedCanvas("resource:default", () => paintOre(DEFAULT_ORE_ACCENT));
  }
  if (kind === "entity") {
    const legendIndex = ENTITY_ATLAS.icons["villager"];
    if (typeof legendIndex === "number") {
      return entitySheet.createCanvas("entity:mc:villager", legendIndex, () =>
        paintSprite(ENTITY)
      );
    }
    return cachedCanvas("entity:default", () => paintSprite(ENTITY));
  }
  if (kind === "gone") return cachedCanvas("gone", paintBarrier);
  const sprite = SPRITES[kind];
  return cachedCanvas(kind, () => paintSprite(sprite));
}

function materialFor(fact: Pick<FactMarker, "label" | "kind">): { key: string; accent: Rgb } {
  const text = `${fact.label} ${fact.kind}`.toLowerCase();
  for (const [pattern, accent] of ORE_ACCENTS) {
    if (pattern.test(text)) return { key: pattern.source, accent };
  }
  return { key: "default", accent: DEFAULT_ORE_ACCENT };
}

export function factVisual(fact: FactMarker): FactVisual {
  if (fact.type === "resource") {
    const matched = resolveResourceBlockIcon(fact);
    const material = materialFor(fact);
    if (matched !== null) {
      const key = `resource:mc:${matched.blockId}`;
      return {
        key,
        canvas: createAtlasResourceCanvas(key, matched.index, material.accent),
      };
    }
    return {
      key: `resource:${material.key}`,
      canvas: cachedCanvas(`resource:${material.key}`, () => paintOre(material.accent)),
    };
  }
  if (fact.type === "entity") {
    return entityVisualFor(fact);
  }
  return { key: fact.type, canvas: canvasForKind(fact.type) };
}

function dataUrl(visual: FactVisual): string {
  const existing = urlCache.get(visual.key);
  if (existing) return existing;
  let url = "";
  try {
    url = visual.canvas.toDataURL("image/png");
  } catch {
    // Non-canvas test environments (jsdom) may omit toDataURL implementation.
  }
  urlCache.set(visual.key, url);
  return url;
}

function image(visual: FactVisual): HTMLImageElement {
  const img = document.createElement("img");
  img.src = dataUrl(visual);
  img.alt = "";
  img.draggable = false;
  img.setAttribute("aria-hidden", "true");
  resourceSheet.trackPendingImage(img, visual);
  entitySheet.trackPendingImage(img, visual);
  return img;
}

/** Icon for one particular fact, using the in-game block or entity icon when mapped. */
export function factIconImage(fact: FactMarker): HTMLImageElement {
  const img = image(factVisual(fact));
  img.className = "va-fact-icon";
  return img;
}

/** Type-level icon used by the layer legend and the route panel. */
export function iconImage(kind: IconKind): HTMLImageElement {
  const canvas = canvasForKind(kind);
  const key =
    kind === "resource" && typeof RESOURCE_ATLAS.icons["diamond_ore"] === "number"
      ? "resource:mc:diamond_ore"
      : kind === "entity" && typeof ENTITY_ATLAS.icons["villager"] === "number"
        ? "entity:mc:villager"
        : kind;
  return image({ key, canvas });
}

/** Fills every `data-icon` slot inside the given root with its pixel icon. */
export function hydrateIcons(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>("[data-icon]").forEach((slot) => {
    const kind = slot.dataset.icon;
    if (!kind || !isIconKind(kind)) return;
    slot.replaceChildren(iconImage(kind));
  });
}
