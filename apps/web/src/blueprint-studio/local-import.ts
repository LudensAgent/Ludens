import type { BlueprintCellView } from "@ludensagent/control-plane/api-types";
import {
  parseBlueprintAnnotations, parseBlueprintBlock, parseBlueprintCell, parseBlueprintMetadata,
} from "@ludensagent/web/api/validate";
import { getLocale, tr } from "@ludensagent/web/i18n";
import { REGION_LIMITS } from "../voxel-atlas/region-limits";
import type { StudioBlueprint } from "./model";

function invalid(field: string): never {
  throw new Error(tr(`蓝图文件中的 ${field} 无效。`, `Invalid ${field} in blueprint file.`));
}

function record(value: unknown, field: string): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : invalid(field);
}

function list(value: unknown, field: string): readonly unknown[] {
  return Array.isArray(value) ? value : invalid(field);
}

function integers(value: unknown, length: number, field: string): readonly number[] {
  const items = list(value, field);
  return items.length === length && items.every((n): n is number => typeof n === "number" && Number.isSafeInteger(n))
    ? items : invalid(field);
}

function checkCapacity(explicitCells: number) {
  const maximum = REGION_LIMITS.expanded.maxObservedCells;
  if (explicitCells > maximum) {
    throw new Error(tr(
      `蓝图超过本地显示上限（${maximum.toLocaleString("zh-CN")} 个显式格）。`,
      `Blueprint exceeds local display limit (${maximum.toLocaleString(getLocale())} explicit cells).`,
    ));
  }
}

/** The generic codec uses one-based palette indexes. Minecraft stores its sentinel in the palette. */
export function decodeLocalBlueprint(source: string): StudioBlueprint {
  const raw = record(JSON.parse(source), "JSON");
  let bounds = raw.bounds;
  let cells: readonly BlueprintCellView[];
  if (raw.format === undefined) {
    const entries = list(raw.cells, "cells");
    checkCapacity(entries.length);
    cells = entries.map((item, index) => parseBlueprintCell(item, `cells[${index}]`));
  } else {
    const minecraft = raw.format === "minecraft.palette-rle.v1";
    if (!minecraft && raw.format !== "ludens.voxel-rle.v1") invalid("format");
    if ((minecraft ? raw.schemaVersion : raw.version) !== 1) invalid("version");
    const [ox, oy, oz] = integers(raw.origin, 3, "origin");
    const [width, height, depth] = integers(raw.size, 3, "size");
    const area = width * depth;
    const max = { x: ox + (width - 1), y: oy + (height - 1), z: oz + (depth - 1) };
    if (Math.min(width, height, depth) < 1 || !Number.isSafeInteger(area) ||
        !Object.values(max).every(Number.isSafeInteger)) invalid("size");
    bounds = { min: { x: ox, y: oy, z: oz }, max };

    const palette = list(raw.palette, "palette").map((item, index) => {
      const p = `palette[${index}]`;
      const entry = record(item, p);
      if (!minecraft) return parseBlueprintBlock(entry, p);
      if (typeof entry.name !== "string") return invalid(`${p}.name`);
      const name = entry.name.replace(/^minecraft:/, "");
      const block = parseBlueprintBlock({ expect: name === "air" ? "empty" : name, properties: entry.properties }, p);
      return index === 0 && name === "ludens:unspecified" ? null : block;
    });
    if (!minecraft) palette.unshift(null);

    const decoded: BlueprintCellView[] = [];
    const layers = new Set<number>();
    for (const item of list(raw.layers, "layers")) {
      const layer = record(item, "layer");
      const y = layer.y;
      if (typeof y !== "number" || !Number.isSafeInteger(y) || y < oy || y > max.y || layers.has(y)) invalid("layer.y");
      layers.add(y);
      let cursor = 0;
      for (const run of list(minecraft ? layer.runs : layer.rle, "layer.runs")) {
        const [index, count] = integers(run, 2, "run");
        const entry = palette[index];
        if (entry === undefined || count < 1 || count > area - cursor) invalid("run");
        const end = cursor + count;
        if (entry !== null) {
          checkCapacity(decoded.length + count);
          for (let i = cursor; i < end; i += 1) {
            decoded.push({ x: ox + i % width, y, z: oz + Math.floor(i / width), ...entry });
          }
        }
        cursor = end;
      }
      if (cursor !== area) invalid("layer.runs");
    }
    cells = decoded;
  }
  const meta = parseBlueprintMetadata({ ...raw, bounds }, "blueprint");
  const { min, max } = meta.bounds;
  const counts = new Map<string, number>();
  for (const cell of cells) {
    if (cell.x < min.x || cell.x > max.x || cell.y < min.y || cell.y > max.y || cell.z < min.z || cell.z > max.z) invalid(tr("cells 坐标", "cell coordinates"));
    counts.set(cell.expect, (counts.get(cell.expect) ?? 0) + 1);
  }
  return {
    ...(raw.format === undefined ? raw : {}),
    ...meta, cells, countsByExpect: Object.fromEntries(counts),
    ...parseBlueprintAnnotations(raw, "blueprint", ["blocked_unobserved"] as const),
  };
}
