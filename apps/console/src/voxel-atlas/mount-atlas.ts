/**
 * Mountable Voxel Atlas controller integrated into the Ludens Console.
 *
 * Supports two unified read-only data sources:
 * 1. Live or persisted Ludens Session spatial databases via the control plane API.
 * 2. Browser-local `.sqlite` file import via SQLite WASM + OPFS (drag-and-drop or picker).
 */

import { describeApiError } from "@ludens/console/api/errors";
import type { ApiClient } from "@ludens/console/api/client";
import type { SessionStateView } from "@ludens/control-plane/api-types";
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

const DIMENSIONS: Readonly<Record<string, string>> = {
  overworld: "主世界",
  the_nether: "下界",
  the_end: "末地",
};

const FACT_NAMES: Readonly<Record<FactMarker["type"], string>> = {
  resource: "资源点",
  container: "容器",
  portal: "传送门",
  place: "记录点",
  anchor: "工作区锚点",
};

const num = (value: number) => value.toLocaleString("zh-CN");
const timestamp = (value: number) =>
  Number.isFinite(value)
    ? new Date(value).toLocaleString("zh-CN", {
        timeZone: "Asia/Shanghai",
        hour12: false,
      })
    : "未记录";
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
          <span>LUDENS <span class="va-brand-divider">/</span> <strong>VOXEL ATLAS</strong><small>空间体素地图观察台</small></span>
        </div>
        <div class="va-file-toolbar">
          <select data-role="session-select" class="va-session-select" aria-label="选择 Session">
            <option value="">选择 Session 体素地图…</option>
          </select>
          <button type="button" data-role="reload-session" class="va-button va-quiet" disabled title="重新加载当前 Session 的体素地图">刷新</button>
          <span class="va-file-name" data-role="file-name">未加载数据源</span>
          <button type="button" data-role="clear-file" class="va-button va-quiet" disabled>清除</button>
          <button type="button" data-role="import-file" class="va-button va-primary">导入本地 SQLite <span aria-hidden="true">↗</span></button>
          <input data-role="file-input" type="file" accept=".sqlite,.sqlite3,.db,application/vnd.sqlite3" hidden />
        </div>
      </header>
      <div class="va-workspace" aria-label="体素地图">
        <div class="va-viewport-wrap">
          <div data-role="scene" class="va-scene" aria-label="三维体素视图"></div>
          <div data-role="empty-view" class="va-empty-view">
            <h1 data-role="empty-title">查看 Session 体素地图</h1>
            <p data-role="empty-message">在上方选择一个 Session 自动加载其空间记忆体素地图，或拖入 / 导入本地 SQLite 文件。</p>
            <div class="va-empty-actions">
              <button type="button" class="va-button va-light" data-role="empty-action">打开本地 SQLite</button>
            </div>
          </div>
          <div data-role="region-busy" class="va-region-busy" hidden><span class="va-spinner" aria-hidden="true"></span><span>正在读取所选区域…</span></div>
        </div>
        <aside class="va-atlas-tools" aria-label="地图工具">
          <div class="va-atlas-tool-buttons">
            <button type="button" class="va-float-toggle" data-role="directory-toggle" aria-expanded="false">选区</button>
            <button type="button" class="va-float-toggle" data-role="facts-toggle" aria-expanded="false">记录与图层</button>
          </div>
          <section data-role="directory-panel" class="va-float-panel va-directory-panel" hidden>
            <label class="va-field">世界 / 维度<select data-role="scope-select" disabled><option>等待加载数据源</option></select></label>
            <div class="va-directory-meta" data-role="directory-meta">支持直接读取 Session 空间记忆库或本地 SQLite 文件。</div>
            <canvas data-role="region-map" class="va-region-map" aria-label="区块分布：左键框选区域，滚轮缩放，右键或 Shift 拖动平移"></canvas>
            <div class="va-map-key"><span><i class="va-density-key"></i> 已保存区块</span><span><i class="va-selection-key"></i> 选区</span></div>
            <p class="va-map-help">左键框选 · 滚轮缩放 · 右键平移</p>
            <form data-role="region-form">
              <label class="va-field">加载上限<select data-role="region-limit-preset"><option value="expanded">较高</option><option value="standard">标准</option></select></label>
              <p class="va-map-help" data-role="region-limit-info"></p>
              <div class="va-coordinate-fields">
                <label class="va-field">中心 X<input data-role="center-x" type="number" step="1" value="0" required /></label>
                <label class="va-field">中心 Z<input data-role="center-z" type="number" step="1" value="0" required /></label>
                <label class="va-field">半径 / 格<input data-role="radius" type="number" min="8" step="1" value="24" required /></label>
              </div>
              <div class="va-height-fields">
                <label class="va-field">最低 Y<input data-role="min-y" type="number" step="1" value="48" required /></label>
                <span aria-hidden="true">—</span>
                <label class="va-field">最高 Y<input data-role="max-y" type="number" step="1" value="80" required /></label>
              </div>
              <div data-role="selection-bounds" class="va-selection-bounds">尚未选择区域</div>
              <button type="submit" data-role="load-region" class="va-button va-primary va-full" disabled>加载选区 <span aria-hidden="true">→</span></button>
            </form>
            <details class="va-read-notes"><summary>数据读取说明</summary><p>Session 模式下由控制面只读直连该 Session 的 <code>spatial.sqlite</code>（支持实时 WAL 一致性快照，不修改原库）。本地导入模式则在浏览器 OPFS 中建立只读副本按选区解码。</p></details>
          </section>
          <section data-role="facts-panel" class="va-float-panel va-facts-panel" hidden>
            <div class="va-layers" aria-label="可见图层">
              <label><input type="checkbox" data-role="layer-resources" checked /><i class="va-fact-icon" data-icon="resource" aria-hidden="true"></i>资源点</label>
              <label><input type="checkbox" data-role="layer-containers" checked /><i class="va-fact-icon" data-icon="container" aria-hidden="true"></i>容器</label>
              <label><input type="checkbox" data-role="layer-portals" checked /><i class="va-fact-icon" data-icon="portal" aria-hidden="true"></i>传送门</label>
              <label><input type="checkbox" data-role="layer-places" checked /><i class="va-fact-icon" data-icon="place" aria-hidden="true"></i>记录点</label>
              <label><input type="checkbox" data-role="layer-anchors" checked /><i class="va-fact-icon" data-icon="anchor" aria-hidden="true"></i>工作区锚点</label>
              <label><input type="checkbox" data-role="layer-air" /><i class="va-fact-icon" data-icon="air" aria-hidden="true"></i>已观测空气</label>
              <label><input type="checkbox" data-role="layer-gone" /><i class="va-fact-icon" data-icon="gone" aria-hidden="true"></i>已消失 / 撤销</label>
              <label><input type="checkbox" data-role="layer-heatmap" /><i class="va-fact-icon" data-icon="heatmap" aria-hidden="true"></i>路径热力图</label>
            </div>
            <div class="va-heatmap-legend" data-role="heatmap-legend" hidden>
              <div class="va-heatmap-gradient" aria-hidden="true"><span>冷</span><span>热</span></div>
              <p class="va-heatmap-legend-count va-mono" data-role="heatmap-legend-count">当前选区暂无路径热度数据</p>
            </div>
            <div class="va-section-heading"><h2>本区记录</h2><span data-role="facts-count" class="va-mono">0</span></div>
            <div data-role="facts-list" class="va-facts-list"><p class="va-muted">加载区域后显示资源、容器和地点。</p></div>
          </section>
        </aside>
        <div class="va-navigation-float">
          <button type="button" data-role="navigation-toggle" class="va-float-toggle" aria-expanded="false"><i class="va-fact-icon" data-icon="redstone" aria-hidden="true"></i><span data-toggle-label>红石寻路</span></button>
          <section class="va-float-panel va-navigation-panel" data-role="navigation-panel" hidden></section>
        </div>
        <aside class="va-height-slider-float" data-role="height-slider" aria-label="渲染高度范围控制"></aside>
        <div class="va-observation-float">
          <button type="button" data-role="observation-toggle" class="va-float-toggle" aria-expanded="false">观测详情</button>
          <section data-role="observation-panel" class="va-float-panel va-observation-panel" hidden>
            <div data-role="loaded-bounds" class="va-loaded-bounds">未加载区域</div>
            <div data-role="file-meta" class="va-file-meta">原始数据库只读</div>
            <div class="va-region-stats" data-role="region-stats"><span><b>—</b> 体素格</span><span><b>—</b> 非空气</span><span><b>—</b> 记录点</span></div>
            <div class="va-inspector">
              <div class="va-inspector-heading"><h2 data-role="inspector-title">体素与记录详情</h2></div>
              <div data-role="inspector-content" class="va-inspector-content"><p class="va-muted">点击体素或记录可查看位置、观测时间和来源。</p></div>
            </div>
          </section>
        </div>
        <div class="va-view-actions">
          <button type="button" data-role="toggle-voxels" class="va-button va-dark" aria-pressed="false" disabled title="隐藏体素方块，便于查看热点区域和路网">隐藏体素</button>
          <button type="button" data-role="fit-view" class="va-button va-dark" disabled>居中</button>
          <button type="button" data-role="top-view" class="va-button va-dark" disabled>俯视</button>
        </div>
      </div>
      <footer class="va-status-bar"><span data-role="status" role="status" aria-live="polite">选择 Session 或导入本地 SQLite 开始浏览</span></footer>
      <div data-role="drop-overlay" class="va-drop-overlay" hidden><div><strong>松开以导入本地 SQLite</strong></div></div>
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
    statusEl.textContent = "操作未完成，请查看提示";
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
      loadedBoundsLabel.textContent = "未加载区域";
      return;
    }
    const isSliced =
      renderHeightRange !== null &&
      (renderHeightRange.minY > loaded.bounds.minY ||
        renderHeightRange.maxY < loaded.bounds.maxY);
    loadedBoundsLabel.textContent = isSliced
      ? `${boundsLabel(loaded.bounds)} · 渲染 Y ${renderHeightRange!.minY}..${renderHeightRange!.maxY}`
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
      ? "选择要查看的区域"
      : source.kind === "session"
        ? `Session「${source.sessionKey}」暂无体素区域`
        : "查看 Session 体素地图";
    emptyMessage.textContent = hasScopes
      ? "打开选区，在地图上框选，或填写坐标和高度。"
      : source.kind === "session"
        ? "该 Session 尚未生成空间体素数据，或当前没有已保存区块。可稍后点击“刷新”，也可切换其他 Session 或导入本地 SQLite。"
        : "在上方选择一个 Session 自动加载其空间记忆体素地图，或拖入 / 导入本地 SQLite 文件。";
    emptyAction.textContent = hasScopes ? "打开选区" : "导入本地 SQLite";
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
    loadButton.textContent = regionBusy ? "重新加载选区 →" : "加载选区 →";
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
    regionStatsEl.innerHTML =
      '<span><b>—</b> 体素格</span><span><b>—</b> 非空气</span><span><b>—</b> 记录点</span><span class="va-stat-note">未知位置不会补成空气或方块</span>';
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
      : "尚未选择区域";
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
      directoryMetaLabel.textContent = `${num(scope.chunks.length)} 个区块位置 · ${num(scope.sections)} 个 Section · ${num(scope.observedCells)} 格记录 · 最新定位 (${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`;
      statusEl.textContent = autoLoadRegion
        ? "目录已就绪 · 正在加载最新定位区域…"
        : "目录已就绪 · 框选区域或点击“加载选区”";
    }
    updateBounds();
    updateAvailability();
    if (scope && autoLoadRegion) {
      void loadRegion();
    }
  }

  function renderSessionOptions() {
    const selected = source.kind === "session" ? source.sessionKey : "";
    const opts: HTMLOptionElement[] = [new Option("选择 Session 体素地图…", "")];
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
    scopeSelect.replaceChildren(new Option("正在读取 Session 体素目录…", ""));
    fileNameLabel.textContent = `Session · ${sessionKey}`;
    fileMetaLabel.textContent = "正在通过控制面只读查询…";
    directoryMetaLabel.textContent = "正在读取区块目录…";
    statusEl.textContent = `正在加载 Session「${sessionKey}」的体素地图…`;
    try {
      const next: DatabaseSummary = await api.getSessionVoxelSummary(sessionKey, {
        signal: controller.signal,
      });
      if (disposed || request !== generation) return;
      summary = next;
      fileNameLabel.textContent = next.fileName;
      fileMetaLabel.textContent = `${(next.fileBytes / 1024 / 1024).toFixed(1)} MiB · schema ${next.schemaVersion} · 控制面只读快照`;
      scopeSelect.replaceChildren(
        ...next.scopes.map(
          (item, index) =>
            new Option(
              `${DIMENSIONS[item.dimension] ?? item.dimension} · ${item.worldId}`,
              String(index)
            )
        )
      );
      if (!next.scopes.length) {
        scopeSelect.add(new Option("没有可显示的空间记录", ""));
        directoryMetaLabel.textContent = "数据库存在，但尚无已保存的体素区块。";
        statusEl.textContent = "Session 数据库已打开，但没有可显示的世界或维度。";
      } else {
        // Auto-load the suggested region immediately for seamless Session navigation.
        fileBusy = false;
        chooseScope(0, true);
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (disposed || request !== generation) return;
      scopeSelect.replaceChildren(new Option("未能加载 Session 体素地图", ""));
      directoryMetaLabel.textContent = "未能读取该 Session 的体素数据库。";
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
    scopeSelect.replaceChildren(new Option("正在读取文件…", ""));
    fileNameLabel.textContent = file.name;
    fileMetaLabel.textContent = "正在读取本地文件…";
    directoryMetaLabel.textContent = "正在读取区块目录…";
    statusEl.textContent = "正在导入本地数据库…";
    try {
      const next = await localClient.open(file);
      if (disposed || request !== generation) return;
      summary = next;
      fileNameLabel.textContent = next.fileName;
      fileMetaLabel.textContent = `${(next.fileBytes / 1024 / 1024).toFixed(1)} MiB · schema ${next.schemaVersion} · 本地只读副本`;
      scopeSelect.replaceChildren(
        ...next.scopes.map(
          (item, index) =>
            new Option(
              `${DIMENSIONS[item.dimension] ?? item.dimension} · ${item.worldId}`,
              String(index)
            )
        )
      );
      if (!next.scopes.length) {
        scopeSelect.add(new Option("没有可显示的空间记录", ""));
        statusEl.textContent = "数据库已导入，但没有可显示的世界或维度。";
      } else {
        chooseScope(0, false);
      }
    } catch (error) {
      if (!disposed && request === generation) {
        scopeSelect.replaceChildren(new Option("导入失败，请重试", ""));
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
    statusEl.textContent = `读取选区 · ${boundsLabel(query.bounds)}`;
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
        [result.stats.observedCells, "体素格"],
        [result.stats.solidCells, "非空气"],
        [result.stats.airCells, "空气"],
        [result.markers.length, "记录点"],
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
      note.textContent = `${num(result.stats.sections)} 个 Section · ${num(result.stats.staleCells)} 格已标过期`;
      regionStatsEl.append(note);
      renderFacts();
      renderHeatmapLegend();
      showSelection(null);
      setPanel("directory", false);
      statusEl.textContent =
        result.stats.observedCells || result.markers.length
          ? "已加载选区 · 点击体素或标记查看原始观测"
          : "该选区没有已保存的体素或事实记录，请选择其他区域。";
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
        ? "当前选区和图层下没有记录。"
        : "加载区域后显示资源、容器和地点。";
      factsListEl.append(hint);
      return;
    }
    for (const fact of facts.slice(0, 200)) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `va-fact-row ${fact.type}${fact.gone ? " va-gone" : ""}`;
      const marker = factIconImage(fact);
      const name = document.createElement("span");
      name.textContent = fact.label || FACT_NAMES[fact.type];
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
      note.textContent = `显示前 200 条，共 ${num(facts.length)} 条。缩小选区可继续查看。`;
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
        ? "当前选区暂无路径热度数据"
        : `${num(visible.length)} 个热点格 · ${num(buildPathHeatEdges(visible).length)} 条走廊连线`;
  }

  function showSelection(selection: ViewerSelection) {
    inspectorContentEl.replaceChildren();
    if (!selection) {
      inspectorTitleEl.textContent = "查看一条观测";
      const p = document.createElement("p");
      p.className = "va-muted";
      p.textContent = "点击体素、标记或左侧记录，查看坐标、观测时间和来源。";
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
      row("坐标 X / Y / Z", `${cell.x} / ${cell.y} / ${cell.z}`);
      row("最后观测", timestamp(cell.observedAt));
      row("来源", cell.source);
      row("证据类型", cell.evidence);
      row("记录状态", cell.freshness);
      row("状态属性", cell.stateComplete ? "完整" : "不完整");
      row("会话", cell.sessionId);
      row("过期原因", cell.staleReason);
      row(
        "历史标记",
        [
          cell.traversed && "曾经过",
          cell.modified && "曾修改",
          cell.risk && "风险记录",
        ]
          .filter(Boolean)
          .join(" · ") || "无"
      );
      inspectorContentEl.append(data);
      const note = document.createElement("p");
      note.className = "va-detail-note";
      note.textContent = "显示最后保存的观测，不等于当前世界状态或已验证可通行。";
      inspectorContentEl.append(note);
    } else if (selection.type === "heat") {
      const cell = selection.cell;
      inspectorTitleEl.textContent = `路径热点 (${cell.x}, ${cell.y}, ${cell.z})`;
      row("落脚坐标 X / Y / Z", `${cell.x} / ${cell.y} / ${cell.z}`);
      row("走廊桶 bx / by / bz", `${cell.bx} / ${cell.by} / ${cell.bz}`);
      row("累计通行次数", cell.hits);
      row("最近经过", timestamp(cell.lastVisitedAt));
      row(
        "走廊出边数",
        `${countOutgoingCorridorDirections(cell.outMask)} 方向 (0x${cell.outMask.toString(16)})`
      );
      row(
        "通道标记",
        (cell.flags & CORRIDOR_FLAG_DOORWAY) !== 0 ? "门/栅栏通道" : "普通通道"
      );
      inspectorContentEl.append(data);
      const note = document.createElement("p");
      note.className = "va-detail-note";
      note.textContent =
        "来自走廊晶格的实测通行记录，仅反映历史热度，不代表当前时刻一定畅通。";
      inspectorContentEl.append(note);
    } else {
      const fact = selection.fact;
      inspectorTitleEl.textContent = fact.label || FACT_NAMES[fact.type];
      row("类型", `${FACT_NAMES[fact.type]} · ${fact.kind}`);
      row(
        fact.locationKind === "area" ? "区域中心" : "精确坐标",
        `${fact.pos.x} / ${fact.pos.y} / ${fact.pos.z}`
      );
      if (fact.locationKind === "area") {
        row(
          "区域半径",
          fact.radius === undefined ? "未记录" : `${fact.radius} 格`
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
        row("观测格数", `${hostData.count} 格`);
      }
      row("最后观测", timestamp(fact.observedAt));
      row("来源", fact.source);
      row(
        "状态",
        fact.gone
          ? fact.type === "resource"
            ? "已撤销"
            : "已消失"
          : "保留的历史记录"
      );
      row("世界 / 维度", `${fact.worldId} / ${fact.dimension}`);
      row("ID", fact.id);
      if (fact.type === "anchor") {
        row(
          "锚点位置",
          typeof fact.data.location === "string"
            ? fact.data.location
            : "未记录"
        );
        row(
          "声明空间",
          typeof fact.data.space === "string" ? fact.data.space : "未声明"
        );
        row(
          "工作区",
          typeof fact.data.workspaceId === "string"
            ? fact.data.workspaceId
            : "未记录"
        );
        row(
          "备注",
          typeof fact.data.note === "string" ? fact.data.note : "无"
        );
      }
      if (fact.type === "container") {
        row(
          "容器身份",
          typeof fact.data.externalRef === "string"
            ? fact.data.externalRef
            : "未记录"
        );
        row(
          "账本引用",
          typeof fact.data.ledgerRef === "string" ? fact.data.ledgerRef : "未记录"
        );
      }
      inspectorContentEl.append(data);
      const note = document.createElement("p");
      note.className = "va-detail-note";
      note.textContent =
        fact.type === "container"
          ? "此处为容器位置与身份锚点，物品库存由宿主账本保存。"
          : fact.type === "portal"
            ? "仅表示保存的传送门端点，不推断连接、目的地或返程有效性。"
            : fact.type === "anchor"
              ? "此标记来自 Agent 记录的工作区锚点，坐标可以是尚未探索或仅估算的位置，不代表当前可达或已验证。"
              : fact.locationKind === "area"
                ? "区域中心用于定位，不能视为精确交互位置。"
                : "事实点保留原始观测时间，不证明当前仍存在或可到达。";
      inspectorContentEl.append(note);
      const raw = document.createElement("details");
      const title = document.createElement("summary");
      const pre = document.createElement("pre");
      title.textContent = "原始事实记录";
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
    limitInfo.textContent = `手动半径 ≤ ${limits.maxRadius} 格 · ${limits.maxSections} 个 Section · ${limits.maxPayloadBytes / (1024 * 1024)} MiB · ${num(limits.maxObservedCells)} 个已观测格`;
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
    statusEl.textContent = wasFile ? "正在清除本地导入副本…" : "正在清除视图…";
    try {
      if (wasFile) {
        await localClient.clear();
      }
      summary = null;
      scope = null;
      pendingBounds = null;
      map.setScope(null);
      updateBounds();
      scopeSelect.replaceChildren(new Option("等待加载数据源", ""));
      fileNameLabel.textContent = "未加载数据源";
      fileMetaLabel.textContent = "原始数据库只读";
      directoryMetaLabel.textContent = "选择 Session 或导入本地 SQLite 文件。";
      statusEl.textContent = "已清除当前数据源";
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
    if (scope) statusEl.textContent = "加载上限已更新，点击“加载选区”应用。";
  });
  for (const input of [xInput, zInput, radiusInput, minYInput, maxYInput]) {
    input.addEventListener("input", inputBounds);
  }
  regionForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!pendingBounds) {
      showError(new Error(`请填写有效坐标、8–${radiusInput.max} 格半径及高度范围。`));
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
    toggleVoxelsButton.textContent = hidden ? "显示体素" : "隐藏体素";
    toggleVoxelsButton.title = hidden
      ? "显示体素方块"
      : "隐藏体素方块，便于查看热点区域和路网";
  }

  function syncSceneOptions() {
    scene?.setOptions({
      showVoxels,
      showAir: layerInputs.showAir.checked,
      showResources: layerInputs.showResources.checked,
      showContainers: layerInputs.showContainers.checked,
      showPortals: layerInputs.showPortals.checked,
      showPlaces: layerInputs.showPlaces.checked,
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
