import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { BlueprintCellCoordView, BlueprintCellView, BlueprintDesignJobView } from "@ludensagent/control-plane/api-types";
import { describeApiError } from "@ludensagent/web/api/errors";
import { useResource } from "@ludensagent/web/api/use-resource";
import { useConsole } from "@ludensagent/web/console-context";
import { tr, useLocale } from "@ludensagent/web/i18n";
import { IconBlueprint, IconClose, IconEye, IconLayers, IconLayoutGrid } from "@ludensagent/web/icons";
import { createHeightSlider, type HeightRange, type HeightSliderController } from "../voxel-atlas/height-slider";
import { isAir } from "../voxel-atlas/material";
import type { StudioBlueprint } from "./model";
import { BlueprintOverview } from "./overview";
import { cellKey, phaseColor, progressColors, selectVisibleBlueprintCells, type ColorMode, type PhaseFilter } from "./scene";
import { mountBlueprintViewport } from "./viewport";
import styles from "./studio.module.css";

const COLOR_MODES = ["material", "progress", "phase"] as const;
const OBSERVED_STATUSES = ["matched", "missing", "misplaced", "unobserved"] as const;

function colorLabel(mode: ColorMode): string {
  switch (mode) {
    case "material": return tr("材质原色", "Material Colors");
    case "progress": return tr("施工对账", "Reconciliation");
    case "phase": return tr("阶段着色", "Phase Colors");
  }
}

function observedLabel(status: (typeof OBSERVED_STATUSES)[number]): string {
  switch (status) {
    case "matched": return tr("已匹配", "Matched");
    case "missing": return tr("缺失", "Missing");
    case "misplaced": return tr("错放/待拆", "Misplaced / To Clear");
    case "unobserved": return tr("未观测", "Unobserved");
  }
}

function phaseLabel(status: "pending" | "completed" | "in_progress" | "blocked_unobserved"): string {
  switch (status) {
    case "pending": return tr("待施工", "Pending");
    case "completed": return tr("已完成", "Completed");
    case "in_progress": return tr("施工中", "In Progress");
    case "blocked_unobserved": return tr("待观测", "Awaiting Observation");
  }
}

const coordinates = (c: BlueprintCellCoordView) => `(${c.x}, ${c.y}, ${c.z})`;
const hex = (n: number) => "#" + n.toString(16).padStart(6, "0");

export function BlueprintWorkbench({ plan, jobs, sessionKey, worldId, refresh, emptyMessage }: {
  readonly plan?: StudioBlueprint;
  readonly jobs: readonly BlueprintDesignJobView[];
  readonly sessionKey?: string;
  readonly worldId?: string;
  readonly refresh: number;
  readonly emptyMessage: string;
}) {
  const locale = useLocale();
  const { api } = useConsole();
  const [mode, setMode] = useState<ColorMode>("material");
  const [phaseMode, setPhaseMode] = useState<PhaseFilter["mode"]>("all");
  const phases = plan?.route?.phases;
  const [phaseId, setPhaseId] = useState(plan?.progress?.currentPhaseId ?? plan?.currentPhaseId);
  const phaseIndex = Math.max(0, phases?.findIndex((p) => p.phaseId === phaseId) ?? 0);
  const phase = phases?.[phaseIndex];
  const [showEmpty, setShowEmpty] = useState(false);
  const [terrain, setTerrain] = useState(false);
  const [scopeChoice, setScopeChoice] = useState("");
  const [showMisplaced, setShowMisplaced] = useState(false);
  const [heightRange, setHeightRange] = useState<HeightRange | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [address, setAddress] = useState("");
  const [addressError, setAddressError] = useState(false);
  const viewportHost = useRef<HTMLDivElement>(null);
  const framing = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<ReturnType<typeof mountBlueprintViewport>>();
  const sliderHost = useRef<HTMLDivElement>(null);
  const slider = useRef<HeightSliderController | null>(null);
  // The workspace is keyed by source, revision and bounds. Refreshes preserve the camera.
  const [bounds] = useState(plan?.bounds);
  useEffect(() => {
    if (!bounds || !viewportHost.current || !framing.current) return;
    const view = mountBlueprintViewport(viewportHost.current, framing.current, bounds, setSelectedKey);
    setViewport(view);
    return () => view?.dispose();
  }, [bounds]);

  const expanded = useMemo(() => bounds && ({
    minX: bounds.min.x - 3, maxX: bounds.max.x + 3,
    minY: bounds.min.y - 3, maxY: bounds.max.y + 2,
    minZ: bounds.min.z - 3, maxZ: bounds.max.z + 3,
  }), [bounds]);
  const summary = useResource((signal) => terrain && sessionKey
    ? api.getSessionVoxelSummary(sessionKey, { signal }) : Promise.resolve(undefined), [api, sessionKey, terrain, refresh]);
  const scopes = summary.data?.scopes;
  const sameWorld = scopes?.filter((s) => s.worldId === worldId);
  const scope = scopes?.find((s) => JSON.stringify([s.worldId, s.dimension]) === scopeChoice) ??
    (scopes?.length === 1 ? scopes[0] : sameWorld?.length === 1 ? sameWorld[0] : undefined);
  const region = useResource((signal) => terrain && sessionKey && scope && expanded
    ? api.getSessionVoxelRegion(sessionKey, { worldId: scope.worldId, dimension: scope.dimension, bounds: expanded, limitPreset: "standard" }, { signal })
    : Promise.resolve(undefined), [api, terrain, sessionKey, scope?.worldId, scope?.dimension, expanded, refresh]);

  const minY = terrain ? expanded?.minY : bounds?.min.y;
  const maxY = terrain ? expanded?.maxY : bounds?.max.y;
  useEffect(() => {
    if (!sliderHost.current || minY === undefined || maxY === undefined) return;
    const controller = createHeightSlider(sliderHost.current, (r) => setHeightRange(r.minY === minY && r.maxY === maxY ? null : r));
    controller.setBounds({ minY, maxY });
    slider.current = controller;
    return () => { controller.dispose(); slider.current = null; };
  }, [minY, maxY, locale]);
  useEffect(() => {
    if (minY === undefined || maxY === undefined) return;
    const low = Math.min(maxY, Math.max(minY, heightRange?.minY ?? minY));
    const high = Math.max(low, Math.min(maxY, heightRange?.maxY ?? maxY));
    slider.current?.setRange(low, high);
    if (heightRange && (low !== heightRange.minY || high !== heightRange.maxY)) {
      setHeightRange(low === minY && high === maxY ? null : { minY: low, maxY: high });
    }
  }, [heightRange, minY, maxY]);

  const visible = useMemo(() => selectVisibleBlueprintCells({
    cells: plan?.cells ?? [], route: plan?.route, progress: plan?.progress, heightRange,
    phaseFilter: phaseMode === "all" ? { mode: "all" } : { mode: phaseMode, phaseIndex }, showEmpty,
  }), [plan, heightRange, phaseMode, phaseIndex, showEmpty]);
  const misplaced = useMemo(() => plan?.cells.filter((c) => plan.progress?.observedCellStatuses?.[cellKey(c)] === "misplaced") ?? [], [plan]);
  const plannedSolids = useMemo(() => new Set(plan?.cells.filter((c) => c.expect !== "empty").map(cellKey)), [plan]);
  const ghosts = useMemo(() => {
    const data = region.data;
    if (!terrain || !data || data.query.worldId !== scope?.worldId || data.query.dimension !== scope.dimension) return [];
    return data.cells.filter((c) => !isAir(c.state) && !plannedSolids.has(cellKey(c)) &&
      (!heightRange || c.y >= heightRange.minY && c.y <= heightRange.maxY));
  }, [region.data, scope, terrain, plannedSolids, heightRange]);
  const selected = selectedKey ? visible.solidCells.find((c) => c.key === selectedKey) ?? visible.emptyCells.find((c) => c.key === selectedKey) : undefined;

  useEffect(() => { viewport?.setCells(visible.solidCells, visible.emptyCells, mode); }, [viewport, visible, mode]);
  useEffect(() => { viewport?.setTerrain(ghosts); }, [viewport, ghosts]);
  useEffect(() => { viewport?.vantage(phase); }, [viewport, phase, locale]);
  useEffect(() => { viewport?.select(selected); }, [viewport, selected]);
  const terrainError = summary.error ?? region.error;

  function reveal(cell: BlueprintCellView) {
    const key = cellKey(cell);
    if (phaseMode !== "all" && !phases?.some((p, i) =>
      (phaseMode === "only" ? i === phaseIndex : i <= phaseIndex) && p.cells.some((coord) => cellKey(coord) === key)
    )) setPhaseMode("all");
    if (cell.expect === "empty") setShowEmpty(true);
    if (heightRange && (cell.y < heightRange.minY || cell.y > heightRange.maxY)) {
      slider.current?.setRange(Math.min(cell.y, heightRange.minY), Math.max(cell.y, heightRange.maxY));
    }
    setSelectedKey(key);
    viewport?.focus(cell);
  }

  return <div className={styles.workbench}>
    <div className={styles.stage}>
      <div className={styles.canvas} ref={viewportHost} />
      <div className={styles.framing} ref={framing}>
      {!plan ? <div className={styles.empty}><IconBlueprint size={32} /><p>{emptyMessage}</p></div>
        : viewport === null && <form className={styles.fallback} onSubmit={(e) => {
          e.preventDefault();
          const cell = plan.cells.find((c) => cellKey(c) === address.replace(/\s/g, ""));
          setAddressError(!cell);
          if (cell) reveal(cell);
        }}>
          <strong>{tr("3D 视图需要 WebGL", "WebGL is required for 3D view")}</strong><label>{tr("按坐标检查方格", "Inspect cell by coordinates")}<input aria-label={tr("方格坐标", "Cell coordinates")} placeholder="x, y, z" value={address} onChange={(e) => { setAddress(e.target.value); setAddressError(false); }} /></label>
          <button type="submit" className="button sm">{tr("定位", "Locate")}</button>
          {addressError && <small role="status">{tr("蓝图中没有这个坐标。", "Coordinate not found in blueprint.")}</small>}
        </form>}
      </div>
      {plan && <>
        <div className={styles.slider} ref={sliderHost} />
        <div className={styles.viewActions}>
          <button type="button" onClick={() => viewport?.fit()} disabled={!viewport}><IconEye size={15} />{tr("视角适配", "Fit View")}</button>
          <button type="button" onClick={() => viewport?.fit(true)} disabled={!viewport}><IconLayoutGrid size={14} />{tr("俯视", "Top View")}</button>
        </div>
        <output className={styles.sceneCount} aria-label={tr("可见方格", "Visible cells")}>{tr(`实体 ${visible.solidCells.length} · 净空 ${visible.emptyCells.length}`, `Solid ${visible.solidCells.length} · Empty ${visible.emptyCells.length}`)}</output>
      </>}
      {selected && <section className={styles.inspector} aria-label={tr("方格检查器", "Cell Inspector")}>
        <header><h3>{tr("方格检查器", "Cell Inspector")}</h3><button type="button" aria-label={tr("关闭方格检查器", "Close Cell Inspector")} onClick={() => setSelectedKey(null)}><IconClose size={14} /></button></header>
        <strong>{coordinates(selected)}</strong>
        <dl className={styles.metadata}><dt>{tr("预期", "Expected")}</dt><dd>{selected.expect}</dd><dt>{tr("阶段", "Phase")}</dt><dd>{selected.phaseId ?? tr("未分配", "Unassigned")}</dd>
          <dt>{tr("对账", "Status")}</dt><dd>{observedLabel(selected.status)} · {selected.status}</dd>
          {Object.entries(selected.properties ?? {}).map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{String(v)}</dd></Fragment>)}
        </dl>
      </section>}
    </div>

    <aside className={styles.layers} aria-label={tr("阶段与图层", "Phases & Layers")}>
      <h2 className={styles.panelHeading}><IconLayers />{tr("阶段与图层", "Phases & Layers")}</h2>
      <section className={styles.group}>
        <h3>{tr("着色方式", "Color Mode")}</h3>
        <div className={styles.modeSwitch} role="group" aria-label={tr("着色方式", "Color Mode")}>
          {COLOR_MODES.map((key) => <button type="button" key={key} data-mode={key}
            aria-pressed={mode === key} onClick={() => setMode(key)}>{colorLabel(key)}</button>)}
        </div>
        {mode === "progress" && <div className={styles.legend}>{OBSERVED_STATUSES.map((status) =>
          <span key={status}><i style={{ backgroundColor: hex(progressColors[status]) }} />{observedLabel(status)}</span>)}</div>}
        <label className={styles.toggle}><input type="checkbox" aria-label={tr("显示 empty 净空/清拆格", "Show empty / clearance cells")} checked={showEmpty} onChange={(e) => setShowEmpty(e.target.checked)} />{tr("显示 empty 净空/清拆格", "Show empty / clearance cells")}</label>
        <label className={styles.toggle}><input type="checkbox" aria-label={tr("叠加周边实景地形", "Overlay surrounding observed terrain")} disabled={!sessionKey || !plan} checked={terrain} onChange={(e) => setTerrain(e.target.checked)} />{tr("叠加周边实景地形", "Overlay surrounding observed terrain")}</label>
        {terrain && <>
          {scopes && scopes.length > 1 && <select aria-label={tr("实景世界与维度", "Observed world & dimension")} value={scope ? JSON.stringify([scope.worldId, scope.dimension]) : ""}
            onChange={(e) => setScopeChoice(e.target.value)}><option value="">{tr("选择世界与维度", "Select world & dimension")}</option>
            {scopes.map((s) => { const key = JSON.stringify([s.worldId, s.dimension]); return <option key={key} value={key}>{s.worldId} / {s.dimension}</option>; })}
          </select>}
          <p role="status" className={terrainError ? styles.warning : styles.muted}>
            {terrainError ? describeApiError(terrainError) : summary.loading || (scope && region.loading) ? tr("正在读取实景地形…", "Loading observed terrain…")
              : scope ? tr(`${scope.worldId} / ${scope.dimension} · 实景 ${ghosts.length} 格`, `${scope.worldId} / ${scope.dimension} · ${ghosts.length} observed cells`) : scopes?.length ? tr("请选择实景世界与维度。", "Please select an observed world & dimension.") : tr("此 Session 暂无实景观测。", "No terrain observations in this session.")}
          </p>
        </>}
      </section>
      <section className={styles.group}>
        <h3>{tr("施工阶段", "Build Phases")} <span className={styles.count}>{phases?.length ?? 0}</span></h3>
        <select aria-label={tr("阶段筛选", "Phase filter")} value={phaseMode} disabled={!phases?.length} onChange={(e) => setPhaseMode(e.target.value as PhaseFilter["mode"])}>
          <option value="all">{tr("全部阶段", "All Phases")}</option><option value="up_to">{tr("累积到此阶段", "Cumulative Up to Phase")}</option><option value="only">{tr("仅看本阶段", "Selected Phase Only")}</option>
        </select>
        {!!phases?.length ? <>
          <div className={styles.stepper}><button type="button" disabled={phaseIndex === 0} onClick={() => setPhaseId(phases[phaseIndex - 1].phaseId)}>{tr("上一阶段", "Prev Phase")}</button>
            <span>{phaseIndex + 1} / {phases.length}</span><button type="button" disabled={phaseIndex + 1 >= phases.length} onClick={() => setPhaseId(phases[phaseIndex + 1].phaseId)}>{tr("下一阶段", "Next Phase")}</button></div>
          <ol className={styles.phaseList}>{phases.map((p, i) => {
            const counts = plan?.progress?.phases?.find((entry) => entry.phaseId === p.phaseId);
            const matched = counts?.matched ?? p.cells.filter((c) => plan?.progress?.observedCellStatuses?.[cellKey(c)] === "matched").length;
            return <li key={p.phaseId}><button type="button" aria-pressed={p.phaseId === phase?.phaseId} onClick={() => setPhaseId(p.phaseId)}>
              <span className={styles.phaseHead}><i style={{ backgroundColor: hex(phaseColor(i)) }} /><strong>{p.title}</strong>
                <span className={styles.badge} data-tone={counts?.status}>{counts ? phaseLabel(counts.status) : tr("待对账", "Unreconciled")}</span></span>
              <span className={styles.phaseMeta}>{p.phaseId} · {matched}/{counts?.total ?? p.cells.length}</span>
              {p.goal && <span>{p.goal}</span>}
              {!!p.dependsOn?.length && <span>{tr("依赖　", "Depends on ")}{p.dependsOn.join(" · ")}</span>}
              {p.suggestedVantage && <span>{tr("观察点　", "Vantage ")}{coordinates(p.suggestedVantage)}</span>}
              {p.note && <span>{p.note}</span>}
            </button></li>;
          })}</ol>
        </> : <p className={styles.muted}>{tr("暂无施工阶段", "No build phases")}</p>}
      </section>
      <section className={styles.group}><button type="button" className={styles.misplaced} aria-expanded={showMisplaced}
        onClick={() => setShowMisplaced(!showMisplaced)}>{tr("错放/待拆格 (misplaced)", "Misplaced / To Clear")}</button>
        {showMisplaced && (misplaced.length ? <ul className={styles.coordList}>{misplaced.map((cell) => <li key={cellKey(cell)}>
          <button type="button" onClick={() => reveal(cell)}>{coordinates(cell)}</button></li>)}</ul> : <p className={styles.muted}>{tr("当前没有已观测的错放格。", "No misplaced cells observed.")}</p>)}
      </section>
    </aside>
    <BlueprintOverview plan={plan} jobs={jobs} />
  </div>;
}
