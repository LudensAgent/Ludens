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
| `model.call` / `context.built` 曾不含 `runId`；批次 5 已保留核心信封的 `runId` / `turnId` / `operationId`。`GET /runs` 仍返回 `usage.available=false` | 有 `operationId` 时按它精确配对调用，有 `runId` 时展示归属；缺少关联时显示未知，**不**按时间推断；Token / 缓存仍按「本次观察收到的模型调用」标注范围 |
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
5. **批次 5（新增，优先项 1 / F4-T7）**：运行事件投影可见性。先挂
   SessionObserver 订阅再跑首轮、补放观察历史、修正世界摄入计数、保留
   `runId` / 调用 ID、SSE 立即送出响应头；用真实 HTTP + SSE 的 Gridworld
   联调测试覆盖首轮与重启。
6. **批次 6（优先项 2 / F4-T8 + F3 Driver）**：启动回执与首轮解耦；
   就绪状态先于首轮发布；L4 执行完成触发一次有界 Run。验收：启动回执
   早于首轮模型请求；执行完成后 Session 可停止；首轮事件仍完整投影。
7. **批次 7（F5-T5）**：`scripts/console-smoke.mjs` 端到端冒烟、API / 操作
   文档更新、README 阶段状态与最终验收记录。

> 计划变更（2026-11-20）：用户在 T5 验收前要求先处理运行事件可见性。
> 复现证据：首轮 `model.call` / `context.built` 为 0、世界摄入实际 4 条而
> `world.ingest` 为 0、SSE 响应头等待 15 秒 keepalive。因此新增批次 5。
> 随后用户选择优先项 2，新增批次 6；原 T5 顺延为批次 7，验收标准不变。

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
| 批次 5 | F4-T7 | SessionObserver 关联与订阅生命周期、观察历史补放、世界摄入计数、SSE 首包；控制面联调测试；控制台消费关联字段 | 首轮 Run 的 `world.ingest` 计数与世界实际摄入一致；`model.call` / `context.built` 带 Run 与调用 ID；停止后重启仍可投影；真实 HTTP + SSE 用例通过 |
| 批次 6 | F4-T8 + F3 Driver | `driver.start(waitForFirstRun:false)`；就绪状态先于首轮；执行完成触发有界 Run；冒烟改为真实 `skill__execute` + 状态核对 | 启动回执早于首轮 Run 完成（样本中亦早于首个模型请求）；执行完成后触发新 Run 并可停止；首轮事件完整 |
| 批次 7 | F5-T5 | `scripts/console-smoke.mjs`；文档与状态表 | gridworld 闭环冒烟通过；静态资源与 API 同源 |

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
11. `code-review` 必过；原计划无跨层架构变更；批次 6 的启动/执行触发属于
    跨层变更，已按条件启用 `codebase-design`；
    审计端点属于只读新增，按需执行 `differential-review`（若可用并认为必要）。

## 6. 实施进度

> 状态说明：`待开始` / `进行中` / `已完成` / `阻塞` / `不执行`

| 批次 | 状态 | 说明 |
|---|---|---|
| 批次 1 | 已完成 | F5-T1 工程骨架、REST / SSE / 鉴权 / 路由与测试；139 用例通过；覆盖率见 §7 |
| 批次 2 | 已完成 | F5-T2 管理页 + 只读审计端点；151 用例通过；验证见 §7 |
| 批次 3 | 已完成 | F5-T3 新建向导与 schema 渲染 + F3 重启语义；171 用例通过；验证见 §7 |
| 批次 4 | 已完成 | F5-T4 观察台、总览、SSE reducer 与证据层级；206 用例通过；验证见 §7 |
| 批次 5 | 已完成 | F4-T7 运行事件投影可见性；控制面 193 用例（192 通过，1 项 Windows 跳过）、composition 634、console 208；四轮双轴评审 PASS |
| 批次 6 | 已完成 | 启动回执/就绪/执行完成触发；控制面 195 用例（194 通过，1 项 Windows 跳过）、composition 638、console 208；三轮双轴评审 PASS |
| 批次 7 | 已完成 | F5-T5 最终验收：验收对照、截图证据、README F5 状态；四轮双轴评审 PASS |

## 7. 记录

### 批次 6（优先项 2：启动回执与执行完成触发）记录

**修改**

- `packages/composition/src/driver.ts`：
  - `start(sessionKey, { waitForFirstRun })`。默认仍等待首轮（现有测试/恢复
    路径不变）；控制面传 `false`，在运行时报告 active Run、决定不运行或
    达到 2 秒上限后返回，首轮在后台继续。
  - 订阅 `execution:completed` / `failed` / `cancelled`：completed/failed
    使用 `execution_completed` / `execution_failed` 触发器；cancelled 使用
    `scheduled / execution_cancelled` 并携带事实 signal，不伪装成失败。
    同一执行只触发一次（有界 seen 集合），待处理事实有界；触发 Run 抛错
    重新入队；挂载时补放 observer 历史。
- `packages/control-plane/src/session-routes.ts`：`onSessionState(state,
  "start"/"resume")` 在 `driver.start` 之前发布；start/resume 使用
  `waitForFirstRun:false`。
- `scripts/console-smoke.mjs`：改为真实 `skill__execute`；等待执行终态与
  执行完成触发的新 Run，再由脚本模型调用 `skill__status` 核对；停止成功。
  记录启动回执、首份观察、首个模型请求、首条执行反馈、`run.finished`。
- 测试：Driver 的早返回与执行触发单元测试；控制面启动回执早于首轮完成
  的真实 HTTP 测试；就绪事件顺序测试；暂停/消息测试改为先等待首轮结束。

**验证**

| 检查 | 结果 |
|---|---|
| `npm test --workspace @ludens/control-plane` | 195 用例，194 通过，1 项 Windows 跳过 |
| `npm test --workspace @ludens/composition` | 638/638 通过 |
| `npm test --workspace @ludens/console` | 208/208 通过（本批未改控制台） |
| `node scripts/console-smoke.mjs` | 启动回执 1290 ms；首份观察 897 ms；首个模型请求 1463 ms；首条执行反馈 1875 ms；`run.finished` 2845 ms；执行完成触发第 2 个 Run；停止成功 |
| 早返回 | 回执早于首个模型请求；`start` 不再等待首轮结束 |

**遗留**

- 进程启动仍先完成恢复再监听 HTTP；本批未改（优先项 2 的后半部分）。
- 控制台尚未新增独立的「启动阶段」面板；现有事件顺序已可供后续消费。
- 只有单次冒烟样本，未做慢适配器/长历史 p95。

**评审**

- 本批 Driver/Control Plane 变更由 F4 批次 8 的 `code-review` 覆盖（三轮，
  Standards / Spec 最终 PASS），并执行 `codebase-design` 评估：仅增加有名字
  的可选参数与内部触发，无新模块边界，接口保持小而深。
- Standards 修复：触发 Run 抛错重新入队；取消不再伪装成失败；早返回轮询
  使用真实时间上限；挂载补放执行终态；50→250 ms 重试；溢出记录 lastError。
- Spec 修复：冒烟只在执行完成触发的 Run 中核对状态，并断言
  `statusRequestCall > 1` 与启动回执早于 `run.finished`；控制面真实 HTTP
  测试断言就绪事件先于 `run.started`。
- 非阻塞判断项：三个 Driver 测试 harness 重复；`recordRunFinished` 失败
  会重触发（有界）；无 p95。

### 批次 5（F4-T7 运行事件可见性）记录

**修改**

- 控制面：`onSessionLive` 在 `driver.start` 前挂载订阅；停止 / 启动回滚时
  解除；观察历史按 `sequence` 补放并去重；`world.ingest` 从
  `payload.result.results` 统计；`model.call` / `context.built` / `tool.batch` /
  `event.decision` / `skill.lifecycle` 转发核心信封的 `eventId` / `runId` /
  `turnId` / `operationId`；SSE `flushHeaders()` 立即送出响应头。
- 控制台：`LiveModelCall` 保留关联字段，优先按 `operationId` 配对；LLM 表
  新增「Run / 调用 ID」列；缺少关联时显示未知。
- 测试：真实 HTTP + SSE 联调（首轮可见性与重启重挂）；投影历史补放与
  去重单元测试；SSE 首包断言。

**验证**

| 检查 | 结果 |
|---|---|
| `npm test --workspace @ludens/control-plane` | 193 用例，192 通过，1 项 Windows 跳过 |
| `npm test --workspace @ludens/composition` | 634/634 通过 |
| `npm test --workspace @ludens/console` | 208/208 通过 |
| `node scripts/console-smoke.mjs` | 首轮世界摄入 `accepted=4`；`model.before=1` / `model.after=1` / `context.built=1`；`runId`、`operationId` 一致；SSE 响应头立即返回 |
| 分段耗时（2026-11-20，只读工具场景，单次样本） | 启动回执 1738 ms；首份观察 855 ms；首个模型请求 1300 ms；首条工具反馈 1357 ms；`run.finished` 1808 ms；首轮 2 次模型调用。启动回执仍晚于首轮反馈；尚未做 p95 |
| 执行事件与停止 | 手工联调调用 `skill__execute` 时执行事件正常投影；执行完成后 `stop` 因外部通知待 Agent 核对返回 `409 session_busy`。自动冒烟改用只读工具完成安装→停止闭环；执行完成未触发新 Run 的缺口记入优先项 2/3 |

**评审**

- 本批控制面/组合层变更由 F4 批次 7 的 `code-review` 覆盖（四轮，最终
  Standards / Spec 均 PASS）；控制台消费改动与联调测试在同一 diff 内复核。
- Standards 发现并修复：状态提前宣称 PASS、显式 `operationId` 未命中时
  按位置合并、验证计数不一致；新增 attach 失败回滚（start/resume）负向
  用例。
- Spec 发现并修复：分段耗时缺失、`world.ingest` 结构未统一、状态提前
  宣称、显式 ID 合并；最终 PASS。
- 非阻塞遗留：显式执行事件的分段耗时未自动化（受执行完成通知阻塞停止
  影响，手工探针约 1446 ms）；冒烟断言 `accepted > 0`，精确计数由投影
  单元测试覆盖；配对循环重复代码与跨包关联字段复制保留。

### 待评估：T5 前优化项（2026-11-20）

用户要求在 T5 验收前评估四项优化。批次 5 已覆盖优先项 1；批次 6 已覆盖
优先项 2 与本节的执行完成触发；优先项 3/4 待排期。以下保留原始证据与
建议。

**优先项 2：启动与就绪分离**

- 证据：`start` 同步执行 `service.start`（运行时装配）与 `driver.start`
  （等待首轮 Run）。自动冒烟中启动回执 1738 ms，而首份观察 855 ms、首个
  模型请求 1300 ms、首条工具反馈 1357 ms、`run.finished` 1808 ms；回执
  晚于首轮反馈。
- 建议：先让 `driver.start` 在订阅与调度完成后返回，首轮 Run 转后台；
  用现有 `session.state` / `adapter.health` / `world.ingest` / `run.started`
  事件顺序展示「适配器就绪 → 首份观察 → Session 就绪 → 首轮开始」；再评估
  进程启动时先监听 HTTP、恢复在后台。改变 `start` 的返回时机属于行为
  变更，需确认。
- 风险：后台首轮失败的错误归属；启动状态机并发；暂停/停止与后台 Run 的
  竞态。

**优先项 3：增量 Run 读取与执行完成触发**

- 证据：`run-events.ts` 每 500 ms 对所有活跃 Session 读取全部 Run/Turn，
  终态后读取完整 transcript；`/runs` 全量读取；`/runs/:runId` 先列全部
  Run 再读完整 transcript；文件 transcript 的 range 仍读整个文件。
- 原缺口（批次 6 已修复）：L4 执行完成不会触发 Driver 的新 Run；终态通知
  停在 `pending_wakeup`，无心跳时 Session 无法停止。批次 6 增加执行完成
  触发器，冒烟中执行后触发第 2 个 Run 并成功停止。
- 仍待处理：核心层提供 Run 事实订阅或游标，控制面以状态变更驱动投影；
  存储层增加 Run 分页与 transcript 序号索引。跨 core/composition 合同，
  需批准。

**优先项 4：控制台首屏与按需详情**

- 证据：`SessionPage` 挂载即加载 detail/runs/executions/world/skills/
  workspace/reflexes 七项；`useResource` 失败时保留旧数据但不暴露更新
  时间；`gap` 补读已接线。
- 建议：首屏只取 detail + runs；world/skills/workspace/executions 按面板
  或标签页懒加载；为每个面板显示「上次成功更新时间」并在断流/gap 时标注
  「可能过期」；补读受影响视图。纯控制台改动，风险较低。

### 批次 4（F5-T4）记录

**修改**

- `apps/console/src/stream/session-model.ts`：按事件类型归并 Session SSE
  事实（Run、模型调用、执行、世界摄入、事件决定、心跳、适配器健康、技能
  生命周期、Session 状态）。对缺失字段不补造；格式不符的帧计数后忽略；
  Run / 调用 / 列表有界。模型调用不推断 Run 归属。
- `apps/console/src/pages/session-selectors.ts`：REST 与实时 Run / 执行合并、
  四层执行证据（接受 / 开始 / 完成 / 观察到变化）、Token 与缓存汇总、
  上下文档位摘要、活动列表、时间线区间、Run 耗时、Transcript 摘要与工具
  调用、世界条目格式化。
- `apps/console/src/pages/sessions.tsx`：真实 Session 列表与观察台。
  - Run 时间线（REST + 实时）、选中 Run 详情、上下文快照摘要、模型输入
    摘要与输出、工具调用、执行证据、世界摘要、执行进度、Token / 缓存、
    Agent 工作区与 Driver 心跳；技能 / 事件 / LLM / 时间线副标签页。
  - 操作员动作：启动 / 暂停 / 恢复 / 停止 / 中断、消息、下一次 Run 心智
    覆盖；停止与中断有确认；结果通过 REST 重取确认。
  - 证据层不推断关联：实时执行事件无 Run ID 时明确标注；观察变化没有可靠
    关联时显示未知。
- `apps/console/src/pages/overview.tsx`：真实总览五张卡片（当前 Session、
  适配器、Token / 缓存、Run 耗时、最近活动），保留布局编辑与本地偏好。
- `apps/console/src/app.tsx`：移除静态 SessionPreview 状态，页面自取数据。
- 测试：SSE 归并（表驱动、异常帧、边界、可选字段）、Run / 执行合并、
  证据层级、Token 汇总、上下文 / 时间线 / 活动 / Transcript / 世界格式化；
  Session 观察台与总览组件测试（REST + 实时 Run 合并、LLM 标签页）。

**验证**

| 检查 | 结果 |
|---|---|
| `npm run typecheck --workspace @ludens/console` | 通过 |
| `npm test --workspace @ludens/console` | 206/206 通过 |
| `npm run build --workspace @ludens/console` | 通过（dist 312.59 kB JS） |
| 覆盖率（batch 1–4 纯逻辑模块） | 100% 函数 / 99.81% 行 / 98.49% 分支 |
| composition / control-plane | 634 / 187 用例通过（本批未改） |

**覆盖率例外（已记录）**

| 模块 | 说明 |
|---|---|
| `src/pages/sessions.tsx`、`src/pages/overview.tsx` | 页面组合与剩余交互分支由组件测试与 T5 冒烟覆盖；SSE reducer 与选择器已拆出并高覆盖 |
| `session-model.ts` | 剩余为组合字段的可选分支；格式不符帧与边界已覆盖 |
| `session-selectors.ts` | 剩余为可选字段组合；主要存在/缺失路径已覆盖 |

**遗留事项**

- `model.call` / `context.built` 在批次 5 前不含 Run ID（批次 5 已保留核心
  信封的 `runId` / `operationId`）；`GET /runs` 的 `usage.available` 仍为
  false：Token / 缓存按「本次观察收到的模型调用」展示；完整 Prompt 未提供
  读取。
- 实时执行事件不含 Run ID；只有持久化执行记录能附着到 Run。
- `contextTrace.available` 为 false 时显示控制面给出的原因。
- 在线区间没有服务端记录；只展示暂停 / 离线区间，不补造在线时间。
- 从 `failed` / `stopped` 重启的旧 core Session transcript / Workspace /
  Run 列表不迁移（F3 已记录）。
- 总览图表数据来自当前观察；刷新或断流后的历史由 REST 补齐，缺口不补造。

**评审**

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: none
- Reason for specialized review: not applicable (console projection/pages only;
  no module-boundary, public-contract, or security-sensitive change in this batch)
- Review rounds: 3 (Standards: 3, Spec: 3)
- Findings fixed: 3 hard + 8 judgement (round 1), 1 hard + 1 test gap
  (round 2), 1 spec link defect (round 2) and its re-verification round
- Remaining findings: none blocking; documented judgement notes below
- Final result: PASS
```

- Standards 第 1 轮指出：`startedAt: null` 被 SSE 接收时间替代、未知 token
  输入按 0 渲染 / 未知缓存按满命中渲染、`executions` 无上限；均已改为
  保留未知、排除未知输入、上限 100 并加测试。
- Spec 第 1 轮指出：TTFT 未展示、缺少回到当前 Run、工作区目标 / 笔记与
  Driver 字段未展示、总览缺档案 / 来源 / 费用空态、token 口径与上限口径
  混用、缺少执行 stage / fraction、实时执行事件状态读取位置错误、
  接受层携带开始时间、`unknown` 被当作已开始、null `startedAt` 被替代、
  头部来源取历史 Run；均已在第 2 轮修复。
- Spec 第 2/3 轮指出「回到当前 Run」仍通过 `tabHref("overview")` 附加历史
  Run ID；已改为不含 `run` 的精确链接并新增组件断言（第 3 轮 PASS）。
- 非阻塞遗留（记录，不在本批扩展）：Transcript 可能来自 `session_recent`
  分区而界面未标注分区；在线区间没有服务端记录（已按未知展示）。

### 批次 3（F5-T3）记录

**修改**

- `apps/console/src/pages/connection-schema.ts`：连接 JSON-Schema 子集。
  支持 object properties 的 string / number / integer / boolean /
  string·number·boolean enum、top-level required、default、minimum /
  maximum / multipleOf、string 的 pattern / minLength / maxLength，以及
  `secretFields` 与 `format: password` / `writeOnly` 的密钥标记。组合关键字
  （oneOf 等）、`const`、exclusive 边界、数组 / 对象等列为 unsupported 并
  阻止创建，不猜测或静默丢弃。
- `apps/console/src/pages/session-draft.ts`：Session / worldKey 路径段校验、
  有界整数解析、SessionSpec 组装（brief、limits、grants、driver），以及
  namespace 去重。
- `packages/composition/src/session-service.ts`：`start` 接受 `created` /
  `failed` / `stopped`；重启创建新的 core Session（唯一 `worldSessionId`），
  清除 `lastError`，`briefDelivered` 为真时不重复注入初始目标。
  `packages/composition/test/session-service.test.ts` 新增 stopped 重启、
  failed 重试与旧失败测试更新；控制面 `session-routes.test.ts` 更新为
  stop 后可以 start。
- `apps/console/src/pages/new-session.tsx`：新建 Session 向导。
  - 读取档案、已启用适配器、连接参数与包详情；连接字段按 schema 渲染，
    密钥使用密码框。
  - 选择 worldKey、可选目标与备注、Run / token / 失败上限、心跳、常备
    响应与 skill 命名空间授权；命名空间默认取包 manifest 的
    `skillNamespace`。
  - 确认页展示记忆分区预览、限额与授权，并明确「创建」与「启动」是两个
    独立请求。创建成功但启动失败时保留该 Session，可重试启动而不会重复
    创建。
  - `sessions.tsx` 保留其他页面并转发导出新的向导。
- 测试：schema 解析 / 初始值 / 必填 / 枚举 / 数字边界 / 密钥 / unsupported；
  Session 标识与世界标识校验、整数解析、spec 组装；向导的组件流程
  （必填校验、创建请求体、启动失败后重试且不重复创建）。

**验证**

| 检查 | 结果 |
|---|---|
| `npm run typecheck --workspace @ludens/console` | 通过 |
| `npm test --workspace @ludens/console` | 171/171 通过 |
| `npm run build --workspace @ludens/console` | 通过（dist 280 kB JS） |
| 覆盖率（batch 1–3 纯逻辑模块） | 100% 函数 / 99.75% 行 / 98.22% 分支 |
| 向导组件测试 | 必填校验、创建一次、启动失败、重试启动、刷新恢复、请求体断言 |
| composition 回归 | 634 用例通过；新增 failed/stopped 重启与 failed 启动测试 |
| control-plane 回归 | 187 用例通过（1 项 Windows 跳过）；start after stop 改为成功 |

**覆盖率例外（已记录）**

| 模块 | 说明 |
|---|---|
| `src/pages/new-session.tsx` | 页面组合与错误/空态分支由向导组件测试与 T5 冒烟覆盖；纯 schema / draft 逻辑已拆出并高覆盖 |
| `connection-schema.ts` 275 | `enumValues ?? []` 的防御分支；枚举取值已在解析阶段保证存在 |

**F3 重启语义（已获批准）**

- `SessionService.start` 现在接受 `created` / `failed` / `stopped`。从
  `failed` / `stopped` 启动会创建新的 core Session，沿用同一 Session 记录、
  spec、世界与记忆分区；`briefDelivered` 为真时不再注入初始目标。
- core 对 `worldSessionId` 有唯一约束（含已关闭 Session），因此重启使用
  `sessionKey~<随机后缀>`，首次启动仍使用 `sessionKey`。
- `restore` 仍不自动重启 `failed`。已关闭 core Session 的 transcript、Workspace
  与 Run 列表不迁移（旧 Run 仍在存储中）；需要延续原 core Session 的操作不走重启路径。
- 更新 `docs/tasks/framework-integration/F3-session-service.md` 状态机、
  实施说明与决策 6/7，以及 `docs/extensions/control-plane-api.md` 的 start 语义。

**遗留事项**

- 创建成功后的「查看 Session」链接依赖 T4 的真实观察台；T3 本身只保证
  创建 / 启动 / 重试语义。刷新时通过 `#/sessions/new?created=<key>` 恢复
  已创建的 Session。
- 从 `stopped` 重启会创建新的 core Session，旧 transcript / Workspace 不迁移；
  UI 只在 `created` / `failed` / `stopped` 状态提供启动按钮。
- paused / starting / recovering 状态不在向导中启动，需在 Session 页面处理。
- 连接 schema 中不受支持的类型会阻止创建；需要适配器侧把连接参数限制在
  已声明子集内。
- 控制面仍未提供 reasoning 模板默认值端点（T2 已记录）。

**评审**

- 必选 skill：`code-review`（两轴并行）。
- 第 1 轮：
  - Standards **NOT PASS**（2 must-fix + 6 judgement）：整数 enum 被当成自由
    整数，pattern / minLength / multipleOf 被静默忽略；切换包时因
    `useResource` 保留旧数据而短暂显示“没有连接参数”；表单缺少
    aria-invalid / aria-describedby 与 noValidate；确认页对空的可选密钥也
    显示“已填写”；tracker 数字陈旧；少量重复与测试缺口。
  - Spec **CHANGES REQUESTED**（4）：刷新后丢失“已创建但启动失败”的
    Session；无可用适配器时缺管理入口；schema 解析失败无重试；空密钥
    显示“已填写”。
- 第 1 轮修复：支持 string/number/boolean enum 与 pattern/minLength/
  maxLength/multipleOf；组合关键字、const、exclusive 边界列为 unsupported；
  切换包按 loading 显示；noValidate + aria 属性 + 步骤标题聚焦；确认页
  区分“已填写 / 未填写”；created key 写入 `?created=` 并在刷新后恢复；
  无适配器与解析失败提供入口 / 重试。
- F3 语义补充（已获批准）：`SessionService.start` 接受 `failed` / `stopped`，
  重启创建新的 core Session；`worldSessionId` 使用唯一后缀；不得重复注入
  brief；更新 F3 文档、控制面 API 文档与 composition / route 测试。
- 第 2 轮：Standards 无 hard 问题；Spec 仅剩无适配器管理链接。补充链接，
  并修复 restore 失败视图不可达与 restore effect 重复触发。
- 第 3 轮：Standards **PASS**、Spec **PASS**。两轴合计 13 项发现，全部修复；
  复审后无阻塞项。
- 保留的非阻塞项：小数/枚举组合的额外 schema 关键字不解释（非 password 的
  `format` 仅作文档）；`splitNamespaces` 与 `buildSessionSpec` 的 namespace
  去重各保留一次；`isUnsupported` 通过字段判别；包切换 / schema 重试 / 重复
  提交的组件用例仍少于理想覆盖；从 `stopped` 重启后的旧 core Session
  transcript / Workspace / Run 列表不迁移（已写入 F3 与 API 文档）。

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
- F4 投影缺口（`model.call` / `context.built` 曾无 `runId`、Run 用量不可用、
  执行与观察无关联）不推断；批次 4 按未知态展示，批次 5 已补齐可用的
  Run / 调用关联。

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

## 8. T5 最终验收记录（2026-11-20）

**验收环境**

- 本地 `ludens serve --no-auth` + gridworld 包 + 脚本化 OpenAI-compatible
  模型；控制面静态托管 `apps/console/dist`。
- 最终检查：`npm run typecheck --workspaces`（通过）、`npm test --workspaces`
  （console 209、control-plane 195（194 通过 + 1 Windows 跳过）、composition
  638，其余包通过）、`npm run build --workspace @ludens/console`（313.79 kB）、
  `node scripts/console-smoke.mjs`（退出 0）。

**验收对照**

| # | 验收标准 | 证据 | 结果 |
|---|---|---|---|
| 1 | 生产构建同源托管；`#/login` 可直达；受保护页面先登录并回到原目标 | 冒烟验证 `/`、构建资源与 SPA fallback；批次 1 的路由 / 登录测试；本地模式 `#/login` 重定向；受保护 hash 登录后回到原 hash 仅代码审查 | 通过（子项代码审查） |
| 2 | Bearer 仅随授权请求；SSE 一次性 ticket；token / 密钥不进 URL、布局、日志 | 批次 1 `api-client` / `auth-store` / `stream-store` 测试；ticket 只在 URL；密钥字段密码框；批次 2 审计脱敏测试；布局存储与序列化事件不含密钥仅代码审查 | 通过（子项代码审查） |
| 3 | 游标分页；领域错误中文；写请求幂等；202 只表示已受理 | 批次 1/2 客户端与页面测试；审计分页；生命周期 202 + SSE/详情确认；页面不把 202 当完成仅代码审查 | 通过（子项代码审查） |
| 4 | SSE 断线带 `since`、去重、gap 后重取、票据失效回登录 | 批次 1 store 测试；观察台/管理页/总览 `useGapReload`；401 清理凭据 | 通过 |
| 5 | 适配器状态、失败步骤、重试、启用 allowlist、卸载影响确认 | 批次 2 页面与确认框测试；生命周期 SSE 进度；失败步骤映射有测试，重试动作仅代码审查 | 通过（子项代码审查） |
| 6 | 模型密钥掩码、连接检查、档案 revision 冲突、被引用删除拒绝 | 批次 2 模型/档案与审计测试；服务端拒绝有测试；掩码与 usage 的 UI 仅代码审查 | 通过（子项代码审查） |
| 7 | 未启用包不可选；密钥密码框；worldKey 校验；创建/启动分离与重试 | 批次 3 schema/向导测试（必填、创建、启动失败重试）；未启用过滤、密码框 DOM、worldKey 错误分支仅代码审查 | 通过（子项代码审查） |
| 8 | 观察台证据层级、未知态、历史与当前时间分离、工作区只读、中断保留 skill | 批次 4 reducer/选择器/组件测试；批次 5 关联字段；真实 HTTP+SSE 测试；工作区/Skill 演化只读与中断保留执行由代码审查 | 通过（子项代码审查） |
| 9 | 总览布局只影响偏好；图表与列表同源；缺数据空态 | 批次 4 组件测试（当前 Session/适配器）；布局、图表同源与空态仅代码审查；未知 token 不补零有选择器测试 | 通过（子项代码审查） |
| 10 | console typecheck/test/build；新增模块覆盖率目标 | 209/209；99.81% 行 / 98.45% 分支 / 100% 函数；构建 313.79 kB JS；覆盖率例外见 §7 批次 1 与批次 4 表（`store.ts` 94.94% 分支、`client.ts` / `validate.ts` 剩余防御分支） | 通过 |
| 11 | `code-review` 必过；跨层变更评估 `codebase-design` | 批次 1–6 双轴 PASS；批次 6 执行 `codebase-design`；审计端点只读新增，未单独执行 `differential-review` | 通过 |

**T5 闭环冒烟**

`node scripts/console-smoke.mjs` 退出 0，覆盖安装 → 启用 → Provider → 档案 →
Session 创建/启动 → `run.finished` → 执行完成触发的第 2 个 Run → 暂停 →
恢复 → 停止 → 停用 → 卸载 → 静态首页/资源/SPA fallback → 审计读取。启动
回执 1305 ms，早于首轮 `run.finished` 2462 ms；首份观察 1004 ms；首个模型
请求 1455 ms；首条执行反馈 1888 ms。

**截图证据**

在 smoke 的运行态（Session 运行中、适配器已启用、执行触发 Run 已完成）用
Edge headless + CDP 截取并逐张检查了 8 个页面，保存在
`evidence/f5/`：`overview.png`、`sessions.png`、`session.png`、
`session-llm.png`、`adapters.png`、`models.png`、`profiles.png`、
`audit.png`。未提交浏览器自动化依赖；截图在本地生成。

视觉检查发现并修复的契约/展示问题：

- `/runs/:runId` 缺少列表页已有的 `trigger` / `usage`，控制台边界校验报
  `invalid_response`；控制面详情现在返回与列表一致的 Run 视图。
- 世界条目的 `property` 是 `{namespace,name}` 对象，控制台按字符串校验导致
  世界面板不可用；wire 类型与校验器已改为对象，表格显示
  `namespace.name`。
- 首次连接不带 `since`，刷新后模型调用/Token/活动历史为空；控制台首连改为
  `since=0`，重放服务端保留的事件（去重仍生效）。
- 模型调用耗时显示原始浮点（如 `17.768000000000017`）；统一格式化为
  `18 ms` / `1.23 s`。
- Run 耗时图用完整 Run ID 做横轴标签导致重叠；改为 `#1/#2/#3`，完整 ID
  保留在详情表。

**已知限制（如实记录）**

- 未引入 Playwright；UI 验证为 headless Edge 截图 + 视觉检查，未做交互式
  人工逐页操作。截图是渲染证据，不覆盖点击/输入交互；交互由组件测试覆盖。
- 上表标注「子项代码审查」的行为没有单独的自动化断言（重试动作、掩码/
  usage UI、未启用过滤、密码框 DOM、worldKey 错误分支、布局/图表/空态、
  工作区只读等），不把它们宣称为测试覆盖。
- 单次冒烟样本，未做慢适配器 / 长历史 p95。
- 进程启动仍先完成恢复再监听 HTTP（优先项 2 后半部分未做）。
- 优先项 3（存储增量读取）与优先项 4（首屏懒加载）仍待排期。
- `docs/tasks/framework-integration/README.md` 中 F3a 行有另一工作线未提交
  的修改；本批只暂存 F5 行的变更，未覆盖或暂存 F3a 行。

**评审**

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: none for T5 (codebase-design was used for batch 6);
  differential-review not applicable (read-only projection/display changes)
- Review rounds: 4 (Standards 4, Spec 4)
- Findings fixed: run-detail contract mismatch, world property object,
  first-connect replay, duration formatting, chart labels; acceptance
  evidence/citation gaps; snapshot/manual-UI evidence added
- Remaining findings: none blocking; screenshots are render evidence, not
  interactive browsing; objectId selector path and trigger/usage typing are
  non-blocking observations
- Final result: PASS
```
