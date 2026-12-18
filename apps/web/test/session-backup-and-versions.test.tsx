// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CatalogEntryView,
  PluginUpdateInfoView,
  SessionBackupSummaryView,
  SessionMigrationPlanView,
  SessionStateView,
} from "@ludensagent/control-plane/api-types";
import { createApiClient } from "@ludensagent/web/api/client";
import { createAuthStore } from "@ludensagent/web/auth/store";
import {
  ConsoleProvider,
  type ConsoleServices,
} from "@ludensagent/web/console-context";
import { AdaptersPage } from "@ludensagent/web/pages/management";
import { NewSessionPage } from "@ludensagent/web/pages/new-session";
import { OverviewPage } from "@ludensagent/web/pages/overview";
import { SessionBackupDrawer } from "@ludensagent/web/pages/session-backup-drawer";
import {
  createStreamStore,
  type EventSourceLike,
} from "@ludensagent/web/stream/store";
import { ToastProvider } from "@ludensagent/web/toast";
import {
  healthSample,
  profileSample,
  sessionDetailSample,
  sessionStateSample,
} from "./api-samples";

const globalWithAct = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
globalWithAct.IS_REACT_ACT_ENVIRONMENT = true;

class FakeSource implements EventSourceLike {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  addEventListener(): void {}
  close(): void {}
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeAdapter(
  version: string,
  overrides: Partial<CatalogEntryView> = {}
): CatalogEntryView {
  return {
    packageId: "ludens.minecraft.java",
    packageVersion: version,
    slotKey: `ludens.minecraft.java@${version}`,
    adapterId: "minecraft",
    gameId: "minecraft",
    moduleId: "@ludensagent/minecraft-adapter",
    runtimeVersion: version,
    moduleDigest: `mod-${version}`,
    manifestDigest: `man-${version}`,
    state: "enabled",
    isDefault: version === "0.1.1",
    boundSessionCount: version === "0.1.0" ? 1 : 0,
    backupRefCount: version === "0.1.0" ? 2 : 0,
    allowlist: null,
    upgradeAvailable: false,
    ...overrides,
  };
}

function makeSession(
  overrides: Partial<SessionStateView> = {}
): SessionStateView {
  return {
    ...sessionStateSample,
    sessionKey: "mc-old",
    packageId: "ludens.minecraft.java",
    adapterVersion: "0.1.0",
    phase: "stopped",
    worldKey: "world-alpha",
    memoryPartition: { kind: "session", sessionKey: "mc-old" },
    ...overrides,
  };
}

function makeBackup(
  overrides: Partial<SessionBackupSummaryView> = {}
): SessionBackupSummaryView {
  return {
    backupId: "20261218T090000Z-pre_upgrade-abc123",
    sessionKey: "mc-old",
    kind: "pre_upgrade",
    label: "upgrade 0.1.0 -> 0.1.1",
    createdAt: "2026-12-18T09:00:00.000Z",
    ludensVersion: "0.1.0",
    packageId: "ludens.minecraft.java",
    adapterId: "minecraft",
    adapterVersion: "0.1.0",
    worldKey: "world-alpha",
    memoryBackend: "sqlite",
    memoryPartition: { kind: "session", sessionKey: "mc-old" },
    sharedPartition: false,
    includesTraces: false,
    upgradeFromVersion: "0.1.0",
    upgradeToVersion: "0.1.1",
    totalBytes: 4096,
    backupPath: "E:/data/backups/mc-old/20261218T090000Z-pre_upgrade-abc123",
    canRollback: true,
    missingAdapterVersion: false,
    ...overrides,
  };
}

function setInputValue(
  input: HTMLInputElement | HTMLSelectElement,
  value: string
): void {
  const proto =
    input instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value);
  input.dispatchEvent(
    new Event(input instanceof HTMLSelectElement ? "change" : "input", {
      bubbles: true,
    })
  );
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

type Responder = (
  path: string,
  url: string,
  init: RequestInit
) => Response | Promise<Response>;

function renderWith(element: ReactNode, respond: Responder): void {
  const api = createApiClient({
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const path = url.split("?", 2)[0] ?? "";
      return respond(path, url, init ?? {});
    }) as typeof fetch,
  });
  const services: ConsoleServices = {
    api,
    auth: createAuthStore(),
    stream: createStreamStore({
      issueTicket: (sessions) => api.issueStreamTicket(sessions),
      createEventSource: () => new FakeSource(),
    }),
    setStreamSession: () => undefined,
  };
  act(() => {
    root.render(
      <ToastProvider>
        <ConsoleProvider services={services}>{element}</ConsoleProvider>
      </ToastProvider>
    );
  });
}

describe("OverviewPage zero-nag version & backup UX", () => {
  it("shows neutral version capsule, quick backup, grouped adapters, and zero upgrade banners", async () => {
    const adapter010 = makeAdapter("0.1.0");
    const adapter011 = makeAdapter("0.1.1");
    const runningOldSession = makeSession({ phase: "running" });
    const backupPosts: unknown[] = [];

    renderWith(<OverviewPage />, (path, _url, init) => {
      const method = init.method ?? "GET";
      if (path.endsWith("/sessions") && method === "GET") {
        return json({ items: [runningOldSession] });
      }
      if (path.endsWith("/adapters") && method === "GET") {
        return json({ items: [adapter010, adapter011] });
      }
      if (path.endsWith("/sessions/mc-old") && method === "GET") {
        return json({
          ...sessionDetailSample,
          state: runningOldSession,
          spec: { ...sessionDetailSample.spec, packageId: "ludens.minecraft.java", adapterVersion: "0.1.0" },
        });
      }
      if (path.endsWith("/sessions/mc-old/backups") && method === "GET") {
        return json({
          sessionKey: "mc-old",
          totalBytes: 4096,
          backups: [makeBackup()],
        });
      }
      if (path.endsWith("/sessions/mc-old/backups") && method === "POST") {
        backupPosts.push(JSON.parse(String(init.body)));
        return json({
          backup: makeBackup({ kind: "manual", backupId: "b-new" }),
          stoppedForBackup: true,
          resumed: false,
          resumeError: "MC server offline",
        });
      }
      if (path.endsWith("/token-usage")) {
        return json({
          enabled: false,
          bucketMinutes: 15,
          granularityMinutes: 15,
          scope: "all",
          totals: {
            callCount: 0,
            errorCount: 0,
            inputTokens: 0,
            cacheHitTokens: 0,
            cacheMissTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            totalDurationMs: 0,
          },
          buckets: [],
          bySession: [],
          byModel: [],
        });
      }
      return json({ items: [] });
    });
    await flush();

    // Zero-Nag check: no upgrade banners or nagging copy on overview
    expect(container.textContent).not.toContain("发现新版本");
    expect(container.textContent).not.toContain("有新版可用");
    expect(container.textContent).not.toContain("可升级");

    // Neutral version capsule present
    const versionBtn = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("ludens.minecraft.java · 0.1.0")
    );
    expect(versionBtn).toBeDefined();

    // Adapters card groups 0.1.0 and 0.1.1 into ONE row per game
    expect(container.textContent).toContain("共 2 个版本");
    expect(container.textContent).toContain("0.1.1");

    // Quick backup modal on a running session supports stop + auto-resume and reports resumeError
    const quickBackupBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.includes("备份")
    );
    expect(quickBackupBtn).toBeDefined();
    act(() => quickBackupBtn!.click());
    await flush();

    expect(container.textContent).toContain("备份完成后自动恢复运行");
    const startBackupBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.includes("开始备份")
    );
    expect(startBackupBtn).toBeDefined();
    act(() => startBackupBtn!.click());
    await flush();

    expect(backupPosts).toEqual([
      {
        includeTraces: false,
        stopIfRunning: true,
        resumeAfter: true,
      },
    ]);
    expect(container.textContent).toContain("MC server offline");
  });

  it("shows an inline repair hint only when the Session's pinned version is missing locally", async () => {
    const adapter011 = makeAdapter("0.1.1");
    const brokenSession = makeSession({ adapterVersion: "0.0.9" });

    renderWith(<OverviewPage />, (path) => {
      if (path.endsWith("/sessions")) return json({ items: [brokenSession] });
      if (path.endsWith("/adapters")) return json({ items: [adapter011] });
      if (path.endsWith("/sessions/mc-old")) {
        return json({ ...sessionDetailSample, state: brokenSession });
      }
      if (path.endsWith("/token-usage")) {
        return json({
          enabled: false,
          bucketMinutes: 15,
          granularityMinutes: 15,
          scope: "all",
          totals: {
            callCount: 0,
            errorCount: 0,
            inputTokens: 0,
            cacheHitTokens: 0,
            cacheMissTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            totalDurationMs: 0,
          },
          buckets: [],
          bySession: [],
          byModel: [],
        });
      }
      return json({ items: [] });
    });
    await flush();

    expect(container.textContent).toContain("0.0.9");
    expect(container.textContent).toContain("当前未安装或未启用");
  });
});

describe("SessionBackupDrawer migration wizard & rollback", () => {
  it("plans and executes an isolated clone migration and supports pre-upgrade rollback", async () => {
    const adapter010 = makeAdapter("0.1.0");
    const adapter011 = makeAdapter("0.1.1");
    const session = makeSession();
    const preUpgradeBackup = makeBackup();
    const migrationExecBodies: unknown[] = [];
    const restoreCalls: unknown[] = [];

    const planSample: SessionMigrationPlanView = {
      sessionKey: "mc-old",
      packageId: "ludens.minecraft.java",
      mode: "clone",
      currentVersion: "0.1.0",
      targetVersion: "0.1.1",
      targetEnabled: true,
      isLive: false,
      estimatedBackupBytes: 4096,
      tracesBytes: 0,
      availableDiskBytes: 1_000_000_000,
      memoryBackend: "sqlite",
      memoryPartition: { kind: "session", sessionKey: "mc-old" },
      sharedPartition: false,
      baseSkillDiff: { added: ["minecraft.scan@1.1.0"], changed: ["minecraft.dig"], removed: [] },
      affectedDerivedSkills: [
        {
          namespace: "minecraft",
          skillId: "mine_ore",
          version: "1.0.0",
          dependsOn: ["minecraft.dig@1.0.0"],
        },
      ],
      connectionConflictSessions: [],
      warnings: ["Derived skill mc.mine_ore depends on an updated base skill."],
    };

    renderWith(
      <SessionBackupDrawer
        session={session}
        adapters={[adapter010, adapter011]}
        onClose={() => undefined}
      />,
      (path, _url, init) => {
        const method = init.method ?? "GET";
        if (path.endsWith("/sessions/mc-old/backups") && method === "GET") {
          return json({
            sessionKey: "mc-old",
            totalBytes: 4096,
            backups: [preUpgradeBackup],
          });
        }
        if (path.endsWith("/sessions/mc-old") && method === "GET") {
          return json({
            ...sessionDetailSample,
            state: session,
            spec: {
              ...sessionDetailSample.spec,
              packageId: "ludens.minecraft.java",
              adapterVersion: "0.1.0",
              connection: { host: "127.0.0.1", port: 25565, username: "Steve" },
            },
          });
        }
        if (path.endsWith("/migration/plan") && method === "POST") {
          return json(planSample);
        }
        if (path.endsWith("/migration/execute") && method === "POST") {
          migrationExecBodies.push(JSON.parse(String(init.body)));
          return json({
            mode: "clone",
            sourceSessionKey: "mc-old",
            clonedSessionKey: "mc-old-v0-1-1",
            clonedWorldKey: "world-alpha-v0-1-1",
            fromVersion: "0.1.0",
            toVersion: "0.1.1",
            sourceStoppedForSnapshot: false,
            sourceResumed: false,
            clonedStarted: false,
          });
        }
        if (path.endsWith(`/backups/${preUpgradeBackup.backupId}/restore`) && method === "POST") {
          restoreCalls.push(JSON.parse(String(init.body)));
          return json({
            sessionKey: "mc-old",
            backupId: preUpgradeBackup.backupId,
            restoredAdapterVersion: "0.1.0",
            restoredSharedMemory: false,
            resumed: false,
          });
        }
        return json({ items: [] });
      }
    );
    await flush();

    // Pre-upgrade backup offers rollback action and executes atomic restore
    const rollbackBtn = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("回滚至 0.1.0")
    );
    expect(rollbackBtn).toBeDefined();
    act(() => rollbackBtn!.click());
    await flush();
    const confirmRestoreBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.includes("确认恢复")
    );
    expect(confirmRestoreBtn).toBeDefined();
    act(() => confirmRestoreBtn!.click());
    await flush();
    expect(restoreCalls).toEqual([
      { stopIfRunning: false, resumeAfter: false, restoreSharedMemory: false },
    ]);

    // Drawer offers calm upgrade trigger when newer version is installed locally
    const openWizardBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.includes("升级至 0.1.1")
    );
    expect(openWizardBtn).toBeDefined();
    act(() => openWizardBtn!.click());
    await flush();

    expect(container.textContent).toContain("克隆新档试跑");

    // Step 1 -> Step 2 (pre-check)
    const nextBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.includes("下一步：预检")
    );
    expect(nextBtn).toBeDefined();
    act(() => nextBtn!.click());
    await flush();

    expect(container.textContent).toContain("mine_ore");

    // Step 2 -> Step 3 (execute clone)
    const execBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.includes("克隆新档试跑 0.1.1")
    );
    expect(execBtn).toBeDefined();
    act(() => execBtn!.click());
    await flush();

    expect(migrationExecBodies).toHaveLength(1);
    expect(migrationExecBodies[0]).toMatchObject({
      targetVersion: "0.1.1",
      mode: "clone",
    });
    expect(container.textContent).toContain("mc-old-v0-1-1");
  });
});

describe("NewSessionPage multi-version selection (Decision A2)", () => {
  it("groups versions into one adapter option, defaults to default version, and exposes collapsed historical selector", async () => {
    const adapter010 = makeAdapter("0.1.0", { isDefault: false });
    const adapter011 = makeAdapter("0.1.1", { isDefault: true });
    const requestedSchemaUrls: string[] = [];

    renderWith(<NewSessionPage />, (path, url) => {
      if (path.endsWith("/profiles")) return json({ items: [profileSample] });
      if (path.endsWith("/adapters")) {
        return json({ items: [adapter010, adapter011] });
      }
      if (path.endsWith("/connection-schema")) {
        requestedSchemaUrls.push(url);
        return json({
          packageId: "ludens.minecraft.java",
          adapterId: "minecraft",
          schema: {
            type: "object",
            required: ["host"],
            properties: { host: { type: "string", default: "127.0.0.1" } },
          },
          secretFields: [],
        });
      }
      if (path.includes("/adapters/ludens.minecraft.java")) {
        return json({
          packageId: "ludens.minecraft.java",
          record: null,
          catalog: adapter011,
          plan: {
            ok: true,
            plan: {
              packageId: "ludens.minecraft.java",
              packageVersion: "0.1.1",
              adapterId: "minecraft",
              gameId: "minecraft",
              moduleId: "@ludensagent/minecraft-adapter",
              runtimeVersion: "0.1.1",
              moduleDigest: "m",
              manifestDigest: "f",
              manifest: { skillNamespace: "minecraft" },
              knowledgeDomains: [],
              knowledge: [],
              contracts: [],
              baseSkills: [],
              observationContracts: [],
              eventContracts: [],
              integrity: { files: 0, verified: 0 },
              allowlist: { runtimeTrusted: true, approved: true },
            },
          },
          registrations: [],
          affectedDerivedSkills: null,
        });
      }
      return json({ items: [] });
    });
    await flush();

    const pkgSelect = container.querySelector(
      'select[name="package"]'
    ) as HTMLSelectElement;
    expect(pkgSelect.options).toHaveLength(1);
    expect(pkgSelect.options[0]!.textContent).toContain("0.1.1");

    const versionSelect = container.querySelector(
      'select[name="adapterVersion"]'
    ) as HTMLSelectElement;
    expect(versionSelect).not.toBeNull();
    expect(versionSelect.value).toBe("0.1.1");
    expect(requestedSchemaUrls.some((u) => u.includes("version=0.1.1"))).toBe(true);

    act(() => setInputValue(versionSelect, "0.1.0"));
    await flush();
    expect(requestedSchemaUrls.some((u) => u.includes("version=0.1.0"))).toBe(true);
  });
});

describe("AdaptersPage multi-version slots, default switching, and mute updates", () => {
  it("lists multiple version slots, switches default version, mutes upstream updates, and warns about backupRefCount on uninstall", async () => {
    const adapter010 = makeAdapter("0.1.0", {
      state: "installed",
      isDefault: false,
      backupRefCount: 2,
    });
    const adapter011 = makeAdapter("0.1.1", {
      state: "enabled",
      isDefault: true,
      backupRefCount: 0,
    });
    const defaultPosts: unknown[] = [];
    const ignorePosts: unknown[] = [];
    const updateEvents: number[] = [];
    const onUpdatesChanged = () => updateEvents.push(1);
    window.addEventListener("ludens:plugin-updates-changed", onUpdatesChanged);

    const updatesPayload: readonly PluginUpdateInfoView[] = [
      {
        pluginId: "minecraft",
        packageId: "ludens.minecraft.java",
        npmPackage: "@ludensagent/minecraft-adapter",
        checked: true,
        latestVersion: "0.1.2",
        installedVersions: ["0.1.0", "0.1.1"],
        highestInstalledVersion: "0.1.1",
        hasUpdate: true,
        isIgnored: false,
        checkedAt: "2026-12-18T09:00:00.000Z",
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/setup/plugins/updates")) {
          return json({ updates: updatesPayload });
        }
        if (url.includes("/setup/plugins/minecraft/ignore-update")) {
          ignorePosts.push(JSON.parse(String(init?.body)));
          return json({
            pluginId: "minecraft",
            packageId: "ludens.minecraft.java",
            ignoredVersion: "0.1.2",
          });
        }
        return json({}, 404);
      })
    );

    renderWith(
      <AdaptersPage
        packageId="ludens.minecraft.java"
        packageVersion="0.1.0"
      />,
      (path, _url, init) => {
        const method = init.method ?? "GET";
        if (path.endsWith("/adapters")) {
          return json({ items: [adapter010, adapter011] });
        }
        if (path.endsWith("/sessions")) {
          return json({ items: [] });
        }
        if (path.endsWith("/health")) {
          return json(healthSample);
        }
        if (path.endsWith("/adapters/ludens.minecraft.java")) {
          return json({
            packageId: "ludens.minecraft.java",
            record: {
              ...adapter010,
              allowlist: undefined,
              steps: [],
              knowledgeDomains: ["minecraft"],
              contractRefs: [],
              baseRegistrations: [],
              history: [],
            },
            catalog: adapter010,
            plan: {
              ok: false,
              code: "manifest_invalid",
              step: "precheck",
              reason: "sample",
            },
            registrations: [],
            affectedDerivedSkills: 0,
          });
        }
        if (path.endsWith("/default-version") && method === "POST") {
          defaultPosts.push(JSON.parse(String(init.body)));
          return json({
            packageId: "ludens.minecraft.java",
            defaultVersion: "0.1.0",
          });
        }
        return json({ items: [] });
      }
    );
    await flush();

    // Upstream update panel shown with mute button
    expect(container.textContent).toContain("0.1.2");
    const muteBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("忽略此版本")
    );
    expect(muteBtn).toBeDefined();
    act(() => muteBtn!.click());
    await flush();

    expect(ignorePosts).toEqual([{ version: "0.1.2" }]);
    expect(updateEvents.length).toBeGreaterThanOrEqual(1);

    // Uninstall modal warns when backupRefCount > 0
    const uninstallBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("卸载")
    );
    expect(uninstallBtn).toBeDefined();
    act(() => uninstallBtn!.click());
    await flush();

    expect(container.textContent).toContain("2 份历史 Session 备份引用 v0.1.0");
    window.removeEventListener("ludens:plugin-updates-changed", onUpdatesChanged);
    expect(defaultPosts).toEqual([]);
  });
});
