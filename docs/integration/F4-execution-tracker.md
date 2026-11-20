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
| 批次 3 | 待开始 | — |
| 批次 4 | 待开始 | — |
| 批次 5 | 待开始 | — |
| 批次 6 | 待开始 | — |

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
- 异步操作完成通过 `onOperationFinished` 写入审计（actor、操作、结果）。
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
