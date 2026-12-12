/**
 * Mountable Voxel Atlas controller integrated into the Ludens Console.
 *
 * Supports two unified read-only data sources:
 * 1. Live or persisted Ludens Session spatial databases via the control plane API.
 * 2. Browser-local `.sqlite` file import via SQLite WASM + OPFS (drag-and-drop or picker).
 */

import { describeApiError } from "@ludensagent/web/api/errors";
import type { ApiClient } from "@ludensagent/web/api/client";
import type { SessionStateView } from "@ludensagent/control-plane/api-types";
import { getLocale, tr } from "@ludensagent/web/i18n";
import { createDatabaseClient } from "./data/client";
import { createHeightSlider, type HeightRange } from "./height-slider";
import { factIconImage, hydrateIcons } from "./icons";
import { createNavigationPanel } from "./navigation-panel";
import {
  buildPathHeatEdges,
  CORRIDOR_FLAG_DOORWAY,
  countOutgoingCorridorDirections,
  filterVisiblePathHeatCells,
} from "./path-heatmap";
import {
  DEFAULT_REGION_LIMIT_PRESET,
  REGION_LIMITS,
  type RegionLimitPreset,
} from "./region-limits";
import { createRegionMap } from "./region-map";
import { createVoxelScene } from "./scene";
import type {
  Bounds,
  DatabaseSummary,
  FactMarker,
  RegionData,
  RegionQuery,
  ScopeSummary,
  ViewerSelection,
} from "./types";

export interface MountVoxelAtlasOptions {
  readonly container: HTMLElement;
  readonly api: ApiClient;
  readonly onSelectSession?: (sessionKey: string | null) => void;
}

export interface VoxelAtlasController {
  setSessions(sessions: readonly SessionStateView[]): void;
  loadSession(sessionKey: string | null): void;
  dispose(): void;
}

type ActiveSource =
  | { readonly kind: "none" }
  | { readonly kind: "session"; readonly sessionKey: string }
  | { readonly kind: "file" };

function dimensionLabel(dimension: string): string {
  switch (dimension) {
    case "overworld": return tr("主世界", "Overworld");
    case "the_nether": return tr("下界", "The Nether");
    case "the_end": return tr("末地", "The End");
    default: return dimension;
  }
}

function factName(type: FactMarker["type"]): string {
  switch (type) {
    case "resource": return tr("资源点", "Resource");
    case "container": return tr("容器", "Container");
    case "portal": return tr("传送门", "Portal");
    case "place": return tr("记录点", "Place");
    case "anchor": return tr("工作区锚点", "Workspace Anchor");
    case "entity": return tr("实体", "Entity");
  }
}

const num = (value: number) => value.toLocaleString(getLocale());
const timestamp = (value: number) =>
  Number.isFinite(value)
    ? new Date(value).toLocaleString(getLocale(), {
        timeZone: "Asia/Shanghai",
        hour12: false,
      })
    : tr("未记录", "Not recorded");
const boundsLabel = (bounds: Bounds) =>
  `X ${bounds.minX}…${bounds.maxX} · Z ${bounds.minZ}…${bounds.maxZ} · Y ${bounds.minY}…${bounds.maxY}`;

export function mountVoxelAtlas(
  options: MountVoxelAtlasOptions
): VoxelAtlasController {
  const { container, api, onSelectSession } = options;

  container.innerHTML = `
    <div class="voxel-atlas-root">
      <header class="va-masthead">
        <div class="va-brand" aria-label="Ludens Voxel Atlas">
          <span class="va-brand-mark" aria-hidden="true">▧</span>
          <span>LUDENS <span class="va-brand-divider">/</span> <strong>VOXEL ATLAS</strong><small>${tr("三维空间体素视图", "3D Spatial Voxel View")}</small></span>
        </div>
        <div class="va-file-toolbar">
          <select data-role="session-select" class="va-session-select" aria-label="${tr("选择 Session", "Select Session")}">
            <option value="">${tr("选择 Session 的 Voxel Atlas…", "Select Session Voxel Atlas…")}</option>
          </select>
          <button type="button" data-role="reload-session" class="va-button va-quiet" disabled title="${tr("重新加载当前 Session 的 Voxel Atlas", "Reload current session's Voxel Atlas")}">${tr("刷新", "Refresh")}</button>
          <span class="va-file-name" data-role="file-name">${tr("未加载数据源", "No data source loaded")}</span>
          <button type="button" data-role="clear-file" class="va-button va-quiet" disabled>${tr("清除", "Clear")}</button>
          <button type="button" data-role="import-file" class="va-button va-primary">${tr("导入本地 SQLite", "Import Local SQLite")} <span aria-hidden="true">↗</span></button>
          <input data-role="file-input" type="file" accept=".sqlite,.sqlite3,.db,application/vnd.sqlite3" hidden />
        </div>
      </header>
      <div class="va-workspace" aria-label="Voxel Atlas">
        <div class="va-viewport-wrap">
          <div data-role="scene" class="va-scene" aria-label="${tr("三维体素视图", "3D Voxel View")}"></div>
          <div data-role="empty-view" class="va-empty-view">
            <h1 data-role="empty-title">${tr("查看 Session 的 Voxel Atlas", "View Session Voxel Atlas")}</h1>
            <p data-role="empty-message">${tr("在上方选择一个 Session 自动加载其空间体素记忆，或拖入 / 导入本地 SQLite 文件。", "Select a session above to load its spatial voxel memory, or drag and drop / import a local SQLite file.")}</p>
            <div class="va-empty-actions">
              <button type="button" class="va-button va-light" data-role="empty-action">${tr("打开本地 SQLite", "Open Local SQLite")}</button>
            </div>
          </div>
          <div data-role="region-busy" class="va-region-busy" hidden><span class="va-spinner" aria-hidden="true"></span><span>${tr("正在读取所选区域…", "Loading selected region…")}</span></div>
        </div>
        <aside class="va-atlas-tools" aria-label="${tr("地图工具", "Map Tools")}">
          <div class="va-atlas-tool-buttons">
            <button type="button" class="va-float-toggle" data-role="directory-toggle" aria-expanded="false">${tr("选区", "Region")}</button>
            <button type="button" class="va-float-toggle" data-role="facts-toggle" aria-expanded="false">${tr("记录与图层", "Facts & Layers")}</button>
          </div>
          <section data-role="directory-panel" class="va-float-panel va-directory-panel" hidden>
            <label class="va-field">${tr("世界 / 维度", "World / Dimension")}<select data-role="scope-select" disabled><option>${tr("等待加载数据源", "Waiting for data source")}</option></select></label>
            <div class="va-directory-meta" data-role="directory-meta">${tr("支持直接读取 Session 空间记忆库或本地 SQLite 文件。", "Supports reading a Session's spatial memory directly or importing a local SQLite file.")}</div>
            <canvas data-role="region-map" class="va-region-map" aria-label="${tr("区块分布：左键框选区域，滚轮缩放，右键或 Shift 拖动平移", "Chunk map: left-drag to select region, scroll to zoom, right-drag or Shift-drag to pan")}"></canvas>
            <div class="va-map-key"><span><i class="va-density-key"></i> ${tr("已保存区块", "Saved Chunks")}</span><span><i class="va-selection-key"></i> ${tr("选区", "Selection")}</span></div>
            <p class="va-map-help">${tr("左键框选 · 滚轮缩放 · 右键平移", "Left-drag select · Scroll zoom · Right-drag pan")}</p>
            <form data-role="region-form">
              <label class="va-field">${tr("加载上限", "Load Limit")}<select data-role="region-limit-preset"><option value="expanded">${tr("较高", "Higher")}</option><option value="standard">${tr("标准", "Standard")}</option></select></label>
              <p class="va-map-help" data-role="region-limit-info"></p>
              <div class="va-coordinate-fields">
                <label class="va-field">${tr("中心 X", "Center X")}<input data-role="center-x" type="number" step="1" value="0" required /></label>
                <label class="va-field">${tr("中心 Z", "Center Z")}<input data-role="center-z" type="number" step="1" value="0" required /></label>
                <label class="va-field">${tr("半径 / 格", "Radius (blks)")}<input data-role="radius" type="number" min="8" step="1" value="24" required /></label>
              </div>
              <div class="va-height-fields">
                <label class="va-field">${tr("最低 Y", "Min Y")}<input data-role="min-y" type="number" step="1" value="48" required /></label>
                <span aria-hidden="true">—</span>
                <label class="va-field">${tr("最高 Y", "Max Y")}<input data-role="max-y" type="number" step="1" value="80" required /></label>
              </div>
              <div data-role="selection-bounds" class="va-selection-bounds">${tr("尚未选择区域", "No region selected")}</div>
              <button type="submit" data-role="load-region" class="va-button va-primary va-full" disabled>${tr("加载选区", "Load Region")} <span aria-hidden="true">→</span></button>
            </form>
            <details class="va-read-notes"><summary>${tr("数据读取说明", "Data Reading Notes")}</summary><p>${tr("Session 模式下由控制面只读直连该 Session 的 <code>spatial.sqlite</code>（支持实时 WAL 一致性快照，不修改原库）。本地导入模式则在浏览器 OPFS 中建立只读副本按选区解码。", "In Session mode, the control plane reads the session's <code>spatial.sqlite</code> in read-only mode (with live WAL snapshots, never modifying the source DB). Local import creates a read-only copy in browser OPFS and decodes by selected region.")}</p></details>
          </section>
          <section data-role="facts-panel" class="va-float-panel va-facts-panel" hidden>
            <div class="va-layers" aria-label="${tr("可见图层", "Visible Layers")}">
              <label><input type="checkbox" data-role="layer-resources" checked /><i class="va-fact-icon" data-icon="resource" aria-hidden="true"></i>${tr("资源点", "Resources")}</label>
              <label><input type="checkbox" data-role="layer-containers" checked /><i class="va-fact-icon" data-icon="container" aria-hidden="true"></i>${tr("容器", "Containers")}</label>
              <label><input type="checkbox" data-role="layer-portals" checked /><i class="va-fact-icon" data-icon="portal" aria-hidden="true"></i>${tr("传送门", "Portals")}</label>
              <label><input type="checkbox" data-role="layer-places" checked /><i class="va-fact-icon" data-icon="place" aria-hidden="true"></i>${tr("记录点", "Places")}</label>
              <label><input type="checkbox" data-role="layer-anchors" checked /><i class="va-fact-icon" data-icon="anchor" aria-hidden="true"></i>${tr("工作区锚点", "Workspace Anchors")}</label>
              <label><input type="checkbox" data-role="layer-entities" checked /><i class="va-fact-icon" data-icon="entity" aria-hidden="true"></i>${tr("实体", "Entities")}</label>
              <label><input type="checkbox" data-role="layer-air" /><i class="va-fact-icon" data-icon="air" aria-hidden="true"></i>${tr("已观测空气", "Observed Air")}</label>
              <label><input type="checkbox" data-role="layer-gone" /><i class="va-fact-icon" data-icon="gone" aria-hidden="true"></i>${tr("已消失 / 撤销", "Gone / Revoked")}</label>
              <label><input type="checkbox" data-role="layer-heatmap" /><i class="va-fact-icon" data-icon="heatmap" aria-hidden="true"></i>${tr("路径热力图", "Path Heatmap")}</label>
            </div>
            <div class="va-heatmap-legend" data-role="heatmap-legend" hidden>
              <div class="va-heatmap-gradient" aria-hidden="true"><span>${tr("冷", "Cool")}</span><span>${tr("热", "Hot")}</span></div>
              <p class="va-heatmap-legend-count va-mono" data-role="heatmap-legend-count">${tr("当前选区暂无路径热度数据", "No path heatmap data in current region")}</p>
            </div>
            <div class="va-section-heading"><h2>${tr("本区记录", "Region Fact Markers")}</h2><span data-role="facts-count" class="va-mono">0</span></div>
            <div data-role="facts-list" class="va-facts-list"><p class="va-muted">${tr("加载区域后显示资源、容器和地点。", "Load a region to view resources, containers, and places.")}</p></div>
          </section>
        </aside>
        <div class="va-navigation-float">
          <button type="button" data-role="navigation-toggle" class="va-float-toggle" aria-expanded="false"><i class="va-fact-icon" data-icon="redstone" aria-hidden="true"></i><span data-toggle-label>${tr("红石寻路", "Pathfinding Simulation")}</span></button>
          <section class="va-float-panel va-navigation-panel" data-role="navigation-panel" hidden></section>
        </div>
        <aside class="va-height-slider-float" data-role="height-slider" aria-label="${tr("渲染高度范围控制", "Render Y-Layer slice control")}"></aside>
        <div class="va-observation-float">
          <button type="button" data-role="observation-toggle" class="va-float-toggle" aria-expanded="false">${tr("观测详情", "Observation Details")}</button>
          <section data-role="observation-panel" class="va-float-panel va-observation-panel" hidden>
            <div data-role="loaded-bounds" class="va-loaded-bounds">${tr("未加载区域", "No region loaded")}</div>
            <div data-role="file-meta" class="va-file-meta">${tr("原始数据库只读", "Source database read-only")}</div>
            <div class="va-region-stats" data-role="region-stats"><span><b>—</b> ${tr("体素格", "Voxels")}</span><span><b>—</b> ${tr("非空气", "Solid")}</span><span><b>—</b> ${tr("记录点", "Markers")}</span></div>
            <div class="va-inspector">
              <div class="va-inspector-heading"><h2 data-role="inspector-title">${tr("体素与记录详情", "Voxel & Fact Marker Details")}</h2></div>
              <div data-role="inspector-content" class="va-inspector-content"><p class="va-muted">${tr("点击体素或记录可查看位置、观测时间和来源。", "Click a voxel or fact marker to view position, observation time, and source.")}</p></div>
            </div>
          </section>
        </div>
        <div class="va-view-actions">
          <button type="button" data-role="toggle-voxels" class="va-button va-dark" aria-pressed="false" disabled title="${tr("隐藏体素方块，便于查看热点区域和路网", "Hide voxel blocks to inspect hotspots and corridors")}">${tr("隐藏体素", "Hide Voxels")}</button>
          <button type="button" data-role="fit-view" class="va-button va-dark" disabled>${tr("居中", "Center")}</button>
          <button type="button" data-role="top-view" class="va-button va-dark" disabled>${tr("俯视", "Top View")}</button>
        </div>
      </div>
      <footer class="va-status-bar"><span data-role="status" role="status" aria-live="polite">${tr("选择 Session 或导入本地 SQLite 开始浏览", "Select a session or import a local SQLite file to begin")}</span></footer>
      <div data-role="drop-overlay" class="va-drop-overlay" hidden><div><strong>${tr("松开以导入本地 SQLite", "Drop to import local SQLite")}</strong></div></div>
      <div data-role="error" class="va-error-message" role="alert" hidden></div>
    </div>
  `;

  const root = container.querySelector<HTMLElement>(".voxel-atlas-root")!;
  hydrateIcons(root);

  const el = <T extends HTMLElement>(role: string): T => {
    const node = root.querySelector<T>(`[data-role="${role}"]`);
    if (!node) throw new Error(`Missing voxel atlas element: ${role}`);
    return node;
  };

  const sessionSelect = el<HTMLSelectElement>("session-select");
  const reloadSessionButton = el<HTMLButtonElement>("reload-session");
  const fileNameLabel = el("file-name");
  const fileMetaLabel = el("file-meta");
  const directoryMetaLabel = el("directory-meta");
  const fileInput = el<HTMLInputElement>("file-input");
  const importButton = el<HTMLButtonElement>("import-file");
  const clearButton = el<HTMLButtonElement>("clear-file");
  const emptyTitle = el("empty-title");
  const emptyMessage = el("empty-message");
  const emptyAction = el<HTMLButtonElement>("empty-action");
  const scopeSelect = el<HTMLSelectElement>("scope-select");
  const regionForm = el<HTMLFormElement>("region-form");
  const limitSelect = el<HTMLSelectElement>("region-limit-preset");
  const limitInfo = el("region-limit-info");
  const loadButton = el<HTMLButtonElement>("load-region");
  const xInput = el<HTMLInputElement>("center-x");
  const zInput = el<HTMLInputElement>("center-z");
  const radiusInput = el<HTMLInputElement>("radius");
  const minYInput = el<HTMLInputElement>("min-y");
  const maxYInput = el<HTMLInputElement>("max-y");
  const selectionBoundsLabel = el("selection-bounds");
  const loadedBoundsLabel = el("loaded-bounds");
  const regionStatsEl = el("region-stats");
  const factsCountEl = el("facts-count");
  const factsListEl = el("facts-list");
  const inspectorTitleEl = el("inspector-title");
  const inspectorContentEl = el("inspector-content");
  const errorBox = el("error");
  const statusEl = el("status");
  const emptyView = el("empty-view");
  const busyOverlay = el("region-busy");
  const dropOverlay = el("drop-overlay");
  const toggleVoxelsButton = el<HTMLButtonElement>("toggle-voxels");
  const fitButton = el<HTMLButtonElement>("fit-view");
  const topButton = el<HTMLButtonElement>("top-view");

  const layerInputs = {
    showResources: el<HTMLInputElement>("layer-resources"),
    showContainers: el<HTMLInputElement>("layer-containers"),
    showPortals: el<HTMLInputElement>("layer-portals"),
    showPlaces: el<HTMLInputElement>("layer-places"),
    showEntities: el<HTMLInputElement>("layer-entities"),
    showAnchors: el<HTMLInputElement>("layer-anchors"),
    showAir: el<HTMLInputElement>("layer-air"),
    showGone: el<HTMLInputElement>("layer-gone"),
    showPathHeatmap: el<HTMLInputElement>("layer-heatmap"),
  };
  const heatmapLegend = el("heatmap-legend");
  const heatmapLegendCount = el("heatmap-legend-count");

  const panelNames = ["directory", "facts", "navigation", "observation"] as const;
  type PanelName = (typeof panelNames)[number];
  const panels = panelNames.map((name) => ({
    name,
    toggle: el<HTMLButtonElement>(`${name}-toggle`),
    panel: el(`${name}-panel`),
  }));

  let openPanels: PanelName[] = [];
  let limitPreset: RegionLimitPreset = DEFAULT_REGION_LIMIT_PRESET;
  limitSelect.value = limitPreset;
  let source: ActiveSource = { kind: "none" };
  let knownSessions: readonly SessionStateView[] = [];
  let summary: DatabaseSummary | null = null;
  let scope: ScopeSummary | null = null;
  let pendingBounds: Bounds | null = null;
  let boxSelected = false;
  let loaded: RegionData | null = null;
  let renderHeightRange: HeightRange | null = null;
  let showVoxels = true;
  let fileBusy = false;
  let regionBusy = false;
  let generation = 0;
  let disposed = false;
  let activeAbort: AbortController | null = null;
  let scene: ReturnType<typeof createVoxelScene> | null = null;
  let navigation: ReturnType<typeof createNavigationPanel> | undefined;

  const showError = (error: unknown) => {
    errorBox.textContent = describeApiError(error);
    errorBox.hidden = false;
    statusEl.textContent = tr("操作未完成，请查看提示", "Action incomplete; see notice");
  };
  const clearError = () => {
    errorBox.hidden = true;
    errorBox.textContent = "";
  };

  function setPanel(name: PanelName, open: boolean) {
    const narrow =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 760px)").matches;
    for (const item of panels) {
      const bothLeft =
        (name === "directory" || name === "facts") &&
        (item.name === "directory" || item.name === "facts");
      if (item.name !== name && !(open && (bothLeft || narrow))) continue;
      const expanded = item.name === name && open;
      item.panel.hidden = !expanded;
      item.toggle.setAttribute("aria-expanded", String(expanded));
      openPanels = openPanels.filter((previous) => previous !== item.name);
      if (expanded) openPanels.push(item.name);
    }
    const rightOpen = panels.some(
      (item) => item.name === "navigation" && !item.panel.hidden
    );
    root.dataset.rightPanelOpen = String(rightOpen);
  }

  const localClient = createDatabaseClient((progress) => {
    if (!fileBusy || source.kind !== "file") return;
    statusEl.textContent = `${progress.stage}${progress.progress === undefined ? "" : ` · ${Math.round(progress.progress * 100)}%`}`;
  });

  const map = createRegionMap(
    el<HTMLCanvasElement>("region-map"),
    (rectangle) => {
      if (!scope || fileBusy) return;
      const minY = scope.bounds.minY;
      const maxY = scope.bounds.maxY;
      minYInput.value = String(minY);
      maxYInput.value = String(maxY);
      pendingBounds = { ...rectangle, minY, maxY };
      boxSelected = true;
      xInput.value = String(Math.floor((rectangle.minX + rectangle.maxX) / 2));
      zInput.value = String(Math.floor((rectangle.minZ + rectangle.maxZ) / 2));
      updateBounds();
      void loadRegion();
    }
  );

  try {
    scene = createVoxelScene(el("scene"), (selection) => {
      if (navigation?.select(selection)) return;
      showSelection(selection);
      if (selection) setPanel("observation", true);
    });
  } catch {
    // Non-WebGL environments (e.g. jsdom unit tests) degrade gracefully without crashing.
    scene = null;
  }

  navigation = createNavigationPanel(
    el("navigation-panel"),
    scene,
    el<HTMLButtonElement>("navigation-toggle"),
    (open) => setPanel("navigation", open)
  );

  function updateLoadedBoundsLabel() {
    if (!loaded) {
      loadedBoundsLabel.textContent = tr("未加载区域", "No region loaded");
      return;
    }
    const isSliced =
      renderHeightRange !== null &&
      (renderHeightRange.minY > loaded.bounds.minY ||
        renderHeightRange.maxY < loaded.bounds.maxY);
    loadedBoundsLabel.textContent = isSliced
      ? tr(
          `${boundsLabel(loaded.bounds)} · 渲染 Y ${renderHeightRange!.minY}..${renderHeightRange!.maxY}`,
          `${boundsLabel(loaded.bounds)} · Render Y ${renderHeightRange!.minY}..${renderHeightRange!.maxY}`,
        )
      : boundsLabel(loaded.bounds);
  }

  const heightSlider = createHeightSlider(el("height-slider"), (range) => {
    renderHeightRange = range;
    scene?.setHeightRange(range);
    updateLoadedBoundsLabel();
    renderFacts();
    renderHeatmapLegend();
  });

  for (const item of panels) {
    item.toggle.addEventListener("click", () => {
      navigation?.cancelPicking();
      setPanel(item.name, item.panel.hidden);
    });
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    navigation?.cancelPicking();
    const last = openPanels.at(-1);
    const item = panels.find((panel) => panel.name === last);
    if (item) {
      setPanel(item.name, false);
      item.toggle.focus();
    }
  };
  document.addEventListener("keydown", onKeyDown);

  function updateAvailability() {
    importButton.disabled = fileBusy;
    emptyAction.disabled = fileBusy;
    sessionSelect.disabled = fileBusy;
    reloadSessionButton.disabled =
      fileBusy || regionBusy || source.kind !== "session";
    clearButton.disabled = fileBusy || (source.kind === "none" && !summary);
    const hasScopes = Boolean(summary?.scopes.length);
    emptyTitle.textContent = hasScopes
      ? tr("选择要查看的区域", "Select a Region to View")
      : source.kind === "session"
        ? tr(`Session「${source.sessionKey}」暂无体素区域`, `No voxel regions in Session "${source.sessionKey}"`)
        : tr("查看 Session 的 Voxel Atlas", "View Session Voxel Atlas");
    emptyMessage.textContent = hasScopes
      ? tr("打开选区，在地图上框选，或填写坐标和高度。", "Open Region to drag-select on the map or enter coordinates and Y-Layer bounds.")
      : source.kind === "session"
        ? tr(
            "该 Session 尚未生成空间体素数据，或当前没有已保存区块。可稍后点击“刷新”，也可切换其他 Session 或导入本地 SQLite。",
            "This session has no spatial voxel data or saved chunks yet. Click \"Refresh\" later, switch sessions, or import a local SQLite file.",
          )
        : tr(
            "在上方选择一个 Session 自动加载其 Voxel Atlas，或拖入 / 导入本地 SQLite 文件。",
            "Select a session above to load its Voxel Atlas, or drag and drop / import a local SQLite file.",
          );
    emptyAction.textContent = hasScopes ? tr("打开选区", "Open Region") : tr("导入本地 SQLite", "Import Local SQLite");
    scopeSelect.disabled = fileBusy || !summary?.scopes.length;
    loadButton.disabled = fileBusy || !scope;
    limitSelect.disabled = fileBusy || regionBusy;
    for (const input of [xInput, zInput, radiusInput, minYInput, maxYInput]) {
      input.disabled = fileBusy || !scope;
    }
    toggleVoxelsButton.disabled = !loaded;
    fitButton.disabled = !loaded;
    topButton.disabled = !loaded;
    busyOverlay.hidden = !regionBusy;
    loadButton.textContent = regionBusy ? tr("重新加载选区 →", "Reload Region →") : tr("加载选区 →", "Load Region →");
  }

  function emptyRegion(currentScope: ScopeSummary): RegionData {
    const query: RegionQuery = {
      worldId: currentScope.worldId,
      dimension: currentScope.dimension,
      bounds: currentScope.bounds,
    };
    return {
      query,
      bounds: currentScope.bounds,
      cells: [],
      markers: [],
      stats: {
        sections: 0,
        observedCells: 0,
        solidCells: 0,
        airCells: 0,
        staleCells: 0,
        latestObservedAt: null,
      },
    };
  }

  function resetView(previousScope: ScopeSummary | null = scope) {
    navigation?.setRegion(null);
    setPanel("navigation", false);
    setPanel("observation", false);
    if (previousScope) scene?.setData(emptyRegion(previousScope));
    loaded = null;
    renderHeightRange = null;
    heightSlider.setBounds(null);
    regionBusy = false;
    emptyView.hidden = false;
    updateLoadedBoundsLabel();
    regionStatsEl.innerHTML = `<span><b>—</b> ${tr("体素格", "Voxels")}</span><span><b>—</b> ${tr("非空气", "Solid")}</span><span><b>—</b> ${tr("记录点", "Markers")}</span><span class="va-stat-note">${tr("未知位置不会补成空气或方块", "Unknown positions are never filled as air or blocks")}</span>`;
    showSelection(null);
    renderFacts();
    renderHeatmapLegend();
    updateAvailability();
  }

  function updateBounds() {
    if (boxSelected && pendingBounds) {
      const span = Math.max(
        pendingBounds.maxX - pendingBounds.minX,
        pendingBounds.maxZ - pendingBounds.minZ
      );
      radiusInput.value = String(
        Math.min(REGION_LIMITS[limitPreset].maxRadius, Math.max(8, Math.ceil(span / 2)))
      );
    }
    selectionBoundsLabel.textContent = pendingBounds
      ? boundsLabel(pendingBounds)
      : tr("尚未选择区域", "No region selected");
    map.setSelection(pendingBounds);
  }

  function chooseScope(index: number, autoLoadRegion: boolean) {
    generation += 1;
    clearError();
    resetView();
    boxSelected = false;
    scope = summary?.scopes[index] ?? null;
    pendingBounds = null;
    if (scope && !autoLoadRegion) setPanel("directory", true);
    map.setScope(scope);
    if (scope) {
      const p = scope.suggestedCenter;
      xInput.value = String(Math.floor(p.x));
      zInput.value = String(Math.floor(p.z));
      radiusInput.value = "24";
      minYInput.value = String(scope.bounds.minY);
      maxYInput.value = String(scope.bounds.maxY);
      pendingBounds = {
        minX: Math.floor(p.x) - 24,
        maxX: Math.floor(p.x) + 24,
        minZ: Math.floor(p.z) - 24,
        maxZ: Math.floor(p.z) + 24,
        minY: scope.bounds.minY,
        maxY: scope.bounds.maxY,
      };
      directoryMetaLabel.textContent = tr(
        `${num(scope.chunks.length)} 个区块位置 · ${num(scope.sections)} 个 Section · ${num(scope.observedCells)} 格记录 · 最新定位 (${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`,
        `${num(scope.chunks.length)} chunks · ${num(scope.sections)} sections · ${num(scope.observedCells)} cells · Latest (${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`,
      );
      statusEl.textContent = autoLoadRegion
        ? tr("目录已就绪 · 正在加载最新定位区域…", "Directory ready · loading latest region…")
        : tr("目录已就绪 · 框选区域或点击“加载选区”", "Directory ready · select a region or click \"Load Region\"");
    }
    updateBounds();
    updateAvailability();
    if (scope && autoLoadRegion) {
      void loadRegion();
    }
  }

  function renderSessionOptions() {
    const selected = source.kind === "session" ? source.sessionKey : "";
    const opts: HTMLOptionElement[] = [new Option(tr("选择 Session 的 Voxel Atlas…", "Select Session Voxel Atlas…"), "")];
    const seen = new Set<string>();
    for (const session of knownSessions) {
      seen.add(session.sessionKey);
      opts.push(
        new Option(
          `${session.sessionKey} (${session.worldKey})`,
          session.sessionKey
        )
      );
    }
    if (selected !== "" && !seen.has(selected)) {
      opts.push(new Option(selected, selected));
    }
    sessionSelect.replaceChildren(...opts);
    sessionSelect.value = selected;
  }

  function abortActiveRequest() {
    activeAbort?.abort();
    activeAbort = null;
  }

  async function openSessionSource(sessionKey: string) {
    abortActiveRequest();
    const request = ++generation;
    const controller = new AbortController();
    activeAbort = controller;
    clearError();
    resetView();
    source = { kind: "session", sessionKey };
    renderSessionOptions();
    fileBusy = true;
    summary = null;
    scope = null;
    pendingBounds = null;
    map.setScope(null);
    updateAvailability();
    updateBounds();
    scopeSelect.replaceChildren(new Option(tr("正在读取 Session 体素目录…", "Loading session voxel directory…"), ""));
    fileNameLabel.textContent = `Session · ${sessionKey}`;
    fileMetaLabel.textContent = tr("正在通过控制面只读查询…", "Querying control plane (read-only)…");
    directoryMetaLabel.textContent = tr("正在读取区块目录…", "Reading chunk directory…");
    statusEl.textContent = tr(`正在加载 Session「${sessionKey}」的 Voxel Atlas…`, `Loading Voxel Atlas for Session "${sessionKey}"…`);
    try {
      const next: DatabaseSummary = await api.getSessionVoxelSummary(sessionKey, {
        signal: controller.signal,
      });
      if (disposed || request !== generation) return;
      summary = next;
      fileNameLabel.textContent = next.fileName;
      fileMetaLabel.textContent = tr(
        `${(next.fileBytes / 1024 / 1024).toFixed(1)} MiB · schema ${next.schemaVersion} · 控制面只读快照`,
        `${(next.fileBytes / 1024 / 1024).toFixed(1)} MiB · schema ${next.schemaVersion} · Control plane read-only snapshot`,
      );
      scopeSelect.replaceChildren(
        ...next.scopes.map(
          (item, index) =>
            new Option(
              `${dimensionLabel(item.dimension)} · ${item.worldId}`,
              String(index)
            )
        )
      );
      if (!next.scopes.length) {
        scopeSelect.add(new Option(tr("没有可显示的空间记录", "No spatial records to display"), ""));
        directoryMetaLabel.textContent = tr("数据库存在，但尚无已保存的体素区块。", "Database exists, but no voxel chunks have been saved yet.");
        statusEl.textContent = tr("Session 数据库已打开，但没有可显示的世界或维度。", "Session database opened, but no worlds or dimensions are available.");
      } else {
        // Auto-load the suggested region immediately for seamless Session navigation.
        fileBusy = false;
        chooseScope(0, true);
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (disposed || request !== generation) return;
      scopeSelect.replaceChildren(new Option(tr("未能加载 Session 的 Voxel Atlas", "Failed to load Session Voxel Atlas"), ""));
      directoryMetaLabel.textContent = tr("未能读取该 Session 的体素数据库。", "Unable to read this session's voxel database.");
      showError(error);
    } finally {
      if (!disposed && request === generation) {
        fileBusy = false;
        updateAvailability();
      }
    }
  }

  async function importFile(file: File) {
    if (fileBusy) return;
    abortActiveRequest();
    const request = ++generation;
    clearError();
    resetView();
    source = { kind: "file" };
    renderSessionOptions();
    onSelectSession?.(null);
    fileBusy = true;
    summary = null;
    scope = null;
    pendingBounds = null;
    map.setScope(null);
    updateAvailability();
    updateBounds();
    scopeSelect.replaceChildren(new Option(tr("正在读取文件…", "Reading file…"), ""));
    fileNameLabel.textContent = file.name;
    fileMetaLabel.textContent = tr("正在读取本地文件…", "Reading local file…");
    directoryMetaLabel.textContent = tr("正在读取区块目录…", "Reading chunk directory…");
    statusEl.textContent = tr("正在导入本地数据库…", "Importing local database…");
    try {
      const next = await localClient.open(file);
      if (disposed || request !== generation) return;
      summary = next;
      fileNameLabel.textContent = next.fileName;
      fileMetaLabel.textContent = tr(
        `${(next.fileBytes / 1024 / 1024).toFixed(1)} MiB · schema ${next.schemaVersion} · 本地只读副本`,
        `${(next.fileBytes / 1024 / 1024).toFixed(1)} MiB · schema ${next.schemaVersion} · Local read-only copy`,
      );
      scopeSelect.replaceChildren(
        ...next.scopes.map(
          (item, index) =>
            new Option(
              `${dimensionLabel(item.dimension)} · ${item.worldId}`,
              String(index)
            )
        )
      );
      if (!next.scopes.length) {
        scopeSelect.add(new Option(tr("没有可显示的空间记录", "No spatial records to display"), ""));
        statusEl.textContent = tr("数据库已导入，但没有可显示的世界或维度。", "Database imported, but no worlds or dimensions are available.");
      } else {
        chooseScope(0, false);
      }
    } catch (error) {
      if (!disposed && request === generation) {
        scopeSelect.replaceChildren(new Option(tr("导入失败，请重试", "Import failed; please retry"), ""));
        showError(error);
      }
    } finally {
      if (!disposed) {
        fileBusy = false;
        updateAvailability();
        fileInput.value = "";
      }
    }
  }

  async function loadRegion() {
    if (!scope || !pendingBounds || fileBusy) return;
    const request = ++generation;
    navigation?.setRegion(null);
    const query: RegionQuery = {
      worldId: scope.worldId,
      dimension: scope.dimension,
      bounds: { ...pendingBounds },
      limitPreset,
    };
    clearError();
    regionBusy = true;
    statusEl.textContent = tr(`读取选区 · ${boundsLabel(query.bounds)}`, `Loading region · ${boundsLabel(query.bounds)}`);
    updateAvailability();
    try {
      let result: RegionData;
      if (source.kind === "session") {
        abortActiveRequest();
        const controller = new AbortController();
        activeAbort = controller;
        result = await api.getSessionVoxelRegion(source.sessionKey, query, {
          signal: controller.signal,
        });
      } else {
        result = await localClient.loadRegion(query);
      }
      if (disposed || request !== generation) return;
      scene?.setData(result);
      loaded = result;
      renderHeightRange = null;
      heightSlider.setBounds({
        minY: result.bounds.minY,
        maxY: result.bounds.maxY,
      });
      navigation?.setRegion(result);
      emptyView.hidden = true;
      updateLoadedBoundsLabel();
      regionStatsEl.replaceChildren();
      const values: [number, string][] = [
        [result.stats.observedCells, tr("体素格", "Voxels")],
        [result.stats.solidCells, tr("非空气", "Solid")],
        [result.stats.airCells, tr("空气", "Air")],
        [result.markers.length, tr("记录点", "Markers")],
      ];
      for (const [value, label] of values) {
        const item = document.createElement("span");
        const strong = document.createElement("b");
        strong.textContent = num(value);
        item.append(strong, ` ${label}`);
        regionStatsEl.append(item);
      }
      const note = document.createElement("span");
      note.className = "va-stat-note";
      note.textContent = tr(
        `${num(result.stats.sections)} 个 Section · ${num(result.stats.staleCells)} 格已标过期`,
        `${num(result.stats.sections)} sections · ${num(result.stats.staleCells)} stale cells`,
      );
      regionStatsEl.append(note);
      renderFacts();
      renderHeatmapLegend();
      showSelection(null);
      setPanel("directory", false);
      statusEl.textContent =
        result.stats.observedCells || result.markers.length
          ? tr("已加载选区 · 点击体素或标记查看原始观测", "Region loaded · click a voxel or marker to inspect raw observation")
          : tr("该选区没有已保存的体素或事实记录，请选择其他区域。", "No saved voxels or fact markers in this region; select another area.");
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (!disposed && request === generation) {
        navigation?.setRegion(loaded);
        showError(error);
      }
    } finally {
      if (!disposed && request === generation) {
        regionBusy = false;
        updateAvailability();
      }
    }
  }

  function visibleFact(fact: FactMarker) {
    if (
      renderHeightRange !== null &&
      (fact.pos.y < renderHeightRange.minY || fact.pos.y > renderHeightRange.maxY)
    ) {
      return false;
    }
    if (fact.gone && !layerInputs.showGone.checked) return false;
    return {
      resource: layerInputs.showResources,
      container: layerInputs.showContainers,
      portal: layerInputs.showPortals,
      place: layerInputs.showPlaces,
      entity: layerInputs.showEntities,
      anchor: layerInputs.showAnchors,
    }[fact.type].checked;
  }

  function renderFacts() {
    const facts = loaded?.markers.filter(visibleFact) ?? [];
    factsCountEl.textContent = num(facts.length);
    factsListEl.replaceChildren();
    if (!facts.length) {
      const hint = document.createElement("p");
      hint.className = "va-muted";
      hint.textContent = loaded
        ? tr("当前选区和图层下没有记录。", "No fact markers in the current region and layers.")
        : tr("加载区域后显示资源、容器和地点。", "Load a region to view resources, containers, and places.");
      factsListEl.append(hint);
      return;
    }
    for (const fact of facts.slice(0, 200)) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `va-fact-row ${fact.type}${fact.gone ? " va-gone" : ""}`;
      const marker = factIconImage(fact);
      const name = document.createElement("span");
      name.textContent = fact.label || factName(fact.type);
      const pos = document.createElement("small");
      pos.textContent = `${fact.pos.x}, ${fact.pos.y}, ${fact.pos.z}`;
      button.append(marker, name, pos);
      button.addEventListener("click", () => {
        navigation?.cancelPicking();
        setPanel("facts", false);
        showSelection({ type: "fact", fact });
        setPanel("observation", true);
      });
      factsListEl.append(button);
    }
    if (facts.length > 200) {
      const note = document.createElement("p");
      note.className = "va-muted";
      note.textContent = tr(
        `显示前 200 条，共 ${num(facts.length)} 条。缩小选区可继续查看。`,
        `Showing first 200 of ${num(facts.length)}. Narrow the selection to see more.`,
      );
      factsListEl.append(note);
    }
  }

  function renderHeatmapLegend() {
    const enabled = layerInputs.showPathHeatmap.checked;
    heatmapLegend.hidden = !enabled;
    if (!enabled) return;
    const visible = filterVisiblePathHeatCells(
      loaded?.pathHeatmap ?? [],
      renderHeightRange
    );
    heatmapLegendCount.textContent =
      visible.length === 0
        ? tr("当前选区暂无路径热度数据", "No path heatmap data in current region")
        : tr(
            `${num(visible.length)} 个热点格 · ${num(buildPathHeatEdges(visible).length)} 条走廊连线`,
            `${num(visible.length)} hotspot cells · ${num(buildPathHeatEdges(visible).length)} corridor links`
          );
  }

  function showSelection(selection: ViewerSelection) {
    inspectorContentEl.replaceChildren();
    if (!selection) {
      inspectorTitleEl.textContent = tr("查看一条观测", "Inspect Observation");
      const p = document.createElement("p");
      p.className = "va-muted";
      p.textContent = tr("点击体素、标记或左侧记录，查看坐标、观测时间和来源。", "Click a voxel, marker, or list item to view coordinates, observation time, and source.");
      inspectorContentEl.append(p);
      return;
    }
    const data = document.createElement("dl");
    data.className = "va-detail-grid";
    const row = (label: string, value: string | number | boolean | undefined) => {
      if (value === undefined) return;
      const group = document.createElement("div");
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      dt.textContent = label;
      dd.textContent = String(value);
      group.append(dt, dd);
      data.append(group);
    };
    if (selection.type === "cell") {
      const cell = selection.cell;
      inspectorTitleEl.textContent = cell.state;
      row(tr("坐标 X / Y / Z", "Coords X / Y / Z"), `${cell.x} / ${cell.y} / ${cell.z}`);
      row(tr("最后观测", "Last Observed"), timestamp(cell.observedAt));
      row(tr("来源", "Source"), cell.source);
      row(tr("证据类型", "Evidence"), cell.evidence);
      row(tr("记录状态", "Freshness"), cell.freshness);
      row(tr("状态属性", "Block State"), cell.stateComplete ? tr("完整", "Complete") : tr("不完整", "Incomplete"));
      row(tr("会话", "Session"), cell.sessionId);
      row(tr("过期原因", "Stale Reason"), cell.staleReason);
      row(
        tr("历史标记", "History Flags"),
        [
          cell.traversed && tr("曾经过", "Traversed"),
          cell.modified && tr("曾修改", "Modified"),
          cell.risk && tr("风险记录", "Risk"),
        ]
          .filter(Boolean)
          .join(" · ") || tr("无", "None")
      );
      inspectorContentEl.append(data);
      const note = document.createElement("p");
      note.className = "va-detail-note";
      note.textContent = tr("显示最后保存的观测，不等于当前世界状态或已验证可通行。", "Shows the last saved observation; does not guarantee current world state or verified passability.");
      inspectorContentEl.append(note);
    } else if (selection.type === "heat") {
      const cell = selection.cell;
      inspectorTitleEl.textContent = tr(`路径热点 (${cell.x}, ${cell.y}, ${cell.z})`, `Path Hotspot (${cell.x}, ${cell.y}, ${cell.z})`);
      row(tr("落脚坐标 X / Y / Z", "Standable Coords X / Y / Z"), `${cell.x} / ${cell.y} / ${cell.z}`);
      row(tr("走廊桶 bx / by / bz", "Corridor Bucket bx / by / bz"), `${cell.bx} / ${cell.by} / ${cell.bz}`);
      row(tr("累计通行次数", "Total Traversals"), cell.hits);
      row(tr("最近经过", "Last Visited"), timestamp(cell.lastVisitedAt));
      row(
        tr("走廊出边数", "Outgoing Directions"),
        tr(
          `${countOutgoingCorridorDirections(cell.outMask)} 方向 (0x${cell.outMask.toString(16)})`,
          `${countOutgoingCorridorDirections(cell.outMask)} dirs (0x${cell.outMask.toString(16)})`
        )
      );
      row(
        tr("通道标记", "Passage Flag"),
        (cell.flags & CORRIDOR_FLAG_DOORWAY) !== 0
          ? tr("门/栅栏通道", "Door / Gate Passage")
          : tr("普通通道", "Standard Passage")
      );
      inspectorContentEl.append(data);
      const note = document.createElement("p");
      note.className = "va-detail-note";
      note.textContent = tr(
        "来自走廊晶格的实测通行记录，仅反映历史热度，不代表当前时刻一定畅通。",
        "Measured traversal history from the corridor lattice; reflects historical traffic only and does not guarantee current passability."
      );
      inspectorContentEl.append(note);
    } else {
      const fact = selection.fact;
      inspectorTitleEl.textContent = fact.label || factName(fact.type);
      row(tr("类型", "Type"), `${factName(fact.type)} · ${fact.kind}`);
      row(
        fact.locationKind === "area" ? tr("区域中心", "Area Center") : tr("精确坐标", "Exact Coords"),
        `${fact.pos.x} / ${fact.pos.y} / ${fact.pos.z}`
      );
      if (fact.locationKind === "area") {
        row(
          tr("区域半径", "Area Radius"),
          fact.radius === undefined ? tr("未记录", "Not recorded") : tr(`${fact.radius} 格`, `${fact.radius} blocks`)
        );
      }
      const hostData = fact.data.hostData;
      if (
        fact.type === "resource" &&
        hostData !== null &&
        typeof hostData === "object" &&
        !Array.isArray(hostData) &&
        "count" in hostData &&
        typeof hostData.count === "number" &&
        Number.isFinite(hostData.count) &&
        hostData.count >= 1
      ) {
        row(tr("观测格数", "Observed Cells"), tr(`${hostData.count} 格`, `${hostData.count} cells`));
      }
      row(tr("最后观测", "Last Observed"), timestamp(fact.observedAt));
      row(tr("来源", "Source"), fact.source);
      row(
        tr("状态", "Status"),
        fact.gone
          ? fact.type === "resource"
            ? tr("已撤销", "Revoked")
            : tr("已消失", "Gone")
          : tr("保留的历史记录", "Retained historical record")
      );
      row(tr("世界 / 维度", "World / Dimension"), `${fact.worldId} / ${fact.dimension}`);
      row("ID", fact.id);
      if (fact.type === "anchor") {
        row(
          tr("锚点位置", "Anchor Location"),
          typeof fact.data.location === "string"
            ? fact.data.location
            : tr("未记录", "Not recorded")
        );
        row(
          tr("声明空间", "Declared Space"),
          typeof fact.data.space === "string" ? fact.data.space : tr("未声明", "Undeclared")
        );
        row(
          tr("工作区", "Workspace"),
          typeof fact.data.workspaceId === "string"
            ? fact.data.workspaceId
            : tr("未记录", "Not recorded")
        );
        row(
          tr("备注", "Note"),
          typeof fact.data.note === "string" ? fact.data.note : tr("无", "None")
        );
      }
      if (fact.type === "entity") {
        const entityHost =
          hostData !== null && typeof hostData === "object" && !Array.isArray(hostData)
            ? hostData
            : null;
        const entityUuid =
          entityHost !== null &&
          "uuid" in entityHost &&
          typeof entityHost.uuid === "string" &&
          entityHost.uuid.length > 0
            ? entityHost.uuid
            : tr("未记录", "Not recorded");
        row(tr("实体 UUID", "Entity UUID"), entityUuid);
        if (
          entityHost !== null &&
          "note" in entityHost &&
          typeof entityHost.note === "string" &&
          entityHost.note.length > 0
        ) {
          row(tr("备注", "Note"), entityHost.note);
        }
      }
      if (fact.type === "container") {
        row(
          tr("容器身份", "Container Ref"),
          typeof fact.data.externalRef === "string"
            ? fact.data.externalRef
            : tr("未记录", "Not recorded")
        );
        row(
          tr("账本引用", "Ledger Ref"),
          typeof fact.data.ledgerRef === "string" ? fact.data.ledgerRef : tr("未记录", "Not recorded")
        );
      }
      inspectorContentEl.append(data);
      const note = document.createElement("p");
      note.className = "va-detail-note";
      note.textContent =
        fact.type === "container"
          ? tr("此处为容器位置与身份锚点，物品库存由宿主账本保存。", "Container position and identity anchor; item inventory is stored in the host ledger.")
          : fact.type === "portal"
            ? tr("仅表示保存的传送门端点，不推断连接、目的地或返程有效性。", "Saved portal endpoint only; does not infer link, destination, or return validity.")
            : fact.type === "anchor"
              ? tr("此标记来自 Agent 记录的工作区锚点，坐标可以是尚未探索或仅估算的位置，不代表当前可达或已验证。", "Workspace anchor recorded by the Agent; coordinates may be unexplored or estimated and are not guaranteed reachable or verified.")
              : fact.type === "entity"
                ? tr("记录的移动实体最后观测位置，到达后需现场核实其当前位置。", "Last observed position of a mobile entity; verify its current position upon arrival.")
                : fact.locationKind === "area"
                  ? tr("区域中心用于定位，不能视为精确交互位置。", "Area center is for orientation and should not be treated as an exact interaction point.")
                  : tr("事实点保留原始观测时间，不证明当前仍存在或可到达。", "Fact marker retains its original observation time and does not prove current existence or reachability.");
      inspectorContentEl.append(note);
      const raw = document.createElement("details");
      const title = document.createElement("summary");
      const pre = document.createElement("pre");
      title.textContent = tr("原始事实记录", "Raw Fact Record");
      pre.textContent = JSON.stringify(fact.data, null, 2);
      raw.append(title, pre);
      inspectorContentEl.append(raw);
    }
  }

  function inputBounds() {
    if (!scope) return;
    boxSelected = false;
    const x = xInput.valueAsNumber;
    const z = zInput.valueAsNumber;
    const radius = radiusInput.valueAsNumber;
    const minY = minYInput.valueAsNumber;
    const maxY = maxYInput.valueAsNumber;
    if (
      ![x, z, radius, minY, maxY].every(Number.isInteger) ||
      radius < 8 ||
      radius > REGION_LIMITS[limitPreset].maxRadius ||
      minY > maxY
    ) {
      pendingBounds = null;
      updateBounds();
      return;
    }
    pendingBounds = {
      minX: x - radius,
      maxX: x + radius,
      minZ: z - radius,
      maxZ: z + radius,
      minY,
      maxY,
    };
    updateBounds();
  }

  function updateLimitDisplay() {
    const limits = REGION_LIMITS[limitPreset];
    radiusInput.max = String(limits.maxRadius);
    limitInfo.textContent = tr(
      `手动半径 ≤ ${limits.maxRadius} 格 · ${limits.maxSections} 个 Section · ${limits.maxPayloadBytes / (1024 * 1024)} MiB · ${num(limits.maxObservedCells)} 个已观测格`,
      `Manual radius ≤ ${limits.maxRadius} blks · ${limits.maxSections} sections · ${limits.maxPayloadBytes / (1024 * 1024)} MiB · ${num(limits.maxObservedCells)} observed cells`,
    );
  }

  async function clearAll() {
    if (fileBusy) return;
    abortActiveRequest();
    generation += 1;
    fileBusy = true;
    clearError();
    resetView();
    const wasFile = source.kind === "file";
    source = { kind: "none" };
    renderSessionOptions();
    onSelectSession?.(null);
    updateAvailability();
    statusEl.textContent = wasFile ? tr("正在清除本地导入副本…", "Clearing local imported copy…") : tr("正在清除视图…", "Clearing view…");
    try {
      if (wasFile) {
        await localClient.clear();
      }
      summary = null;
      scope = null;
      pendingBounds = null;
      map.setScope(null);
      updateBounds();
      scopeSelect.replaceChildren(new Option(tr("等待加载数据源", "Waiting for data source"), ""));
      fileNameLabel.textContent = tr("未加载数据源", "No data source loaded");
      fileMetaLabel.textContent = tr("原始数据库只读", "Source database read-only");
      directoryMetaLabel.textContent = tr("选择 Session 或导入本地 SQLite 文件。", "Select a session or import a local SQLite file.");
      statusEl.textContent = tr("已清除当前数据源", "Current data source cleared");
    } catch (error) {
      showError(error);
    } finally {
      fileBusy = false;
      updateAvailability();
    }
  }

  updateLimitDisplay();
  limitSelect.addEventListener("change", () => {
    limitPreset = limitSelect.value === "standard" ? "standard" : "expanded";
    updateLimitDisplay();
    if (boxSelected) updateBounds();
    else inputBounds();
    clearError();
    if (scope) statusEl.textContent = tr("加载上限已更新，点击“加载选区”应用。", "Load limit updated; click \"Load Region\" to apply.");
  });
  for (const input of [xInput, zInput, radiusInput, minYInput, maxYInput]) {
    input.addEventListener("input", inputBounds);
  }
  regionForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!pendingBounds) {
      showError(new Error(tr(`请填写有效坐标、8–${radiusInput.max} 格半径及高度范围。`, `Enter valid coordinates, a radius of 8–${radiusInput.max} blocks, and a Y-Layer range.`)));
      return;
    }
    void loadRegion();
  });
  scopeSelect.addEventListener("change", () =>
    chooseScope(Number(scopeSelect.value), false)
  );
  sessionSelect.addEventListener("change", () => {
    const selected = sessionSelect.value;
    if (selected === "") {
      void clearAll();
      return;
    }
    onSelectSession?.(selected);
    void openSessionSource(selected);
  });
  reloadSessionButton.addEventListener("click", () => {
    if (source.kind === "session") {
      void openSessionSource(source.sessionKey);
    }
  });
  importButton.addEventListener("click", () => fileInput.click());
  emptyAction.addEventListener("click", () => {
    if (summary?.scopes.length) setPanel("directory", true);
    else fileInput.click();
  });
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (file) void importFile(file);
  });
  clearButton.addEventListener("click", () => {
    void clearAll();
  });
  function syncVoxelsButton() {
    const hidden = !showVoxels;
    toggleVoxelsButton.setAttribute("aria-pressed", String(hidden));
    toggleVoxelsButton.textContent = hidden
      ? tr("显示体素", "Show Voxels")
      : tr("隐藏体素", "Hide Voxels");
    toggleVoxelsButton.title = hidden
      ? tr("显示体素方块", "Show voxel blocks")
      : tr("隐藏体素方块，便于查看热点区域和路网", "Hide voxel blocks to inspect hotspots and corridors");
  }

  function syncSceneOptions() {
    scene?.setOptions({
      showVoxels,
      showAir: layerInputs.showAir.checked,
      showResources: layerInputs.showResources.checked,
      showContainers: layerInputs.showContainers.checked,
      showPortals: layerInputs.showPortals.checked,
      showPlaces: layerInputs.showPlaces.checked,
      showEntities: layerInputs.showEntities.checked,
      showAnchors: layerInputs.showAnchors.checked,
      showGone: layerInputs.showGone.checked,
      showPathHeatmap: layerInputs.showPathHeatmap.checked,
    });
  }

  for (const input of Object.values(layerInputs)) {
    input.addEventListener("change", () => {
      syncSceneOptions();
      renderFacts();
      renderHeatmapLegend();
    });
  }
  toggleVoxelsButton.addEventListener("click", () => {
    showVoxels = !showVoxels;
    syncVoxelsButton();
    syncSceneOptions();
  });
  fitButton.addEventListener("click", () => scene?.fit());
  topButton.addEventListener("click", () => scene?.top());

  let dragDepth = 0;
  const onDragEnter = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    dragDepth += 1;
    dropOverlay.hidden = false;
  };
  const onDragLeave = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dropOverlay.hidden = true;
  };
  const onDragOver = (event: DragEvent) => {
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  };
  const onDrop = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    dragDepth = 0;
    dropOverlay.hidden = true;
    const file = event.dataTransfer.files[0];
    if (file) void importFile(file);
  };
  root.addEventListener("dragenter", onDragEnter);
  root.addEventListener("dragleave", onDragLeave);
  root.addEventListener("dragover", onDragOver);
  root.addEventListener("drop", onDrop);

  renderHeatmapLegend();
  updateAvailability();

  return {
    setSessions(sessions) {
      knownSessions = sessions;
      renderSessionOptions();
    },
    loadSession(sessionKey) {
      if (sessionKey === null || sessionKey === "") {
        if (source.kind === "session") {
          void clearAll();
        }
        return;
      }
      if (source.kind === "session" && source.sessionKey === sessionKey) {
        return;
      }
      void openSessionSource(sessionKey);
    },
    dispose() {
      disposed = true;
      abortActiveRequest();
      document.removeEventListener("keydown", onKeyDown);
      root.removeEventListener("dragenter", onDragEnter);
      root.removeEventListener("dragleave", onDragLeave);
      root.removeEventListener("dragover", onDragOver);
      root.removeEventListener("drop", onDrop);
      navigation?.dispose();
      heightSlider.dispose();
      localClient.dispose();
      scene?.dispose();
      map.dispose();
      container.replaceChildren();
    },
  };
}
