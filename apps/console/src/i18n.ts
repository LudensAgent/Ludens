/**
 * Stable message keys for the console shell.
 *
 * Product text stays Chinese-first; later pages add keys here instead of new
 * inline literals, so a locale pack can be introduced without touching layout.
 */

export const messages = {
  "nav.overview": "总览",
  "nav.sessions": "Session",
  "nav.adapters": "适配器",
  "nav.models": "模型",
  "nav.profiles": "档案",
  "nav.audit": "审计",
  "nav.voxelAtlas": "体素地图",
  "nav.blueprints": "空间蓝图",
  "nav.label": "控制台主导航",
  "nav.content": "控制台内容",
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
  "topbar.brandSub": "Observatory",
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
  "error.idempotency_conflict": "相同的幂等键已用于不同请求。",
  "error.idempotency_in_progress": "相同请求仍在处理中，请稍后查看结果。",
  "error.too_many_streams": "事件流数量已达部署上限。",
  "error.voxel_map_not_found": "该 Session 尚无空间体素地图数据。",
  "error.blueprint_not_found": "找不到该空间蓝图，可能已被清理或替换。",
  "error.voxel_map_capacity": "所选区域超过体素加载上限，请缩小选区或调整加载上限。",
  "error.voxel_map_unsupported": "该体素数据库结构不受当前查看器支持。",
  "error.internal_error": "控制面内部错误，请查看服务日志。",
} as const;

export type MessageKey = keyof typeof messages;

export function t(key: MessageKey): string {
  return messages[key];
}
