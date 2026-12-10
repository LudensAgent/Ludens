/**
 * Pure presentation facts for the adapter package lifecycle. The page renders
 * these values; the lifecycle decisions (install/enable/disable/uninstall)
 * remain operator actions on the control plane.
 */

import type {
  CatalogEntryView,
  PackageDetailView,
  PackageStateView,
  SessionStateView,
} from "@ludensagent/control-plane/api-types";

export interface StatePresentation {
  readonly label: string;
  readonly tone: "neutral" | "info" | "positive" | "warning" | "critical";
}

const STATES: Readonly<Record<PackageStateView, StatePresentation>> = {
  available: { label: "可安装", tone: "neutral" },
  installing: { label: "安装中", tone: "info" },
  install_failed: { label: "安装失败", tone: "critical" },
  installed: { label: "已安装", tone: "info" },
  enabled: { label: "已启用", tone: "positive" },
  uninstalling: { label: "卸载中", tone: "info" },
  uninstall_failed: { label: "卸载失败", tone: "critical" },
};

export function adapterState(state: string): StatePresentation {
  return STATES[state as PackageStateView] ?? { label: state, tone: "neutral" };
}

const OPERATIONS: Readonly<Record<string, string>> = {
  install: "安装中",
  enable: "启用中",
  disable: "停用中",
  uninstall: "卸载中",
  retry: "重试中",
};

export function lifecycleOperationLabel(kind: string | undefined): string {
  return kind === undefined ? "处理中" : OPERATIONS[kind] ?? "处理中";
}

export interface ConfirmationRow {
  readonly label: string;
  readonly value: string;
}

/** Allowlist identity shown before enable; no field is fabricated. */
export function enableConfirmation(
  entry: CatalogEntryView | null
): readonly ConfirmationRow[] {
  if (entry === null) {
    return [];
  }
  return [
    { label: "包 ID", value: entry.packageId },
    { label: "包版本", value: entry.packageVersion },
    { label: "适配器 ID", value: entry.adapterId },
    { label: "运行时版本", value: entry.runtimeVersion },
    { label: "模块摘要", value: entry.moduleDigest },
    { label: "Manifest 摘要", value: entry.manifestDigest },
  ];
}

export interface UninstallSummary {
  readonly retained: readonly string[];
  readonly affectedDerivedSkills: number | null;
  readonly knowledgeDomains: readonly string[];
}

/** Data retained by uninstall; counts come from the package detail view. */
export function uninstallSummary(
  detail: PackageDetailView | null
): UninstallSummary | null {
  if (detail === null) {
    return null;
  }
  const record = detail.record;
  return {
    retained: record === null
      ? [
          "知识域数量未知（记录不可读取）",
          "基础 skill 注册数量未知（记录不可读取）",
          "知识文档保留在知识库；卸载后知识域退出新 Session 的可见集合",
          "派生 skill 记录保留；其依赖可能不可用",
        ]
      : [
          `${record.knowledgeDomains.length} 个知识域、知识文档保留在知识库`,
          `${record.baseRegistrations.length} 条基础 skill 注册记录保留`,
          "卸载后知识域退出新 Session 的可见集合",
          "派生 skill 记录保留；其依赖可能不可用",
        ],
    affectedDerivedSkills: detail.affectedDerivedSkills,
    knowledgeDomains: record?.knowledgeDomains ?? [],
  };
}

/** Steps the lifecycle may report, with the latest persisted status. */
export function stepRows(
  detail: PackageDetailView | null
): readonly { readonly step: string; readonly status: string; readonly error?: string }[] {
  const steps = detail?.record?.steps ?? [];
  return steps.map((step) => ({
    step: step.step,
    status: step.status,
    ...(step.error === undefined ? {} : { error: step.error }),
  }));
}

export function packageInUse(
  sessions: readonly SessionStateView[],
  packageId: string
): readonly string[] {
  const closed = new Set(["stopped", "failed"]);
  return sessions
    .filter(
      (session) =>
        session.packageId === packageId && !closed.has(session.phase)
    )
    .map((session) => session.sessionKey);
}
