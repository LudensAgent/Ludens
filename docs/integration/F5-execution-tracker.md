# F5 执行任务文档 — 网页端 `apps/console`

- 上级任务文档：[F5-web-console.md](../tasks/framework-integration/F5-web-console.md)
- 设计指南：[F5-console-design/](../tasks/framework-integration/F5-console-design/)
- 总纲：[README.md](../tasks/framework-integration/README.md)
- 前置：F4 已完成（`2376116`）；决策 D7 = Vite + React + TypeScript
- 层：外部通道（UI）
- 性质：**反馈 + 操作员输入**（展示运行事实与证据，提交获准的操作员动作；不提供替 Agent 做决定的控件）
- 本文档是 F5 实施的**唯一进度依据**。每批次开始前先读本文档，确认当前批次目标与待办。

---

## 1. 当前状态与问题

仓库已有 `apps/console` 的**静态设计原型**（`feat(console): add local Curio dashboard UI`、
`style(console): use supplied svg logo`）：布局、Curio 主题、总览卡片与布局编辑、
适配器 / 模型 / 档案 / Session 页面和观察台骨架都已按设计指南实现，但：

1. 页面全部使用 `src/examples.ts` 与组件内样例常量，没有读取控制面；
2. 没有 Vite 开发代理、工作区登记、API 客户端、SSE store、登录页；
3. `apps/console` 没有 `test` 脚本与测试，设计要求的 T1–T5 测试范围均未覆盖；
4. 没有 token 鉴权入口：控制面默认开启 Bearer 鉴权，原型无法连接真实部署；
5. 没有把 SSE 事件归并为 UI 模型的层，也没有证据层级（接受 / 开始 / 完成 /
   观察到变化）与缺失态；
6. 没有联调冒烟脚本，无法验证「安装 → 启用 → 档案 → Session → 运行 →
   暂停 / 恢复 / 停止 → 停用 → 卸载」闭环。

### 1.1 已确认的接口与投影事实（F4 实际合同）

| 事实 | 影响 |
|---|---|
| `packages/control-plane/src/api-types.ts` 只导出 `ApiErrorBody`、`HealthResponse`、`AuditEntryBody` | 前端需要一组**自包含的传输视图类型**；本批次在 `api-types` 中补齐，不读取 composition 源，避免把 Node 类型带入浏览器检查 |
| F4 没有审计读取端点，但 `AuditLog.read()` 已实现游标读取 | **已获批准**新增只读 `GET /api/v1/audit`（Bearer、游标分页、只返回已脱敏条目）；同步 API 文档 |
| `model.call` / `context.built` 事件载荷不含 `runId`，且 `GET /runs` 返回 `usage.available=false` | 控制台**不**推断「某次调用属于某个 Run」；Token / 缓存按「本次观察收到的模型调用」展示并标注范围；Run 详情中的上下文 trace 显示控制面声明的不可用 |
| `execution.progress` / `execution.result` 只携带 `executionId`、`revision`、`status`、`summary` | 证据层级可显示适配器报告的接受 / 开始 / 完成；「观察到变化」无法与具体执行建立可靠关联时显示**未知 / 未关联** |
| `run.started` / `run.finished` 携带 `runId`、触发器、心智来源、耗时 | Run 时间线与耗时图可基于真实事实 |
| `GET /world` 返回 `WorldStateQueryResult`（`revision`、`summary`、`items`、`diagnostics`） | 世界摘要按提供的事实展示并标注新鲜度；缺能力或空结果时显示空态 |
| `GET /workspace` 返回 `WorkingContext \| null` | 只读展示摘要、发现、约束、不确定项；不提供编辑入口 |
| `GET /skills` 需要 `grants.allowedNamespaces` | 无授权时显示空态，不补造 |
| F4 静态托管默认使用 `apps/console/dist` | 构建产物同源，无 CORS |

### 1.2 已获批准的边界调整

| 调整 | 结论 | 理由 |
|---|---|---|
| 新增 `GET /api/v1/audit` | 批准（2026-11-20） | F5 设计审计页需要读取；只暴露已脱敏记录，只读，不改变任何状态 |
| `apps/console` 增加 `vitest`、`jsdom`（devDependencies） | 批准（2026-11-20） | F5-T1/T2/T4 要求 store、reducer、组件测试；不进入生产包。组件测试使用 `react-dom/client` + `act`，不引入 testing-library |

## 2. 根因分析

- 原型阶段的产物是**展示层**：组件把样例值写死在渲染路径里，因此没有
  「数据边界」。缺的不是页面，而是 `api → store → 页面` 的稳定边界：
  - REST 边界负责鉴权、幂等键、错误码映射与分页；
  - SSE 边界负责一次性 ticket、`since` 续接、去重、`gap` 补读；
  - 页面只消费已验证视图，不直接拼 URL 或解析未校验 JSON。
- 控制面的事件合同是**事实投影**，不保证跨资源关联。前端若用时间窗口
  猜测「调用属于哪个 Run」或「观察变化属于哪次执行」，就把推断写成事实，
  违反 AGENTS.md §2.4。正确做法是把可核对的关联与未知分别显示。
- 鉴权 token 只能保存在页面内存；刷新即重新登录。否则 token 会进入
  URL、localStorage、布局偏好或日志，违反 F5 设计约束。
- 审计读取端点缺失是控制面的合同缺口，不是前端可以绕过的实现细节；
  因此按规定的最小范围补齐只读端点。

## 3. 改进方案

1. **批次 1（F5-T1）**：工作区与工程骨架、类型化 REST 客户端、SSE store、
   token 登录、路由与连接状态、测试基础设施；
2. **批次 2（F5-T2）**：适配器页（目录 / 详情 / 预检 / 生命周期）、模型页、
   档案页、审计页；控制面只读审计端点；状态映射与确认框组件测试；
3. **批次 3（F5-T3）**：连接 JSON-Schema 子集渲染与校验、新建 Session 向导、
   创建与独立启动；
4. **批次 4（F5-T4）**：Session 观察台与总览接入真实数据、SSE 事件 reducer、
   证据层级、Token / 缓存与耗时图表、布局编辑保留；
5. **批次 5（F5-T5）**：`scripts/console-smoke.mjs` 端到端冒烟、API / 操作
   文档更新、README 阶段状态与最终验收记录。

### 3.1 数据规约

- `api.ts` 只导入 `@ludens/control-plane/api-types` 的**传输类型**；对每个
  响应在边界做字段校验（只校验渲染与操作所需的字段），校验失败显示
  「响应格式不符合合同」，不渲染半成品。
- 所有写请求携带 `Idempotency-Key`；同一逻辑操作重试复用同一 key，明确
  发起新操作时生成新 key。
- SSE 只订阅当前视图所需的 Session（票据 scope ≤ 1 个 Session），保证
  `run.*` 等无 `sessionKey` 的帧可归属；全局 `package.lifecycle` /
  `gate.state` 始终包含。
- 断流、`gap`、票据失效分别显示；`gap` 后按页面重取 REST 视图，历史缺口
  标为未知，不用零值补造。

### 3.2 明确不做

- 不提供「执行某动作」「移动」「给物品」等直控按钮；
- 不编辑 Agent 工作区或目标；
- 不生成推荐目标；
- 不引入状态管理库、组件库、GridStack、ECharts、Playwright；
- 不做多机部署、远程 TLS、多用户授权。

## 4. 批次划分与修改范围

| 批次 | 对应任务卡 | 范围 | 预期结果 |
|---|---|---|---|
| 批次 1 | F5-T1 | 根 `workspaces` 登记；`vite.config.ts` 代理；`src/api`、`src/stream`、`src/auth`、`src/routing`；登录页；外壳连接状态；vitest 配置与测试 | 路由、鉴权、幂等、SSE 续接 / 去重 / gap 表驱动通过；`vite build` 通过 |
| 批次 2 | F5-T2 | 适配器 / 模型 / 档案 / 审计页面接真实 API；`GET /api/v1/audit`；状态与确认框测试 | 生命周期进度、失败步骤、确认内容、revision 冲突、掩码、审计分页可核对 |
| 批次 3 | F5-T3 | `connection-schema` 渲染器；新建向导；创建 / 启动分离 | schema 表驱动用例；创建成功但启动失败保留 Session 并可重试启动 |
| 批次 4 | F5-T4 | 观察台、总览、事件 reducer、证据层级、图表、窄屏与空态 | reducer 输入 SSE 序列得到可断言 UI 模型；证据层级与未知态可追溯 |
| 批次 5 | F5-T5 | `scripts/console-smoke.mjs`；文档与状态表 | gridworld 闭环冒烟通过；静态资源与 API 同源 |

**提交策略**：每批次完成实现、检查、`code-review`、修复与复审后单独提交；
只暂存本批次显式路径；不覆盖其他工作线未提交的文档与代码。

## 5. 验收标准

1. 生产构建 `apps/console/dist` 由控制面同源托管；`#/login` 可直达，未登录
   访问受保护页面先登录，登录后回到原目标；
2. Bearer token 只随授权请求发送；SSE 使用短期一次性 ticket；token、API key、
   连接密钥不出现在 URL、布局存储、日志与序列化事件中；
3. 游标分页可继续读取；领域错误码映射为中文说明；写请求发送
   `Idempotency-Key`，同一次提交的重试只产生一次业务结果；`202` 只显示已受理；
4. SSE：断线重连带 `since` 续接、重复事件只投影一次、`gap` 后重取 REST、
   票据失效回到登录；
5. 适配器：状态徽标映射完整（`available` / `installing` / `install_failed` /
   `installed` / `enabled` / `uninstalling` / `uninstall_failed`）；安装 / 卸载
   失败可定位步骤并重试；启用确认列出 allowlist 条目与 digest；卸载确认列出
   保留数据与受影响的派生 skill 数；
6. 模型 / 档案：密钥只显示服务端掩码；连接检查显示延迟与 `usage`；档案
   revision 冲突保留草稿并提示重新加载；被引用档案删除被拒绝并解释；
7. 向导：未启用包不可选；密钥字段为密码框；`worldKey` 校验失败可回到字段；
   初始目标与备注可留空；创建成功但启动失败时保留该 Session 并可重试启动；
8. 观察台：请求接受 / 执行开始 / 适配器报告完成 / 世界观察分别显示；仅计数
   或缺少关联时显示未知；历史 Run 与当前世界快照有独立时间；工作区、目标、
   Skill 演化只读；中断保留已在执行的 skill；
9. 总览：布局编辑只影响界面偏好；图表与可读数据列表同源；缺数据显示空态；
10. `npm run typecheck`、`npm test`、`npm run build`（console）通过；新增模块
    行 / 函数覆盖目标 100%、分支 ≥95%，例外记录；
11. `code-review` 必过；本阶段无跨层架构变更，不启用 `codebase-design`；
    审计端点属于只读新增，按需执行 `differential-review`（若可用并认为必要）。

## 6. 实施进度

> 状态说明：`待开始` / `进行中` / `已完成` / `阻塞` / `不执行`

| 批次 | 状态 | 说明 |
|---|---|---|
| 批次 1 | 已完成 | F5-T1 工程骨架、REST / SSE / 鉴权 / 路由与测试；139 用例通过；覆盖率见 §7 |
| 批次 2 | 已完成 | F5-T2 管理页 + 只读审计端点；151 用例通过；验证见 §7 |
| 批次 3 | 待开始 | F5-T3 新建向导与 schema 渲染 |
| 批次 4 | 待开始 | F5-T4 观察台与总览 |
| 批次 5 | 待开始 | F5-T5 联调冒烟与文档 |

## 7. 记录

### 批次 2（F5-T2）记录

**修改**

- 控制面新增只读 `GET /api/v1/audit`（`audit-routes.ts`）：读取已脱敏
  条目，支持 `order=asc|desc`（默认 `desc`，最新在前）、`limit` 与
  `offset:N` 游标；无效游标 / limit / order 分别返回 `invalid_cursor` /
  `invalid_limit` / `invalid_input`。不写入、不重读请求体；仅在构造时提供
  了审计日志的部署中注册。`app.ts`、`index.ts`、包 exports 接线。
- `docs/extensions/control-plane-api.md` 增加审计读取端点、分页语义与错误码。
- `apps/console/src/pages/management.tsx` 重写：
  - 适配器页读取真实目录 / 详情 / Session；预检、安装、启用、停用、卸载、
    重试全部经 REST 提交；`package.lifecycle` 跟踪 operationId；失败步骤、
    历史、注册记录、知识域、完整性、受影响派生 skill 数、步骤进度条、
    闸门横幅与确认框（allowlist 身份、保留数据）均来自服务端事实。
    生命周期写操作按 `packageId + 动作` 复用同一 `Idempotency-Key`，成功
    接受后清除；卸载只在 `installed`（已停用）状态提供，并在确认框列出仍
    引用该包的 Session。切换包时丢弃旧详情与在途结果，避免把 A 包的数据
    显示在 B 包下。安装 / 卸载进行中显示不确定进度与操作标签；步骤明细在
    操作结束后从持久化记录刷新（F4 `package.lifecycle` 不携带步骤）。
  - 模型页读取 / 创建 / 更新 / 删除 / 检查 Provider；密钥只显示掩码，
    额外请求头按 `Name: value` 解析，revision 冲突保留草稿并提供重新加载。
  - 档案页读取 / 创建 / 更新 / 删除档案；人格边界说明、记忆作用域提示、
    两套心智的模型 / reasoning / 预算；revision 冲突保留草稿，重新加载后
    并列显示服务端当前值供对照。
  - 审计页按游标加载并保留已加载条目，按时间倒序展示脱敏参数与结果。
- `apps/console/src/pages/adapter-summary.ts`：生命周期状态、确认框内容和
  Session 在用的纯展示事实；`use-action.ts`：写操作 busy/error/重复提交守卫。
- 测试：状态映射、操作标签、启用确认、卸载保留数据（记录不可读时显示
  未知而非 0）、步骤、Session 在用；适配器页启用与卸载确认；模型页创建
  Provider；档案页创建与 revision 冲突后的服务端值对照；审计页加载更多；
  `useAction` 成功 / 失败 / 重复提交 / 清除；审计路由的排序、游标与非法
  参数。
- 覆盖率范围加入 `adapter-summary.ts`、`use-action.ts`；`management.tsx`
  仍不作为单元覆盖率对象（页面组合与生命周期动作由组件测试 + T5 冒烟覆盖）。

**验证**

| 检查 | 结果 |
|---|---|
| `npm run typecheck --workspace @ludens/console` | 通过 |
| `npm test --workspace @ludens/console` | 151/151 通过 |
| `npm run build --workspace @ludens/console` | 通过（dist 264 kB JS） |
| 覆盖率（batch 1 + batch 2 纯逻辑模块） | 100% 函数 / 99.71% 行 / 97.94% 分支 |
| 控制面回归 | 187 用例通过（1 项 Windows 跳过）；审计路由 5/5 |
| 本地 `--no-auth` 冒烟 | 创建 Provider 201；`GET /audit` 200，1 条记录，密钥未泄露；静态首页 200 |

**覆盖率例外（已记录）**

| 模块 | 说明 |
|---|---|
| `src/pages/management.tsx` | 页面组合与剩余交互分支（加载中、各类确认后的写动作、错误重试）由组件测试与 T5 冒烟覆盖；纯状态/确认事实已拆到 `adapter-summary.ts` 并 100% 覆盖 |

**遗留事项**

- 适配器安装 / 卸载后的完整 UI 闭环（含服务端失败重试）在 T5 冒烟中验证。
- 模型页没有持久化“上次检查结果”；检查结果只在本次操作后显示，服务端也
  不保存该状态。
- Provider / 档案的 revision 冲突保留草稿并提示重新加载，但不做三向合并。
- F4 的 `package.lifecycle` 事件不含步骤明细；进行中只显示不确定进度与
  操作标签，步骤在操作结束后刷新。若需要逐步进度，应由控制面扩展事件载荷。
- 控制面没有暴露核心的 reasoning 模板默认值；档案页使用与核心一致的
  本地默认常量，并在界面注明。补充只读默认值端点属于后续合同变更。
- `useAction` 对成功、失败、重复提交都返回 `undefined`；按钮由 busy 状态
  禁用，重复提交被 ref 守卫拦截，但不会额外提示。保留为非阻塞改进项。
- 控制面的 `stopped/failed` 关闭阶段常量与 `adapter-summary.ts` 各自维护；
  两处语义相同，后续可提取到共享合同常量。

**评审**

- 必选 skill：`code-review`（两轴并行）。
- 第 1 轮：
  - Standards **NOT PASS**（2 hard + 8 judgement）：文档承诺 `invalid_cursor`
    但审计游标被静默当作 0；`uninstallSummary` 在记录不可读时补造 0；
    切换包时显示旧详情；在途生命周期可落到新包；安装入口未校验状态；
    幂等键跨动作复用；`useAction` 返回语义混淆；审计默认最旧在前；关闭
    阶段常量重复；焦点未归还、skipped 只统计首页。
  - Spec **CHANGES REQUESTED**（8 项）：档案冲突重载不显示服务端值；
    进行中无可见进度；卸载摘要补造 0；保留资产未提知识文档与可见性；
    列表缺适配器 ID；缺卸载确认组件测试；详情缺失时动作全部隐藏；
    默认值与人格提示未对齐。
- 第 1 轮修复：审计路由改为读全量后按 `order` 分页并复用
  `pagination.paginate`（校验游标，默认最新在前）；卸载摘要对不可读记录
  显示未知；详情按 `packageId` 过滤；在途结果与写键按包/动作隔离；动作
  移出详情分支、卸载在无详情时禁用；档案冲突保留草稿并显示服务端当前值
  对照；进行中显示不确定进度与操作标签，闸门状态常显；列表显示适配器
  ID；补充卸载确认与冲突组件测试；人格提示与核心默认值说明更新。
- 第 2 轮：Standards **PASS**（无剩余 hard 问题）；Spec **PASS**（8 项全部
  关闭）。两轴合计 18 项发现，全部修复；复审后无阻塞项。
- 保留的非阻塞判断项：
  - 审计使用 `desc` + offset 游标；分页之间新增审计条目会使后续页偏移。
    单操作员本地使用风险低，页面仍按时间排序。
  - 切换包时清除幂等键，牺牲了“已接受但未收到响应”的跨选择重放保护；
    同一包内保持复用。
  - 档案冲突对照面板未逐项列出两套心智的四个预算值。
  - `useAction` 仍以 `undefined` 表示失败/重复；按钮由 busy 守卫。
  - `stopped/failed` 关闭阶段常量在控制面与 `adapter-summary.ts` 各有一份。
  - 审计路由每次读取完整日志（文件默认上限 5 MiB）以支持最新在前排序。

**修改**

- 根 `package.json` 将 `apps/console` 登记为工作区；移除其独立
  `package-lock.json`，与仓库其他包共用 lockfile。
- `apps/console`：新增 `test` 脚本、`vite.config.ts`（`/api` 代理到
  `127.0.0.1:7777`）、`vitest.config.ts`；devDependencies 增加
  `vitest`、`jsdom`、`@vitest/coverage-v8`；`@ludens/control-plane` 仅用于
  类型导入，放在 devDependencies。未引入 `@types/node`（Vite 配置不使用
  Node API）。
- `packages/control-plane/src/api-types.ts`：补齐控制台使用的自包含传输
  视图类型（分页、适配器包、Provider、Profile、Session、Run、执行、世界、
  Skill、Workspace、Reflex、审计、SSE 事件载荷）。不导入 composition 源，
  避免 Node 类型进入浏览器检查。
- `apps/console/src/api/client.ts`：类型化 REST 边界。Bearer token、写请求
  `Idempotency-Key`、游标分页、`ApiError`（status/code/details）、
  `network_error` / `invalid_response` 区分；覆盖全部 F4 端点。
- `apps/console/src/api/validate.ts`：所有成功响应在边界校验；字段缺失或
  类型不符时抛出 `ApiError("invalid_response")`，不把未校验 JSON 交给组件。
  `api/contract.ts` 集中 API 前缀与 SSE 事件类型，并用编译期 exhaustiveness
  检查保证新增事件类型不会被静默漏订阅。
- `apps/console/src/api/errors.ts`：领域错误码 → 中文说明；未知码保留
  `code + message` 诊断。
- `apps/console/src/i18n.ts`：外壳、登录、连接状态与错误文案的稳定键。
- `apps/console/src/stream/use-gap-reload.ts`：`gap` 后调用页面重取 REST
  视图的订阅钩子（不随普通事件重渲染）。
- `apps/console/src/stream/store.ts`：一次性 ticket、按 Session scope 的
  SSE 订阅、`since` 续接、帧身份去重（兼容控制面重启后的 id 回绕）、
  `gap` 计数、指数退避重连、凭据失效停止重试、scope 切换清空缓冲。
- `apps/console/src/auth/store.ts`：`probing / local / token / required`
  状态。启动时无凭据探测 `/health`；本地 `--no-auth` 直接进入，`401` 才
  显示 token 登录。token 只保存在内存。
- `apps/console/src/routing.ts`：从 `app.tsx` 抽出的纯 hash 路由；新增
  `#/login` 与受保护返回目标；路径段解码、分隔符、空值与未知路由校验。
- `apps/console/src/console-context.tsx`、`api/use-resource.ts`、
  `stream/use-stream.ts`：服务注入、可取消读取、`useSyncExternalStore`
  订阅。
- `apps/console/src/pages/login.tsx`：token 登录页，字段错误就近显示，
  区分 401、网络不可达与其他领域错误。
- `apps/console/src/app.tsx`：未登录/探测中/本地/token 四种外壳状态；
  侧栏连接状态与退出；SSE scope 由当前视图声明。导出可注入后端的
  `ConsoleApp`（`App` 使用默认服务），REST 401 与 SSE `unauthorized` 都会
  清理凭据与流并回到登录。
- 测试：路由表驱动、auth 状态、API 端点合同表、SSE 在线/断线/补发/
  去重/重启回绕/gap/退避/停止/scope 切换、登录组件、React hooks。

**验证**

| 检查 | 结果 |
|---|---|
| `npm run typecheck --workspace @ludens/console` | 通过 |
| `npm test --workspace @ludens/console` | 139/139 通过 |
| `npm run build --workspace @ludens/console` | 通过（dist 245 kB JS / 23 kB CSS） |
| 覆盖率（`src/api`、`src/auth`、`src/stream`、`app`、`routing`、`i18n`、`console-context`、`login`） | 100% 函数 / 99.69% 行 / 97.87% 分支 |
| 本地 `--no-auth` 冒烟 | `GET /health` 200、静态 `index.html` 200、`POST /stream-ticket` 200 |
| control-plane 回归 | 182 用例通过（1 项 Windows 跳过） |

**覆盖率例外（已记录）**

| 模块 | 未覆盖 | 原因 |
|---|---|---|
| `src/stream/store.ts` 218、318 | 过期 generation 的防御分支 | 公开调用路径在进入前已检查 generation，且 scope 切换会取消重试定时器；保留 fail-closed |
| `src/api/client.ts` 452 | 校验器抛出非 Error 值时的 `String(error)` 分支 | 内置校验器只抛 `ResponseValidationError`；保留通用兜底 |
| `src/api/validate.ts` | 分支 97.35%；剩余为可选字段“多个可选字段同时缺失/同时存在”的组合分支 | 每个可选字段的“存在”和“缺失”路径均已覆盖；组合排列不再补测 |

**遗留事项**

- `GET /api/v1/audit` 的传输类型已在 `api-types` 声明，端点与页面在批次 2 落地。
- F4 投影缺口（`model.call` 无 `runId`、Run 用量不可用、执行与观察无关联）
  不推断，批次 4 按未知态展示。

**评审**

- 必选 skill：`code-review`（两轴并行：Standards / Spec）。
- 第 1 轮：
  - Standards：9 项（4 hard）— 成功响应未校验、401 不回到登录、`app.tsx`
    0% 覆盖、`@types/node` 超出批准依赖、死 CSS 选择器、`eslint-disable`
    与渲染期 ref 写入、未使用的路由导出、重复 `API_PREFIX`/事件清单、
    登录测试越过 fetch seam 且使用已弃用 `act`。
  - Spec：6 项 — 票据失效不回到登录、`gap → REST` 只有信号、缺少 i18n 键、
    错误码映射不完整、`@types/node` 超范围、本地模式 `#/login` 死路。
- 第 1 轮修复：新增 `api/validate.ts` 边界校验与 exhaustive 事件清单；
  `onUnauthorized` + stream `unauthorized` 清凭据并回登录；抽出可注入的
  `ConsoleApp` 并补齐外壳测试；移除 `@types/node`；新增 `i18n.ts`、
  `api/errors.ts`、`useGapReload`；登录测试改用 fetch seam 与 `react.act`；
  本地模式 `#/login` 重定向。
- 第 2 轮：Spec **PASS**（6 项全部关闭）；Standards **PASS**（9 项全部
  关闭，无剩余 hard 问题）。两轴合计 15 项发现，全部修复；复审后无阻塞项。
- 保留的非阻塞判断项（记录，不阻塞本批）：
  - `validate.ts` 对 `manifest.assets`/`provenance`、`execution.journal`、
    `world.diagnostics`、`reflex.skill` 仍以对象形状校验后做类型断言；
    这些字段本批不渲染，T2/T4 使用时再按实际读取字段收紧。
  - `useGapReload` 已测试但尚无生产调用点；T2/T4 页面接入时使用。
  - 流状态 `failed` 目前只能通过切换 scope 重新发起；操作员手动重试入口
    在 T4 观察台一并提供。
