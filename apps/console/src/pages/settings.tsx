import { useState } from "react";
import { describeApiError } from "@ludensagent/console/api/errors";
import { setLocale, tr, useLocale } from "@ludensagent/console/i18n";
import {
  IconAlert,
  IconArrowUpRight,
  IconBlueprint,
  IconCube,
  IconGlobe,
  IconMonitor,
  IconMoon,
  IconRefresh,
  IconSparkles,
  IconSun,
} from "@ludensagent/console/icons";
import { useToast } from "@ludensagent/console/toast";
import { Badge, PageHeader } from "@ludensagent/console/ui";
import styles from "./settings.module.css";

export type ThemePreference = "light" | "dark" | "system";

export function SettingsPage({
  developerMode,
  onSetDeveloperMode,
  theme,
  onSetTheme,
  setupConfigured = false,
  setupMockMode = false,
  onResetMockSetup,
}: {
  readonly developerMode: boolean;
  readonly onSetDeveloperMode: (enabled: boolean) => void;
  readonly theme: ThemePreference;
  readonly onSetTheme: (theme: ThemePreference) => void;
  readonly setupConfigured?: boolean;
  readonly setupMockMode?: boolean;
  readonly onResetMockSetup?: () => Promise<void>;
}) {
  const locale = useLocale();
  const toast = useToast();
  const [resetting, setResetting] = useState(false);

  const toggleDeveloperMode = () => {
    const next = !developerMode;
    onSetDeveloperMode(next);
    toast.push(
      next
        ? tr(
            "已开启开发者模式：已解锁体素地图、空间蓝图、LLM 追踪与 Skill 调试",
            "Developer Mode enabled: unlocked Voxel Atlas, Blueprints, LLM Trace & Skill Metrics"
          )
        : tr(
            "已关闭开发者模式：已隐藏高级调试工具与配置开关",
            "Developer Mode disabled: advanced diagnostic tools hidden"
          ),
      "info"
    );
  };

  return (
    <div className={`${styles.settings} stack view-enter`}>
      <PageHeader
        title={tr("设置", "Settings")}
        description={tr(
          "管理本机控制台语言、主题偏好与高级调试工具开关。设置仅保存在当前浏览器。",
          "Manage language, appearance, and developer diagnostic switches. Stored locally in this browser."
        )}
      />

      <section className={`panel ${styles.section}`} aria-label={tr("开发者模式", "Developer Mode")}>
        <div className={styles.settingRow}>
          <div className={styles.settingCopy}>
            <div className={styles.settingTitleRow}>
              <h2>{tr("开发者模式", "Developer Mode")}</h2>
              <Badge tone={developerMode ? "positive" : "neutral"} dot>
                {developerMode ? tr("已开启", "Enabled") : tr("已关闭", "Disabled")}
              </Badge>
            </div>
            <p className="muted" style={{ fontSize: "0.9rem" }}>
              {tr(
                "开启后将解锁体素地图、空间蓝图、LLM 追踪调试记录、STEH 指标以及 Skill 异常统计等高级排障功能与配置开关。",
                "Unlocks Voxel Atlas, Spatial Blueprints, LLM Trace logs, STEH telemetry, and Skill failure metrics."
              )}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={developerMode}
            aria-label={tr("开发者模式", "Developer Mode")}
            className={styles.switch}
            onClick={toggleDeveloperMode}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.featureList}>
          <div className={styles.featureItem}>
            <div className={styles.featureHead}>
              <IconCube size={16} />
              <span>{tr("体素地图（Voxel Atlas）", "Voxel Atlas")}</span>
            </div>
            <p className={styles.featureDesc}>
              {tr(
                "三维检视 Session 的空间体素记忆切片、区块观测范围、事实标记与寻路模拟。",
                "Inspect 3D voxel spatial memory slices, observed chunk bounds, fact pins, and pathfinding."
              )}
            </p>
            {developerMode && (
              <div className={styles.featureAction}>
                <a className="button sm text" href="#/voxel-atlas">
                  <span>{tr("打开体素地图", "Open Voxel Atlas")}</span>
                  <IconArrowUpRight size={13} />
                </a>
              </div>
            )}
          </div>

          <div className={styles.featureItem}>
            <div className={styles.featureHead}>
              <IconBlueprint size={16} />
              <span>{tr("空间蓝图（Spatial Blueprints）", "Spatial Blueprints")}</span>
            </div>
            <p className={styles.featureDesc}>
              {tr(
                "检视三维建造蓝图、分阶段施工对账、材料缺口及异步蓝图设计任务。",
                "Inspect 3D construction blueprints, staged reconciliation, material deltas, and design jobs."
              )}
            </p>
            {developerMode && (
              <div className={styles.featureAction}>
                <a className="button sm text" href="#/blueprints">
                  <span>{tr("打开空间蓝图", "Open Blueprints")}</span>
                  <IconArrowUpRight size={13} />
                </a>
              </div>
            )}
          </div>

          <div className={styles.featureItem}>
            <div className={styles.featureHead}>
              <IconSparkles size={16} />
              <span>{tr("LLM 追踪与调试记录", "LLM Trace & Diagnostics")}</span>
            </div>
            <p className={styles.featureDesc}>
              {tr(
                "在新建与编辑 Session 时配置 debug.llmTrace 开关，并解锁观察台「LLM 追踪」分栏与 STEH 指标。",
                "Configure debug.llmTrace on sessions and unlock full prompt/response inspection and STEH telemetry."
              )}
            </p>
            {developerMode && (
              <div className={styles.featureAction}>
                <a className="button sm text" href="#/sessions">
                  <span>{tr("前往 Session 查看", "View Sessions")}</span>
                  <IconArrowUpRight size={13} />
                </a>
              </div>
            )}
          </div>

          <div className={styles.featureItem}>
            <div className={styles.featureHead}>
              <IconAlert size={16} />
              <span>{tr("Skill 调试与异常统计", "Skill Metrics & Diagnostics")}</span>
            </div>
            <p className={styles.featureDesc}>
              {tr(
                "在新建与编辑 Session 时配置 debug.skillMetrics 开关，并解锁「Skill 异常统计」失败率与错误明细。",
                "Configure debug.skillMetrics on sessions and unlock per-skill failure rate breakdowns."
              )}
            </p>
            {developerMode && (
              <div className={styles.featureAction}>
                <a className="button sm text" href="#/sessions">
                  <span>{tr("前往 Session 查看", "View Sessions")}</span>
                  <IconArrowUpRight size={13} />
                </a>
              </div>
            )}
          </div>
        </div>
      </section>

      <section className={`panel ${styles.section}`} aria-label={tr("外观与常规", "Appearance & General")}>
        <div className={styles.settingRow}>
          <div className={styles.settingCopy}>
            <div className={styles.settingTitleRow}>
              <IconGlobe size={16} />
              <h2>{tr("界面语言", "Language")}</h2>
            </div>
            <p className="muted" style={{ fontSize: "0.9rem" }}>
              {tr(
                "随时在简体中文与 English 之间切换，也可点击顶部导航栏的一键切换按钮。",
                "Switch between Simplified Chinese and English anytime here or from the top bar."
              )}
            </p>
          </div>
          <div className="segmented" role="group" aria-label={tr("语言选择", "Language Selection")}>
            <button
              type="button"
              aria-pressed={locale === "zh-CN"}
              onClick={() => setLocale("zh-CN")}
            >
              简体中文
            </button>
            <button
              type="button"
              aria-pressed={locale === "en"}
              onClick={() => setLocale("en")}
            >
              English
            </button>
          </div>
        </div>

        <hr className={styles.divider} />

        <div className={styles.settingRow}>
          <div className={styles.settingCopy}>
            <h2>{tr("外观主题", "Appearance")}</h2>
            <p className="muted" style={{ fontSize: "0.9rem" }}>
              {tr(
                "选择控制台配色方案，或跟随操作系统深浅色自动切换。",
                "Choose the console color scheme or follow your OS preference."
              )}
            </p>
          </div>
          <div className="segmented" role="group" aria-label={tr("主题选择", "Theme Selection")}>
            <button
              type="button"
              aria-pressed={theme === "light"}
              onClick={() => onSetTheme("light")}
            >
              <IconSun size={13} />
              <span>{tr("浅色", "Light")}</span>
            </button>
            <button
              type="button"
              aria-pressed={theme === "dark"}
              onClick={() => onSetTheme("dark")}
            >
              <IconMoon size={13} />
              <span>{tr("深色", "Dark")}</span>
            </button>
            <button
              type="button"
              aria-pressed={theme === "system"}
              onClick={() => onSetTheme("system")}
            >
              <IconMonitor size={13} />
              <span>{tr("跟随系统", "System")}</span>
            </button>
          </div>
        </div>

        {!setupConfigured && (
          <>
            <hr className={styles.divider} />

            <div className={styles.settingRow}>
              <div className={styles.settingCopy}>
                <div className={styles.settingTitleRow}>
                  <h2>{tr("可视化安装向导", "Visual Setup Wizard")}</h2>
                  <Badge tone="warning">{tr("尚未完成初始化", "Not Configured")}</Badge>
                </div>
                <p className="muted" style={{ fontSize: "0.9rem" }}>
                  {tr(
                    "完成适配器、模型接口与首个 Agent 档案配置后，安装向导将自动关闭；后续可在适配器、模型、档案页分别管理。",
                    "Once adapter, model provider, and initial profile are configured, the wizard closes automatically."
                  )}
                </p>
              </div>
              <a className="button primary sm" href="#/setup">
                <IconSparkles size={14} />
                <span>{tr("继续安装向导", "Continue Setup")}</span>
              </a>
            </div>
          </>
        )}

        {setupConfigured && setupMockMode && onResetMockSetup !== undefined && (
          <>
            <hr className={styles.divider} />

            <div className={styles.settingRow}>
              <div className={styles.settingCopy}>
                <div className={styles.settingTitleRow}>
                  <h2>{tr("初始化已完成", "Setup Complete")}</h2>
                  <Badge tone="positive" dot>{tr("已就绪", "Ready")}</Badge>
                </div>
                <p className="muted" style={{ fontSize: "0.9rem" }}>
                  {tr(
                    "当前处于 UI 演示模式，已配置实例无法再次进入安装向导。如需重新体验首次安装流程，可点击右侧重置演示数据。",
                    "Running in UI preview mode. Reset demo state to replay first-run setup."
                  )}
                </p>
              </div>
              <button
                type="button"
                className="button sm"
                disabled={resetting}
                onClick={() => {
                  setResetting(true);
                  void onResetMockSetup()
                    .then(() =>
                      toast.push(
                        tr("已重置演示环境，返回安装向导", "Demo state reset; returning to Setup Wizard"),
                        "info"
                      )
                    )
                    .catch((err) =>
                      toast.push(
                        `${tr("重置失败", "Reset failed")}: ${describeApiError(err)}`,
                        "critical"
                      )
                    )
                    .finally(() => setResetting(false));
                }}
              >
                <IconRefresh size={13} />
                <span>
                  {resetting
                    ? tr("重置中…", "Resetting…")
                    : tr("重置演示并重走安装", "Reset Demo & Replay Setup")}
                </span>
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
