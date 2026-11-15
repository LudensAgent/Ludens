# P8 运行手册 — Hooks、隔离研究与诊断

| 项目 | 内容 |
|---|---|
| 状态 | A/B 已验证；C1/C2 未验证 |
| 适用批次 | P8（T1–T9） |
| 任务记录 | `docs/tasks/p8-hooks-subagents.md` |
| 架构决策 | `docs/adr/0010-p8-hooks-subagents-observability.md` |

> 本手册描述仓库中真实存在的接口、命令与限制。A/B 级测试通过不等于
> 生产可用，也不等于真实模型质量已验证。

## 1. 权限与委派

### 1.1 主 Agent 工具

| 工具 | 权限 | 行为 |
|---|---|---|
| `subagent__research` | `research:start` | 启动一次有界只读研究，返回 running execution id；不选择课题、工具或额外预算。 |
| `subagent__result` | 无 | 读取本 Session、固定 compute binding、`subagent_research` capability 所有的有界状态/报告。 |
| `subagent__cancel` | `research:cancel` | 只取消 compute 研究任务，不取消游戏执行。 |

所有权来自可信 `ToolCallContext.sessionId`，模型参数不能指定 owner。
`subagent__result` 对跨 Session、跨 binding、跨 capability 一律返回
`execution_not_found`。`subagent__cancel` 依赖 P6 runtime 的 origin/binding
校验；外部 Session 得到 `permission_denied`。

### 1.2 子任务授权

- Grant 固定 `delegationId/ownerSessionId/principalKey/providerIds/toolNames/
  expiresAt/authorizationVersion`。
- 子工具、Provider 与 P3 自动检索均受四路交集限制；模型不能扩大。
- 子 Session 与父 Session 必须不同；旧 grant 版本、过期或撤销立即拒绝。
- 子任务持有自己的读 lease；父 Run 结束不会释放或取消子 lease。

### 1.3 固定 binding

- 游戏与 compute 使用不同 `ExecutionBinding`；同一 journal 上交叉
  `getStatus/cancel` 返回 `binding_mismatch`。
- compute binding 为 `SUBAGENT_COMPUTE_BINDING`；自定义 binding 不会让
  `subagent__result` 放宽所有权。

## 2. 预算与接纳

- 研究预算包含模型调用、工具调用、时长、单次/总 token、结果字节与证据数。
- 预算在接纳前校验；不合法请求不启动子任务。
- 共享接纳窗口保护“开始新工作”和“提交资源变更”；结构变更在短期独占
  窗口重新检查 blocker，不持有锁等待整轮模型或外部执行。
- 预算准入不使用 Metrics/Hook；诊断故障不得反转业务结果。
- 主模型保留容量由组合层保证；研究任务不无限排队，blocked 返回可行动
  原因（如 `admission_busy` + blockers）。
- 取消保留已产生事实与未结算用量；不把已发送但未知的用量全额退款。

## 3. 结果与交付

1. 研究任务通过 P6 固定 compute Port 启动；主工具返回 running，主 Run
   以 `external_handoff` 结束。
2. 子任务完成后先保存 artifact（报告、证据、引用、usage、diagnostics），
   再写终态与 resultRefs。
3. P6 生成 Notice；Receipt Barrier 确认原工具批次已落盘后才交付 P5。
4. P5 Observation/Wakeup 幂等；重复 delivery 不重复 Observation。
5. `eventForNotice` 只能补充有界领域事实，必须保留 notice id/session；
   抛错或身份漂移记录为 pending，不中止其他通知。
6. 未送达结果不清理；重启后只补交付。

## 4. 恢复与重启

### 4.1 文件后端

- Journal：`createFileExecutionJournal({dataDir})`
- Artifact：`createFileResearchArtifactStore({dataDir})`

写入使用 temp + fsync + rename；读取校验 envelope、origin/binding、状态、
usage、artifact/report 关键字段。损坏或版本不符明确报错，不返回半成功。

### 4.2 状态判定

- 已保存终态与 resultRefs：`getStatus` 返回同一结果，recover 只报告
  待交付通知。
- 无法确认旧 worker 是否仍活跃：`unknown`，保留预留与对账证据，不冒充
  失败或取消。
- 确认旧进程已退出且没有可继续 worker：`failed(worker_lost)`，不自动重跑。
- 用户或主 Mind 明确要求重做：产生新 Tool Call、新 taskId、新授权与预算；
  不复用旧 ID 重启。
- 不持久化半段推理，不默认恢复 child Transcript。

## 5. 保留与隐私

- 默认不持久化 child Transcript；只保留有界 artifact、证据摘要与诊断。
- 指标标签有界：不使用任意 query、documentId、原始坐标或错误文本作为
  无限标签。
- 日志默认不含正文和凭据；运维只读取最小必要 artifact。
- 结果长度、证据数、引用数与 excerpt 均受预算限制；超出以显式
  `truncated/omitted` 标记。
- 未送达结果不得因清理策略删除；先确认交付或明确运维处置。

## 6. 运维查询

需要回答的问题与查看位置：

| 问题 | 位置 |
|---|---|
| 授权来源、固定 Profile、generation | P6 control record + research record |
| 允许的工具/Provider、调用数、未结算用量 | research artifact 的 profile/grant/usage |
| 主 Run 是否交接、worker 是否活跃 | 主 Transcript 的 running tool result + P6 getStatus |
| 报告是否提交、依据哪些证据 | artifact.report + evidence receipts |
| 结果处于未保存/待观察/待唤醒/已交付 | P6 journal notice 的 stage |
| 资源更新为何 blocked | admission blockers / P7 ExtensionError details |

## 7. 命令

以下 npm 命令在 `packages/core` 执行：

```bash
cd packages/core
npm run typecheck
npm test
```

全量结果（2026-11-15）：1198 passed，typecheck 通过。

以下示例命令在仓库根目录执行（可在上一步后 `cd ../..`，或新开终端）：

```bash
cd ../..   # 如已在仓库根目录则省略
node -e "import('./examples/research-runtime/run-smoke.ts').then(m => m.runResearchSmoke()).then(r => console.log(JSON.stringify(r)))"
```

观察：`status=completed, delivered=1, wakeups=1, subsequentRun=true,
released=true, resourceReleased=true, redelivered=0`。

机制诊断：

```bash
node examples/p8-diagnostics/run-diagnostics.ts
```

默认摘要（机器相关，不作为性能结论）：
`hooks=500 completed=500 dropped=0`；
`research iterations=20 completedRuns=40 usageCoverage=1`；
`mainSampleMessages=1 mainSerializedBytes=125`；
`childRequestSamples=40 childMaxSerializedBytes≈802`；
`diagnosis status=ok samples=80 gaps=[] advice=[]`。

小样本：

```bash
node -e "import('./examples/p8-diagnostics/run-diagnostics.ts').then(m=>m.runDiagnostics({iterations:3})).then(r=>console.log(JSON.stringify(r.diagnosis)))"
```

预期 `status=insufficient_data`、`dataGaps` 含
`sample_count_below_minimum`，且不自动调整任何配置。

## 8. C1/C2 启用清单（未验证）

- [ ] 真实应用入口、凭据/数据授权、Profile 与 Provider 计量能力已核验。
- [ ] 真实版本化只读资料源有确定访问范围，不要求整站爬取。
- [ ] 持久化 P6 Journal、research artifact、WakeupDeliveryStore 已接线。
- [ ] 主 Session 关闭检查覆盖活动研究、未结算任务和未交付结果。
- [ ] 真实模型自主选择读取与 report，而非脚本伪造调用。
- [ ] 缺证据、错误引用、partial、耗时与成本已有样本记录。
- [ ] 游戏部署额外验证事件/执行及时性与所有入口的共享接纳边界。

## 9. 已知限制

- 准入窗口为单进程范围，不解决跨进程锁与活动任务热迁移。
- 文件后端与重启测试使用脚本化模型，不代表真实模型质量。
- 核心尚未自动生产 `tool_handler` 与 `research` Metrics fact；只有显式
  记录这些 fact 的组合或测试可以使用相关建议，无数据时返回
  insufficient_data。
- 诊断时间为机制测量，只用于同环境比较。
- 研究质量、引用正确率与真实成本需要独立真实模型实验。
