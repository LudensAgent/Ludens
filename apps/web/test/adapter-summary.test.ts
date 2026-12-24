import { describe, expect, it } from "vitest";
import type {
  CatalogEntryView,
  PackageDetailView,
  SessionStateView,
} from "@ludensagent/control-plane/api-types";
import {
  adapterState,
  enableConfirmation,
  lifecycleOperationLabel,
  packageInUse,
  stepRows,
  uninstallSummary,
} from "@ludensagent/web/pages/adapter-summary";

const entry: CatalogEntryView = {
  packageId: "ludens.gridworld",
  packageVersion: "1.0.0",
  adapterId: "gridworld",
  gameId: "gridworld",
  moduleId: "@ludensagent/gridworld-adapter",
  runtimeVersion: "1.0.0",
  moduleDigest: "module-digest",
  manifestDigest: "manifest-digest",
  state: "installed",
  allowlist: null,
  upgradeAvailable: false,
};

function detail(
  overrides: Partial<PackageDetailView> = {}
): PackageDetailView {
  return {
    packageId: entry.packageId,
    record: {
      packageId: entry.packageId,
      packageVersion: entry.packageVersion,
      adapterId: entry.adapterId,
      moduleId: entry.moduleId,
      runtimeVersion: entry.runtimeVersion,
      moduleDigest: entry.moduleDigest,
      manifestDigest: entry.manifestDigest,
      state: "installed",
      steps: [
        { step: "precheck", status: "done", at: "t" },
        { step: "knowledge", status: "failed", at: "t", error: "ingest failed" },
      ],
      knowledgeDomains: ["gridworld"],
      contractRefs: [],
      baseRegistrations: [],
      history: [],
    },
    catalog: entry,
    plan: {
      ok: false,
      code: "manifest_invalid",
      step: "precheck",
      reason: "sample",
    },
    registrations: [],
    affectedDerivedSkills: 3,
    ...overrides,
  };
}

function session(
  sessionKey: string,
  packageId: string,
  phase: string
): SessionStateView {
  return {
    sessionKey,
    phase,
    profileId: "alpha",
    profileRevision: 1,
    packageId,
    worldKey: "world",
    memoryPartition: { kind: "world", profileId: "alpha", worldKey: "world" },
    world: { worldKey: "world", worldId: "world", generation: "default" },
    createdAt: 1,
    updatedAt: 1,
    pausedIntervals: [],
    offlineIntervals: [],
    briefDelivered: false,
  };
}

describe("adapter presentation", () => {
  it("maps every lifecycle state to a label and tone", () => {
    const cases: readonly [string, string, string][] = [
      ["available", "可安装", "neutral"],
      ["installing", "安装中", "info"],
      ["install_failed", "安装失败", "critical"],
      ["installed", "已安装", "info"],
      ["enabled", "已启用", "positive"],
      ["uninstalling", "卸载中", "info"],
      ["uninstall_failed", "卸载失败", "critical"],
      ["unknown_state", "unknown_state", "neutral"],
    ];
    for (const [state, label, tone] of cases) {
      expect(adapterState(state)).toEqual({ label, tone });
    }
  });

  it("labels in-flight lifecycle operations without inventing state", () => {
    expect(lifecycleOperationLabel("install")).toBe("安装中");
    expect(lifecycleOperationLabel("enable")).toBe("启用中");
    expect(lifecycleOperationLabel("disable")).toBe("停用中");
    expect(lifecycleOperationLabel("uninstall")).toBe("卸载中");
    expect(lifecycleOperationLabel("upgrade")).toBe("升级中");
    expect(lifecycleOperationLabel("retry")).toBe("重试中");
    expect(lifecycleOperationLabel(undefined)).toBe("处理中");
    expect(lifecycleOperationLabel("other")).toBe("处理中");
  });

  it("lists the allowlist identity for enable confirmation", () => {
    const rows = enableConfirmation(entry);
    expect(rows.map((row) => row.label)).toEqual([
      "包 ID",
      "包版本",
      "适配器 ID",
      "运行时版本",
      "模块摘要",
      "Manifest 摘要",
    ]);
    expect(rows.find((row) => row.label === "模块摘要")?.value).toBe(
      "module-digest"
    );
    expect(enableConfirmation(null)).toEqual([]);
  });

  it("describes retained data and unknown derived skill counts", () => {
    expect(uninstallSummary(null)).toBeNull();
    const summary = uninstallSummary(detail());
    expect(summary?.retained).toHaveLength(4);
    expect(summary?.affectedDerivedSkills).toBe(3);
    expect(summary?.knowledgeDomains).toEqual(["gridworld"]);
    expect(summary?.retained[0]).toContain("1 个知识域");
    expect(summary?.retained[2]).toContain("退出新 Session");

    const unknown = uninstallSummary(
      detail({ record: null, affectedDerivedSkills: null })
    );
    expect(unknown?.affectedDerivedSkills).toBeNull();
    expect(unknown?.retained[0]).toContain("未知");
    expect(unknown?.retained.join(" ")).not.toContain("0 个知识域");
  });

  it("maps persisted steps including failure reasons", () => {
    expect(stepRows(detail())).toEqual([
      { step: "precheck", status: "done" },
      { step: "knowledge", status: "failed", error: "ingest failed" },
    ]);
    expect(stepRows(null)).toEqual([]);
  });

  it("only counts non-closed sessions using the package", () => {
    expect(
      packageInUse(
        [
          session("a", "pkg", "running"),
          session("b", "pkg", "stopped"),
          session("c", "other", "running"),
          session("d", "pkg", "failed"),
        ],
        "pkg"
      )
    ).toEqual(["a"]);
  });
});
