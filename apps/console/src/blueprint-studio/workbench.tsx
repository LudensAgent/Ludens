import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { BlueprintCellCoordView, BlueprintCellView, BlueprintDesignJobView } from "@ludensagent/control-plane/api-types";
import { describeApiError } from "@ludensagent/console/api/errors";
import { useResource } from "@ludensagent/console/api/use-resource";
import { useConsole } from "@ludensagent/console/console-context";
import { IconBlueprint, IconClose, IconEye, IconLayers, IconLayoutGrid } from "@ludensagent/console/icons";
import { createHeightSlider, type HeightRange, type HeightSliderController } from "../voxel-atlas/height-slider";
import { isAir } from "../voxel-atlas/material";
import type { StudioBlueprint } from "./model";
import { BlueprintOverview } from "./overview";
import { cellKey, phaseColor, progressColors, selectVisibleBlueprintCells, type ColorMode, type PhaseFilter } from "./scene";
import { mountBlueprintViewport } from "./viewport";
import styles from "./studio.module.css";

const colorLabels = { material: "材质原色", progress: "施工对账", phase: "阶段着色" } as const;
const observedLabels = { matched: "已匹配", missing: "缺失", misplaced: "错放/待拆", unobserved: "未观测" };
const phaseLabels = { pending: "待施工", completed: "已完成", in_progress: "施工中", blocked_unobserved: "待观测" };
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
  }, [minY, maxY]);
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
  useEffect(() => { viewport?.vantage(phase); }, [viewport, phase]);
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
          <strong>3D 视图需要 WebGL</strong><label>按坐标检查方格<input aria-label="方格坐标" placeholder="x, y, z" value={address} onChange={(e) => { setAddress(e.target.value); setAddressError(false); }} /></label>
          <button type="submit" className="button sm">定位</button>
          {addressError && <small role="status">蓝图中没有这个坐标。</small>}
        </form>}
      </div>
      {plan && <>
        <div className={styles.slider} ref={sliderHost} />
        <div className={styles.viewActions}>
          <button type="button" onClick={() => viewport?.fit()} disabled={!viewport}><IconEye size={15} />视角适配</button>
          <button type="button" onClick={() => viewport?.fit(true)} disabled={!viewport}><IconLayoutGrid size={14} />俯视</button>
        </div>
        <output className={styles.sceneCount} aria-label="可见方格">实体 {visible.solidCells.length} · 净空 {visible.emptyCells.length}</output>
      </>}
      {selected && <section className={styles.inspector} aria-label="方格检查器">
        <header><h3>方格检查器</h3><button type="button" aria-label="关闭方格检查器" onClick={() => setSelectedKey(null)}><IconClose size={14} /></button></header>
        <strong>{coordinates(selected)}</strong>
        <dl className={styles.metadata}><dt>预期</dt><dd>{selected.expect}</dd><dt>阶段</dt><dd>{selected.phaseId ?? "未分配"}</dd>
          <dt>对账</dt><dd>{observedLabels[selected.status]} · {selected.status}</dd>
          {Object.entries(selected.properties ?? {}).map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{String(v)}</dd></Fragment>)}
        </dl>
      </section>}
    </div>

    <aside className={styles.layers} aria-label="阶段与图层">
      <h2 className={styles.panelHeading}><IconLayers />阶段与图层</h2>
      <section className={styles.group}>
        <h3>着色方式</h3>
        <div className={styles.modeSwitch} role="group" aria-label="着色方式">
          {(Object.keys(colorLabels) as ColorMode[]).map((key) => <button type="button" key={key} data-mode={key}
            aria-pressed={mode === key} onClick={() => setMode(key)}>{colorLabels[key]}</button>)}
        </div>
        {mode === "progress" && <div className={styles.legend}>{(Object.keys(observedLabels) as (keyof typeof observedLabels)[]).map((status) =>
          <span key={status}><i style={{ backgroundColor: hex(progressColors[status]) }} />{observedLabels[status]}</span>)}</div>}
        <label className={styles.toggle}><input type="checkbox" aria-label="显示 empty 净空/清拆格" checked={showEmpty} onChange={(e) => setShowEmpty(e.target.checked)} />显示 empty 净空/清拆格</label>
        <label className={styles.toggle}><input type="checkbox" aria-label="叠加周边实景地形" disabled={!sessionKey || !plan} checked={terrain} onChange={(e) => setTerrain(e.target.checked)} />叠加周边实景地形</label>
        {terrain && <>
          {scopes && scopes.length > 1 && <select aria-label="实景世界与维度" value={scope ? JSON.stringify([scope.worldId, scope.dimension]) : ""}
            onChange={(e) => setScopeChoice(e.target.value)}><option value="">选择世界与维度</option>
            {scopes.map((s) => { const key = JSON.stringify([s.worldId, s.dimension]); return <option key={key} value={key}>{s.worldId} / {s.dimension}</option>; })}
          </select>}
          <p role="status" className={terrainError ? styles.warning : styles.muted}>
            {terrainError ? describeApiError(terrainError) : summary.loading || (scope && region.loading) ? "正在读取实景地形…"
              : scope ? `${scope.worldId} / ${scope.dimension} · 实景 ${ghosts.length} 格` : scopes?.length ? "请选择实景世界与维度。" : "此 Session 暂无实景观测。"}
          </p>
        </>}
      </section>
      <section className={styles.group}>
        <h3>施工阶段 <span className={styles.count}>{phases?.length ?? 0}</span></h3>
        <select aria-label="阶段筛选" value={phaseMode} disabled={!phases?.length} onChange={(e) => setPhaseMode(e.target.value as PhaseFilter["mode"])}>
          <option value="all">全部阶段</option><option value="up_to">累积到此阶段</option><option value="only">仅看本阶段</option>
        </select>
        {!!phases?.length ? <>
          <div className={styles.stepper}><button type="button" disabled={phaseIndex === 0} onClick={() => setPhaseId(phases[phaseIndex - 1].phaseId)}>上一阶段</button>
            <span>{phaseIndex + 1} / {phases.length}</span><button type="button" disabled={phaseIndex + 1 >= phases.length} onClick={() => setPhaseId(phases[phaseIndex + 1].phaseId)}>下一阶段</button></div>
          <ol className={styles.phaseList}>{phases.map((p, i) => {
            const counts = plan?.progress?.phases?.find((entry) => entry.phaseId === p.phaseId);
            const matched = counts?.matched ?? p.cells.filter((c) => plan?.progress?.observedCellStatuses?.[cellKey(c)] === "matched").length;
            return <li key={p.phaseId}><button type="button" aria-pressed={p.phaseId === phase?.phaseId} onClick={() => setPhaseId(p.phaseId)}>
              <span className={styles.phaseHead}><i style={{ backgroundColor: hex(phaseColor(i)) }} /><strong>{p.title}</strong>
                <span className={styles.badge} data-tone={counts?.status}>{counts ? phaseLabels[counts.status] : "待对账"}</span></span>
              <span className={styles.phaseMeta}>{p.phaseId} · {matched}/{counts?.total ?? p.cells.length}</span>
              {p.goal && <span>{p.goal}</span>}
              {!!p.dependsOn?.length && <span>依赖　{p.dependsOn.join(" · ")}</span>}
              {p.suggestedVantage && <span>观察点　{coordinates(p.suggestedVantage)}</span>}
              {p.note && <span>{p.note}</span>}
            </button></li>;
          })}</ol>
        </> : <p className={styles.muted}>暂无施工阶段</p>}
      </section>
      <section className={styles.group}><button type="button" className={styles.misplaced} aria-expanded={showMisplaced}
        onClick={() => setShowMisplaced(!showMisplaced)}>错放/待拆格 (misplaced)</button>
        {showMisplaced && (misplaced.length ? <ul className={styles.coordList}>{misplaced.map((cell) => <li key={cellKey(cell)}>
          <button type="button" onClick={() => reveal(cell)}>{coordinates(cell)}</button></li>)}</ul> : <p className={styles.muted}>当前没有已观测的错放格。</p>)}
      </section>
    </aside>
    <BlueprintOverview plan={plan} jobs={jobs} />
  </div>;
}
