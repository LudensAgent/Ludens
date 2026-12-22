/**
 * Global Command Palette (`Ctrl+K` / `Cmd+K`).
 *
 * Provides instant keyboard-first navigation to views, active Sessions, and
 * shell actions with accessible combobox semantics, backdrop pointer-down
 * guard, and focus restoration back to the triggering control on close.
 */

import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { SessionStateView } from "@ludensagent/control-plane/api-types";
import { useConsole } from "@ludensagent/web/console-context";
import { toggleLocale, tr, useLocale } from "@ludensagent/web/i18n";
import {
  IconActivity,
  IconBlueprint,
  IconArrowUpRight,
  IconCpu,
  IconCube,
  IconDashboard,
  IconGauge,
  IconGlobe,
  IconMoon,
  IconPanelLeft,
  IconPlus,
  IconPuzzle,
  IconSearch,
  IconShield,
  IconSliders,
  IconSparkles,
  IconUserCog,
} from "@ludensagent/web/icons";
import { sessionPhase } from "@ludensagent/web/pages/session-selectors";
import { Badge } from "@ludensagent/web/ui";
import styles from "./command-palette.module.css";

interface CommandEntry {
  readonly id: string;
  readonly group: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly badge?: {
    readonly label: string;
    readonly tone: "neutral" | "info" | "positive" | "warning" | "critical";
  };
  readonly keywords: string;
  readonly icon: JSX.Element;
  readonly run: () => void;
}

function CommandPaletteDialog({
  developerMode = false,
  setupAvailable = true,
  onClose,
  onCycleTheme,
  onToggleRail,
  onToggleDeveloperMode,
}: {
  readonly developerMode?: boolean;
  readonly setupAvailable?: boolean;
  readonly onClose: () => void;
  readonly onCycleTheme: () => void;
  readonly onToggleRail: () => void;
  readonly onToggleDeveloperMode?: () => void;
}) {
  const { api } = useConsole();
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [sessions, setSessions] = useState<readonly SessionStateView[]>([]);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const backdropPressed = useRef(false);
  const unmounting = useRef(false);
  const optionRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const listboxId = useId();

  useEffect(() => {
    unmounting.current = false;
    if (document.activeElement instanceof HTMLElement) {
      triggerRef.current = document.activeElement;
    }
    const dialog = dialogRef.current;
    if (dialog && !dialog.open && typeof dialog.showModal === "function") {
      dialog.showModal();
    }
    inputRef.current?.focus();

    const controller = new AbortController();
    void api
      .listSessions({ limit: 50 }, { signal: controller.signal })
      .then((page) => setSessions(page.items))
      .catch(() => undefined);

    return () => {
      unmounting.current = true;
      controller.abort();
      if (dialog?.open && typeof dialog.close === "function") {
        dialog.close();
      }
      triggerRef.current?.focus();
    };
  }, [api]);

  const entries = useMemo<readonly CommandEntry[]>(() => {
    const navigate = (hash: string) => {
      window.location.hash = hash;
      onClose();
    };

    const groupPage = tr("页面", "Pages");
    const groupSession = tr("Session", "Sessions");
    const groupAction = tr("操作", "Actions");

    const pages: CommandEntry[] = [
      {
        id: "nav-overview",
        group: groupPage,
        title: tr("总览仪表盘", "Overview Dashboard"),
        subtitle: tr("当前 Session 概览、LLM 开销与 Run 耗时", "Active session status, LLM cost & run latency"),
        keywords: "overview dashboard 总览 首页",
        icon: <IconDashboard size={15} />,
        run: () => navigate("#/overview"),
      },
      {
        id: "nav-sessions",
        group: groupPage,
        title: tr("Session 列表", "Sessions"),
        subtitle: tr("查看并进入所有自主 Session 观察台", "Inspect and manage all autonomous sessions"),
        keywords: "sessions list 会话 观察台",
        icon: <IconActivity size={15} />,
        run: () => navigate("#/sessions"),
      },
      {
        id: "nav-new-session",
        group: groupPage,
        title: tr("新建 Session", "New Session"),
        subtitle: tr("配置档案、游戏适配器与运行约束", "Configure profile, game adapter & runtime limits"),
        keywords: "new create session 新建 创建",
        icon: <IconPlus size={15} />,
        run: () => navigate("#/sessions/new"),
      },
      ...(developerMode
        ? [
            {
              id: "nav-voxel-atlas",
              group: groupPage,
              title: "Voxel Atlas",
              subtitle: tr("查看 Session 的三维空间体素记忆、事实标记与寻路模拟", "Inspect 3D voxel spatial memory, pins & pathfinding"),
              keywords: "voxel atlas map 3d spatial tools 体素 地图 空间 工具",
              icon: <IconCube size={15} />,
              run: () => navigate("#/voxel-atlas"),
            },
            {
              id: "nav-blueprints",
              group: groupPage,
              title: tr("空间蓝图", "Spatial Blueprints"),
              subtitle: tr("查看三维蓝图、施工对账与设计任务", "Inspect 3D blueprints, build reconciliation & jobs"),
              keywords: "blueprints spatial studio schematic tools 空间 蓝图 施工 阶段 工具",
              icon: <IconBlueprint size={15} />,
              run: () => navigate("#/blueprints"),
            },
            {
              id: "nav-evaluation",
              group: groupPage,
              title: tr("得分分析", "Score Analyzer"),
              subtitle: tr("实时查看各游戏存档与内存综合评分、趋势曲线与瓶颈诊断", "Live game-agnostic benchmark scores, trend charts & diagnostics"),
              keywords: "evaluation score benchmark analyzer tools 得分 评分 基准 趋势 工具",
              icon: <IconGauge size={15} />,
              run: () => navigate("#/evaluation"),
            },
          ]
        : []),
      ...(setupAvailable
        ? [
            {
              id: "nav-setup",
              group: groupPage,
              title: tr("安装向导", "Setup Wizard"),
              subtitle: tr("一键安装游戏适配器、配置大模型、选择记忆引擎与创建首个档案", "Install adapter, configure LLM, memory & initial profile"),
              keywords: "setup wizard install onboarding 安装 向导 初始化",
              icon: <IconSparkles size={15} />,
              run: () => navigate("#/setup"),
            },
          ]
        : []),
      {
        id: "nav-adapters",
        group: groupPage,
        title: tr("适配器管理", "Game Adapters"),
        subtitle: tr("游戏包安装、预检、启用与卸载", "Install, preflight, enable & uninstall adapters"),
        keywords: "adapters packages 适配器 游戏包",
        icon: <IconPuzzle size={15} />,
        run: () => navigate("#/adapters"),
      },
      {
        id: "nav-models",
        group: groupPage,
        title: tr("模型 Provider", "Model Providers"),
        subtitle: tr("配置大模型接口地址、密钥与连接检查", "Configure LLM endpoints, API keys & health checks"),
        keywords: "models providers llm 模型",
        icon: <IconCpu size={15} />,
        run: () => navigate("#/models"),
      },
      {
        id: "nav-profiles",
        group: groupPage,
        title: tr("Agent 档案", "Agent Profiles"),
        subtitle: tr("管理人格、记忆作用域与双心智预算", "Manage personas, memory isolation & mind budgets"),
        keywords: "profiles persona mind 档案 人格 心智",
        icon: <IconUserCog size={15} />,
        run: () => navigate("#/profiles"),
      },
      {
        id: "nav-audit",
        group: groupPage,
        title: tr("审计日志", "Audit Log"),
        subtitle: tr("查看操作员动作、脱敏参数与执行结果", "Inspect operator actions, redacted inputs & results"),
        keywords: "audit logs 审计 记录",
        icon: <IconShield size={15} />,
        run: () => navigate("#/audit"),
      },
      {
        id: "nav-settings",
        group: groupPage,
        title: tr("设置", "Settings"),
        subtitle: tr("开发者模式开关与界面偏好", "Developer mode and workspace preferences"),
        keywords: "settings developer mode 设置 开发者 模式",
        icon: <IconSliders size={15} />,
        run: () => navigate("#/settings"),
      },
    ];

    const sessionItems: CommandEntry[] = sessions.map((session) => {
      const phase = sessionPhase(session.phase);
      return {
        id: `session-${session.sessionKey}`,
        group: groupSession,
        title: session.sessionKey,
        subtitle: `${session.packageId} · ${session.worldKey}`,
        badge: { label: phase.label, tone: phase.tone },
        keywords: `${session.sessionKey} ${session.packageId} ${session.worldKey} ${session.profileId} ${phase.label}`,
        icon: <IconActivity size={15} />,
        run: () => navigate(`#/sessions/${encodeURIComponent(session.sessionKey)}`),
      };
    });

    const actions: CommandEntry[] = [
      {
        id: "act-lang",
        group: groupAction,
        title: tr("切换语言 (Switch to English)", "Switch Language (切换为中文)"),
        subtitle: tr("在简体中文与 English 界面间切换", "Toggle between English and Simplified Chinese"),
        keywords: "language locale i18n english chinese 语言 英文 中文",
        icon: <IconGlobe size={15} />,
        run: () => {
          toggleLocale();
          onClose();
        },
      },
      {
        id: "act-theme",
        group: groupAction,
        title: tr("切换外观主题", "Cycle Theme"),
        subtitle: tr("在深色、浅色与跟随系统之间切换", "Switch between dark, light, and system themes"),
        keywords: "theme dark light system 主题 深色 浅色",
        icon: <IconMoon size={15} />,
        run: () => {
          onCycleTheme();
          onClose();
        },
      },
      {
        id: "act-rail",
        group: groupAction,
        title: tr("切换侧边导航栏", "Toggle Sidebar"),
        subtitle: tr("展开或收起左侧导航栏以扩大视野", "Expand or collapse the left navigation rail"),
        keywords: "sidebar rail collapse expand 侧边栏 收起 展开",
        icon: <IconPanelLeft size={15} />,
        run: () => {
          onToggleRail();
          onClose();
        },
      },
      ...(onToggleDeveloperMode === undefined
        ? []
        : [
            {
              id: "act-dev-mode",
              group: groupAction,
              title: developerMode
                ? tr("关闭开发者模式", "Disable Developer Mode")
                : tr("开启开发者模式", "Enable Developer Mode"),
              subtitle: developerMode
                ? tr("隐藏 Voxel Atlas、空间蓝图与高级调试工具", "Hide Voxel Atlas, Blueprints & debug tools")
                : tr("显示 Voxel Atlas、空间蓝图、LLM 追踪与 Skill 统计", "Show Voxel Atlas, Blueprints, LLM Trace & Skill Metrics"),
              keywords: "developer mode dev tools 开发者 模式 体素 蓝图",
              icon: <IconSliders size={15} />,
              run: () => {
                onToggleDeveloperMode();
                onClose();
              },
            },
          ]),
    ];

    return [...sessionItems, ...pages, ...actions];
  }, [locale, sessions, developerMode, setupAvailable, onClose, onCycleTheme, onToggleRail, onToggleDeveloperMode]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q.length === 0) return entries;
    return entries.filter(
      (entry) =>
        entry.title.toLowerCase().includes(q) ||
        (entry.subtitle?.toLowerCase().includes(q) ?? false) ||
        entry.keywords.toLowerCase().includes(q)
    );
  }, [entries, query]);

  const safeIndex = filtered.length === 0 ? 0 : Math.min(activeIndex, filtered.length - 1);
  const activeEntry = filtered[safeIndex];
  const activeOptionId = activeEntry === undefined ? undefined : `${listboxId}-${activeEntry.id}`;

  useEffect(() => {
    if (activeEntry === undefined) return;
    const node = optionRefs.current.get(activeEntry.id);
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [activeEntry]);

  return (
    <dialog
      ref={dialogRef}
      className={`modal-dialog ${styles.dialog}`}
      aria-label={tr("命令面板", "Command Palette")}
      onClose={() => {
        if (!unmounting.current && !dialogRef.current?.open) {
          onClose();
        }
      }}
      onMouseDown={(event) => {
        backdropPressed.current = event.target === dialogRef.current;
      }}
      onClick={(event) => {
        if (backdropPressed.current && event.target === dialogRef.current) {
          onClose();
        }
        backdropPressed.current = false;
      }}
    >
      <div className={styles.head}>
        <IconSearch size={16} className="muted" />
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-expanded="true"
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          aria-autocomplete="list"
          className={styles.input}
          placeholder={tr("搜索页面、Session 或快捷操作…", "Search pages, sessions, or actions…")}
          aria-label={tr("搜索命令", "Search commands")}
          value={query}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setActiveIndex(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setActiveIndex((i) => (filtered.length === 0 ? 0 : (i + 1) % filtered.length));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setActiveIndex((i) =>
                filtered.length === 0 ? 0 : (i - 1 + filtered.length) % filtered.length
              );
            } else if (event.key === "Enter") {
              event.preventDefault();
              activeEntry?.run();
            }
          }}
        />
        <kbd>ESC</kbd>
      </div>
      <div id={listboxId} className={styles.list} role="listbox" aria-label={tr("快捷结果", "Command results")}>
        {filtered.length === 0 ? (
          <p className={`${styles.empty} muted`}>
            {tr("没有匹配的页面、Session 或操作。", "No matching pages, sessions, or actions.")}
          </p>
        ) : (
          filtered.map((entry, index) => (
            <button
              key={entry.id}
              id={`${listboxId}-${entry.id}`}
              ref={(node) => {
                if (node === null) {
                  optionRefs.current.delete(entry.id);
                } else {
                  optionRefs.current.set(entry.id, node);
                }
              }}
              type="button"
              role="option"
              aria-selected={index === safeIndex}
              className={styles.item}
              data-active={index === safeIndex ? "true" : undefined}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={entry.run}
            >
              <span className={styles.itemIcon}>{entry.icon}</span>
              <span className={styles.itemCopy}>
                <span className={styles.itemTitle}>{entry.title}</span>
                {entry.subtitle !== undefined && (
                  <span className={`${styles.itemSub} muted`}>{entry.subtitle}</span>
                )}
              </span>
              <span className={styles.itemRight}>
                {entry.badge !== undefined && (
                  <Badge tone={entry.badge.tone} dot>
                    {entry.badge.label}
                  </Badge>
                )}
                <span className={styles.groupTag}>{entry.group}</span>
                <IconArrowUpRight size={13} className="muted" />
              </span>
            </button>
          ))
        )}
      </div>
      <footer className={`${styles.foot} muted`}>
        <span>
          <kbd>↑</kbd> <kbd>↓</kbd> {tr("选择", "Select")} · <kbd>↵</kbd> {tr("执行", "Run")}
        </span>
        <span>Ludens Command Palette</span>
      </footer>
    </dialog>
  );
}

export function CommandPalette({
  open,
  developerMode = false,
  setupAvailable = true,
  onClose,
  onCycleTheme,
  onToggleRail,
  onToggleDeveloperMode,
}: {
  readonly open: boolean;
  readonly developerMode?: boolean;
  readonly setupAvailable?: boolean;
  readonly onClose: () => void;
  readonly onCycleTheme: () => void;
  readonly onToggleRail: () => void;
  readonly onToggleDeveloperMode?: () => void;
}) {
  if (!open) return null;
  return (
    <CommandPaletteDialog
      developerMode={developerMode}
      setupAvailable={setupAvailable}
      onClose={onClose}
      onCycleTheme={onCycleTheme}
      onToggleRail={onToggleRail}
      onToggleDeveloperMode={onToggleDeveloperMode}
    />
  );
}
