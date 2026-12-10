import { useMemo } from "react";
import type { BlueprintDesignJobView } from "@ludensagent/control-plane/api-types";
import { tr, useLocale } from "@ludensagent/web/i18n";
import { IconBlueprint, IconLayers } from "@ludensagent/web/icons";
import { dimensions, lifecycleLabel, type StudioBlueprint } from "./model";
import { cellKey } from "./scene";
import styles from "./studio.module.css";

function jobLabel(status: BlueprintDesignJobView["status"]): string {
  switch (status) {
    case "running": return tr("运行中", "Running");
    case "completed": return tr("已完成", "Completed");
    case "failed": return tr("失败", "Failed");
    case "disconnected": return tr("已断开", "Disconnected");
    case "cancelled": return tr("已取消", "Cancelled");
    case "unknown": return tr("未知", "Unknown");
  }
}

function stageLabel(stage: BlueprintDesignJobView["stage"]): string {
  switch (stage) {
    case "reading_site": return tr("读取场地", "Reading Site");
    case "generating": return tr("生成方案", "Generating");
    case "validating": return tr("校验方案", "Validating");
    case "repairing": return tr("修正方案", "Repairing");
    case "persisting": return tr("保存蓝图", "Persisting");
    case "finished": return tr("已结束", "Finished");
  }
}

export function BlueprintOverview({ plan, jobs }: { readonly plan?: StudioBlueprint; readonly jobs: readonly BlueprintDesignJobView[] }) {
  useLocale();
  const materials = useMemo(() => {
    if (!plan) return [];
    const matched = new Map<string, number>();
    for (const cell of plan.cells) {
      if (plan.progress?.observedCellStatuses?.[cellKey(cell)] === "matched") matched.set(cell.expect, (matched.get(cell.expect) ?? 0) + 1);
    }
    const counts = new Map(Object.entries(plan.countsByExpect));
    const entries = new Map(Object.entries(plan.progress?.materialProgress ?? {}));
    return [...new Set([...counts.keys(), ...entries.keys()])].map((name) => {
      const total = counts.get(name) ?? 0;
      const done = matched.get(name) ?? 0;
      return { name, ...(entries.get(name) ?? { total, matched: done, remaining: total - done }) };
    });
  }, [plan]);

  return <aside className={styles.overview} aria-label={tr("概览与设计任务", "Overview & Design Jobs")}>
    <h2 className={styles.panelHeading}><IconBlueprint />{tr("概览与设计任务", "Overview & Design Jobs")}</h2>
    {plan && <>
      <section className={styles.group}>
        <h2 data-role="blueprint-title" className={styles.planTitle}>{plan.title}</h2>
        <dl className={styles.metadata}>
          <dt>{tr("蓝图 ID", "Blueprint ID")}</dt><dd>{plan.blueprintId}</dd>
          <dt>{tr("修订", "Revision")}</dt><dd>{plan.revision ?? tr("未提供", "Not provided")}</dd>
          <dt>{tr("状态", "Status")}</dt><dd>{plan.status ? lifecycleLabel(plan.status) : tr("未提供", "Not provided")}</dd>
          <dt>{tr("宽×高×深", "W×H×D")}</dt><dd>{dimensions(plan.bounds)}</dd>
        </dl>
        {plan.note && <p>{plan.note}</p>}
        {plan.statusReason && <p>{plan.statusReason}</p>}
        {!!plan.route?.prerequisites?.length && <p><strong>{tr("前置条件", "Prerequisites")}</strong>{tr("　", " ")}{plan.route.prerequisites.join(" · ")}</p>}
        {!!plan.route?.warnings?.length && <p className={styles.warning}><strong>{tr("注意", "Warning")}</strong>{tr("　", " ")}{plan.route.warnings.join(" · ")}</p>}
      </section>
      <section className={styles.group}><h3>{tr("材料对账", "Material Reconciliation")}</h3>
        <table aria-label={tr("材料对账", "Material Reconciliation")} className={styles.materials}><thead><tr><th>{tr("材料", "Material")}</th><th>{tr("总量", "Total")}</th><th>{tr("匹配", "Matched")}</th><th>{tr("剩余", "Remaining")}</th></tr></thead>
          <tbody>{materials.map((m) => <tr key={m.name}><th scope="row">{m.name}</th><td>{m.total}</td><td>{m.matched}</td><td>{m.remaining}</td></tr>)}</tbody>
        </table>
      </section>
    </>}
    <section className={styles.group}>
      <h3 title="blueprint__design"><IconLayers size={14} />{tr("设计任务", "Design Jobs")} <span className={styles.count}>{jobs.length}</span></h3>
      {jobs.length === 0 && <p className={styles.muted}>{tr("暂无设计任务", "No design jobs")}</p>}
      {jobs.map((job) => <article key={job.jobId} className={styles.job} aria-label={job.jobId}>
        <div className={styles.jobHead}><strong>{job.jobId}</strong><span className={styles.badge} data-tone={job.status}>{jobLabel(job.status)}</span></div>
        <p>{job.intent}</p>
        <dl className={styles.metadata}>
          <dt>{tr("蓝图 ID", "Blueprint ID")}</dt><dd>{job.blueprintId}</dd>
          <dt>{tr("阶段", "Stage")}</dt><dd>{stageLabel(job.stage)} <small>{job.stage}</small></dd>
          <dt>{tr("尝试次数", "Attempts")}</dt><dd>{job.attemptsUsed}</dd>
        </dl>
        {job.errorMessage && <p className={styles.problem}>{job.errorMessage}</p>}
        {!!job.warnings?.length && <p className={styles.warning}>{job.warnings.join(" · ")}</p>}
      </article>)}
    </section>
  </aside>;
}
