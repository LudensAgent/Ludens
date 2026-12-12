import { tr } from "@ludensagent/web/i18n";
import { isDarkTheme, observeTheme } from "./theme";
import type { Bounds, ScopeSummary } from "./types";

export type MapSelection = Pick<Bounds, "minX" | "maxX" | "minZ" | "maxZ">;

/** Directory-only XZ map styled to match Ludens light and dark themes. */
export function createRegionMap(
  canvas: HTMLCanvasElement,
  onSelect: (bounds: MapSelection) => void
) {
  const context = canvas.getContext("2d");
  if (!context) {
    return {
      setScope(_next: ScopeSummary | null) {},
      setSelection(_next: MapSelection | null) {},
      dispose() {},
    };
  }
  const ctx = context;
  let scope: ScopeSummary | null = null;
  let selection: MapSelection | null = null;
  let width = 300;
  let height = 270;
  let centerX = 0;
  let centerZ = 0;
  let scale = 1;
  let frame = 0;
  let drag: {
    x: number;
    y: number;
    worldX: number;
    worldZ: number;
    centerX: number;
    centerZ: number;
    pan: boolean;
    moved: boolean;
  } | null = null;
  const pad = 28;
  const worldAt = (x: number, y: number) => ({
    x: centerX + (x - width / 2) / scale,
    z: centerZ + (y - height / 2) / scale,
  });
  const pointAt = (x: number, z: number) => ({
    x: (x - centerX) * scale + width / 2,
    y: (z - centerZ) * scale + height / 2,
  });
  const pointer = (event: MouseEvent) => {
    const box = canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };

  const draw = () => {
    frame = 0;
    const rect = canvas.getBoundingClientRect();
    width = rect.width;
    height = rect.height;
    if (!width || !height) return;
    const dark = isDarkTheme();
    const bg = dark ? "#11151e" : "#f8f9fb";
    const grid = dark ? "#232c3d" : "#e6e8ec";
    const emptyChunk = dark ? "#1f2737" : "#e6e8ec";
    const axisText = dark ? "#8b95a7" : "#5b6473";
    const selFill = dark ? "rgba(56, 189, 248, 0.18)" : "rgba(37, 99, 235, 0.14)";
    const selStroke = dark ? "#38bdf8" : "#2563eb";

    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);
    ctx.font = '10px "JetBrains Mono", Consolas, monospace';
    if (!scope) {
      ctx.strokeStyle = grid;
      ctx.lineWidth = 1;
      for (let x = 12; x < width; x += 24) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
      }
      for (let y = 12; y < height; y += 24) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }
      ctx.fillStyle = axisText;
      ctx.font = '12px "Inter", "Microsoft YaHei UI", sans-serif';
      ctx.textAlign = "center";
      ctx.fillText(tr("加载 Session 或导入文件后显示已保存区块", "Load a session or import a file to view saved chunks"), width / 2, height / 2);
      return;
    }
    const maxDensity = scope.chunks.reduce(
      (max, chunk) => Math.max(max, chunk.observedCells),
      1
    );
    ctx.save();
    ctx.beginPath();
    ctx.rect(pad, pad, width - pad * 2, height - pad * 2);
    ctx.clip();
    for (const chunk of scope.chunks) {
      const p = pointAt(chunk.cx * 16, chunk.cz * 16);
      if (p.x > width || p.y > height || p.x + 16 * scale < 0 || p.y + 16 * scale < 0) {
        continue;
      }
      const density = Math.sqrt(chunk.observedCells / maxDensity);
      ctx.fillStyle =
        chunk.observedCells > 0
          ? dark
            ? `rgba(56, 189, 248, ${0.24 + 0.62 * density})`
            : `rgba(37, 99, 235, ${0.2 + 0.64 * density})`
          : emptyChunk;
      ctx.fillRect(
        p.x + 0.4,
        p.y + 0.4,
        Math.max(1, 16 * scale - 0.8),
        Math.max(1, 16 * scale - 0.8)
      );
    }
    if (selection) {
      const a = pointAt(selection.minX, selection.minZ);
      const b = pointAt(selection.maxX + 1, selection.maxZ + 1);
      ctx.fillStyle = selFill;
      ctx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y);
      ctx.strokeStyle = selStroke;
      ctx.lineWidth = 2;
      ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
      ctx.fillStyle = selStroke;
      for (const [x, y] of [
        [a.x, a.y],
        [b.x, a.y],
        [b.x, b.y],
        [a.x, b.y],
      ]) {
        ctx.fillRect(x! - 3, y! - 3, 6, 6);
      }
    }
    if (scope.markers && scope.markers.length > 0) {
      const entityFill = dark ? "#34d399" : "#059669";
      const entityStroke = dark ? "#064e3b" : "#ecfdf5";
      for (const marker of scope.markers) {
        if (marker.type !== "entity" || marker.gone) continue;
        const p = pointAt(marker.pos.x + 0.5, marker.pos.z + 0.5);
        if (p.x < pad || p.x > width - pad || p.y < pad || p.y > height - pad) {
          continue;
        }
        ctx.beginPath();
        ctx.arc(p.x, p.y, 3.2, 0, Math.PI * 2);
        ctx.fillStyle = entityFill;
        ctx.fill();
        ctx.strokeStyle = entityStroke;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }
    const focus = pointAt(scope.suggestedCenter.x + 0.5, scope.suggestedCenter.z + 0.5);
    ctx.strokeStyle = dark ? "#fbbf24" : "#d97706";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(focus.x - 4, focus.y - 4, 8, 8);
    ctx.fillStyle = dark ? "#fbbf24" : "#d97706";
    ctx.fillRect(focus.x - 1.5, focus.y - 1.5, 3, 3);
    ctx.restore();
    const step = Math.max(16, 16 * 2 ** Math.ceil(Math.log2(58 / (16 * scale))));
    const start = worldAt(pad, pad);
    const end = worldAt(width - pad, height - pad);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, pad);
    ctx.fillRect(0, 0, pad, height);
    ctx.fillRect(0, height - pad, width, pad);
    ctx.fillRect(width - pad, 0, pad, height);
    ctx.fillStyle = axisText;
    ctx.font = '10px "JetBrains Mono", Consolas, monospace';
    ctx.textAlign = "center";
    for (let x = Math.ceil(start.x / step) * step; x <= end.x; x += step) {
      ctx.fillText(String(x), pointAt(x, 0).x, height - 9);
    }
    ctx.textAlign = "left";
    for (let z = Math.ceil(start.z / step) * step; z <= end.z; z += step) {
      ctx.fillText(String(z), 2, pointAt(0, z).y + 3);
    }
    ctx.textAlign = "right";
    ctx.fillText("X →", width - 6, 14);
    ctx.textAlign = "left";
    ctx.fillText("Z ↓", 5, 14);
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(draw);
  };
  const unobserveTheme = observeTheme(() => schedule());
  const down = (event: PointerEvent) => {
    if (!scope) return;
    const p = pointer(event);
    const w = worldAt(p.x, p.y);
    drag = {
      x: p.x,
      y: p.y,
      worldX: w.x,
      worldZ: w.z,
      centerX,
      centerZ,
      pan: event.button === 2 || event.shiftKey,
      moved: false,
    };
    canvas.setPointerCapture(event.pointerId);
  };
  const move = (event: PointerEvent) => {
    if (!drag) return;
    const p = pointer(event);
    if (Math.hypot(p.x - drag.x, p.y - drag.y) > 4) drag.moved = true;
    if (drag.pan) {
      centerX = drag.centerX - (p.x - drag.x) / scale;
      centerZ = drag.centerZ - (p.y - drag.y) / scale;
    } else {
      const w = worldAt(p.x, p.y);
      selection = {
        minX: Math.floor(Math.min(drag.worldX, w.x)),
        maxX: Math.floor(Math.max(drag.worldX, w.x)),
        minZ: Math.floor(Math.min(drag.worldZ, w.z)),
        maxZ: Math.floor(Math.max(drag.worldZ, w.z)),
      };
    }
    schedule();
  };
  const up = (event: PointerEvent) => {
    if (!drag) return;
    const completed = drag;
    drag = null;
    if (completed.pan) return;
    if (!completed.moved) {
      const p = pointer(event);
      const w = worldAt(p.x, p.y);
      const x = Math.floor(w.x);
      const z = Math.floor(w.z);
      selection = { minX: x - 16, maxX: x + 15, minZ: z - 16, maxZ: z + 15 };
    }
    schedule();
    if (selection) onSelect({ ...selection });
  };
  const cancel = () => {
    drag = null;
  };
  const wheel = (event: WheelEvent) => {
    if (!scope) return;
    event.preventDefault();
    const p = pointer(event);
    const before = worldAt(p.x, p.y);
    scale = Math.max(0.015, Math.min(14, scale * Math.exp(-event.deltaY * 0.0018)));
    const after = worldAt(p.x, p.y);
    centerX += before.x - after.x;
    centerZ += before.z - after.z;
    schedule();
  };
  const menu = (event: Event) => event.preventDefault();
  canvas.addEventListener("pointerdown", down);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
  canvas.addEventListener("pointercancel", cancel);
  canvas.addEventListener("wheel", wheel, { passive: false });
  canvas.addEventListener("contextmenu", menu);
  const observer =
    typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
  observer?.observe(canvas);
  schedule();
  return {
    setScope(next: ScopeSummary | null) {
      scope = next;
      selection = null;
      if (next) {
        centerX = (next.bounds.minX + next.bounds.maxX) / 2;
        centerZ = (next.bounds.minZ + next.bounds.maxZ) / 2;
        const rect = canvas.getBoundingClientRect();
        scale = Math.min(
          Math.max(100, rect.width - pad * 2) /
            Math.max(32, next.bounds.maxX - next.bounds.minX + 1),
          Math.max(100, rect.height - pad * 2) /
            Math.max(32, next.bounds.maxZ - next.bounds.minZ + 1)
        );
      }
      schedule();
    },
    setSelection(next: MapSelection | null) {
      selection = next;
      schedule();
    },
    dispose() {
      unobserveTheme();
      observer?.disconnect();
      cancelAnimationFrame(frame);
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
      canvas.removeEventListener("pointercancel", cancel);
      canvas.removeEventListener("wheel", wheel);
      canvas.removeEventListener("contextmenu", menu);
    },
  };
}
