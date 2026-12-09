import { useMemo } from "react";
import type { BlueprintDesignJobView } from "@ludensagent/control-plane/api-types";
import { IconBlueprint, IconLayers } from "@ludensagent/console/icons";
import { dimensions, lifecycleLabels, type StudioBlueprint } from "./model";
import { cellKey } from "./scene";
import styles from "./studio.module.css";

const jobLabels = { running: "运行中", completed: "已完成", failed: "失败", disconnected: "已断开", cancelled: "已取消", unknown: "未知" };
const stageLabels = { reading_site: "读取场地", generating: "生成方案", validating: "校验方案", repairing: "修正方案", persisting: "保存蓝图", finished: "已结束" };

export function BlueprintOverview({ plan, jobs }: { readonly plan?: StudioBlueprint; readonly jobs: readonly BlueprintDesignJobView[] }) {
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

  return <aside className={styles.overview} aria-label="概览与设计任务">
    <h2 className={styles.panelHeading}><IconBlueprint />概览与设计任务</h2>
    {plan && <>
      <section className={styles.group}>
        <h2 data-role="blueprint-title" className={styles.planTitle}>{plan.title}</h2>
        <dl className={styles.metadata}>
          <dt>蓝图 ID</dt><dd>{plan.blueprintId}</dd>
          <dt>修订</dt><dd>{plan.revision ?? "未提供"}</dd>
          <dt>状态</dt><dd>{plan.status ? lifecycleLabels[plan.status] : "未提供"}</dd>
          <dt>宽×高×深</dt><dd>{dimensions(plan.bounds)}</dd>
        </dl>
        {plan.note && <p>{plan.note}</p>}
        {plan.statusReason && <p>{plan.statusReason}</p>}
        {!!plan.route?.prerequisites?.length && <p><strong>前置条件</strong>　{plan.route.prerequisites.join(" · ")}</p>}
        {!!plan.route?.warnings?.length && <p className={styles.warning}><strong>注意</strong>　{plan.route.warnings.join(" · ")}</p>}
      </section>
      <section className={styles.group}><h3>材料对账</h3>
        <table aria-label="材料对账" className={styles.materials}><thead><tr><th>材料</th><th>总量</th><th>匹配</th><th>剩余</th></tr></thead>
          <tbody>{materials.map((m) => <tr key={m.name}><th scope="row">{m.name}</th><td>{m.total}</td><td>{m.matched}</td><td>{m.remaining}</td></tr>)}</tbody>
        </table>
      </section>
    </>}
    <section className={styles.group}>
      <h3 title="blueprint__design"><IconLayers size={14} />设计任务 <span className={styles.count}>{jobs.length}</span></h3>
      {jobs.length === 0 && <p className={styles.muted}>暂无设计任务</p>}
      {jobs.map((job) => <article key={job.jobId} className={styles.job} aria-label={job.jobId}>
        <div className={styles.jobHead}><strong>{job.jobId}</strong><span className={styles.badge} data-tone={job.status}>{jobLabels[job.status]}</span></div>
        <p>{job.intent}</p>
        <dl className={styles.metadata}>
          <dt>蓝图 ID</dt><dd>{job.blueprintId}</dd>
          <dt>阶段</dt><dd>{stageLabels[job.stage]} <small>{job.stage}</small></dd>
          <dt>尝试次数</dt><dd>{job.attemptsUsed}</dd>
        </dl>
        {job.errorMessage && <p className={styles.problem}>{job.errorMessage}</p>}
        {!!job.warnings?.length && <p className={styles.warning}>{job.warnings.join(" · ")}</p>}
      </article>)}
    </section>
  </aside>;
}
