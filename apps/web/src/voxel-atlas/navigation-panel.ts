import { getLocale, tr } from "@ludensagent/web/i18n";
import { hydrateIcons } from "./icons";
import { createPathfindingClient } from "./pathfinding/client";
import type { SimulationResult } from "./pathfinding/types";
import type { createVoxelScene } from "./scene";
import type { RegionData, Vec3, ViewerSelection } from "./types";

/** Owns the simulator controls and cancels work whenever its loaded region changes. */
export function createNavigationPanel(
  container: HTMLElement,
  scene: ReturnType<typeof createVoxelScene> | null,
  toggle: HTMLButtonElement,
  setOpen: (open: boolean) => void
) {
  container.innerHTML = `
    <div class="va-navigation-heading"><h2><i class="va-fact-icon" data-icon="redstone" aria-hidden="true"></i> ${tr("三维 A* · 红石寻路", "3D A* · Redstone Pathfinding")}</h2><span>${tr("仅在已加载选区模拟", "Simulated on loaded region only")}</span></div>
    <div class="va-navigation-endpoints">
      ${(["A", "B"] as const)
        .map(
          (name) =>
            `<div class="va-navigation-endpoint"><button type="button" class="va-button va-dark va-pick-point" data-pick="${name}" aria-pressed="false">${tr(`点选 ${name}`, `Pick ${name}`)}</button>${(
              ["x", "y", "z"] as const
            )
              .map(
                (axis) =>
                  `<label>${axis.toUpperCase()}<input type="number" data-point="${name}" data-axis="${axis}" aria-label="${tr(`${name} 点 ${axis.toUpperCase()}`, `Point ${name} ${axis.toUpperCase()}`)}" step="${axis === "y" ? "0.5" : "1"}" placeholder="—" /></label>`
              )
              .join("")}</div>`
        )
        .join("")}
    </div>
    <p class="va-navigation-hint" data-role="navigation-hint">${tr("加载区域后点选 A、B。点击实心体素取其上方脚格，空气取本格；半砖等高度可调整 Y。", "Load a region, then pick A and B. Clicking a solid voxel selects the foot cell above it; clicking air selects the cell itself. Adjust Y for slabs or partial heights.")}</p>
    <div class="va-navigation-actions">
      <label class="va-navigation-mode">${tr("证据", "Evidence")}<select data-role="navigation-mode" aria-label="${tr("寻路证据模式", "Pathfinding evidence mode")}"><option value="remembered">${tr("历史几何模拟", "Remembered Geometry")}</option><option value="strict">${tr("当前证据检查", "Current Evidence Check")}</option></select></label>
      <label class="va-navigation-drop">${tr("最大下落", "Max Drop")}<input data-role="navigation-drop" aria-label="${tr("最大下落格数", "Max drop height (blocks)")}" type="number" min="0" max="4" step="1" value="3" /><span>${tr("格", "blks")}</span></label>
      <button type="button" class="va-button va-redstone" data-role="navigation-run">${tr("开始寻路", "Find Path")}</button>
      <button type="button" class="va-button va-dark" data-role="navigation-cancel" hidden>${tr("取消", "Cancel")}</button>
      <button type="button" class="va-button va-dark" data-role="navigation-clear">${tr("清除", "Clear")}</button>
    </div>
    <p class="va-navigation-assumption" data-role="navigation-assumption">${tr("假定已保存的几何未变化；不刷新观测，也不控制游戏。支持行走、上阶和下落，不挖掘或放置。", "Assumes saved geometry has not changed; does not refresh observations or control the game. Supports walking, stepping up, and dropping — no mining or placing.")}</p>
    <div class="va-navigation-result" data-role="navigation-result" role="status" aria-live="polite">${tr("选择两个脚格，查看已知地形如何连接。", "Select two foot cells to see how known terrain connects.")}</div>
    <div class="va-navigation-playback" data-role="navigation-playback" hidden>
      <button type="button" class="va-button va-dark" data-role="navigation-play">${tr("暂停", "Pause")}</button>
      <input data-role="navigation-progress" type="range" min="0" max="1000" value="0" aria-label="${tr("搜索与路径回放进度", "Search and path playback progress")}" />
      <button type="button" class="va-button va-dark" data-role="navigation-finish">${tr("完整路径", "Full Path")}</button>
      <span data-role="navigation-phase"></span>
    </div>
    <div class="va-navigation-key"><span><i></i> ${tr("暗红：实际展开节点", "Dark red: expanded nodes")}</span><span><i></i> ${tr("亮红：最终路径", "Bright red: final path")}</span><span>${tr("动画为计算完成后的过程回放", "Animation replays search after completion")}</span></div>
  `;
  hydrateIcons(container);
  const get = <T extends HTMLElement>(role: string) =>
    container.querySelector<T>(`[data-role="${role}"]`)!;
  const inputs = Array.from(container.querySelectorAll<HTMLInputElement>("[data-point]"));
  const pickButtons = Array.from(
    container.querySelectorAll<HTMLButtonElement>("[data-pick]")
  );
  const runButton = get<HTMLButtonElement>("navigation-run");
  const cancelButton = get<HTMLButtonElement>("navigation-cancel");
  const clearButton = get<HTMLButtonElement>("navigation-clear");
  const mode = get<HTMLSelectElement>("navigation-mode");
  const maxDrop = get<HTMLInputElement>("navigation-drop");
  const hint = get("navigation-hint");
  const assumption = get("navigation-assumption");
  const resultText = get("navigation-result");
  const playback = get("navigation-playback");
  const playButton = get<HTMLButtonElement>("navigation-play");
  const progressInput = get<HTMLInputElement>("navigation-progress");
  const finishButton = get<HTMLButtonElement>("navigation-finish");
  const phase = get("navigation-phase");
  const toggleLabel = toggle.querySelector<HTMLElement>("[data-toggle-label]")!;
  const client = createPathfindingClient();
  let region: RegionData | null = null;
  let a: Vec3 | null = null;
  let b: Vec3 | null = null;
  let picking: "A" | "B" | null = null;
  let result: SimulationResult | null = null;
  let requestId = 0;
  let searching = false;
  let frame = 0;
  let progress = 0;
  let pathVisible = false;

  function availability() {
    const disabled = !region || !scene;
    inputs.forEach((input) => {
      input.disabled = disabled || searching;
    });
    pickButtons.forEach((button) => {
      button.disabled = disabled || searching;
      button.setAttribute("aria-pressed", String(button.dataset.pick === picking));
    });
    mode.disabled = disabled || searching;
    maxDrop.disabled = disabled || searching;
    runButton.disabled = disabled || searching || !a || !b;
    clearButton.disabled = disabled;
    cancelButton.hidden = !searching;
    runButton.textContent = searching ? tr("正在搜索…", "Searching…") : tr("开始寻路", "Find Path");
    container.classList.toggle("va-is-picking", picking !== null);
    toggle.toggleAttribute("data-picking", picking !== null);
    toggleLabel.textContent = picking ? tr(`点选 ${picking} · 取消`, `Picking ${picking} · Cancel`) : tr("红石寻路", "Pathfinding Simulation");
  }

  function pause() {
    cancelAnimationFrame(frame);
    frame = 0;
    playButton.textContent = tr("播放", "Play");
  }

  function clearResult() {
    requestId += 1;
    client.cancel();
    searching = false;
    result = null;
    delete resultText.dataset.outcome;
    pause();
    progress = 0;
    pathVisible = false;
    playback.hidden = true;
    scene?.setSearchTrace([], 0);
    scene?.setPlayback(null);
    scene?.setNavigation({ start: a, goal: b, path: [] });
  }

  function drawProgress(value: number) {
    if (!result) return;
    progress = value;
    progressInput.value = String(Math.round(value * 1000));
    const traceEnd = result.path.length > 1 && result.explored.length ? 0.65 : 1;
    const traceProgress = Math.min(1, value / traceEnd);
    const reveal = traceProgress === 1;
    scene?.setSearchProgress(traceProgress);
    if (pathVisible !== reveal) {
      pathVisible = reveal;
      scene?.setNavigation({
        start: a,
        goal: b,
        path: reveal ? result.path : [],
        partial: result.route.status !== "FOUND",
      });
    }
    scene?.setPlayback(
      reveal && result.path.length > 1
        ? Math.max(0, (value - traceEnd) / (1 - traceEnd || 1))
        : null
    );
    phase.textContent = reveal
      ? result.route.status === "FOUND"
        ? tr("最终路线 · 身体移动示意", "Final route · body movement preview")
        : tr("搜索结束 · 未找到完整路径", "Search finished · no complete path found")
      : tr(
          `搜索展开 ${Math.floor(result.explored.length * traceProgress).toLocaleString("zh-CN")} / ${result.explored.length.toLocaleString("zh-CN")}`,
          `Expanded ${Math.floor(result.explored.length * traceProgress).toLocaleString(getLocale())} / ${result.explored.length.toLocaleString(getLocale())}`,
        );
  }

  function play() {
    if (!result) return;
    pause();
    if (progress >= 1) drawProgress(0);
    const startedAt = performance.now();
    const initial = progress;
    const duration = Math.min(
      14000,
      Math.max(5000, result.explored.length * 3 + result.path.length * 80)
    );
    let lastPaint = 0;
    playButton.textContent = tr("暂停", "Pause");
    const tick = (now: number) => {
      const next = Math.min(1, initial + (now - startedAt) / duration);
      if (now - lastPaint >= 32 || next === 1) {
        drawProgress(next);
        lastPaint = now;
      }
      if (next === 1) {
        frame = 0;
        playButton.textContent = tr("重播", "Replay");
        return;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
  }

  function updatePoint(name: "A" | "B") {
    const values = inputs
      .filter((input) => input.dataset.point === name)
      .map((input) => input.valueAsNumber);
    const [x, y, z] = values;
    const point =
      x !== undefined &&
      y !== undefined &&
      z !== undefined &&
      values.every(Number.isFinite) &&
      Number.isInteger(x) &&
      Number.isInteger(z)
        ? { x, y, z }
        : null;
    if (name === "A") a = point;
    else b = point;
    clearResult();
    resultText.textContent = tr("端点已更新 · 点击“开始寻路”重新计算。", "Endpoints updated · click \"Find Path\" to recalculate.");
    availability();
  }

  inputs.forEach((input) =>
    input.addEventListener("input", () =>
      updatePoint(input.dataset.point as "A" | "B")
    )
  );
  pickButtons.forEach((button) =>
    button.addEventListener("click", () => {
      picking = button.dataset.pick as "A" | "B";
      setOpen(false);
      availability();
    })
  );
  mode.addEventListener("change", () => {
    clearResult();
    availability();
    assumption.textContent =
      mode.value === "remembered"
        ? tr("假定已保存的几何未变化；不刷新观测，也不控制游戏。支持行走、上阶和下落，不挖掘或放置。", "Assumes saved geometry has not changed; does not refresh observations or control the game. Supports walking, stepping up, and dropping — no mining or placing.")
        : tr("当前证据检查：离线恢复的观测未重新验证，通常会返回证据过期；不会把历史路线当成当前可执行路线。", "Current evidence check: offline restored observations are unverified and usually return stale evidence; historical routes are not treated as currently executable.");
    resultText.textContent = tr("证据模式已切换 · 请重新计算。", "Evidence mode changed · please recalculate.");
  });
  maxDrop.addEventListener("input", () => {
    clearResult();
    availability();
    resultText.textContent = tr("下落范围已更新 · 请重新计算。", "Max drop height updated · please recalculate.");
  });
  runButton.addEventListener("click", async () => {
    if (!region || !a || !b || searching) return;
    clearResult();
    picking = null;
    const id = requestId;
    searching = true;
    availability();
    resultText.textContent = tr("A* 正在检查支撑、身体净空与三维衔接…", "A* is checking support, body clearance, and 3D transitions…");
    hint.textContent = tr(
      "搜索在独立线程运行；可以取消，重新加载区域也会终止本次计算。",
      "Search runs in a background worker; you can cancel it or reload the region to stop it.",
    );
    try {
      const next = await client.search(region, {
        from: a,
        to: b,
        evidenceMode: mode.value === "strict" ? "strict" : "remembered",
        maxDrop: maxDrop.valueAsNumber,
      });
      if (id !== requestId) return;
      result = next;
      const labels = {
        FOUND: tr("找到路径", "Path found"),
        NO_PATH_IN_MEMORY: tr("已知地形内无路径", "No path in known terrain"),
        INSUFFICIENT_EVIDENCE: tr("体素证据不足", "Insufficient voxel evidence"),
        UNSUPPORTED: tr("存在尚不支持的通行条件", "Unsupported traversal condition"),
        BUDGET_EXHAUSTED: tr("达到搜索预算", "Search budget exhausted"),
        CANCELLED: tr("已取消", "Cancelled"),
        INVALIDATED: tr("搜索证据失效", "Search evidence invalidated"),
      } as const;
      const route = next.route;
      const boundaryNames = {
        BLOCKED: tr("碰撞", "Blocked"),
        UNKNOWN: tr("未知", "Unknown"),
        STALE: tr("过期", "Stale"),
        UNSUPPORTED: tr("不支持", "Unsupported"),
        INCOMPLETE: tr("属性不全", "Incomplete"),
      } as const;
      const gaps = [
        ...new Set(route.boundaries.map((boundary) => boundaryNames[boundary.status])),
      ].join(tr("、", ", "));
      const expandedCount = route.stats.nodesExpanded.toLocaleString(getLocale());
      const durationMs = Math.round(route.stats.durationMs);
      const prepMs = Math.round(next.preparationMs);
      resultText.textContent =
        tr(
          `${labels[route.status]} · 展开 ${route.stats.nodesExpanded.toLocaleString("zh-CN")} 个节点 · 搜索 ${durationMs} ms · 准备 ${prepMs} ms`,
          `${labels[route.status]} · ${expandedCount} nodes expanded · search ${durationMs} ms · prep ${prepMs} ms`,
        ) +
        `${route.status === "FOUND" ? tr(` · ${route.transitions.length} 段`, ` · ${route.transitions.length} steps`) : gaps ? tr(` · 边界：${gaps}`, ` · boundaries: ${gaps}`) : ""}` +
        `${route.budget ? ` (${route.budget})` : ""}` +
        `${next.skippedCells ? tr(` · ${next.skippedCells} 格缺少完整元数据`, ` · ${next.skippedCells} cells missing metadata`) : ""}`;
      resultText.dataset.outcome = route.status === "FOUND" ? "found" : "gap";
      hint.textContent =
        `${next.mode === "remembered" ? tr("历史几何候选，执行前仍需重新观察。", "Historical geometry candidate; re-observe before execution.") : tr("当前证据检查结果。", "Current evidence check result.")}` +
        `${route.stats.nodesExpanded > next.explored.length ? tr(` 回放仅显示前 ${next.explored.length} 个实际展开节点。`, ` Playback shows only the first ${next.explored.length} expanded nodes.`) : ""}` +
        `${route.status !== "FOUND" ? tr(" 可缩短距离、补充已加载范围或调整端点；不会穿过未知体素。", " Try shortening the distance, expanding the loaded region, or adjusting endpoints; paths never cross unknown voxels.") : ""}`;
      scene?.setSearchTrace(next.explored, 0);
      playback.hidden = !next.explored.length && !next.path.length;
      drawProgress(0);
      if (
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ) {
        drawProgress(1);
      } else if (!playback.hidden) {
        play();
      }
    } catch (error) {
      if (id !== requestId) return;
      resultText.textContent =
        error instanceof Error ? error.message : String(error);
      resultText.dataset.outcome = "gap";
    } finally {
      if (id === requestId) {
        searching = false;
        availability();
      }
    }
  });
  cancelButton.addEventListener("click", () => {
    clearResult();
    resultText.textContent = tr("已取消本次搜索。", "Search cancelled.");
    availability();
  });
  clearButton.addEventListener("click", () => {
    a = b = null;
    picking = null;
    inputs.forEach((input) => {
      input.value = "";
    });
    clearResult();
    resultText.textContent = tr("端点与路线已清除。", "Endpoints and route cleared.");
    availability();
  });
  playButton.addEventListener("click", () => {
    if (frame) pause();
    else play();
  });
  progressInput.addEventListener("input", () => {
    pause();
    drawProgress(progressInput.valueAsNumber / 1000);
  });
  finishButton.addEventListener("click", () => {
    pause();
    drawProgress(1);
  });
  availability();

  return {
    cancelPicking() {
      if (!picking) return false;
      picking = null;
      hint.textContent = tr("点选已结束。可继续填写脚格坐标或重新点选。", "Picking ended. Enter foot coordinates or pick again.");
      availability();
      return true;
    },
    setRegion(next: RegionData | null) {
      a = b = null;
      picking = null;
      inputs.forEach((input) => {
        input.value = "";
      });
      clearResult();
      region = next;
      resultText.textContent = next
        ? tr("区域已就绪 · 点选 A、B 或填写脚格坐标。", "Region ready · pick A & B or enter foot coordinates.")
        : tr("加载区域后可进行三维 A* 模拟。", "Load a region to run 3D A* pathfinding simulation.");
      delete resultText.dataset.outcome;
      hint.textContent = tr(
        "点击实心体素取其上方脚格，空气取本格；半砖等高度可调整 Y。",
        "Click a solid voxel for the foot cell above it, or air for the cell itself; adjust Y for slabs.",
      );
      availability();
    },
    select(selection: ViewerSelection) {
      if (!picking || !selection || !region || searching) return false;
      if (selection.type !== "cell") {
        toggleLabel.textContent = tr(`请点选体素 ${picking} · 取消`, `Click a voxel for ${picking} · Cancel`);
        return true;
      }
      const cell = selection.cell;
      const air = /^(?:minecraft:)?(?:air|cave_air|void_air)(?:\[|$)/.test(
        cell.state
      );
      const point = { x: cell.x, y: cell.y + (air ? 0 : 1), z: cell.z };
      const selected = picking;
      inputs
        .filter((input) => input.dataset.point === selected)
        .forEach((input) => {
          input.value = String(point[input.dataset.axis as keyof Vec3]);
        });
      updatePoint(selected);
      picking = selected === "A" && !b ? "B" : null;
      hint.textContent = picking
        ? tr("A 点已选定，现在点击 B 点。", "Point A selected. Now click Point B.")
        : tr("A/B 使用脚格坐标。点击“开始寻路”，查看红石搜索与路径回放。", "A/B use foot coordinates. Click \"Find Path\" to view redstone search and playback.");
      availability();
      if (!picking) setOpen(true);
      return true;
    },
    dispose() {
      requestId += 1;
      pause();
      client.dispose();
    },
  };
}
