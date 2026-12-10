import type { BlueprintCellCoordView, BlueprintCellObservedStatusView, BlueprintCellView, BlueprintProgressView, BlueprintRouteView } from "@ludensagent/control-plane/api-types";
import type { HeightRange } from "../voxel-atlas/height-slider";
import { blockColor, blockName } from "../voxel-atlas/material";

export type ColorMode = "material" | "progress" | "phase";
export type PhaseFilter = { mode: "all" } | { mode: "only" | "up_to"; phaseIndex: number };
export const progressColors = { matched: 0x22c55e, missing: 0x38bdf8, misplaced: 0xef4444, unobserved: 0x64748b };
export const cellKey = ({ x, y, z }: BlueprintCellCoordView) => `${x},${y},${z}`;

export function phaseColor(index: number) {
  // Golden-angle spacing keeps adjacent stages distinct even for long routes.
  const hue = (0.55 + index * 0.381966) % 1;
  const channel = (offset: number) => {
    const k = (offset + hue * 12) % 12;
    return Math.round(255 * (0.57 - 0.33 * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return channel(0) * 65536 + channel(8) * 256 + channel(4);
}

export function materialColor(state: string) {
  const name = blockName(state);
  if (/stone_brick|stonebrick/.test(name)) return 0x929a9e;
  if (/cobblestone/.test(name)) return 0x747d83;
  if (/nether_brick/.test(name)) return 0x653c45;
  if (/bricks?|terracotta/.test(name)) return 0xb9684f;
  if (/glass/.test(name)) return 0x9cdbe4;
  if (/soul_torch|soul_lantern/.test(name)) return 0x55dfeb;
  if (/torch|lantern/.test(name)) return 0xffc54f;
  if (/crafting_table/.test(name)) return 0xa87649;
  if (/furnace/.test(name)) return 0x616b75;
  if (/chest/.test(name)) return 0xc18c49;
  if (/_bed$/.test(name)) return 0xb95f67;
  if (/farmland/.test(name)) return 0x735138;
  if (/wheat/.test(name)) return 0xd6b956;
  if (/beetroots|crop|potatoes|carrots/.test(name)) return 0x7fa64e;
  if (/log|_wood$|stem$/.test(name)) return /birch/.test(name) ? 0xd7cba6 : 0x856344;
  if (/planks|wooden|fence|door|^(oak|birch|spruce|dark_oak|jungle|acacia|cherry|mangrove|bamboo)_/.test(name) && !/iron|stone/.test(name)) {
    if (/dark_oak|spruce/.test(name)) return 0x866448;
    if (/birch|bamboo/.test(name)) return 0xe0ca93;
    if (/cherry/.test(name)) return 0xd7a5a0;
    if (/acacia|mangrove/.test(name)) return 0xb87150;
    return 0xc8a16a;
  }
  return blockColor(state);
}

type Triple = [number, number, number];
interface Part { readonly size: Triple; readonly center: Triple }
const part = (size: Triple, center: Triple = [0.5, 0.5, 0.5]): Part => ({ size, center });
const cube = [part([1, 1, 1])];

/** Box centers are relative to the lower corner of the planned cell. */
function architecture(cell: BlueprintCellView): readonly Part[] {
  const name = blockName(cell.expect);
  const props = cell.properties;
  const top = props?.type === "top" || props?.half === "top";
  if (name.endsWith("_slab") && props?.type !== "double") return [part([1, 0.5, 1], [0.5, top ? 0.75 : 0.25, 0.5])];
  const facing = props?.facing;
  const eastWest = facing === "west" || facing === "east";
  const far = facing === "south" || facing === "east";
  if (name.endsWith("_stairs")) {
    const edge = far ? 0.75 : 0.25;
    return [
      part([1, 0.5, 1], [0.5, top ? 0.75 : 0.25, 0.5]),
      part(eastWest ? [0.5, 0.5, 1] : [1, 0.5, 0.5], [eastWest ? edge : 0.5, top ? 0.25 : 0.75, eastWest ? 0.5 : edge]),
    ];
  }
  const open = props?.open === true || props?.open === "true";
  if (name.endsWith("trapdoor") && !open) return [part([1, 0.1875, 1], [0.5, top ? 0.90625 : 0.09375, 0.5])];
  if (name.endsWith("_door") || name.endsWith("trapdoor")) {
    const swing = open && !name.endsWith("trapdoor");
    const turns = ({ east: 0, south: 1, west: 2, north: 3 } as Record<string, number>)[String(facing)] ?? 0;
    const side = (turns + (swing ? (props?.hinge === "right" ? 3 : 1) : 0)) % 4;
    const panel = (width: number, height: number, along: number, y: number) => {
      const edge = side < 2 ? 0.09375 : 0.90625;
      return side % 2 === 0 ? part([0.1875, height, width], [edge, y, along])
        : part([width, height, 0.1875], [along, y, edge]);
    };
    return props?.half === "upper"
      ? [panel(0.17, 1, 0.085, 0.5), panel(0.17, 1, 0.915, 0.5), panel(0.66, 0.16, 0.5, 0.92)]
      : [panel(1, 1, 0.5, 0.5)];
  }
  if (name.endsWith("_fence")) {
    const pieces = [part([0.25, 1, 0.25])];
    for (const direction of ["north", "south", "east", "west"]) {
      if (props?.[direction] !== true && props?.[direction] !== "true") continue;
      const alongX = direction === "east" || direction === "west";
      const edge = direction === "east" || direction === "south" ? 0.75 : 0.25;
      for (const y of [0.43, 0.8]) pieces.push(part(alongX ? [0.5, 0.14, 0.12] : [0.12, 0.14, 0.5], [alongX ? edge : 0.5, y, alongX ? 0.5 : edge]));
    }
    return pieces;
  }
  if (name.includes("torch")) return [part([0.14, 0.62, 0.14], [0.5, 0.31, 0.5])];
  if (name.includes("lantern")) return [part([0.42, 0.54, 0.42], [0.5, 0.27, 0.5]), part([0.16, 0.18, 0.16], [0.5, 0.63, 0.5])];
  if (name.endsWith("_bed")) return [part([0.95, 0.52, 0.95], [0.5, 0.26, 0.5])];
  if (name.endsWith("chest")) return [part([0.88, 0.88, 0.88], [0.5, 0.44, 0.5])];
  if (/wheat|carrots|potatoes|beetroots/.test(name)) return [part([0.65, 0.48, 0.65], [0.5, 0.24, 0.5])];
  return cube;
}

export interface VisibleBlueprintCell extends BlueprintCellView {
  readonly key: string;
  readonly phaseId?: string;
  readonly phaseIndex?: number;
  readonly status: BlueprintCellObservedStatusView;
  readonly colors: Record<ColorMode, number>;
  readonly parts: readonly Part[];
}

export function selectVisibleBlueprintCells({ cells, route, progress, heightRange, phaseFilter, showEmpty }: {
  readonly cells: readonly BlueprintCellView[];
  readonly route?: BlueprintRouteView;
  readonly progress?: Pick<BlueprintProgressView, "observedCellStatuses">;
  readonly heightRange: HeightRange | null;
  readonly phaseFilter: PhaseFilter;
  readonly showEmpty: boolean;
}) {
  const phases = route?.phases ?? [];
  const assignment = new Map<string, number>();
  phases.forEach((phase, i) => {
    if (phaseFilter.mode === "only" && i !== phaseFilter.phaseIndex) return;
    if (phaseFilter.mode === "up_to" && i > phaseFilter.phaseIndex) return;
    phase.cells.forEach((coord) => {
      const key = cellKey(coord);
      if (!assignment.has(key)) assignment.set(key, i);
    });
  });
  const solidCells: VisibleBlueprintCell[] = [];
  const emptyCells: VisibleBlueprintCell[] = [];
  for (const cell of cells) {
    const empty = cell.expect === "empty";
    if (empty && !showEmpty) continue;
    if (heightRange && (cell.y < heightRange.minY || cell.y > heightRange.maxY)) continue;
    const key = cellKey(cell);
    const phaseIndex = assignment.get(key);
    if (phaseFilter.mode !== "all" && phaseIndex === undefined) continue;
    const status = progress?.observedCellStatuses?.[key] ?? "unobserved";
    (empty ? emptyCells : solidCells).push({
      ...cell, key, phaseIndex, phaseId: phaseIndex === undefined ? undefined : phases[phaseIndex].phaseId, status,
      colors: { material: empty ? 0x8aa1b2 : materialColor(cell.expect), progress: progressColors[status],
        phase: phaseIndex === undefined ? 0x8797a6 : phaseColor(phaseIndex) },
      parts: empty ? [] : architecture(cell),
    });
  }
  return { solidCells, emptyCells };
}
