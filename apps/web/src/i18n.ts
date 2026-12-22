/**
 * Bilingual i18n store (`zh-CN` / `en`) for Ludens Agent Console.
 *
 * Defaults to `zh-CN`, persists user preference in `localStorage`, and exposes
 * a reactive `useLocale()` hook plus `t(key)` and inline `tr(zh, en)` helpers
 * so switching language updates the entire console instantaneously.
 */

import { useSyncExternalStore } from "react";

export type Locale = "zh-CN" | "en";

const LOCALE_STORAGE_KEY = "ludens.console.locale";

const zhMessages = {
  "nav.overview": "总览",
  "nav.setup": "安装向导",
  "nav.sessions": "Session",
  "nav.adapters": "适配器",
  "nav.models": "模型",
  "nav.profiles": "档案",
  "nav.audit": "审计",
  "nav.settings": "设置",
  "nav.voxelAtlas": "Voxel Atlas",
  "nav.blueprints": "空间蓝图",
  "nav.evaluation": "得分分析",
  "nav.label": "主导航",
  "nav.content": "主内容",
  "nav.group.observe": "工作台",
  "nav.group.tools": "工具",
  "nav.group.configure": "配置",
  "nav.group.system": "系统",
  "nav.collapseRail": "收起侧边栏",
  "nav.expandRail": "展开侧边栏",
  "nav.newSession": "新建 Session",
  "nav.newProfile": "新建档案",
  "topbar.breadcrumb": "当前位置",
  "topbar.openCommand": "打开命令面板",
  "topbar.commandPlaceholder": "搜索页面或 Session…",
  "topbar.brandSub": "",
  "topbar.switchLang": "切换语言",
  "theme.label": "外观主题",
  "theme.system": "跟随系统",
  "theme.light": "浅色",
  "theme.dark": "深色",

  "connection.idle": "未连接",
  "connection.connecting": "连接中",
  "connection.open": "已连接",
  "connection.reconnecting": "重连中",
  "connection.gap": "补读中",
  "connection.unauthorized": "凭据失效",
  "connection.failed": "连接失败",
  "mode.local": "本地无鉴权模式",
  "mode.token": "已使用 token 登录",
  "action.signOut": "退出登录",

  "gate.title": "正在连接控制面",
  "gate.checking": "检查本地控制面是否可用…",
  "gate.retry": "重试",

  "login.eyebrow": "Ludens 控制台",
  "login.title": "使用控制台 token 登录",
  "login.hintPrefix": "首次启动的 token 位于部署数据目录下的",
  "login.hintSuffix": "。凭据只保存在本页内存中，刷新后需要重新登录。",
  "login.token": "控制台 token",
  "login.submit": "登录",
  "login.busy": "正在连接…",
  "login.empty": "请输入控制台 token。",
  "login.note": "控制面默认只监听本机。远程访问需要 TLS 反向代理，不在当前版本范围内。",
  "login.enteringTitle": "正在进入控制台",
  "login.enteringDescription": "正在返回登录前请求的页面。",

  "notFound.title": "页面未找到",
  "notFound.description": "请从左侧菜单选择一个页面。",
  "notFound.back": "返回总览",

  "error.network": "无法连接控制面。请确认 ludens serve 已启动，并检查端口。",
  "error.unauthorized": "Token 不正确。请检查后重试。",
  "error.invalid_response": "控制面返回了不符合合同的数据，请检查版本是否匹配。",
  "error.host_not_allowed": "控制面只允许本机 Host 访问。请从 127.0.0.1 或 localhost 打开控制台。",
  "error.session_not_found": "找不到该 Session，可能已被删除。",
  "error.session_not_live": "该 Session 当前没有活动运行时。",
  "error.invalid_phase": "当前 Session 状态不允许此操作。",
  "error.invalid_transition": "Session 状态不允许此转换。",
  "error.run_active": "该 Session 正在执行 Run，请稍后再试。",
  "error.no_active_run": "当前没有可中断的 Run。",
  "error.invalid_input": "输入不符合服务端校验要求。",
  "error.revision_conflict": "数据已被其他操作修改，请重新加载后再对照修改。",
  "error.already_exists": "同名对象已存在。",
  "error.profile_in_use": "该档案仍被 Session 或 Session 配置引用，无法删除。",
  "error.provider_in_use": "该 Provider 仍被档案引用，无法删除。",
  "error.provider_not_found": "找不到该 Provider。",
  "error.profile_not_found": "找不到该档案。",
  "error.package_not_found": "目录中找不到该游戏包。",
  "error.package_not_enabled": "该游戏包尚未启用，无法用于新建 Session。",
  "error.sessions_active": "仍有 Session 引用该包，请先停止相关 Session。",
  "error.gate_timeout": "部署闸门等待超时，请稍后重试。",
  "error.invalid_limit": "分页参数不合法。",
  "error.invalid_cursor": "分页游标不合法，请重新加载列表。",
  "error.idempotency_key_required": "写操作请求缺少 Idempotency-Key 请求头，请刷新页面后重试。",
  "error.idempotency_conflict": "相同的幂等键已用于不同请求。",
  "error.idempotency_in_progress": "相同请求仍在处理中，请稍后查看结果。",
  "error.not_found": "请求的资源不存在。",
  "error.plugin_not_found": "找不到该适配器插件或安装任务。",
  "error.setup_unavailable": "当前服务未开启安装向导接口，请使用 setup 模式启动。",
  "error.invalid_body": "请求体格式无效。",
  "error.invalid_json": "请求体不是有效的 JSON。",
  "error.payload_too_large": "请求体超过服务端允许的最大体积。",
  "error.unsupported_media_type": "请求头 Content-Type 不受支持。",
  "error.invalid_ticket": "事件流订阅票据无效或已过期。",
  "error.stream_scope_denied": "无权订阅所请求的 Session 事件流。",
  "error.run_start_failed": "启动 Run 失败，请检查 Session 状态与服务日志。",
  "error.run_interrupt_failed": "中断 Run 失败，请重试或查看服务日志。",
  "error.external_signals_disabled": "外部信号通道当前未启用。",
  "error.too_many_streams": "事件流数量已达部署上限。",
  "error.voxel_map_not_found": "该 Session 尚无空间体素地图数据。",
  "error.blueprint_not_found": "找不到该空间蓝图，可能已被清理或替换。",
  "error.blueprints_unsupported": "该 Session 使用的游戏适配器未启用空间蓝图功能。",
  "error.voxel_map_capacity": "所选区域超过体素加载上限，请缩小选区或调整加载上限。",
  "error.voxel_map_unsupported": "该体素数据库结构不受当前查看器支持。",
  "error.session_running": "该 Session 当前正在运行，请先停止后再执行此操作。",
  "error.maintenance_in_progress": "该 Session 正在执行备份、回滚或迁移操作，请稍候完成。",
  "error.shared_memory_in_use": "该 Session 使用的共享记忆分区正被其他运行中的 Session 占用，请先停止相关 Session 或勾选仅恢复会话数据。",
  "error.downgrade_requires_rollback": "不支持直接向旧版本降级，请从历史备份执行「回滚」。",
  "error.adapter_version_missing": "所需的适配器版本未安装在本地，请先在适配器页面重新安装该版本。",
  "error.adapter_version_not_enabled": "目标适配器版本尚未启用，请先在适配器页面启用后再试。",
  "error.host_incompatible": "该适配器版本与当前 Ludens 主程序版本不兼容，请先升级 Ludens 或选择兼容的适配器版本。",
  "error.integrity_failed": "备份完整性校验失败（文件缺失或校验和不匹配），已中止恢复以保护当前数据。",
  "error.evaluation_failed": "评分评估失败",
  "error.evaluation_invalid": "适配器返回的评分报告不符合契约规范。",
  "error.not_supported": "当前适配器不支持该能力。",
  "error.internal_error": "控制面内部错误，请查看服务日志。",
} as const;

export type MessageKey = keyof typeof zhMessages;

const enMessages: Readonly<Record<MessageKey, string>> = {
  "nav.overview": "Overview",
  "nav.setup": "Setup Wizard",
  "nav.sessions": "Sessions",
  "nav.adapters": "Adapters",
  "nav.models": "Models",
  "nav.profiles": "Profiles",
  "nav.audit": "Audit",
  "nav.settings": "Settings",
  "nav.voxelAtlas": "Voxel Atlas",
  "nav.blueprints": "Blueprints",
  "nav.evaluation": "Score Analyzer",
  "nav.label": "Primary Navigation",
  "nav.content": "Main Content",
  "nav.group.observe": "Workspace",
  "nav.group.tools": "Tools",
  "nav.group.configure": "Configure",
  "nav.group.system": "System",
  "nav.collapseRail": "Collapse sidebar",
  "nav.expandRail": "Expand sidebar",
  "nav.newSession": "New Session",
  "nav.newProfile": "New Profile",
  "topbar.breadcrumb": "Breadcrumb",
  "topbar.openCommand": "Open Command Palette",
  "topbar.commandPlaceholder": "Search pages or sessions…",
  "topbar.brandSub": "",
  "topbar.switchLang": "Switch language",
  "theme.label": "Theme",
  "theme.system": "System",
  "theme.light": "Light",
  "theme.dark": "Dark",

  "connection.idle": "Disconnected",
  "connection.connecting": "Connecting",
  "connection.open": "Connected",
  "connection.reconnecting": "Reconnecting",
  "connection.gap": "Catching up",
  "connection.unauthorized": "Unauthorized",
  "connection.failed": "Connection failed",
  "mode.local": "Local mode (no auth)",
  "mode.token": "Signed in with token",
  "action.signOut": "Sign out",

  "gate.title": "Connecting to Control Plane",
  "gate.checking": "Checking local control plane availability…",
  "gate.retry": "Retry",

  "login.eyebrow": "Ludens Agent",
  "login.title": "Sign in with access token",
  "login.hintPrefix": "The first-run token is stored in your data directory at",
  "login.hintSuffix": ". Credentials stay in page memory only and clear on refresh.",
  "login.token": "Access token",
  "login.submit": "Sign in",
  "login.busy": "Connecting…",
  "login.empty": "Please enter the access token.",
  "login.note": "The control plane listens on localhost by default. Remote access requires a TLS reverse proxy.",
  "login.enteringTitle": "Entering Workspace",
  "login.enteringDescription": "Returning to the page you requested.",

  "notFound.title": "Page Not Found",
  "notFound.description": "Choose a page from the sidebar.",
  "notFound.back": "Back to Overview",

  "error.network": "Cannot reach the control plane. Make sure Ludens is running and check the port.",
  "error.unauthorized": "Invalid token. Please verify and try again.",
  "error.invalid_response": "Control plane returned an unexpected response schema.",
  "error.host_not_allowed": "Control plane only accepts local hosts. Open from 127.0.0.1 or localhost.",
  "error.session_not_found": "Session not found; it may have been deleted.",
  "error.session_not_live": "This session does not have an active runtime.",
  "error.invalid_phase": "This action is not allowed in the current session phase.",
  "error.invalid_transition": "Session state transition is not permitted.",
  "error.run_active": "A run is currently executing in this session. Try again shortly.",
  "error.no_active_run": "There is no active run to interrupt.",
  "error.invalid_input": "Input failed server validation.",
  "error.revision_conflict": "Resource was modified elsewhere. Reload and review before retrying.",
  "error.already_exists": "An item with this identifier already exists.",
  "error.profile_in_use": "Profile is still referenced by a session and cannot be deleted.",
  "error.provider_in_use": "Provider is still referenced by a profile and cannot be deleted.",
  "error.provider_not_found": "Provider not found.",
  "error.profile_not_found": "Profile not found.",
  "error.package_not_found": "Game adapter package not found in catalog.",
  "error.package_not_enabled": "Adapter package is not enabled yet.",
  "error.sessions_active": "Active sessions still reference this package. Stop them first.",
  "error.gate_timeout": "Operation gate timed out. Please retry.",
  "error.invalid_limit": "Invalid pagination limit.",
  "error.invalid_cursor": "Invalid pagination cursor. Reload the list.",
  "error.idempotency_key_required": "State-changing request is missing an Idempotency-Key header. Refresh and retry.",
  "error.idempotency_conflict": "Idempotency key was already used with a different request.",
  "error.idempotency_in_progress": "An identical request is still in progress.",
  "error.not_found": "Requested resource was not found.",
  "error.plugin_not_found": "Adapter plugin or install operation was not found.",
  "error.setup_unavailable": "Setup wizard routes are not enabled on this server. Start in setup mode.",
  "error.invalid_body": "Request payload format is invalid.",
  "error.invalid_json": "Request payload is not valid JSON.",
  "error.payload_too_large": "Request payload exceeds the server size limit.",
  "error.unsupported_media_type": "Unsupported Content-Type header.",
  "error.invalid_ticket": "Event stream ticket is invalid or expired.",
  "error.stream_scope_denied": "Not permitted to subscribe to the requested session stream.",
  "error.run_start_failed": "Failed to start Run. Check session state and server logs.",
  "error.run_interrupt_failed": "Failed to interrupt Run. Retry or check server logs.",
  "error.external_signals_disabled": "External signal channel is disabled.",
  "error.too_many_streams": "Maximum concurrent event streams reached.",
  "error.voxel_map_not_found": "No spatial voxel map data found for this session.",
  "error.blueprint_not_found": "Spatial blueprint not found.",
  "error.blueprints_unsupported": "Spatial blueprints are not enabled for this session's game adapter.",
  "error.voxel_map_capacity": "Selected region exceeds voxel capacity. Narrow the selection.",
  "error.voxel_map_unsupported": "Unsupported voxel database schema for this viewer.",
  "error.session_running": "This Session is currently running. Stop it first before proceeding.",
  "error.maintenance_in_progress": "A backup, restore, or migration is already in progress for this Session.",
  "error.shared_memory_in_use": "The shared memory partition is currently in use by another running Session. Stop it first or restore session-local data only.",
  "error.downgrade_requires_rollback": "Direct downgrade is not supported. Roll back from a pre-upgrade backup instead.",
  "error.adapter_version_missing": "The required adapter version is not installed locally. Reinstall it on the Adapters page first.",
  "error.adapter_version_not_enabled": "The target adapter version is not enabled yet. Enable it on the Adapters page first.",
  "error.host_incompatible": "This adapter version is incompatible with the current Ludens host version. Update Ludens or pick a compatible adapter version.",
  "error.integrity_failed": "Backup integrity verification failed (missing file or checksum mismatch). Restore aborted to protect current data.",
  "error.evaluation_failed": "Evaluation failed",
  "error.evaluation_invalid": "Adapter produced an invalid evaluation report.",
  "error.not_supported": "This capability is not supported by the current adapter.",
  "error.internal_error": "Internal control plane error. Check server logs.",
};

/** Backwards-compatible default Chinese dictionary export. */
export const messages = zhMessages;

function readInitialLocale(): Locale {
  try {
    const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === "en" || saved === "zh-CN") {
      return saved;
    }
  } catch {
    // Ignore storage errors in restricted environments.
  }
  return "zh-CN";
}

let currentLocale: Locale = readInitialLocale();
const listeners = new Set<() => void>();

function applyDocumentLang(locale: Locale): void {
  if (typeof document !== "undefined") {
    document.documentElement.lang = locale;
  }
}

applyDocumentLang(currentLocale);

export function getLocale(): Locale {
  return currentLocale;
}

export function setLocale(next: Locale): void {
  if (next === currentLocale) return;
  currentLocale = next;
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, next);
  } catch {
    // Ignore storage errors.
  }
  applyDocumentLang(next);
  for (const listener of listeners) {
    listener();
  }
}

export function toggleLocale(): Locale {
  const next: Locale = currentLocale === "zh-CN" ? "en" : "zh-CN";
  setLocale(next);
  return next;
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale, getLocale);
}

export function t(key: MessageKey): string {
  return currentLocale === "en" ? enMessages[key] : zhMessages[key];
}

/** Inline bilingual helper for page-level copy. */
export function tr(zh: string, en: string): string {
  return currentLocale === "en" ? en : zh;
}
