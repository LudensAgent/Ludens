import { useEffect, useRef, useState } from "react";
import { isApiError } from "@ludensagent/console/api/client";
import { describeApiError } from "@ludensagent/console/api/errors";
import { useResource } from "@ludensagent/console/api/use-resource";
import { useConsole } from "@ludensagent/console/console-context";
import { IconBlueprint, IconPlus, IconRefresh } from "@ludensagent/console/icons";
import { decodeLocalBlueprint } from "../blueprint-studio/local-import";
import { dimensions, lifecycleLabels, type StudioBlueprint } from "../blueprint-studio/model";
import { BlueprintWorkbench } from "../blueprint-studio/workbench";
import "../voxel-atlas/atlas-styles.css";
import styles from "../blueprint-studio/studio.module.css";

function studioHash(session?: string, id?: string) {
  if (!session) return "#/blueprints";
  return `#/blueprints?session=${encodeURIComponent(session)}${id ? `&id=${encodeURIComponent(id)}` : ""}`;
}

export function BlueprintsPage({ sessionKey, blueprintId }: { readonly sessionKey?: string; readonly blueprintId?: string }) {
  const { api } = useConsole();
  const [refresh, setRefresh] = useState(0);
  const [local, setLocal] = useState<StudioBlueprint>();
  const [fileError, setFileError] = useState("");
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const reader = useRef<FileReader | null>(null);
  const sessions = useResource((signal) => api.listSessions({ limit: 200 }, { signal }), [api, refresh]);
  const index = useResource((signal) => sessionKey
    ? api.listSessionBlueprints(sessionKey, { signal }) : Promise.resolve(undefined), [api, sessionKey, refresh]);
  const list = index.data?.sessionKey === sessionKey ? index.data : undefined;
  const activeId = blueprintId ?? list?.blueprints.find((b) => b.status === "in_progress")?.blueprintId ?? list?.blueprints[0]?.blueprintId;
  const detail = useResource((signal) => sessionKey && activeId
    ? api.getSessionBlueprint(sessionKey, activeId, { signal }) : Promise.resolve(undefined), [api, sessionKey, activeId, refresh]);
  const remote = isApiError(detail.error) && detail.error.status === 404 ? undefined : detail.data;
  const plan = sessionKey === undefined ? local
    : remote?.sessionKey === sessionKey && remote.blueprint.blueprintId === activeId ? remote.blueprint : undefined;

  useEffect(() => {
    if (!sessionKey || blueprintId !== undefined || !activeId) return;
    const next = studioHash(sessionKey, activeId);
    window.history.replaceState(window.history.state, "", next);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  }, [sessionKey, blueprintId, activeId]);

  useEffect(() => {
    setFileError("");
    return () => reader.current?.abort();
  }, [sessionKey, blueprintId]);

  function importFile(file?: File) {
    if (!file) return;
    reader.current?.abort();
    setFileError("");
    if (!/\.json$/i.test(file.name)) {
      setFileError("请选择 .json、.mcschem.json 或 .blueprint.json 文件。");
      return;
    }
    const next = new FileReader();
    reader.current = next;
    next.onerror = () => setFileError(`无法读取 ${file.name}。`);
    next.onload = () => {
      try {
        const doc = decodeLocalBlueprint(String(next.result));
        setLocal(doc);
        window.location.hash = studioHash();
      } catch (error) {
        setFileError(`无法导入 ${file.name}。${describeApiError(error)}`);
      }
    };
    next.readAsText(file);
  }
  const items = sessions.data?.items ?? [];
  const readError = sessions.error ?? (sessionKey ? index.error ?? detail.error : undefined);
  const problem = fileError || (readError ? describeApiError(readError) : "");
  const pending = !!sessionKey && !plan && (index.loading || detail.loading);
  return (
    <section aria-label="空间蓝图工具" className={`voxel-atlas-root ${styles.studio}`}
      data-dragging={dragging || undefined}
      onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragging(true); } }}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={(event) => { event.preventDefault(); setDragging(false); importFile(event.dataTransfer.files[0]); }}>
      <header className={styles.masthead}>
        <div className={styles.brand}><span className={styles.brandMark}><IconBlueprint size={23} /></span>
          <div><span className={styles.wordmark}>LUDENS / BLUEPRINT STUDIO</span><h1>空间蓝图观察台</h1></div>
        </div>
        <div className={styles.sources}>
          <label><span>Session</span>
            <select aria-label="选择 Session" data-role="session-select" value={sessionKey ?? ""}
              onChange={(e) => { window.location.hash = studioHash(e.target.value); }}>
              <option value="">{local ? "本地文件" : "选择 Session"}</option>
              {sessionKey && !items.some((s) => s.sessionKey === sessionKey) && <option value={sessionKey}>{sessionKey}</option>}
              {items.map((s) => <option key={s.sessionKey} value={s.sessionKey}>{s.sessionKey}</option>)}
            </select>
          </label>
          <label><span>蓝图</span>
            <select aria-label="选择蓝图" data-role="blueprint-select" value={sessionKey ? activeId ?? "" : local?.blueprintId ?? ""}
              disabled={!list?.blueprints.length} onChange={(e) => { window.location.hash = studioHash(sessionKey, e.target.value); }}>
              {!sessionKey && local ? <option value={local.blueprintId}>
                {local.title} · {local.status ? lifecycleLabels[local.status] : "本地文件"} · {dimensions(local.bounds)} · {local.progress?.matchedCells ?? 0}/{local.cells.length}
              </option>
                : !activeId && <option value="">{pending ? "读取中…" : "暂无蓝图"}</option>}
              {sessionKey && activeId && !list?.blueprints.some((b) => b.blueprintId === activeId) && <option value={activeId}>{activeId}</option>}
              {list?.blueprints.map((b) => <option key={b.blueprintId} value={b.blueprintId}>
                {`${b.title} · ${lifecycleLabels[b.status]} · ${dimensions(b.bounds)} · ${b.matchedCells}/${b.totalCells}`}
              </option>)}
            </select>
          </label>
        </div>
        <div className={styles.fileActions}>
          <button type="button" className="button sm" onClick={() => setRefresh((n) => n + 1)}><IconRefresh size={14} />刷新</button>
          <button type="button" className="button sm primary" onClick={() => input.current?.click()}><IconPlus size={15} />导入本地蓝图</button>
          <input type="file" hidden ref={input} aria-label="本地蓝图文件" accept=".json,.mcschem.json,.blueprint.json"
            onChange={(e) => { importFile(e.target.files?.[0]); e.target.value = ""; }} />
        </div>
      </header>
      {problem && <p className={styles.errorBar} role="alert">{problem}</p>}
      <BlueprintWorkbench key={JSON.stringify([sessionKey, plan?.blueprintId, plan?.revision, plan?.bounds])}
        plan={plan} jobs={list?.designJobs ?? []} sessionKey={sessionKey}
        worldId={items.find((s) => s.sessionKey === sessionKey)?.world?.worldId} refresh={refresh}
        emptyMessage={pending ? "正在读取空间蓝图…" : sessionKey ? "此 Session 暂无可显示的蓝图" : "选择 Session 或导入本地蓝图"} />
      {dragging && <div className={styles.dropHint}>松开以导入本地蓝图</div>}
    </section>
  );
}
