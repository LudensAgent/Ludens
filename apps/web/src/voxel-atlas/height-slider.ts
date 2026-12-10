/**
 * Right-side vertical dual-handle slider for real-time Y-height render slicing.
 *
 * Supports dragging the upper (maxY) thumb, lower (minY) thumb, or the active
 * middle range bar to pan a fixed-thickness slice vertically, plus keyboard
 * adjustments and a one-click reset back to the full loaded height bounds.
 */

import { tr } from "@ludensagent/web/i18n";

export interface HeightRange {
  readonly minY: number;
  readonly maxY: number;
}

export interface HeightSliderController {
  setBounds(bounds: HeightRange | null): void;
  setRange(minY: number, maxY: number): void;
  getRange(): HeightRange | null;
  dispose(): void;
}

type DragMode = "max" | "min" | "pan";

export function createHeightSlider(
  container: HTMLElement,
  onChange: (range: HeightRange) => void
): HeightSliderController {
  container.innerHTML = `
    <div class="va-height-slider-card" data-disabled="true">
      <div class="va-height-slider-head">
        <span class="va-height-slider-title">${tr("高度 Y", "Y-Layer")}</span>
        <span class="va-height-slider-val va-mono" data-role="hs-max">—</span>
      </div>
      <div class="va-height-slider-track-wrap" data-role="hs-track-wrap">
        <div class="va-height-slider-track" data-role="hs-track">
          <div
            class="va-height-slider-fill"
            data-role="hs-fill"
            title="${tr("拖动中间区域可整体上下平移切片范围", "Drag the highlighted bar to pan the vertical slice range")}"
          ></div>
          <button
            type="button"
            class="va-height-slider-thumb"
            data-role="hs-thumb-max"
            role="slider"
            aria-label="${tr("最大渲染高度 Y", "Maximum render Y-Layer")}"
            aria-orientation="vertical"
            disabled
          ></button>
          <button
            type="button"
            class="va-height-slider-thumb"
            data-role="hs-thumb-min"
            role="slider"
            aria-label="${tr("最小渲染高度 Y", "Minimum render Y-Layer")}"
            aria-orientation="vertical"
            disabled
          ></button>
        </div>
      </div>
      <div class="va-height-slider-foot">
        <span class="va-height-slider-val va-mono" data-role="hs-min">—</span>
        <button
          type="button"
          class="va-height-slider-reset"
          data-role="hs-reset"
          title="${tr("重置为当前区域完整高度范围", "Reset to full height bounds of the current region")}"
          disabled
        >${tr("重置", "Reset")}</button>
      </div>
    </div>
  `;

  const el = <T extends HTMLElement>(role: string): T =>
    container.querySelector<T>(`[data-role="${role}"]`)!;

  const card = container.querySelector<HTMLElement>(".va-height-slider-card")!;
  const maxLabel = el("hs-max");
  const minLabel = el("hs-min");
  const track = el("hs-track");
  const fill = el("hs-fill");
  const thumbMax = el<HTMLButtonElement>("hs-thumb-max");
  const thumbMin = el<HTMLButtonElement>("hs-thumb-min");
  const resetButton = el<HTMLButtonElement>("hs-reset");

  let bounds: HeightRange | null = null;
  let current: HeightRange | null = null;
  let drag: {
    mode: DragMode;
    startClientY: number;
    startMinY: number;
    startMaxY: number;
    pointerId: number;
    target: HTMLElement;
  } | null = null;

  const clampInt = (value: number, lo: number, hi: number): number =>
    Math.max(lo, Math.min(hi, Math.round(value)));

  function ratioForY(y: number): number {
    if (!bounds) return 0;
    const span = bounds.maxY - bounds.minY;
    if (span <= 0) return 0.5;
    return (y - bounds.minY) / span;
  }

  function yForClientY(clientY: number): number {
    if (!bounds) return 0;
    const rect = track.getBoundingClientRect();
    if (rect.height <= 0) return bounds.minY;
    const ratio = 1 - (clientY - rect.top) / rect.height;
    return clampInt(
      bounds.minY + ratio * (bounds.maxY - bounds.minY),
      bounds.minY,
      bounds.maxY
    );
  }

  function render() {
    const enabled = bounds !== null && current !== null;
    card.dataset.disabled = enabled ? "false" : "true";
    thumbMax.disabled = !enabled;
    thumbMin.disabled = !enabled;
    if (!enabled || !bounds || !current) {
      maxLabel.textContent = "—";
      minLabel.textContent = "—";
      fill.style.top = "0%";
      fill.style.bottom = "0%";
      thumbMax.style.top = "0%";
      thumbMin.style.top = "100%";
      resetButton.disabled = true;
      thumbMax.removeAttribute("aria-valuemin");
      thumbMax.removeAttribute("aria-valuemax");
      thumbMax.removeAttribute("aria-valuenow");
      thumbMin.removeAttribute("aria-valuemin");
      thumbMin.removeAttribute("aria-valuemax");
      thumbMin.removeAttribute("aria-valuenow");
      return;
    }

    const span = bounds.maxY - bounds.minY;
    const topRatio = span <= 0 ? 1 : ratioForY(current.maxY);
    const bottomRatio = span <= 0 ? 0 : ratioForY(current.minY);
    const topPct = (1 - topRatio) * 100;
    const bottomPct = bottomRatio * 100;

    fill.style.top = `${topPct}%`;
    fill.style.bottom = `${bottomPct}%`;
    thumbMax.style.top = `${topPct}%`;
    thumbMin.style.top = `${(1 - bottomRatio) * 100}%`;

    maxLabel.textContent = String(current.maxY);
    minLabel.textContent = String(current.minY);
    const isSliced = current.minY > bounds.minY || current.maxY < bounds.maxY;
    resetButton.disabled = !isSliced;
    card.dataset.sliced = isSliced ? "true" : "false";

    thumbMax.setAttribute("aria-valuemin", String(current.minY));
    thumbMax.setAttribute("aria-valuemax", String(bounds.maxY));
    thumbMax.setAttribute("aria-valuenow", String(current.maxY));
    thumbMin.setAttribute("aria-valuemin", String(bounds.minY));
    thumbMin.setAttribute("aria-valuemax", String(current.maxY));
    thumbMin.setAttribute("aria-valuenow", String(current.minY));
  }

  function applyRange(minY: number, maxY: number, emit: boolean) {
    if (!bounds || !Number.isFinite(minY) || !Number.isFinite(maxY)) return;
    const clampedMin = clampInt(minY, bounds.minY, bounds.maxY);
    const clampedMax = clampInt(maxY, clampedMin, bounds.maxY);
    if (
      current !== null &&
      current.minY === clampedMin &&
      current.maxY === clampedMax
    ) {
      return;
    }
    current = { minY: clampedMin, maxY: clampedMax };
    render();
    if (emit) {
      onChange({ minY: clampedMin, maxY: clampedMax });
    }
  }

  const startDrag = (
    mode: DragMode,
    target: HTMLElement,
    event: PointerEvent
  ) => {
    if (!bounds || !current || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    drag = {
      mode,
      startClientY: event.clientY,
      startMinY: current.minY,
      startMaxY: current.maxY,
      pointerId: event.pointerId,
      target,
    };
    if (typeof target.setPointerCapture === "function") {
      target.setPointerCapture(event.pointerId);
    }
    card.dataset.dragging = mode;
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!drag || !bounds || event.pointerId !== drag.pointerId) return;
    if (drag.mode === "max") {
      const nextMax = Math.max(drag.startMinY, yForClientY(event.clientY));
      applyRange(drag.startMinY, nextMax, true);
    } else if (drag.mode === "min") {
      const nextMin = Math.min(drag.startMaxY, yForClientY(event.clientY));
      applyRange(nextMin, drag.startMaxY, true);
    } else {
      const rect = track.getBoundingClientRect();
      const span = bounds.maxY - bounds.minY;
      if (rect.height <= 0 || span <= 0) return;
      const deltaY = Math.round(((drag.startClientY - event.clientY) / rect.height) * span);
      const width = drag.startMaxY - drag.startMinY;
      const nextMin = clampInt(drag.startMinY + deltaY, bounds.minY, bounds.maxY - width);
      applyRange(nextMin, nextMin + width, true);
    }
  };

  const clearDrag = () => {
    if (!drag) return;
    drag = null;
    delete card.dataset.dragging;
  };

  const onPointerEnd = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    clearDrag();
  };

  const onMaxDown = (event: PointerEvent) => startDrag("max", thumbMax, event);
  const onMinDown = (event: PointerEvent) => startDrag("min", thumbMin, event);
  const onFillDown = (event: PointerEvent) => startDrag("pan", fill, event);

  const onTrackDown = (event: PointerEvent) => {
    if (!bounds || !current || event.button !== 0) return;
    if (
      event.target === thumbMax ||
      event.target === thumbMin ||
      event.target === fill
    ) {
      return;
    }
    const targetY = yForClientY(event.clientY);
    // When both thumbs overlap, clicking above moves maxY up and clicking below moves minY down.
    const moveMax =
      targetY > current.maxY ||
      (targetY >= current.minY &&
        Math.abs(targetY - current.maxY) <= Math.abs(targetY - current.minY));
    if (moveMax) {
      applyRange(current.minY, Math.max(current.minY, targetY), true);
      startDrag("max", thumbMax, event);
    } else {
      applyRange(Math.min(current.maxY, targetY), current.maxY, true);
      startDrag("min", thumbMin, event);
    }
  };

  const handleKey = (which: "max" | "min") => (event: KeyboardEvent) => {
    if (!bounds || !current) return;
    const step = event.shiftKey ? 5 : 1;
    let delta = 0;
    if (event.key === "ArrowUp" || event.key === "ArrowRight") delta = step;
    else if (event.key === "ArrowDown" || event.key === "ArrowLeft") delta = -step;
    else if (event.key === "PageUp") delta = 10;
    else if (event.key === "PageDown") delta = -10;
    else if (event.key === "Home") {
      event.preventDefault();
      if (which === "min") applyRange(bounds.minY, current.maxY, true);
      else applyRange(current.minY, current.minY, true);
      return;
    } else if (event.key === "End") {
      event.preventDefault();
      if (which === "max") applyRange(current.minY, bounds.maxY, true);
      else applyRange(current.maxY, current.maxY, true);
      return;
    } else {
      return;
    }
    event.preventDefault();
    if (which === "max") {
      applyRange(current.minY, Math.max(current.minY, current.maxY + delta), true);
    } else {
      applyRange(Math.min(current.maxY, current.minY + delta), current.maxY, true);
    }
  };

  const onMaxKey = handleKey("max");
  const onMinKey = handleKey("min");
  const onReset = () => {
    if (!bounds) return;
    applyRange(bounds.minY, bounds.maxY, true);
  };

  thumbMax.addEventListener("pointerdown", onMaxDown);
  thumbMin.addEventListener("pointerdown", onMinDown);
  fill.addEventListener("pointerdown", onFillDown);
  track.addEventListener("pointerdown", onTrackDown);
  thumbMax.addEventListener("keydown", onMaxKey);
  thumbMin.addEventListener("keydown", onMinKey);
  resetButton.addEventListener("click", onReset);
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerEnd);
  window.addEventListener("pointercancel", onPointerEnd);

  render();

  return {
    setBounds(next) {
      clearDrag();
      if (next === null) {
        bounds = null;
        current = null;
      } else if (Number.isFinite(next.minY) && Number.isFinite(next.maxY)) {
        const minY = Math.floor(Math.min(next.minY, next.maxY));
        const maxY = Math.ceil(Math.max(next.minY, next.maxY));
        bounds = { minY, maxY };
        current = { minY, maxY };
      } else {
        return;
      }
      render();
    },
    setRange(minY, maxY) {
      applyRange(minY, maxY, true);
    },
    getRange() {
      return current === null ? null : { ...current };
    },
    dispose() {
      clearDrag();
      thumbMax.removeEventListener("pointerdown", onMaxDown);
      thumbMin.removeEventListener("pointerdown", onMinDown);
      fill.removeEventListener("pointerdown", onFillDown);
      track.removeEventListener("pointerdown", onTrackDown);
      thumbMax.removeEventListener("keydown", onMaxKey);
      thumbMin.removeEventListener("keydown", onMinKey);
      resetButton.removeEventListener("click", onReset);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
    },
  };
}
