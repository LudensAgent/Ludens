# F4 执行任务文档 — 控制面服务 `@ludens/control-plane`

- 上级任务文档：[F4-control-plane-api.md](../tasks/framework-integration/F4-control-plane-api.md)
- 总纲：[README.md](../tasks/framework-integration/README.md)
- 前置：F1 已完成（`a0e7de9`）；F2、F3 完成；决策 D6 = 单进程 v1
- 层：Shared Infrastructure（external channels、observability、persistence、recovery）
- 性质：**能力 + 反馈**（暴露组合层能力、投影运行事实；不选择目标、不替 Agent 行动）
- 本文档是 F4 实施的**唯一进度依据**。每批次开始前先读本文档，确认当前批次目标与待办。

---

## 1. 当前问题

1. 四层与组合层已经可以组装一个 Session，但没有任何**宿主进程入口**：
   操作员无法在不写脚本的情况下创建档案、创建并启动 Session；
2. 没有 HTTP / SSE 接口，网页端（F5）没有可依赖的合同；
3. 没有本地鉴权、审计日志、幂等重放、请求体上限等宿主级防护；
4. 没有崩溃恢复与 Supervisor：进程退出后 Session 状态与离线区间无法被操作员观察；
5. 没有把 SessionObserver 的运行事实投影为稳定事件类型的层，证据层级
   （请求接受 / 执行开始 / 执行完成 / 观察到变化）无法在外部区分。

## 2. 根因分析

- F1–F3 的产物是**库**：组合层拥有 Runtime、Driver 与存储，但没有
  「谁监听端口、谁持有进程生命周期、谁记录操作员动作」。缺的不是领域
  能力，而是一个只做**暴露与记录**的宿主层。
- 控制面若直接调用 `skill__execute`、修改 Workspace 或目标，就会替 Agent
  做决定（AGENTS.md §2），因此控制面必须只经 F2 `PackageLifecycle`、
  F3 `SessionService` 与只读视图工作。
- 运行事实已经由 core hooks、P6/L4 事件、SessionObserver 产生；缺的是
  **归一化投影**（SSE 类型）与重连补发（环形缓冲 / `Last-Event-ID`）。
- 鉴权与审计是宿主职责，不能下放到组合层；token 必须独立于「配置文件
  存在」这一事实（L3-E §6）。

## 3. 改进方案

新增 `packages/control-plane`（`@ludens/control-plane`），依赖方向
`control-plane → composition / core`，不反向依赖：

1. **F4-T1**：`node:http` 路由骨架、JSON 解析（大小上限）、统一错误体、
   `Idempotency-Key` 存储、Bearer token、审计 JSONL、静态资源托管；
2. **F4-T2**：适配器包 / provider / 档案路由，接入 F2 `PackageLifecycle`
   与 F3 档案存储；异步安装返回 202 + `operationId`；
3. **F4-T3**：Session 路由与只读视图（runs / executions / world / skills /
   workspace / reflexes），接入 F3 `SessionService`；负向用例保证路由表
   不存在直控入口；
4. **F4-T4**：SSE 投影（SessionObserver → 环形缓冲 → SSE），ticket 鉴权、
   `Last-Event-ID` 补发、gap、慢客户端断开；
5. **F4-T5**：`ludens serve` CLI、数据目录锁、启动恢复、优雅关闭、
   `scripts/supervise.mjs`（退出码 75）；
6. **F4-T6**：API 运维文档 `docs/extensions/control-plane-api.md`。

若 F2/F3 在开工时仍未落地，先按同一任务文档完成缺失的前置批次，并在
本文档记录依赖顺序与证据；不得用测试替身替代生产路径。

## 4. 批次划分与修改范围

| 批次 | 对应任务卡 | 范围 | 预期结果 |
|---|---|---|---|
| 批次 1 | F4-T1 | `packages/control-plane` 骨架；`config`、`auth`、`audit`、`idempotency`、`http`（路由/错误/body）；随机端口 fetch 测试 | 未鉴权/错误 token/超大 body/重复幂等键表驱动通过 |
| 批次 2 | F4-T2 | F2 `PackageLifecycle` 路由（catalog/detail/plan/install/enable/disable/uninstall/retry/connection-schema）；provider 存储与 check；profiles 路由 | 安装异步 202；provider check 原样返回 usage/cache 字段；档案 revision CAS |
| 批次 3 | F4-T3 | Session 路由（创建/启动/暂停/恢复/停止/消息/next-mode/interrupt）；只读视图 | 负向扫描：无路由调用 `skill__execute` 或写 Workspace |
| 批次 4 | F4-T4 | `stream.ts` 投影与环缓冲；ticket；补发/gap/慢客户端 | 真实 fetch SSE 客户端用例通过 |
| 批次 5 | F4-T5 | CLI、数据目录锁、恢复、优雅关闭；`scripts/supervise.mjs` | 崩溃重启恢复用例；锁冲突退出 |
| 批次 6 | F4-T6 | API 文档；README 阶段状态 | 文档与实现一致 |
| 批次 7 | F4-T7 | SessionObserver 关联字段、订阅生命周期、观察历史补放、世界摄入计数、SSE 首包 | 真实 HTTP + SSE 的首轮 Run 可见：`world.ingest` 计数与世界实际摄入一致，`model.call` / `context.built` 带 Run 与调用 ID；停止后重启仍能投影 |
| 批次 8 | F4-T8 | start/resume 早返回、就绪事件顺序、执行完成触发新 Run；真实 HTTP 早回执测试 | 启动回执早于首轮 Run 完成（样本中亦早于首个模型请求）；`session.state running` 先于 `run.started`；执行完成后 Session 可停止 |

批次外事项（明确不做）：多用户 RBAC、远程部署、TLS 终止、直控
skill/物品/传送、运行中热替换适配器、取消 Agent 正在执行的 skill。

**提交策略**：批次内进度、评审与文档更新保持未提交，待本批次检查与
审核通过后一次性提交；只暂存本批次显式路径。其他工作线未提交的 core /
文档改动不暂存、不覆盖。

## 5. 验收标准

1. `npx ludens serve --data <dir> --catalog <adapters.catalog.ts>`（或
   `node packages/control-plane/src/cli.ts`）单进程托管 composition、
   SessionService 与 HTTP 服务；
2. 默认只监听 `127.0.0.1:7777`；首次启动生成 `data/secrets/console-token`；
   非回环地址需 `--allow-remote` 且记录警告；
3. 所有 POST/PUT/DELETE 写审计（actor、时间、参数摘要脱敏、结果）；
4. `Idempotency-Key` 重放返回同一结果；列表接口游标分页；
5. 错误体 `{ error: { code, message, details? } }`，`code` 复用领域错误码；
6. SSE：`session.state` / `run.started` / `run.finished` / `model.call` /
   `model.output` / `context.built` / `tool.batch` / `execution.progress` /
   `execution.result` / `event.decision` / `world.ingest` / `driver.tick` /
   `package.lifecycle` / `gate.state` / `adapter.health`；环缓冲默认 2000；
   `Last-Event-ID` 补发，超出缓冲发 `gap`；
7. 密钥、连接口令、API key 不进入事件与审计原文；
8. gridworld 上 API 端到端通过：安装 → 启用 → 创建档案 → 创建并启动
   Session → 收到 `run.finished` → 暂停 → 恢复 → 停止 → 停用 → 卸载；
9. 自主性负向测试（README §5.2）：控制面无直控 skill/动作入口；安装/
   启用不创建 Session、不启动 Run、不授予 grant；心跳事实不含建议；
10. 新模块行/函数覆盖 100%、分支 ≥95%，例外需记录；
11. `code-review` 必过；`codebase-design`（新增子系统）与
    `differential-review`（鉴权/持久化，若可用）。

## 6. 实施进度

> 状态说明：`待开始` / `进行中` / `已完成` / `阻塞` / `不执行`

| 批次 | 状态 | 说明 |
|---|---|---|
| 前置：F2 / F3 / F3a | 进行中 | F2 已完成（`a86121b`）；F3 已完成（`0d803bb`）；F3a 批次 1–4 进行中，等待提交 |
| 批次 1 | 已完成 | 配置、鉴权、审计、幂等、HTTP 骨架与测试落地；4 轮双轴评审 + 安全差分 PASS；提交主题见 §7 |
| 批次 2 | 已完成 | 组合根、适配器包/provider/档案路由、异步操作登记、分页；104/104 通过；双轴 + 安全评审 PASS；提交见 §7 |
| 批次 3 | 已完成 | Session 路由、自驱接线、只读视图；129/129 通过；双轴 + 安全评审 PASS |
| 批次 4 | 已完成 | SSE 事件环缓冲、ticket、SessionObserver 投影与 Run 事实轮询；151/151 通过；双轴 + 安全评审 PASS |
| 批次 5 | 已完成 | CLI、安全锁回收、启动恢复、优雅关闭、supervisor；提交 `2376116`；182 用例通过（1 项 Windows 跳过） |
| 批次 6 | 已完成 | API/操作手册、README 状态表；文档评审 3 轮后 PASS；与本状态同一提交 |
| 批次 7 | 已完成 | 运行事件投影修复（F4-T7）：先挂订阅再跑首轮、观察历史补放、世界摄入结构、Run/调用关联、SSE 首包；193 用例（192 通过，1 项 Windows 跳过）；四轮双轴评审 PASS |
| 批次 8 | 已完成 | start/resume 早返回、就绪顺序、执行完成触发；195 用例（194 通过，1 项 Windows 跳过）、composition 638、console 208；三轮双轴评审 PASS |

## 7. 记录

### 批次 1（F4-T1）记录

提交主题：`feat(control-plane): add local HTTP host with auth and audit`
（提交哈希在批次 2 记录中回填，避免 amend 造成循环）。

**修改**

- 新增 `packages/control-plane`：`package.json`、`tsconfig.json`、`src/index.ts`。
- `config.ts`：`dataDir` / `host` / `port` / `staticDir` / 限制项；优先级
  显式值 > 环境变量 > `<dataDir>/config.json` > 默认值；默认只绑定
  `127.0.0.1`。**远程绑定与关闭鉴权只能由显式参数开启**，不能从配置
  文件或环境变量启用。`catalogPath` 推迟到 F4-T5（CLI 真正消费时）加入。
- `auth.ts`：首次启动生成 `data/secrets/console-token`（32 字节 hex，
  `wx` + 0600），已有 token 复用；弱 token/含空白 token fail closed；
  Bearer 校验使用固定长度摘要的常量时间比较。
- `audit.ts`：追加写 JSONL；参数递归脱敏（apiKey / token / secret /
  password / authorization / credential / cookie / connection / headers）；
  长度、深度、键数、数组长度上限；按大小轮转到 `.1`；序列化写入；
  游标分页；损坏行跳过并计数。
- `idempotency.ts`：有界内存键表；同指纹重放、同指纹在途返回
  `in_flight`、不同指纹 `conflict`；`abort` 释放瞬时失败；TTL 与 LRU 淘汰。
- `http.ts`：无框架路由（路径参数、405、重复路由检测）；JSON body 读取
  返回类型化结果（401/400/413/415/422）；静态文件与 SPA 回退；域错误码
  → HTTP 状态映射（未知码 500，不隐藏）。
- `server.ts`：`node:http` 宿主；**所有 POST/PUT/PATCH/DELETE 都写审计**，
  包括 401、404、405、请求体错误、缺少幂等键、在途/冲突与重放；重放响应
  带 `idempotency-replayed`；审计写失败保留真实结果并加
  `x-ludens-audit-failed` 头，不伪装成 500；幂等指纹包含查询串；5xx 不
  缓存并释放预约；健康检查、请求 ID、静态资源、优雅关闭；并发 `start`
  共享同一次监听。
- 测试：`test/config.test.ts`、`auth.test.ts`、`audit.test.ts`、
  `idempotency.test.ts`、`http.test.ts`、`server.test.ts`；鉴权与请求体
  用例为表驱动。

**验证**

| 检查 | 结果 |
|---|---|
| `tsc --noEmit`（control-plane） | 通过 |
| `node --test "test/**/*.test.ts"` | 73/73 通过 |
| 覆盖率 | line 98.88% / branch 95.75% / funcs 97.75% |

**覆盖率例外（已记录）**

| 模块 | 未覆盖 | 原因 |
|---|---|---|
| `audit.ts` | line 99.15 / branch 94.87；stat 的非 ENOENT 分支 | 需要注入底层文件系统错误；保持 fail-closed |
| `auth.ts` | line 98.15 / branch 95.45；`writeFile` 的非 EEXIST 分支 | 同上；保持 fail-closed |
| `http.ts` | line 99.50 / branch 96.25；静态路径逃逸检查的“逃逸”分支 | Windows `path.normalize` 会折叠根之上的 `..`；POSIX 下仍有效 |
| `server.ts` | line 96.98 / branch 95.56 / funcs 96.15；最后兜底 catch 回调（含 headers 已发送时的 `response.destroy()`） | 正常管线先写头再返回；公开 seam 无法稳定触发，保留为最后防线 |

`server.ts` 分支覆盖已达到 ≥95%；`audit.ts` 单文件分支 94.87% 的缺口是
上述 fail-closed 防御分支。后续批次若出现可注入文件系统/响应的 seam，再补齐。

**规范偏差（已记录）**

- `requireToken: false` 允许本地关闭 Bearer 校验（操作员明确允许“甚至可以
  先不进行鉴权”）。该开关只能由显式参数设置，不能从配置文件或环境变量
  启用；默认仍要求 token。非回环绑定仍必须显式 `allowRemote`。
- 配置告警（远程绑定、关闭鉴权）由 `loadControlPlaneConfig` 返回；日志
  输出在 F4-T5 的 CLI 中接线，批次 1 不直接写控制台。

**评审**

- 第 1 轮（Standards + Spec 双轴）发现并修复：
  - 审计只覆盖成功进入 handler 的写请求 → 改为所有写请求全路径审计；
  - 同指纹在途请求被误报为“不同请求” → 新增 `in_flight` 与
    `idempotency_in_progress`；
  - 幂等指纹忽略查询串 → 纳入 `url.search`；
  - 5xx 被缓存且不可重试 → 5xx 不缓存并 `abort` 预约；
  - 审计失败把真实结果替换成 500 并永久缓存 → 保留真实结果 + 警告头；
  - 域错误码无法复用 → 增加域错误映射，未知码 500；
  - `catalogPath` 无调用路径 → 移除，T5 再加；
  - `allowRemote` / `requireToken` 可从持久化配置启用 → 改为显式参数；
  - 重复的 ENOENT / `isRecord` / HttpError 响应块 / 审计默认值 → 抽到
    `fs-errors.ts`、`guards.ts` 与统一 `respond`；
  - 版本号重复、`HealthResponse` 未使用 → 从 `package.json` 导入并用于
    健康响应；
  - 鉴权/请求体用例非表驱动 → 改为表驱动。
- 第 2 轮（Standards + Spec）发现并修复：
  - 审计游标按“有效条目数”前进而游标是原始行号，损坏行会导致重复页 →
    改为按原始行消费推进，并新增损坏行交错分页用例；
  - 非 `/api/v1` 的 POST/PUT/DELETE 未审计 → 404 之前也写审计；
  - `auth` / `idempotency` 路由级 opt-out 与规范冲突且 `"none"` 未被真正
    尊重 → 移除两个路由字段；所有 API 路由要求 token，所有写请求要求
    `Idempotency-Key`；GET 不再创建幂等预约；
  - `isDomainError` 鸭子类型会把 `ENOENT` 等底层错误当域错误并回显原始
    消息（含绝对路径）→ 改为域错误码白名单，未知码统一 500 且不泄露；
    补齐 F2 / F3 / core 的错误码映射；
  - 幂等 finalize 抛错时审计已记 `ok:true` → 先 finalize 再审计；finalize
    失败时 abort 并审计 500；
  - 幂等表淘汰可能移除在途预约 → 只淘汰已完成条目，在途期间允许临时
    超出上限；
  - `{ action, target, actor, params }` 审计上下文重复构造 → 合并为单一
    `auditContext`；
  - `auditTimestamp` 与 `IdempotencyStore.size` 属一次性/测试专用接缝 →
    删除（`codebase-design` 评估结论）；
  - `::1` 绑定生成非法 URL → 使用方括号 IPv6 主机；
  - 幂等用例改为表驱动。
- 专项评审：`codebase-design` 已运行（模块边界、依赖方向、接口大小、
  可测试性）；结论为模块边界内聚，仅上述两处接口收缩。
- 第 3 轮（Standards + Spec）发现并修复：
  - `AuditLogOptions.clock` 无调用路径 → 删除；
  - TTL 清理会移除在途预约 → 只清理已完成条目；新增在途 TTL 用例；
  - 重放只保存 body/status，丢失 handler 响应头 → 幂等响应保存并重放
    headers；
  - core `ProviderErrorCode` / `MindRuntimeErrorCode` / `AdapterCatalogError
    duplicate` 未映射 → 补齐域错误白名单；
  - 非 API 404 审计、域错误映射、路由 opt-out 等第 2 轮修复已核验；
  - 覆盖率例外与专项评审记录补齐。
- 安全差分审查（`differential-review`）：无 critical/high；3 项 MEDIUM、
  若干 LOW。已修复：审计 URL/值模式脱敏、静态符号链接逃逸、关闭鉴权时的
  Host 校验、API 先鉴权后路由、幂等键长度与 actor 指纹、`__proto__` 键。
  接受并记录：审计写失败不回滚（显式标记）、静态资源操作员配置、单一
  审计备份、Windows 文件模式、5xx 释放预约依赖下游幂等、`details` 由可信
  handler 构造。详见
  [`evidence/f4-batch1-security-review.md`](evidence/f4-batch1-security-review.md)。

**最终覆盖率（修复后）**

| 模块 | 行 | 分支 | 函数 | 例外 |
|---|---|---|---|---|
| `api-types.ts` | 100 | 100 | 100 | — |
| `config.ts` | 100 | 100 | 100 | — |
| `fs-errors.ts` | 100 | 100 | 100 | — |
| `guards.ts` | 100 | 100 | 100 | — |
| `idempotency.ts` | 100 | 96.55 | 100 | — |
| `http.ts` | 99.54 | 96.47 | 94.12 | 静态 `within` 逃逸分支（Windows 不可达）；`realpath` 目标失败回调（文件符号链接需平台权限） |
| `auth.ts` | 98.15 | 95.45 | 100 | `writeFile` 非 EEXIST 防御分支 |
| `audit.ts` | 99.27 | 93.33 | 100 | stat 非 ENOENT 防御分支 |
| `server.ts` | 97.53 | 94.52 | 96.15 | 最后兜底 catch 与 headers 已发送的 destroy 分支；Host 解析防御分支 |
| 合计 | 98.88 | 95.75 | 97.75 | — |

单个模块低于 95% 的分支缺口全部是 fail-closed / 最后防线，无法通过公开
seam 稳定触发；整体分支 95.75% 达标。

**评审技能选择（AGENTS §6.2）**

- 必需：`mattpocock/skills / code-review`（Standards + Spec 双轴，共 4 轮，
  最终结果见下）。
- 条件：`codebase-design`（新增子系统；已运行）。
- 条件：`differential-review`（鉴权/持久化；已运行，报告见 evidence）。
- `diagnosing-bugs`：不适用（本批无根因调查）。

**最终审查结果（AGENTS §6.4）**

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: codebase-design; differential-review
- Reason for specialized review: new subsystem (interface/boundaries);
  authentication + persistence security risk
- Review rounds: 4 (Standards + Spec each round)
- Findings fixed: 26
- Remaining findings: none blocking; documented non-blocking notes below
- Final result: PASS
```

- 安全差分：`SECURITY RESULT: PASS — no critical/high`；3 项 MEDIUM、若干
  LOW 的处置见 [`evidence/f4-batch1-security-review.md`](evidence/f4-batch1-security-review.md)。
- 非阻塞遗留：
  1. 最后兜底 catch（写响应前抛错）不写审计；正常管线无法稳定触发，
     保留为最后防线。
  2. 域错误白名单目前覆盖 provider / runtime / package / session 家族；
     execution / tool / context / event 家族的码在 F4-T2/T3 路由出现时
     按同一模式补充。
  3. 审计值模式脱敏是尽力而为；route handler 仍不得把凭据放进意外字段。
  4. `loadOrCreateConsoleToken` 的生产调用方在 F4-T5 CLI。
  5. Windows 不强制执行 0o600/0o700；威胁模型为单操作员本地机器。
- 无未解决阻塞；批次 1 通过。

### 批次 2（F4-T2）记录

提交主题（预计）：`feat(control-plane): expose adapter, provider and profile routes`

**修改**

- `src/app.ts`：组合根。创建 `createDeploymentStores`、Adapter Catalog、
  Package State Store、Admission Gate、Profile/Session Spec/Session State
  存储、Provider Store 与操作登记表；`isPackageInUse` 同时检查会话状态
  记录与未配套状态的 spec；`close()` 幂等；装配失败关闭存储。
- `src/operations.ts`：有界异步操作登记（accepted/completed/failed、
  订阅、淘汰只移除已结束项、关闭后拒绝新操作）；不重试、不选择下一步。
- `src/pagination.ts`、`src/route-utils.ts`：游标分页、请求形状校验。
- `src/providers.ts`：provider 配置与密钥分文件存储（原子写、revision
  CAS、损坏 fail closed）；拒绝 URL 内嵌凭据与保留 header；`check`
  用一次最小模型调用返回原始 usage（含 cache 字段）。
- `src/adapters-routes.ts`：catalog / 详情 / plan / install / enable /
  disable / uninstall / retry / connection-schema。生命周期动作经 F2
  Admission Gate，异步返回 `202 + operationId`；未知包 404。
- `src/provider-routes.ts`：provider CRUD 与 check；读取永不返回密钥；
  被 Profile 引用时拒绝删除。
- `src/profile-routes.ts`：Profile CRUD；PUT revision CAS；被 Session
  spec 引用时拒绝删除；密钥只返回 `hasApiKey`。
- `packages/composition/src/profiles.ts`：新增 `ProfileStore.remove`
  （revision CAS、同时删除密钥；引用检查属宿主职责）。这是本批唯一的
  跨层增量，属于 F4 删除档案所需的存储能力。
- 测试：`app-harness.ts`、`adapters-routes.test.ts`、
  `profile-routes.test.ts`、`provider-routes.test.ts`、
  `providers.test.ts`、`operations.test.ts`、`route-utils.test.ts`。

**验证**

| 检查 | 结果 |
|---|---|
| `tsc --noEmit`（control-plane / composition） | 通过 |
| `node --test`（control-plane） | 104/104 通过（连续 2 次） |
| 覆盖率（control-plane src） | line 99.36% / branch 97.42% / funcs 98.36% |
| 覆盖率（composition `profiles.ts`） | line 100% / branch 98.55% / funcs 100% |
| 生命周期端到端 | gridworld：catalog → plan → install → enable → disable → uninstall 全部经 HTTP 与异步操作完成 |
| 自主性负向 | 安装/启用后无 Session、无 Run、无 grant；未知包不创建 Session |

**覆盖率例外**

- `app.ts` funcs 91.67%：装配失败时 `stores.close()` 的 `.catch` 回调
  （仅当关闭本身失败才执行）。
- `http.ts` funcs 94.12%：`realpath` 目标的失败回调（文件符号链接需平台
  权限）。
- `server.ts` funcs 96.15%：最后兜底 catch（headers 已发送时 destroy）。
- `audit.ts`/`auth.ts` 的既有 fail-closed 例外不变；其余新模块 line 100%、
  branch ≥95%。

**评审修复（第 1 轮）**

- 档案创建/更新先校验密钥；密钥写入失败时回滚（新建档案删除；更新档案
  恢复旧密钥或清空），避免“请求失败但状态已变”。新增单元用例。
- Provider 读取返回 `apiKeyMask`（末 4 位），仍不返回明文。
- `extraHeaders` 拒绝凭据/保留头（authorization、x-api-key、token、
  secret、credential 等），防止密钥进入公开模型并被回显。
- 密钥文件以 0600 原子创建（`writeJsonAtomic` 增加 mode 选项）；删除
  顺序改为先删密钥再删资源，避免凭据复活。
- `parseSecrets` 逐条校验；损坏的密钥条目 fail closed。
- 异步操作完成通过组合根注入的 `audit` 接缝写入审计（actor、操作、结果）；
  `onOperationFinished` 仅作为观察者接缝，不再承担审计写入。
- 操作监听器异常隔离，避免观察者错误中断受理或产生未处理拒绝。
- 使用 `createSerialQueue`、`optionalQueryRevision` 去重；移除未使用的
  `timeoutMs`；损坏存储测试改为表驱动。
- Profile 删除同时检查 Session spec 与活动 Session state 记录。

**已知限制**

- 只读 POST（plan/check）也要求 `Idempotency-Key`，与统一写请求规则一致。
- 生命周期五个动作统一异步 202；领域失败（如 `sessions_active`）通过
  操作结果/SSE 暴露，而不是 HTTP 409。这是本批记录的偏差。
- 列表使用 `offset:N` 游标；并发写入时页边界可能移动。
- Provider/PATCH 的 revision CAS 与 `provider_in_use` 属硬化，超出
  §3.2 最低要求。

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: codebase-design; differential-review
- Reason for specialized review: new cross-layer Session control surface;
  operator message injection and read-only data views
- Review rounds: 2 (+ delta verification)
- Findings fixed: 12
- Remaining findings: none blocking; limitations recorded above
- Final result: PASS
```

**评审结果**

- Standards：第 1 轮 FAIL（档案/密钥非原子、覆盖率声明不实、重复与
  未校验密钥条目）→ 已修复 → **增量复验 PASS**。
- Spec：第 1 轮 PASS，findings 已修复 → **增量复验 PASS**。
- Security：`BATCH 2 SECURITY: PASS — no critical/high`；MEDIUM
  `extraHeaders` 凭据回显已修复 → **增量复验 PASS**。
- `codebase-design`：组合根、Provider Store、操作登记表为深模块；路由为
  窄适配器；依赖方向 `control-plane → composition/core`；注入 `clock`、
  `generateId`、`providerFetch`、`onOperationFinished` 接缝充分。结论 PASS。
- `diagnosing-bugs` / `differential-review` 之外无其他专项；安全审查使用
  `differential-review` 范围（Provider 凭据持久化、异步操作）。

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: codebase-design; differential-review
- Reason for specialized review: new route modules/contracts;
  provider credential persistence and async operation risk
- Review rounds: 2
- Findings fixed: 11
- Remaining findings: none blocking; deviations recorded above
- Final result: PASS
```

### 批次 3（F4-T3）记录

提交主题（预计）：`feat(control-plane): expose session routes and read-only views`

**修改**

- `src/session-routes.ts`：创建 / 列表 / 详情 / start / pause / resume /
  stop / 操作员消息 / next-mode / interrupt；只读 runs、run 详情、
  executions、world、skills、workspace、reflexes。
  - 操作员消息以 `user_input` trigger 启动一个后台 Run，内容前缀
    `[operator_message]`；不直接调用 skill、不写 Workspace。活动 Run
    存在时返回 409 `run_active`；仅 `running` 阶段接受消息。
  - 生命周期动作按 Session 串行化；pause 先由 `SessionService.pause`
    决定等待或中断，再停 Driver；resume 的 Driver 启动失败会回退到
    paused，start 失败会 stop。
  - `interrupt` 只中断当前 Run，不取消正在执行的 skill。
  - 详情包含 state（lastError 去除路径）、redacted spec、driver 状态、
    当前心智、计数器与上限使用情况。
  - runs 列表附加 turn trigger；token/cache 使用标记为在 F4-T4 由 SSE
    投影。run 详情返回已提交 Run、transcript（无关联时回退最近会话
    记录并标注 `transcriptScope`）与当前 context snapshot；逐 Run 的
    context trace 在 F4-T4 由 SSE `context.built` 投影。
  - executions 读取 Session 存储的 ExecutionRef 并合并 P6 Journal 记录。
  - world 通过 `openWorldProvider` 以该 Session 的 trusted scope 读取。
  - skills 通过 Registry `listAuthorized` 返回 base/derived 候选，并为
    每个摘要附加 release 状态（只读；读取失败时为 null）。
- `src/app.ts`：构建 `createSessionService` 与 `createSessionDriver`
  （共享 wakeup store）；`modelFor` 使用 Profile secret，缺失时回退到
  Provider Store 密钥；支持 profile baseUrl 覆盖、extraHeaders、deepseek
  方言；openai 方言在请求启用 reasoning 但未给 effort 时使用 Provider
  配置的 `reasoningEffort`（默认 medium）；缺失 provider 或 deepseek
  无密钥时 fail closed。关闭时先停 Driver，再关 SessionService。
- `src/providers.ts`：新增可选 `reasoningEffort` 配置。
- `packages/composition/src/session-service.ts`：新增只读
  `workspace(sessionKey)`，让 Workspace 路径配方留在 F3 内部。
- 测试：`session-routes.test.ts`（gridworld 端到端 + provider 配置变体 +
  并发 start）、`session-routes-unit.test.ts`（分页、缺失包/Run、
  Driver 失败、run_active、默认原因、错误脱敏、skills releases、详情
  计数、transcript turn 关联）、`negative-autonomy.test.ts`（路由表扫描 +
  监视 SkillAdapterPort 零调用 + Workspace 写方法零调用）。

**验证**

| 检查 | 结果 |
|---|---|
| `tsc --noEmit`（control-plane） | 通过 |
| `node --test`（control-plane） | 129/129 通过 |
| 覆盖率（control-plane src） | line 99.47% / branch 97.07% / funcs 96.54% |

**覆盖率例外**

- `app.ts` branch 92.59% / funcs 87.5%：装配失败/关闭 `.catch` 防御
  回调；modelFor 的部分 reasoning 形态未全部组合。
- `session-routes.ts` funcs 90.91%：生命周期失败后的 `.catch` 防御回调、
  registry 读取失败回调等。
- `audit.ts`/`auth.ts`/`http.ts`/`server.ts` 的既有例外不变。

**已知限制**

- F3 Driver 未向 F2 AdmissionGate 报告 `beginRun`/`endRun`；安装/卸载
  闸门目前只能排空“0 个活动 Run”。这是 F2/F3 的既有接缝缺口，F4 不
  擅自修改 F3 调度；记录为后续跨层修复项。
- run 的 token/cache 使用未持久化为逐 Run 事实；列表标记为不可用，SSE
  在 F4-T4 提供逐调用 usage。
- 逐 Run 的上下文 trace 尚未持久化；run 详情返回当前 snapshot。
- 服务层 `start` 未内部串行化；控制面路由已加 per-Session 锁，绕过 HTTP
  直接调用服务不在本批范围。
- 多个适配器共享同一 `worldKey` 时，`openWorldProvider` 以首个
  trustedSourceIds 缓存；由 F1 存储层负责，本批记录为限制。
- 负向测试：任一状态变更路由都不含 `skill__execute` / Workspace 写入；
  监视端口断言生命周期与只读视图调用期间 base implementation 调用为 0，
  Workspace 写方法调用为 0。

**评审结果**

- Standards：第 1 轮 FAIL（未校验 create body、pause-interrupt 被
  Driver 等待阻塞、缺少负向路由/端口断言、文档错位且 modelFor 描述不实）
  → 已修复 → 增量复验中发现 3 个收尾项 → 补齐 → 待最终确认。
- Spec：第 1 轮 FAIL（消息未走 `user_input`、缺少强制负向测试、部分
  视图缺字段）→ 已修复 → **增量复验 PASS**。
- Security：`BATCH 3 SECURITY: PASS — no critical/high`；Provider 密钥
  未接线、lastError 路径外泄、resume 崩溃清理等已修复，其余 LOW 记录 → **增量复验 PASS**。

### 批次 4（F4-T4）记录

提交主题（预计）：`feat(control-plane): project session events over SSE`

**修改**

- `src/event-hub.ts`：按 Session（和部署全局）维护有界环形缓冲；全局单调
  事件 id；`Last-Event-ID` 重放；缓冲被裁剪时发 `gap`；订阅按 scope
  过滤；scope 数量有上限。
- `src/stream-tickets.ts`：一次性短期 ticket（默认 30 s），绑定 Session
  集合，一次性兑换，带上限。
- `src/stream-routes.ts`：
  - `POST /stream-ticket`（Bearer）签发 ticket；未知 Session 404；
    `sessions` 形状/数量校验。
  - `GET /stream?ticket=...` 使用 ticket（不放 URL token），校验请求的
    Session 子集；`Last-Event-ID`/`since` 重放；`gap` 事件；心跳；
    慢客户端积压超限断开；保留 `event: gap` 与注释心跳。
- `src/session-events.ts`：SessionObserver → SSE 事实投影：
  `model.call`、`context.built`、`tool.batch`、`event.decision`、
  `execution.progress/result`、`world.ingest`、`skill.lifecycle`；
  `session.state` 与 `adapter.health` 由生命周期回调投影。
- `src/app.ts`：创建事件 hub/ticket；启动时附加 SessionObserver；
  每 500 ms 轮询已提交 Run 事实，投影 `run.started`/`run.finished`/
  `model.output`（含最终 assistant 文本）与 `driver.tick`（scheduled
  trigger）；操作登记表投影 `package.lifecycle` 与 `gate.state`。
- `src/server.ts`：新增 `stream-ticket` 路由鉴权模式、`RequestContext`
  的 response/ticket 字段、`streaming` 结果哨兵；Bearer 仍在其他 API
  路径前置。
- `src/session-routes.ts`：生命周期回调 `onSessionLive` /
  `onSessionState`。
- 测试：`event-hub.test.ts`、`stream.test.ts`（真实 HTTP SSE：事件、
  重放、gap、ticket 复用/越权/非法游标）、`stream-routes-unit.test.ts`
  （慢客户端、已结束响应、重复关闭）、`session-events.test.ts`
  （全部投影分支）。

**验证**

| 检查 | 结果 |
|---|---|
| `tsc --noEmit`（control-plane） | 通过 |
| `node --test`（control-plane） | 151/151 通过 |
| 覆盖率（control-plane src） | line 99.59% / branch 96.55% / funcs 94.12% |

**覆盖率例外**

- `app.ts` branch 91.67 / funcs 85.71：装配/关闭防御回调与 health 分支。
- `run-events.ts` branch 92.68 / funcs 90.0：trigger 防御形态、存储读取
  失败与未覆盖的防御回调（reentrancy 已覆盖）。
- `stream-tickets.ts` branch 93.75%：`redeem` 中“已过期但未被 prune 删除”
  的分支不可达（prune 先删）。
- `session-events.ts` branch 96.43%；其余新模块 100% 行/函数。

**已知限制**

- Run 生命周期由 `run-events.ts` 轮询已提交事实投影（覆盖 Driver 直接
  发起的 Run）；允许最多一个轮询间隔的延迟。轮询带重入保护、只处理活动
  阶段、仅在终态变化时读取 transcript，并清理已消失的 Run 状态。
- `driver.tick` 从 `scheduled` trigger 的 Run 事实派生；心跳未触发 Run 时
  没有单独的 tick 事件（记录为限制）。
- `model.call` 的 TTFT、`context.built` 的逐来源 trace、`tool.batch` 的
  参数摘要不在 core hook 载荷中，显式输出 `ttftMs/perSourceTrace/
  argumentSummaries: null`，待 core 扩展。
- `world.ingest` 只投影 accepted/duplicate/late/rejected/conflict 计数与
  issue code，不转发原始观察批次。
- 初始世界观察在 Observer 附加前可能已被 ingest，首个 `world.ingest`
  事件可能缺失；后续观察正常投影。
- 一次性 ticket 意味着浏览器 EventSource 重连必须重新签发 ticket。
- SSE 心跳默认 15 s；进程关闭时等待中的流最多延续一个心跳周期，F4-T5
  将加入显式流关闭。
- 并发流上限默认 64；ticket 上限 1000；环缓冲按事件数与 scope 数有界。
- `skill.lifecycle` 事件由 F3a §3.5 要求进入 F4 SSE，属该合同的扩展。

**评审结果**

- Standards：第 1 轮 FAIL（原始世界批次入环、replay TDZ、轮询成本、
  post-commit 500、tracker 覆盖数字）→ 已修复 → **增量复验 PASS**。
- Spec：第 1 轮 FAIL（run 字段、TTFT/逐来源 trace/工具参数缺失、
  `sessions=a,b`、快速 Run 丢 finished）→ 已修复/记录显式 null 与限制
  → **增量复验 PASS**。
- Security：`BATCH 4 SECURITY: PASS — no critical/high`；`__global__`
  scope 冲突、轮询成本、错误原文/提示文本泄露、流数量无上限已修复 →
  **增量复验 PASS**。


```text
Code Review
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: codebase-design; differential-review
- Reason for specialized review: new SSE subsystem and one-time ticket auth;
  event data exposure and stream resource bounds
- Review rounds: 2 (+ two delta verification rounds)
- Findings fixed: 15
- Remaining findings: none blocking; documented limitations above
- Final result: PASS
```

### 批次 5（F4-T5）记录

提交主题（预计）：`feat(control-plane): add serve CLI, recovery and supervisor`

**修改**

- `src/cli.ts`：
  - `ludens serve --data <dir> --catalog <file> [--host] [--port] [--allow-remote]
    [--static] [--no-auth] [--no-recover] [--no-reclaim-lock]
    [--heartbeat-file]`；布尔标志拒绝内联值（`--no-auth=false` 不得静默
    关闭鉴权）；`--port` 校验为 0–65535 的整数；
  - catalog 只按操作员给出的路径显式 `import()`，只接受默认导出的非空
    模块数组，不读取 manifest 路径、不运行时安装；
  - 未显式 `--static` 时，若仓库内 `apps/console/dist` 存在则默认作为静态
    控制台目录；不存在时保持纯 API；
  - 首次启动生成/复用 console token（不输出 token 本身）；`--no-auth`
    仅显式本地调试时关闭鉴权（偏离默认，须在操作手册标注）；
  - 共享审计日志：HTTP 写请求与异步操作完成都写入同一 JSONL；
  - `createControlPlaneApp` → `recoverSessions()` → HTTP 服务；恢复日志
    逐 Session 报告成功/失败；
  - stale registry lock 回收遵守存储层单写者契约：先获取
    `<lock>.reclaim` 守卫（`wx`，10 s 过期，内容含 nonce），再对被检
    文件执行 `rename` 到唯一临时路径，校验移动后的 inode/dev 与内容仍
    等于检查时的快照；不一致时用硬链接无覆盖地恢复原锁。格式损坏、
    PID 非安全整数、PID 存活或任何歧义一律 fail closed；守卫存在与文件
    被并发替换的窗口通过 inode/内容校验避免误删新锁；
  - heartbeat 初次写入失败使启动失败并回收资源；周期写入失败逐次写入
    stderr，由 supervisor 的停滞检测重启；
  - 启动在 audit/app/server 创建后任一环节失败时，逆序关闭 server、
    app（释放 registry lock）、audit；
  - SIGINT/SIGTERM：关闭 HTTP（先在途响应 drain，超时后销毁长连接）、
    `app.close()`（gate close → 等待 Run/异步操作 → 关闭 Session →
    关闭存储）、最后关闭审计；关闭流程对任一环节失败仍执行后续资源释放；
  - Windows 的 SIGTERM 为 TerminateProcess，语义在限制中记录。
- `src/app.ts`：
  - `close()` 先 `gate.runExclusive` 关闭闸门并在有界时间内等待活动 Run
    与异步操作，再关闭 Session/存储；闸门超时或首次关闭中途失败时允许
    重试关闭，避免残留 registry lock；
  - 新增 `states` 注入接缝（观察 recovering → running）与
    `gateTimeoutMs`（关闭超时测试）；`audit` 注入保持。
- `src/server.ts`：`close()` 先停止接受连接并 `closeIdleConnections()`，
  允许在途响应在 `shutdownDrainMs`（默认 5 s）内完成，超时后
  `closeAllConnections()` 销毁 SSE/长连接，再等待关闭完成。
- `src/operations.ts`：新增 `waitForIdle(timeoutMs)`，关闭时等待在途包
  操作结束。
- `scripts/supervise.mjs`：
  - 心跳停滞/缺失、退出码 75、非零退出、信号退出均重启；
  - supervisor 主动重启时设置 `restarting`，因此 CLI 对 SIGTERM 的
    优雅退出 0 不会被误判为“停止监督”；
  - 重启退避 1 s 起指数增长至 30 s，稳定运行 60 s 后重置；
  - SIGINT/SIGTERM：先 SIGTERM，宽限（默认 90 s，可
    `--shutdown-grace-seconds` 配置）后 SIGKILL，再退出 0；有界预关闭预算
    为 HTTP drain 5 s + 闸门 30 s + Driver 每 Session 最多 30 s + 异步
    操作 10 s（约 75 s）；其后的 `sessions.close()`/`stores.close()` 无
    超时，极端关闭可能超过 90 s 并被升级，下次启动回收 stale lock；
  - 同时以 `exitCode` 与 `signalCode` 判定子进程已退出，避免 Windows
    信号退出导致的重复重启。
- `examples/control-plane/adapters.catalog.ts`：静态 gridworld catalog 示例。
- 测试：`cli.test.ts`（真实进程：health、锁冲突、SIGKILL 后恢复与离线
  区间）、`cli-main.test.ts`（安全 stale-lock 回收、守卫新鲜/过期/损坏/
  目录、非法 PID、锁目录、启动失败资源回收、周期 heartbeat 失败、恢复
  成功/失败日志）、`cli-args.test.ts`（参数校验、默认静态目录、main 错误
  分支、shutdown/信号处理器）、`recovery.test.ts`（running/paused/
  stopped/broken，并断言 `recovering` 先于 `running` 写入）、
  `app-close.test.ts`（幂等关闭、关闭重试、闸门超时、构建失败释放存储）、
  `supervisor.test.ts`（75、崩溃、心跳缺失、心跳停滞、SIGKILL 升级）、
  `server.test.ts`（在途响应 drain 与超时销毁）。

**验证**

| 检查 | 结果 |
|---|---|
| `tsc --noEmit`（control-plane） | 通过 |
| `node --test`（control-plane） | 182 用例：181 通过，1 跳过（Windows SIGKILL 升级） |
| 覆盖率（control-plane src） | line 99.06% / branch 95.75% / funcs 90.56% |
| `cli.ts` | 93.77 / 88.76 / 64.29 |
| `app.ts` | 100.00 / 90.83 / 85.19 |
| `server.ts` | 97.71 / 98.16 / 96.55 |
| `operations.ts` | 100.00 / 100.00 / 100.00 |

**覆盖率例外**

- `cli.ts` 101–114、130–131、143–145、185–186、191–192、214–215、221–222、239–240：
  stale-lock 回收中只有并发替换/移动失败或守卫被并发接管的竞态窗口；已由
  inode/内容校验与 fail-closed 处理，但无法在单进程测试中确定性注入。
- `cli.ts` 483–484：heartbeat 定时器已建立后、返回前发生异常的防御清理；
  当前调用路径在定时器建立后不再抛出。
- `cli.ts` 531、537–539：信号回调转发与 `main` 的“保持服务”等待；前者已
  通过 `createSignalHandlers`/`createShutdown` 单元覆盖，后者必须有真实
  服务循环，仅子进程生命周期覆盖（V8 子进程覆盖率不合并）。
- `app.ts` 剩余分支：闸门超时后关闭重试的错误传播与恢复报告的错误路径
  属防御性分支；关闭主路径与重试路径已覆盖。
- `server.ts` 611–626：`handle` 自身抛错的最后兜底（正常路由错误在
  `mapError` 内处理），属防御性分支。

**已知限制**

- Windows 的 `child.kill("SIGTERM")`/Ctrl 关闭走 TerminateProcess，CLI 的
  SIGTERM 处理只在 POSIX 语义下可验证；CLI 测试在 Windows 接受信号退出。
- stale lock 回收只处理“JSON 中 PID 是安全整数且已死亡”的锁；格式损坏、
  PID 存活、非普通文件、超过 4 KiB 或任何歧义一律 fail closed，由操作员
  确认后手动删除。守卫与 inode/内容校验在正常路径上消除了误删新锁；
  若守卫恰好在 10 s 过期、另一启动者同时替换锁定文件、且被移动的活锁
  无法无覆盖恢复，则原持有者与新启动者可能同时认为持有锁（丢失锁窗口，
  非正常路径）。此时应停止两个进程并检查 `.stale-*` 后人工恢复。
  并发回收时未取得守卫的启动者 fail closed。
- supervisor 的心跳来自 CLI 的 `--heartbeat-file`；未配置 heartbeat 时
  只做崩溃/退出码重启。重启无次数上限，仅指数退避，持续崩溃由操作员
  观察 stderr。
- 单进程 v1：所有 Session 在同一进程中；远程部署/TLS 不在本阶段。
- `recoverSessions` 逐 Session 恢复，失败会报告但不阻止其他 Session。
- 本地信任模型：state/spec/provider 密钥文件按 0600 保存但不做完整性
  校验；篡改后恢复会触发 Agent/适配器活动。`--no-recover` 是缓解手段。

**评审**：

- Standards：第 1 轮 FAIL（supervisor 心跳重启被 SIGTERM→0 抵消、
  stale-lock read-then-delete 违反单写者契约、覆盖率声明不实、
  recovering→running 未断言）→ 修复 → 2 轮增量复核
  → **BATCH 5 STANDARDS: PASS**。剩余仅为非阻塞测试形态/类型断言小项。
- Spec：第 1 轮 FAIL（关闸/在途操作、启动失败资源泄漏、恢复过渡、
  静态控制台默认接线、`--no-auth` 偏离说明）→ 修复 → 2 轮增量复核
  → **BATCH 5 SPEC: PASS**。关闭顺序、启动清理、恢复、静态目录与鉴权
  均已复核。
- Security：`BATCH 5 SECURITY: PASS — no critical/high`；Medium
  stale-lock TOCTOU 已按存储契约重写（守卫 + rename + inode/内容校验 +
  硬链接恢复），Low 项（布尔内联值、PID 校验、supervisor 退避/SIGKILL
  升级、heartbeat 错误、关闭 finally、大文件读取上限）已修复 → 2 轮
  增量复核 **PASS**。残余为本地信任模型下的窄竞态窗口，已记录。

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: differential-review
- Reason for specialized review: local auth, stale registry lock/PID
  handling, startup/shutdown resource release, supervisor signal handling
- Review rounds: 4 (+ four delta verification rounds)
- Findings fixed: 16
- Remaining findings: none blocking; non-blocking test-shape smells and
  documented local-trust/race limitations
- Final result: PASS
```


### 批次 6（F4-T6）记录

提交主题（预计）：`docs(control-plane): document the HTTP and SSE API`

**修改**

- 新增 `docs/extensions/control-plane-api.md`（英文操作手册）：
  - 进程与配置：`ludens serve` 全部参数、配置优先级、环境变量、数据目录
    文件、token/Host 校验、`--no-auth` 本地调试偏离、静态控制台默认目录、
    恢复、锁冲突与 stale-lock 回收、SIGINT/SIGTERM 关闭顺序；
  - 传输约定：Bearer 鉴权、`Idempotency-Key` 语义、`HEAD`、请求大小、
    分页、错误信封、审计与脱敏、请求 ID；
  - 全部端点：health、adapters（含 202 异步操作及可观察完成方式）、
    providers、profiles、sessions（生命周期、operator message、next-mode、
    interrupt、runs/run 详情、executions、world、skills、workspace、
    reflexes），逐项列出参数、副作用、错误码与只读边界；
  - SSE：ticket 交换、一次性/30 s/作用域、`Last-Event-ID` 补发、gap、
    keepalive、并发上限、慢客户端断开，以及全部事件类型的数据模式；
  - 恢复/关闭/supervisor 操作说明、已知限制（Windows SIGTERM、本地信任、
    单进程 v1、极端关闭可能超过宽限）。
- `docs/tasks/framework-integration/README.md`：F4 复审期间保持“进行中”，
  评审 PASS 后在本提交内改为“已完成”，记录批次 1–5 提交与操作手册路径；
  只暂存本任务的 F4 行，保留其他终端未提交的 F3a 修改。
- 本 tracker：批次 5 状态/提交哈希、批次 6 记录。

**验证**

| 检查 | 结果 |
|---|---|
| 文档端点与路由表交叉核对 | 40 个路由（health 1、adapters 9、providers 6、profiles 5、sessions 17、streams 2）逐项覆盖 |
| SSE 事件类型与 `ControlEventType` 交叉核对 | 17 种（含 `gap`）全部列出 |
| 错误码/鉴权/配置与源码抽查 | 已修正 reviewer 指出的 actor、重复 Session 码、provider revision、ticket、`context.built`、关闭预算等偏差；逐端点错误码见手册 §3 汇总表 |
| 代码变更 | 无（仅文档）；批次 5 提交后工作树中本批次仅 README、API 手册与 tracker |

**评审**

- Standards：第 1 轮 FAIL（actor、重复 Session 码、provider revision、
  `context.built`、关闭预算、Windows/本地信任缺失、tracker 验证声明不实
  等）→ 修复 → 2 轮增量复核 → **BATCH 6 STANDARDS: PASS**。
- Spec：第 1 轮 FAIL（逐端点错误码不完整、生命周期错误语义、ticket 示例、
  SSE payload、关闭预算、代码变更披露）→ 修复 → 2 轮增量复核
  → **BATCH 6 SPEC: PASS**。
- 修复后复核：40 个路由、17 种 SSE 事件全部覆盖；provider check 成功/
  失败结构、PUT 缺失资源码、Session start/resume 组装错误码、关闭预算
  （约 75 s 有界预关闭 + 无界 Session/Store 关闭）与源码一致；tracker
  验证声明改为按源码抽查，README/tracker 状态在本提交内一致。
- 无代码变更：批次 5 提交后 supervisor 保持 90 s 默认，工作树无代码 diff。

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: none (documentation-only batch)
- Reason for specialized review: not applicable
- Review rounds: 3
- Findings fixed: 16
- Remaining findings: none blocking; summarized package.lifecycle result and
  grouped lifecycle rows are non-blocking documentation simplifications
- Final result: PASS
```

### 批次 7（F4-T7）记录

**问题与根因**

- 首轮 Run 的 `context.built` / `model.call` / 执行事件丢失：控制面在
  `driver.start`（它会等待首轮 Run 结束）之后才订阅 SessionObserver。
- 世界观察已经摄入 4 条，`world.ingest` 却显示 0：观察事件载荷是
  `{result, batch}`，投影读取了不存在的顶层 `results`。
- 历史 Run 关联缺失：SessionObserver 把核心 hook 信封压成
  `{kind, at, payload}`，丢掉了 `runId` / `turnId` / `operationId`。
- SSE 客户端要等 15 秒 keepalive 才拿到响应头：`writeHead` 未刷新。
- 停止后重启：投影按 Session 去重且从不解除，新的 observer 无法替换。

**修改**

- `packages/composition/src/session-runtime.ts`：SessionObserver 事件保留
  `eventId` / `runId` / `turnId` / `operationId`，并由 observer 分配单调
  `sequence`。
- `packages/control-plane/src/session-events.ts`：从
  `payload.result.results` 统计世界摄入；转发关联字段；挂载时补放
  observer 历史并按 `sequence` 去重；支持替换与 `detach`。
- `packages/control-plane/src/session-routes.ts`：`onSessionLive` 在
  `driver.start` 之前调用；停止或启动回滚时 `onSessionStopped` 解除订阅。
- `packages/control-plane/src/app.ts`：接线 `onSessionStopped`。
- `packages/control-plane/src/stream-routes.ts`：`flushHeaders()` 立即送出
  响应头。
- `apps/console`：`model.call` 保留 `runId` / `turnId` / `operationId`，优先按
  `operationId` 配对，缺少关联时显示未知；LLM 表新增 Run / 调用 ID 列。
- 测试：真实 HTTP + SSE 的 Gridworld 联调（首轮事件、世界摄入、SSE 首包、
  停止后重启）；投影单元测试（历史补放、sequence 去重、替换/解除）。

**验证**

| 检查 | 结果 |
|---|---|
| `npm test --workspace @ludens/control-plane` | 193 用例，192 通过，1 项 Windows 跳过 |
| `npm test --workspace @ludens/composition` | 634/634 通过 |
| `npm test --workspace @ludens/console` | 208/208 通过 |
| `node scripts/console-smoke.mjs` | 首轮 `world.ingest accepted=4`；`model.before=1` / `model.after=1` / `context.built=1`；`runId` 与 `operationId` 一致；SSE 响应头立即返回（不再等 15 s keepalive） |
| 分段耗时（自动冒烟，只读工具场景，单次样本） | 启动回执 1738 ms；首份观察 855 ms；首个模型请求 1300 ms；首条工具反馈 1357 ms；`run.finished` 1808 ms；首轮 2 次模型调用。启动回执仍晚于首轮反馈，说明 `start` 等待首轮 Run；尚未做 p95 |
| 执行事件手工联调 | 脚本模型改为调用 `skill__execute` 时，`execution.progress` / `execution.result` 正常投影，首条执行反馈约 1446 ms；执行完成后 `stop` 返回 `409 session_busy`（外部执行通知待 Agent 核对），本批不修改该生命周期规则 |
| 执行完成后的驱动缺口（新发现） | L4 执行完成不会触发 Driver 的新 Run；终态通知停在 `pending_wakeup`，在没有心跳/其他触发时 Session 无法停止。自动冒烟因此使用只读 `capability__list`，闭环仍可验证；该缺口留给优先项 2/3 |

**遗留**

- 启动时恢复：若订阅成功但 `driver.start` 失败，保留订阅（运行时可能仍存活），错误写入恢复报告；不在恢复路径自动 detach。
- `start` 仍等待首轮 Run；优先项 2 处理。
- Run 事实仍由 500 ms 轮询读取完整 Run/Turn；优先项 3 处理。
- 世界观察与执行仍无 Run 关联字段；本批不推断。
- L4 执行完成不会触发 Driver 的新 Run；终态通知停在 `pending_wakeup`，
  无心跳/其他触发时 Session 无法停止（冒烟中执行后 `stop` 返回
  `session_busy`）。属 Driver 触发与生命周期，记录给优先项 2/3。

**评审**

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: none
- Reason for specialized review: not applicable (event projection/lifecycle
  fix; no permission, sandbox, persistence-schema, or new module-boundary change)
- Review rounds: 4 (Standards 4, Spec 4)
- Findings fixed: 8 blocking (2 Standards hard: premature PASS claim,
  positional correlation merge; 1 Standards hard: stale verification counts;
  3 Spec missing/partial: segmented timing, unified world.ingest shape,
  review status; 1 Spec wrong: unmatched explicit operationId merge;
  1 failure-path test gap); plus attach fail-closed, shared issueCodes array,
  docs consistency
- Remaining findings: none blocking; pairing-loop duplication and the
  cross-package correlation field copy are documented judgement calls
- Final result: PASS
```

- Standards：第 1 轮 FAIL（状态提前宣称 PASS、显式 `operationId` 未命中时
  按位置合并）→ 修复；第 2 轮 FAIL（验证计数 207/208 不一致）→ 修复；
  第 3 轮 PASS；第 4 轮确认 resume 回滚测试后 PASS。
- Spec：第 1 轮 FAIL（缺少分段耗时、世界摄入结构未统一、状态提前宣称、
  显式 ID 未命中合并）→ 修复；第 2 轮 PASS；第 3、4 轮确认 PASS。
- 拒绝/保留的判断项：配对循环的重复代码保留（两种匹配语义不同，抽取会
  遮蔽差异）；关联字段跨包显式复制（避免新增共享类型耦合）；恢复路径在
  订阅成功、Driver 启动失败时保留订阅（运行时可能仍存活），已记录。
- 执行完成通知阻塞停止的发现未在本批修复：它属于 Driver 触发/生命周期，
  记录在遗留项，交由优先项 2/3。

### 批次 8（F4-T8 / F3 Driver：启动回执与执行完成触发）记录

**修改**

- `packages/composition/src/driver.ts`：`start` 支持
  `waitForFirstRun:false`；在运行时报告 active Run、Driver 决定不运行或达到
  2 秒就绪上限后返回，首轮在后台继续。订阅 L4 执行终态并以
  `execution_completed` / `execution_failed` 触发一次有界 Run；取消使用
  `scheduled / execution_cancelled`，不伪装成失败。同一执行只触发一次；
  触发 Run 抛错时重新入队；挂载时补放 observer 历史中的执行终态。
- `packages/control-plane/src/session-routes.ts`：就绪
  `session.state` / `adapter.health` 在 `driver.start` 之前发布；start/
  resume 使用早返回。start/resume 的投影错误会使动作失败并回滚；pause/
  stop 的状态发布仍是尽力而为（与之前一致），差异已在此记录。
- `scripts/console-smoke.mjs`：真实 `skill__execute` → 执行终态 →
  执行完成触发第 2 个 Run → 脚本模型 `skill__status` 核对 → 停止成功；
  记录分段耗时。
- 测试：Driver 早返回/执行触发；控制面真实 HTTP 早回执；就绪事件顺序；
  暂停/消息用例适配首轮后台完成。

**验证**

| 检查 | 结果 |
|---|---|
| `npm test --workspace @ludens/control-plane` | 195 用例，194 通过，1 项 Windows 跳过 |
| `npm test --workspace @ludens/composition` | 638/638 通过 |
| `node scripts/console-smoke.mjs` | 启动回执 1290 ms < `run.finished` 2845 ms；首份观察 897 ms；首个模型请求 1463 ms；首条执行反馈 1875 ms；第 2 个 Run 由执行完成触发；停止成功 |
| 暂停竞态 | `start` 等到 active Run 出现、决定不运行或 2 秒上限才返回；暂停/消息测试先等首轮结束 |

**遗留**

- 进程启动仍先完成恢复再监听 HTTP；未改。
- 启动阶段尚未在控制台做独立面板。
- 单次样本，未做 p95。

**评审**

```text
Code Review
- Mandatory skill: mattpocock/skills / code-review
- Specialized skills: codebase-design (interface/seam assessment)
- Reason for specialized review: cross-layer Driver contract and start semantics
- Review rounds: 3 (Standards 3, Spec 3)
- Findings fixed: 2 Standards hard (thrown trigger Run lost the fact;
  cancelled execution mislabeled as failure); 2 Spec blocking (smoke claimed
  reconciliation in the wrong Run; start-receipt assertion only printed);
  test gaps (failed/cancelled/requeue/history, real frame order); poll bound,
  history replay, 250 ms retry, overflow visibility, docs consistency
- Remaining findings: none blocking; duplicate test harnesses and the
  bookkeeping-failure retry ambiguity are documented judgement calls
- Final result: PASS
```

- Standards：第 1 轮 FAIL（触发 Run 抛错丢失事实、取消被报成失败）→ 修复；
  第 2 轮 PASS；第 3 轮确认 250 ms、signal 关联、溢出错误后 PASS。
- Spec：第 1 轮 FAIL（冒烟在错误的 Run 里核对状态；启动断言只打印）→
  修复；第 2、3 轮 PASS。
- `codebase-design`：`SessionDriver.start` 仅增加一个有名字的可选参数，
  执行触发是 `tick` 背后的实现细节；无新模块边界，接口仍保持小而深。
  结论：不需要拆分或新增 seam。
- 判断项保留：三个 Driver 测试 harness 有重复（场景不同，未抽取）；
  `recordRunFinished` 记账失败会重触发（有界）；溢出只记录 lastError。
