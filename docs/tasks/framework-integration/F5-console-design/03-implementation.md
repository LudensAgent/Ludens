# 03 前端实现

从 F5 技术约定 和 F4 REST / SSE 开始。浏览器消费控制面的数据视图和操作能力。前端负责呈现、输入校验、请求状态和布局；控制面负责授权、权威状态和操作结果。

## 工程与路由

- `apps/console` 使用 Vite、React 18、TypeScript 严格模式和 CSS Modules。开发时 `server.proxy` 将 `/api` 转发到 `http://127.0.0.1:7777`。生产输出 `apps/console/dist`，由 F4 同源托管。API 使用相对地址。
- 实现时将 `apps/console` 登记为工作区包。该包提供 `dev`、`build`、`typecheck`、`test` 四个脚本，分别运行 Vite 开发服务、生产构建、独立 TypeScript 检查和 Vitest。Vite 构建与类型检查分别执行。
- 浏览器入口下的常驻外壳负责菜单、连接状态和右侧视图。路由采用简单 hash 路由，支持直达、刷新和浏览器前进后退。标题和导航标签使用中文文案键，原始状态码保留用于诊断。
- 为页面划分本地表单和弹层状态，为运行事实建立 SSE 外部 store。复用有一致语义的表格、状态标签、字段错误与确认框。新增页面的数据适配保留在页面附近。

| 路由 | 右侧视图 |
| --- | --- |
| `#/login` | Token 登录 |
| `#/overview` | 总览，默认入口 |
| `#/adapters`、`#/adapters/:packageId` | 适配器列表与详情抽屉 |
| `#/models` | 模型 Provider |
| `#/profiles`、`#/profiles/:profileId` | 档案列表与详情 |
| `#/sessions`、`#/sessions/new`、`#/sessions/:key` | Session 列表、创建向导和观察台 |
| `#/audit` | 审计 |

详情 ID 的路径段编码和解码失败须有明确错误页。Session 子标签和历史 Run 的直接链接可使用 hash 内的查询参数。登录前的返回目标只接受控制台已知路由。

建议的首批目录与职责如下。按实现增长拆分，复用现有的工作区命令和工具链。

```text
apps/console/
  index.html
  vite.config.ts
  src/
    app/                  # Shell, route matching and authenticated entry
    api/api.ts            # Typed REST boundary
    stream/sse-store.ts   # EventSource, reconnect, cursor and recovery
    pages/                # Overview, adapters, models, profiles, sessions, audit
    components/           # Shared UI with consistent interaction semantics
    styles/               # Theme tokens and base styles
  test/
```

[Vite CSS Modules 与 TypeScript](https://vite.dev/guide/features) · [Vite 开发代理](https://vite.dev/config/server-options.html#server-proxy)

## 鉴权与 REST

| 环节 | 实现约定 |
| --- | --- |
| 会话凭据 | 控制台 token 参与 Bearer 鉴权。首版将其保存在页面内存，刷新后重新登录。退出或确认凭据失效时清理 token、stream、受保护缓存与表单中的密钥，并返回登录。凭据与 SSE ticket 均排除出路由、布局持久化、可复制诊断和客户端日志。 |
| 类型边界 | `api.ts` 使用 `@ludens/control-plane/api-types` 的类型导入。对外部 JSON 在所属边界校验用于渲染和操作的字段，随后将已验证视图交给组件。业务失败按 `error.code` 映射文案，详情使用服务端脱敏信息。 |
| 分页与取消 | 游标按服务端原值传递。变更筛选或目标时重置对应查询。离开页面时取消过期读取，保留已受理写操作的跟踪。 |
| 写操作 | 同一操作被重复提交或网络结果未知时沿用同一 `Idempotency-Key`，明确发起新操作时生成新 key。请求发出后展示处理中，按返回事实和 SSE / REST 结果更新实体数据。 |
| 密钥与冲突 | 显示服务端提供的掩码，掩码仅作占位。填写新值时按契约提交。档案提交携带读取时的 revision，遇到冲突时重新读取并比较，保留用户文本供重新应用。 |

首次启动的 token 路径和 SSE 鉴权依据 F4 §5。宽泛的浏览器网络错误只代表连接或响应状态未知，UI 可显示重连或复查入口。业务操作成功的判断来自相应资源状态或执行结果。

## SSE、恢复和渲染

1. 用已鉴权的 `POST /api/v1/stream-ticket` 获取短期、一次性票据，按 F4 实际发布的票据传递方式建立 EventSource。请求全局事件和当前视图所需的 Session 列表，保留最近一次有效事件的 ID。
2. 分离连接状态和游戏运行状态。连接断开时标记现有视图可能过期，保留最后可靠快照。遇到票据失效、重连或订阅切换时关闭旧 EventSource，取新票据，再通过 F4 支持的 `since` 从已处理的事件位置继续。同一 EventSource 实例的自动重连方式须与一次性票据约定一致。
3. 已知事件在边界解析后按类型归并。用服务端事件 ID 对重放去重。包操作按 `operationId` 跟踪，执行按 `executionId` 与序号更新，Run 按 Session 和 Run ID 关联。特殊值、未报告字段和未知状态保留为未知。
4. 收到 `gap` 时进入「正在补读」状态，从 REST 重取当前页面依赖的资源。包详情、Session 摘要、Run、执行和世界等资源使用各自接口。刷新前过期的结果不得覆盖当前视图。仅在合同支持明确排序时，用序号或快照边界合并补读期间的事件。缺失且无法补读的历史保留缺口或「未知」，当前数据与可获得的历史分别呈现。
5. 用 `useSyncExternalStore` 订阅缓存的不可变快照，稳定 `subscribe` 与 `getSnapshot`。只为变化的数据发布新快照。清理连接、重连计时器、订阅和被替换的请求，限制每个 Session 保留的详细 Run 数，历史依靠游标获取。高频 Run 时间线使用虚拟滚动或等效的有界挂载。

[React useSyncExternalStore](https://react.dev/reference/react/useSyncExternalStore) · F4 §4

### 从控制面到页面

| 页面事实 | REST 初始来源 | SSE 更新或补读依据 |
| --- | --- | --- |
| 连接、适配器与闸门 | `/health`、`/adapters` 和包详情 | `package.lifecycle`、`gate.state`，提交和重连后补读 |
| Session 状态与 Run | `/sessions`、Session 详情和 `/runs` | `session.state`、`run.started`、`run.finished`，`adapter.health` 单独更新适配器连接状态 |
| Run 内容 | Run 详情 | `context.built`、`model.call`、`model.output`、`tool.batch` |
| 世界、执行和事件 | `/world`、`/executions` 与已有可读视图 | `world.ingest`、`execution.progress`、`execution.result`、`event.decision`，按需重取世界快照 |
| 心跳、自约唤醒与上限触发 | Session 详情中的计数器和上限，可获得的当前唤醒信息 | `driver.tick` 提供心跳、自约唤醒和上限触发事实。优先展示权威心跳计数及周期。只有事件时按去重后已实际收到的心跳计数，标出观察起点与历史缺口 |
| 配置与审计 | `/providers`、`/profiles`、`/audit` | 提交后重读权威结果，审计通过游标更新 |

观测位置等变化需要可信观察数据。`world.ingest` 的计数支持提示刷新世界摘要，单靠计数无法建立某次执行与观测变化的关联。完整 prompt 只在操作员明确展开且 F4 允许时加载。执行证据和上下文展示约定见 [页面流程](02-pages-and-workflows.md)。

## 总览卡片与图表接入

- 总览的 Session 卡、Token / 缓存、Run 耗时以及与 Session 相关的最近活动使用明确可见的同一 Session 范围。多 Session 时切换观察对象；切换只改变查询与展示。包列表使用部署级范围。
- Token 柱图按 Run 聚合已确认的模型调用输入 token。命中与未命中使用同一统计口径，并区分输出 token。仅在控制面给出可核对的同口径分母和命中量或明确统计分项时计算比例与堆叠部分。未上报时保留缺口或显示输入总量及「缓存未知」。避免重复计入模型调用前后事件。小时限额读控制面计数器或有完整覆盖的可核对统计，缺少数据时显示未知。费用只根据实际提供的金额、币种和周期呈现，并区分费用估算。
- 耗时图使用已结束 Run 的服务端耗时并标注单位。活动 Run 单列进行状态。缺失耗时用空缺表示，图表与数据列表共用聚合结果。空窗口显示「暂无可用数据」，断流保留最后可靠时间并标记过期。
- 布局模式使用稳定卡片 ID 和版本化的几何数据，只保存位置、尺寸与顺序。首版可保存在当前浏览器，校验旧布局或损坏数据后填补新卡片并恢复可用默认值。拖拽和键盘按钮操作同一份布局草稿，保存后提交本地布局，取消恢复上次保存布局。窄屏按顺序堆叠。
- 基线采用可编辑的 CSS Grid、原生图表和等价的可读数据列表。GridStack 获准后只控制卡片几何和编辑状态，React 管理卡片内容。ECharts 获准后按需导入所用图形、坐标轴、Tooltip 与所选渲染器。图表在容器有尺寸后初始化，卡片尺寸变化用 `ResizeObserver` 驱动 resize，卸载时释放观察器与图表实例。Vite 打包依赖，业务页面以同源方式加载。

[GridStack 布局 API](https://gridstackjs.com/doc/html/classes/GridStack.html) · [ECharts 按需引入](https://echarts.apache.org/handbook/en/basics/import/) · [ECharts 图表容器](https://echarts.apache.org/handbook/en/concepts/chart-size/)

## 待对齐的接口与依赖

| 项目 | 当前边界与处理 |
| --- | --- |
| SSE 票据传递 | F4 草案给出了票据端点和 `sessions`、`since` 查询参数，票据响应字段、EventSource 中票据的传递方式和票据失败行为以实际发布的合同为准。联调前确认这些字段。 |
| SSE 与 REST 补读的顺序 | 若实现需要以流中的事件补齐 REST 快照，先核对 F4 已发布类型是否定义快照顺序边界。暂缺边界时以当前读视图为准，保留不完整历史提示。 |
| 存储视图 | F4 的 Session 详情尚未明确列出已持久化的记忆分区和解析后的知识域。向导可以根据所选档案预览预期分区。运行中详情与总览的分库健康状态只在已有对应只读字段时显示。 |
| 技能与事件历史 | F3a 描述 `skill.lifecycle`，F4 SSE 清单尚未列出。先使用 F4 已提供的技能只读视图，实时的试验或学习证据在字段正式发布后补齐。事件与在线时间线只能补读已明确具有查询来源的历史。 |
| 完整 prompt 的按需读取 | F4 §4 指定 Run 详情作为读取入口。联调时确认完整 prompt 的请求参数或响应变体和禁用状态。普通详情读取使用摘要，完整内容的入口以实际公开的按需读取合同为准。 |
| 可选依赖 | F5 §5 约束新增依赖。GridStack、ECharts、Playwright 或额外开发工具按需说明体积、调用路径、必要性和可用替代方案。评审通过后引入。 |

F1 存储与 Provider · F3a 技能生命周期 · F5 依赖风险
