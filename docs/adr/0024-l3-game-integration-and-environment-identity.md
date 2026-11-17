# ADR 0024 — L3 Game Integration Package and Environment Identity Boundaries

| 项目 | 内容 |
|---|---|
| 状态 | `Accepted`（L3 Architecture Freeze；2026-11-18 架构负责人接受） |
| 日期 | 2026-11-18 |
| 目标分支 | `integration/l3-platform` |
| 代码基线 | `b7c8efe`（L3-A～G 冻结后；补充只读核对；本 ADR 不包含实现） |
| Accepted by | 架构负责人（用户于 2026-11-18 任务指令确认接受） |
| Accepted baseline | `integration/l3-platform` @ `7ca2bbb`（L3-A～G + Final Supplement S1–S6 文档冻结） |
| Accepted scope | L3-A～G 与 Final Supplement S1–S6 架构合同；§6 Deferred/Open 不因接受而变为已实现 |
| 上游 | ADR 0019（能力/执行边界）、ADR 0020（认知资源合同）、ADR 0023（World Model） |
| 下游文档 | `docs/architecture/l3-*.md`、`docs/tasks/l3-architecture-freeze.md` |

> **注意**：本 ADR 已于 2026-11-18 由架构负责人接受。`Accepted` 表示
> 架构合同已被接受，不表示实现已完成、已强制或已取得 E4/E5 证据；
> §6 列出的 Deferred 与 Open Decision 仍需后续单独推进。

---

## 1. Context

Ludens 已具备：

- L4 `SkillAdapterPort` / `BaseSkillImplementation` /
  `BaseImplementationIdentity` / 固定执行描述；
- L5 Memory / Knowledge / World Model provider 与 L5.3 acceptance；
- L6 Skill Registry / Resolver / FixedExecutionDescription；
- Core `GameAdapterPort`、P7 ResourceProvider、P5 EventSource 与
  `createSessionEventBinding`；
- PC-5 Adapter event source per-Session binding。

但此前没有一个**游戏接入单元**的稳定合同：

- 没有 Game Integration Package 的 manifest、资产布局、版本、
  完整性与 provenance；
- 没有 package 资产 → L5.2 Knowledge ingestion / L6 `registerBase`
  的标准映射；
- `BaseImplementationIdentity` 的五字段缺少可信构建路径，且 L6
  注册记录不可变，无法原位替换实现；
- 环境/世界/事件身份没有统一映射，存在隐式等同风险；
- 多 Session 共享 Adapter/source 的所有权未冻结；
- 首个真实 Adapter 的可执行代码信任模型未选择；
- 旧 `GameAdapterPort.getExecutionPort()` 的处置未决定；
- 是否需要新的共享合同包没有证据。

PC-4 审计与 PC-7 设计输入、L6.6-A 集成冻结提供了事实基线，但没有
形成可执行的 L3 合同。

---

## 2. Decision

### 2.1 L3 定位

L3 是 **Game Integration & Capability Package Layer**：把具体游戏的
Knowledge、Base Skill 声明、可信实现绑定、原子动作运行时、环境观察
和事件源组织成可装配的接入单元。

L3 不拥有 Skill Registry、Knowledge DB、Execution Runtime 或
Event Bus；这些分别属于 L6、L5、L4、Core。

### 2.2 三层执行模型

```text
Agent → exact SkillRef → L6 resolve → FixedExecutionDescription
      → P6 executionId → L4 → BaseSkillImplementation
      → game-specific Atomic Action → Game Runtime
```

- Atomic Action：Adapter 内部最低层控制原语，不注册为 Skill、不作为
  L7 工具、不进入 L4 IR；不新增公共 `AtomicActionRuntime` interface。
- Base Skill：L6 可注册、L4 可执行的有界能力；内部可组合 Atomic
  Action 和局部反馈控制。
- Derived Skill：L6 定义/验证/解析，L4 解释；L3 不解释 IR。

### 2.3 Game Integration Package

- 逻辑布局 + `ludens.game.json`，manifest schema version 1；
- 版本维度分离：manifest schema、package、game、adapter runtime、
  Skill、implementation、observation/event contract；
- Manifest 是声明，不是权限/信任；不能自报 `trusted`、grant、
  providerId 或环境身份；
- 数据资产与可执行实现分级；首期只支持同仓 builtin runtime，
  外部包/签名/沙箱 Deferred；
- Knowledge 资产 → L5.2 显式 ingestion；Base Skill 声明 →
  L6 `registerBase`；不新增第二 Registry/Knowledge DB；
- Contract id、observation/event contract id 必须跨已安装 package
  全局唯一。

### 2.4 Skill / Implementation 身份

- `BaseImplementationIdentity` 五字段：
  - `registrationId`：L6 从精确 `SkillRef` 派生；
  - `providerRegistrationRevision`：per-registration 声明哈希；
  - `bindingKey`：包声明的实现槽位；
  - `implementationId`：实现家族稳定身份；
  - `implementationVersion`：实现精确版本。
- Identity 一致性（L4 精确匹配）、实现真实性（L3 package/trust
  allowlist）、运行时兼容（L4 environment）是三种不同事实。
- L6 `BaseRegistration` 的 ref/binding 不可变，且没有 rebind/update
  API。因此任何 implementation binding 变化必须新增 Skill `version`
  （新 SkillRef/contentHash）并以新绑定注册；原位 rebind 为
  Rejected/Gap，未来需要单独的 L6 合同与批准。
- 兼容窗口 = Adapter 仍提供旧五字段实现；旧 FixedExecutionDescription
  不会自动迁移。
- 旧 material 的 L4 执行不读取 L6：`revokeRegistration`/`disable`
  不会自动使其失效；需要组合层在 Adapter 目录或 material 准入层
  实施失效策略。

### 2.5 环境 / 世界 / 事件身份

- `packageId`、`adapterId`、`gameId`、`worldKey`、`worldId`、
  `generation`、`portId`/`scopeId`、`environmentBindingId`、
  `sourceId`/`sourceEpoch`/`sourceEventId`/`sequence`、
  `executionId`/`operationId` 分别建模。
- 禁止隐式等同：`worldKey ≠ worldId`、`environmentBindingId ≠
  portId`、`sourceEpoch ≠ generation`、`adapterId ≠ packageId`、
  L5 providerId ≠ L6 providerId 等。
- `environmentBindingId` 由组合层派生：

  ```text
  "envbind:sha256:" + sha256(canonicalJson({
    format: "ludens.environment-binding",
    schemaVersion: 1,
    packageId, adapterId, gameId,
    worldKey, worldId, generation
  }))
  ```

  不包含 environmentRevision/port/scope/source 等；重置/回滚改变
  generation，切换服务器/存档改变 worldKey/worldId（generation 按
  新世界取值）；两者都重建 binding。
- 生产环境不得使用缺省 `"default"` generation；无法确定世界身份时
  fail closed（代码强制 Deferred）。
- Observation 是有界事实；Event 是变化通知；两者都不能自动成为 L5
  当前真值。Execution result 固定为 `reported`，必须经 L5.3
  acceptance。
- Adapter source 经 Core P5 per-Session binding；`environmentBindingId`
  由组合层包装 normalizer stamping；共享 source 为 borrowed，Session
  dispose 只释放订阅。

### 2.6 组合与信任

- Application Composition 是唯一装配者；一个 Runtime、一个 L6
  Registry、一个 L4 Interpreter、一个 P6 Journal/Notice、一个
  P5 Event Bus/ResourceService。
- Adapter 以 **host + per-Runtime lease** 共享：host 拥有
  connection/ledger/cache/source；每个 Runtime 收到一个 ref-counted
  lease。Lease 可暴露 **GameAdapterPort**（Core）与
  **SkillAdapterPort**（L4）两个 facade，二者共享同一 host 环境/
  实现目录，不创建双连接/双 ledger/双 source。Session 关闭只释放
  lease，host 在最后一个 lease 释放时关闭 owned connection。Core
  一个 Runtime 只有一个活动 Session，多 Session 通过多个 Runtime +
  lease 实现。
- 共享 Host 全局重连：Host 产生新 `sourceEpoch`，Lease 通知
  composition，composition 在确认环境身份后协调所有受影响 Session
  binding；每个 binding 保持自己的去重/序列/诊断状态。旧 epoch 迟到
  事件拒绝；新 epoch 未确认前不进入 L5.3。当前同世界用
  suspend/restore；新世界必须 dispose 旧 Runtime/lease + 新建
  Runtime/lease + 新 worldSessionId；轻量 per-binding handover API
  为 Gap/Deferred。不修改 PC-5 reconnect 算法。
- Knowledge API 与存储 Backend 分离：`KnowledgeDocumentStore` 权威，
  `KnowledgeSearchIndex` 派生且可重建，`KnowledgeSourceSnapshotStore`
  保存来源证据；SQLite/FTS5 是首个参考后端。source/domain/document/
  provider/backend/package 身份概念分离；当前没有独立 `backendId`
  字段，`providerId` 即 backend 实例身份；独立 backendId 为 Open
  Decision。Game Package 不指定数据库。
- Retrieval 可选：FTS/Semantic/Hybrid/rerank 是可选能力；不新增通用
  `retrievalMode`；不同算法 score 不假装同一量纲；L7 通过
  discover/search/read 渐进披露。FTS 已实现，Semantic/Hybrid/
  Embedding 为 Deferred。
  详见 `docs/architecture/l5-knowledge-backend-and-provider-composition.md`。
- Package Loader 只做校验与安装计划；不执行、不授予 grant、不动态
  import/eval、不创建第二 Registry。
- 安装是显式 saga：预校验 → 可见性隔离 → Knowledge → L6 注册/
  验证/发布 → runtime allowlist → composition 激活 → 可见性提交 →
  记录。没有跨 store 全局事务；失败保留事实并停止激活。
- 可见性隔离通过 composition 持有的委派 capability provider 替换
  discovery 实现；不修改不可变的 `readableNamespaces`，也不替换
  构造期的 `generalProviders`。
- 安装窗口由 composition 的部署级准入闸门保证；
  `ExtensionLifecycleGuard` 是 Runtime 内部构造，不是可注入选项。
- 安装 ≠ 授权；grant 来自可信组合/操作者，admission 与每次 base
  call 重检。
- 旧 `getExecutionPort` 保留为 Legacy/compatibility；新包不实现；
  组合层用 `createSkillExecutionPort` 单路接线；移除需迁移 + ADR。
- 不新增 `@ludens/adapter-contracts`；当前依赖图无循环，且没有两个
  独立 Adapter 证明需要共享包。未来提取需单独 ADR。

---

## 3. Alternatives Considered

| 替代方案 | 结论 | 原因 |
|---|---|---|
| Package Loader 作为 Runtime 扩展 | Rejected | 混淆安装与运行，扩大权限面 |
| 新建 GameKnowledgeRegistry / 第二 Skill Registry | Rejected | 双重身份/版本权威，违反 L5/L6 所有权 |
| provider-wide `providerRegistrationRevision` | Rejected | L6 无 provider 级 revision record；不可变注册 + 部分安装会产生混合 revision |
| 原位 rebind 同一 SkillRef | Rejected（当前）/ Gap | L6 无 rebind API；需要单独合同与批准 |
| 隐式 `worldKey = worldId` / `environmentBindingId = portId` | Rejected | 不同层身份；会隐藏世界切换/分区错误 |
| 缺省 generation 直接用于生产 | Rejected | 混合不同世界事实 |
| 外部可执行包 + 沙箱/签名 | Deferred | 当前只有 builtin 信任；不得伪装已实现 |
| 新增共享合同包 | Rejected（当前） | 依赖图无循环；一个参考 Adapter 不足以证明稳定公共面 |
| 两套 execution port/event source | Rejected | 重复权威/重复投递 |

---

## 4. Consequences

### 4.1 正面

- 新游戏接入主要是提供 Package、Knowledge、Base Skill 声明和 Adapter
  实现，而不是修改 L4/L5/L6 通用架构。
- Skill/implementation/环境身份可精确对账；旧 material 不会被静默
  迁移。
- Knowledge/World/Event 边界清晰；事件与执行结果不会冒充直接观察。
- 安装、授权、执行、证据分层明确；没有第二 Registry/Runtime。

### 4.2 代价与限制

- 实现更新必须新增 Skill 版本/注册；L6 Registry 会有更多精确版本，
  旧描述不会自动迁移。
- 当前没有 L6 rebind/update 合同；需要未来单独设计。
- 没有外部包沙箱/签名；首期只支持同仓 builtin。
- 世界身份/生成检测依赖真实 Adapter；本阶段没有 E4 证据。
- 多 Session 共享需要组合层实现 Adapter lease/ref-count；Core 当前
  一个 Runtime 只有一个活动 Session，且 Session 关闭会调用传入对象
  的 shutdown。没有 lease 时必须一 Runtime 一 Adapter 实例。
- Package Loader、schema 校验器、安装 saga 均未实现。
- L5 Knowledge 没有 namespace 可见性；安装期间静态文档可能提前
  可见。
- L4 不读取 L6 注册状态；撤销注册不会自动阻止已有 material 执行，
  需要组合层策略。

### 4.3 不影响

- L4-CG-06/07、L5.4–L5.6、L6.6-B 的门禁状态不变。
- 本 ADR 不关闭任何既有 L4/L5/L6 缺口。
- 不新增公共 TypeScript API。

---

## 5. Validation

| 验证 | 结果 |
|---|---|
| L3-A 现有合同清单 | 完成；所有符号/调用点指向代码；Review PASS |
| L3-B Package 规范 + schema 草案 | 完成；Standards/Spec/design 三轴 PASS |
| L3-C Skill/Implementation 合同 | 完成；三轴 PASS；修复了 rebind/revision 设计缺口 |
| L3-D 环境/观察/事件合同 | 完成；三轴 PASS；修复了身份表/幂等/stamping |
| L3-E 组合/信任边界 | 完成；三轴 PASS；修复了可见性/准入/Adapter lease |
| L3-F 三种虚拟游戏演练 | 完成；三轴 PASS；无通用 L4 游戏专属字段 |
| L3-G 最终冻结 | 完成；三轴 PASS；本 ADR 已于 2026-11-18 由架构负责人接受 |
| Final Supplement S1–S5 | 完成；三轴 PASS |
| Final Supplement S6 | 完成；三轴 PASS |
| E4/E5 | 未执行；不得声称 |

验证方式：源码符号核对、三轴 `code-review`/`codebase-design`、
三种虚拟游戏合同演练；没有真实 Adapter/游戏/模型。

---

## 6. Deferred / Open

- Package Loader 与 schema 校验器实现；
- 外部包签名、沙箱、安装审批、运行时下载；
- L6 rebind/update 合同；
- Provider-wide revision（仅在未来 L6 增加 provider revision record
  时重新考虑）；
- Adapter operation ledger 跨进程持久化；
- P6/L4 `prepared` 语义统一（L4-CG）；
- 真实世界身份/generation 检测、sourceEpoch/replay 证据；
- L5 cursor ↔ P5 sequence 映射；
- 共享合同包提取（当前 Frozen: 不新增；未来需重新评估）；
- `getExecutionPort` 移除（需调用点迁移 + ADR）；
- Core 调用方注入 LifecycleGuard / provider 替换 API（若未来需要）；
- `trustedSourceIds` 生产强制的代码实现；
- `environmentBindingId` 派生函数实现；
- Adapter lease/ref-count 与全局 epoch coordinator 实现；
- L6 `canonicalizeJson` 公共出口；
- Knowledge PostgreSQL Document Store、Vector Index、Embedding、
  Semantic/Hybrid/Rerank、CompositeKnowledgeProvider、L5→P7 adapter；
- L5 独立 `backendId` / 一 Backend 多 Provider；
- Semantic/Hybrid capability metadata 形状；
- 跨 Provider ranking/fusion policy；
- 正式 index status code/字段；
- license/attribution 持久化位置；
- L4-CG、L5.4–L5.6、L6.6-B。

> **Frozen 不等于已实现/已强制**：本 ADR 的 Frozen 决策是合同与
> 架构决定；上面列出的实现/强制项仍是 Deferred。E0 证据不证明
> 运行时行为。Deferred 与 Open Decision 不是互斥集合：Deferred 描述
> 实现/验证边界，Open Decision 是后续必须由负责人选择的队列；同一
> 主题可以同时出现在两者中。

---

## 7. References

- `docs/architecture/l3-game-integration-architecture.md`
- `docs/architecture/l3-game-integration-package-spec.md`
- `docs/architecture/l3-skill-implementation-binding.md`
- `docs/architecture/l3-environment-observation-event-contract.md`
- `docs/architecture/l3-composition-and-trust-boundary.md`
- `docs/architecture/l3-cross-game-generality-review.md`
- `docs/architecture/l5-knowledge-backend-and-provider-composition.md`
- `docs/architecture/l3-existing-contract-inventory.md`
- `docs/tasks/l3-architecture-freeze.md`
- ADR 0019、ADR 0020、ADR 0023
