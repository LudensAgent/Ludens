/**
 * Global Command Palette (`Ctrl+K` / `Cmd+K`).
 *
 * Provides instant keyboard-first navigation to views, active Sessions, and
 * shell actions with accessible combobox semantics, backdrop pointer-down
 * guard, and focus restoration back to the triggering control on close.
 */

import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { SessionStateView } from "@ludensagent/control-plane/api-types";
import { useConsole } from "@ludensagent/console/console-context";
import {
  IconActivity,
  IconBlueprint,
  IconArrowUpRight,
  IconCpu,
  IconCube,
  IconDashboard,
  IconMoon,
  IconPanelLeft,
  IconPlus,
  IconPuzzle,
  IconSearch,
  IconShield,
  IconUserCog,
} from "@ludensagent/console/icons";
import { sessionPhase } from "@ludensagent/console/pages/session-selectors";
import { Badge } from "@ludensagent/console/ui";
import styles from "./command-palette.module.css";

interface CommandEntry {
  readonly id: string;
  readonly group: "页面" | "Session" | "操作";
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
  onClose,
  onCycleTheme,
  onToggleRail,
}: {
  readonly onClose: () => void;
  readonly onCycleTheme: () => void;
  readonly onToggleRail: () => void;
}) {
  const { api } = useConsole();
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

    const pages: CommandEntry[] = [
      {
        id: "nav-overview",
        group: "页面",
        title: "总览仪表盘",
        subtitle: "当前 Session 概览、Token 缓存与 Run 耗时",
        keywords: "overview dashboard 总览 首页",
        icon: <IconDashboard size={15} />,
        run: () => navigate("#/overview"),
      },
      {
        id: "nav-sessions",
        group: "页面",
        title: "Session 列表",
        subtitle: "查看并进入所有自主 Session 观察台",
        keywords: "sessions list 会话 观察台",
        icon: <IconActivity size={15} />,
        run: () => navigate("#/sessions"),
      },
      {
        id: "nav-new-session",
        group: "页面",
        title: "新建 Session",
        subtitle: "配置档案、游戏适配器与运行约束",
        keywords: "new create session 新建 创建",
        icon: <IconPlus size={15} />,
        run: () => navigate("#/sessions/new"),
      },
      {
        id: "nav-voxel-atlas",
        group: "页面",
        title: "体素地图",
        subtitle: "查看 Session 的三维空间体素记忆、事实标记与红石寻路模拟",
        keywords: "voxel atlas map 3d spatial tools 体素 地图 空间 工具",
        icon: <IconCube size={15} />,
        run: () => navigate("#/voxel-atlas"),
      },
      {
        id: "nav-blueprints",
        group: "页面",
        title: "空间蓝图",
        subtitle: "查看三维蓝图、施工对账与设计任务",
        keywords: "blueprints spatial studio schematic tools 空间 蓝图 施工 阶段 工具",
        icon: <IconBlueprint size={15} />,
        run: () => navigate("#/blueprints"),
      },
      {
        id: "nav-adapters",
        group: "页面",
        title: "适配器管理",
        subtitle: "游戏包安装、预检、启用与卸载",
        keywords: "adapters packages 适配器 游戏包",
        icon: <IconPuzzle size={15} />,
        run: () => navigate("#/adapters"),
      },
      {
        id: "nav-models",
        group: "页面",
        title: "模型 Provider",
        subtitle: "配置大模型接口地址、密钥与连接检查",
        keywords: "models providers llm 模型",
        icon: <IconCpu size={15} />,
        run: () => navigate("#/models"),
      },
      {
        id: "nav-profiles",
        group: "页面",
        title: "Agent 档案",
        subtitle: "管理人格、记忆作用域与双心智预算",
        keywords: "profiles persona mind 档案 人格 心智",
        icon: <IconUserCog size={15} />,
        run: () => navigate("#/profiles"),
      },
      {
        id: "nav-audit",
        group: "页面",
        title: "审计日志",
        subtitle: "查看操作员动作、脱敏参数与执行结果",
        keywords: "audit logs 审计 记录",
        icon: <IconShield size={15} />,
        run: () => navigate("#/audit"),
      },
    ];

    const sessionItems: CommandEntry[] = sessions.map((session) => {
      const phase = sessionPhase(session.phase);
      return {
        id: `session-${session.sessionKey}`,
        group: "Session",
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
        id: "act-theme",
        group: "操作",
        title: "切换外观主题",
        subtitle: "在深色、浅色与跟随系统之间切换",
        keywords: "theme dark light system 主题 深色 浅色",
        icon: <IconMoon size={15} />,
        run: () => {
          onCycleTheme();
          onClose();
        },
      },
      {
        id: "act-rail",
        group: "操作",
        title: "切换侧边导航栏",
        subtitle: "展开或收起左侧导航栏以扩大视野",
        keywords: "sidebar rail collapse expand 侧边栏 收起 展开",
        icon: <IconPanelLeft size={15} />,
        run: () => {
          onToggleRail();
          onClose();
        },
      },
    ];

    return [...sessionItems, ...pages, ...actions];
  }, [sessions, onClose, onCycleTheme, onToggleRail]);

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
      aria-label="命令面板"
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
          placeholder="搜索页面、Session 或快捷操作…"
          aria-label="搜索命令"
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
      <div id={listboxId} className={styles.list} role="listbox" aria-label="快捷结果">
        {filtered.length === 0 ? (
          <p className={`${styles.empty} muted`}>没有匹配的页面、Session 或操作。</p>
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
          <kbd>↑</kbd> <kbd>↓</kbd> 选择 · <kbd>↵</kbd> 执行
        </span>
        <span>Ludens Command Palette</span>
      </footer>
    </dialog>
  );
}

export function CommandPalette({
  open,
  onClose,
  onCycleTheme,
  onToggleRail,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onCycleTheme: () => void;
  readonly onToggleRail: () => void;
}) {
  if (!open) return null;
  return (
    <CommandPaletteDialog
      onClose={onClose}
      onCycleTheme={onCycleTheme}
      onToggleRail={onToggleRail}
    />
  );
}
