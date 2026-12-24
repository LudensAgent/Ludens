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
import { tr } from "@ludensagent/web/i18n";

export interface StatePresentation {
  readonly label: string;
  readonly tone: "neutral" | "info" | "positive" | "warning" | "critical";
}

const STATES: Readonly<
  Record<
    PackageStateView,
    { readonly zh: string; readonly en: string; readonly tone: StatePresentation["tone"] }
  >
> = {
  available: { zh: "可安装", en: "Available", tone: "neutral" },
  installing: { zh: "安装中", en: "Installing", tone: "info" },
  install_failed: { zh: "安装失败", en: "Install Failed", tone: "critical" },
  installed: { zh: "已安装", en: "Installed", tone: "info" },
  enabled: { zh: "已启用", en: "Enabled", tone: "positive" },
  uninstalling: { zh: "卸载中", en: "Uninstalling", tone: "info" },
  uninstall_failed: { zh: "卸载失败", en: "Uninstall Failed", tone: "critical" },
};

export function adapterState(state: string): StatePresentation {
  const entry = STATES[state as PackageStateView];
  return entry === undefined
    ? { label: state, tone: "neutral" }
    : { label: tr(entry.zh, entry.en), tone: entry.tone };
}

const OPERATIONS: Readonly<Record<string, { readonly zh: string; readonly en: string }>> = {
  install: { zh: "安装中", en: "Installing" },
  enable: { zh: "启用中", en: "Enabling" },
  disable: { zh: "停用中", en: "Disabling" },
  uninstall: { zh: "卸载中", en: "Uninstalling" },
  upgrade: { zh: "升级中", en: "Upgrading" },
  retry: { zh: "重试中", en: "Retrying" },
};

export function lifecycleOperationLabel(kind: string | undefined): string {
  const entry = kind === undefined ? undefined : OPERATIONS[kind];
  return entry === undefined ? tr("处理中", "Processing") : tr(entry.zh, entry.en);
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
    { label: tr("包 ID", "Package ID"), value: entry.packageId },
    { label: tr("包版本", "Package Version"), value: entry.packageVersion },
    { label: tr("适配器 ID", "Adapter ID"), value: entry.adapterId },
    { label: tr("运行时版本", "Runtime Version"), value: entry.runtimeVersion },
    { label: tr("模块摘要", "Module Digest"), value: entry.moduleDigest },
    { label: tr("Manifest 摘要", "Manifest Digest"), value: entry.manifestDigest },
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
          tr(
            "知识域数量未知（记录不可读取）",
            "Knowledge domain count unknown (record unreadable)"
          ),
          tr(
            "基础 skill 注册数量未知（记录不可读取）",
            "Base skill registration count unknown (record unreadable)"
          ),
          tr(
            "知识文档保留在知识库；卸载后知识域退出新 Session 的可见集合",
            "Knowledge documents are retained in the knowledge base; after uninstall, domains are removed from new sessions' visible set"
          ),
          tr(
            "派生 skill 记录保留；其依赖可能不可用",
            "Derived skill records are retained; their dependencies may become unavailable"
          ),
        ]
      : [
          tr(
            `${record.knowledgeDomains.length} 个知识域、知识文档保留在知识库`,
            `${record.knowledgeDomains.length} knowledge domain(s) and documents retained in the knowledge base`
          ),
          tr(
            `${record.baseRegistrations.length} 条基础 skill 注册记录保留`,
            `${record.baseRegistrations.length} base skill registration record(s) retained`
          ),
          tr(
            "卸载后知识域退出新 Session 的可见集合",
            "After uninstall, knowledge domains are removed from new sessions' visible set"
          ),
          tr(
            "派生 skill 记录保留；其依赖可能不可用",
            "Derived skill records are retained; their dependencies may become unavailable"
          ),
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
  packageId: string,
  packageVersion?: string
): readonly string[] {
  const closed = new Set(["stopped", "failed"]);
  return sessions
    .filter(
      (session) =>
        session.packageId === packageId &&
        !closed.has(session.phase) &&
        (packageVersion === undefined ||
          session.adapterVersion === undefined ||
          session.adapterVersion === packageVersion)
    )
    .map((session) => session.sessionKey);
}
