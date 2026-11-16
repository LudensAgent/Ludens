# @ludens/capabilities

Ludens 的能力域包，负责 Skill 定义、精确身份、不可变内容、候选修订、
发布、生命周期、证据引用和持久化恢复。首期以同仓源码方式消费，不发布
构建产物。

## 当前状态（L6.1）

- `./contracts` 提供最小公共合同：`SkillKind`、`SkillRef`、
  `GameVersion`、`GameVersionRequirement`、`GameVersionMatch` 与
  纯函数 `matchGameVersion`。
- `./registry` 提供内聚的 `SkillRegistry` facade、领域类型、稳定错误与
  canonical content hash。
- `./storage/*` 是内部持久化 seam：内存 Store 与单文件 Store；Store
  不是公共业务管理器。
- L6.1 已实现并通过 A--F 批次验证；最终完成状态与覆盖率例外以唯一
  台账为准。已实现精确读取、可信 base 注册、派生候选修订、发布、默认指针、
  deprecate/disable/revoke、多源血缘、验证/试用/使用证据引用、
  `expectedRevision` 并发控制、`mutationId` 幂等、原子提交和
  fail-closed 恢复。
- 本包仍不包含发现/排序/P7 Provider（L6.2）、IR/Validator/Resolver
  （L6.3）、L4 执行/P6 桥/Adapter（L6.4）、自动试用与学习（L6.5）
  或真实游戏集成（L6.6）。

## 公共合同

- `SkillRef`：`namespace`、`skillId`、`version`、`contentHash` 四字段
  精确引用；`version` 不得为 `latest`；hash 为
  `sha256:<64 位小写 hex>`。
- `GameVersion` / `GameVersionRequirement`：`exact` 或 `one_of`；
  同 scheme 严格字符串比较，不做 trim、大小写折叠或版本补零。
- `matchGameVersion`：纯函数；`unknown` 不等于 incompatible。
- content hash（canonicalization v1）：白名单语义投影、按 Unicode code
  point 排序 key、保留数组顺序、字符串原样 UTF-8、拒绝 `undefined`、
  非有限数字、`-0`、非 plain object、稀疏数组与 symbol/非索引属性；
  SHA-256 前缀 `sha256:`。
- 定义按 `kind` 区分：`base` 使用基础执行合同且不得带 lineage；
  `derived` 使用内嵌 artifact 并必须声明至少一个精确 lineage 来源。

## Registry

```ts
import { createSkillRegistry } from "@ludens/capabilities/registry";
import { createFileRegistryStore } from "@ludens/capabilities/storage/file-store";

const registry = createSkillRegistry({
  store: createFileRegistryStore({ filePath: "./data/registry.json" }),
});

await registry.open();
// ... use the registry with a trusted RegistryContext ...
await registry.close();
```

读写操作：

- `getExact(ref, context)`：精确读取定义、base registration、releases、
  lifecycle、默认指针与聚合 revision。
- `getCandidate(namespace, skillId, revision, context)`：读取候选修订、
  lineage 与按 contentHash 关联的 validation/trial 引用。
- `listAuthorized(scope, context)`：按 namespace 和候选可见性列出，
  不做语义搜索或排序。
- `registerBase(input, context)`：仅可信 provider（
  `registry.base.register` + `providerId`）。
- `createCandidate` / `reviseCandidate`：Agent/授权主体仅能创建或修订
  `derived`；原始创建后必须用 `reviseCandidate`，旧修订不可改写。
- `recordValidation` / `recordTrial` / `recordUsage`：分别要求
  `registry.evidence.*` 权限，绑定精确 contentHash。
- `publish(input, context)`：发布精确 base 或候选 head；需要
  `registry.publish`。
- `deprecate` / `disable` / `revokeRegistration`：需要
  `registry.lifecycle`；只追加 lifecycle，不物理删除。
- `getMutation(mutationId, context)`：按 actor + mutationId 读取幂等
  receipt。
- `open()` / `close()`：close 先排空在途 mutation，再释放 Store。

可信 `RegistryContext` 提供 `actorId`、`source`、`permissions`、可选
`providerId` 与可读 namespace 范围。payload 不能自报 actor、provider
或权限。未发布候选只对 `registry.candidate.read` 或创建者可见；已登记
base 与已发布 release 对普通读者可见。

## 发布门禁

- 目标必须是存在的精确 base registration（状态 `registered`）或当前
  候选 head。
- 至少一条 `passed` validation 绑定同一 contentHash。
- 派生发布还要求至少一条 `outcome: "observed"` 的 trial。
- 依赖非空时必须注入 `lockedClosureValidator`；seam 缺失、抛错、
  `unavailable` 或畸形结果返回 `dependency_validation_unavailable`，
  `invalid` 返回 `dependency_validation_failed`。空依赖集合视为闭包
  平凡有效，不调用 seam。
- L6.1 的发布策略是可信 `registry.publish` 权限；`policyRef` 仅记录
  授权依据引用，不解析外部策略。
- 同一精确 ref 只允许一个 release；默认指针与 release、lifecycle、
  mutation receipt、revision 在同一快照原子提交。

## 持久化

- 单文件版本化快照：envelope 含 `schemaVersion`、`stateHash`、`state`；
  提交先校验完整状态与按聚合的 `expectedAggregates`，再写临时文件、
  `sync`、原子 rename。
- 启动校验 schema、stateHash、定义 hash、记录引用、lifecycle 顺序、
  receipt 指向与默认指针；损坏或未知 schema fail closed，不当作空
  Registry。
- 进程级单写入者：`<file>.lock` 存在即 `storage_busy`；stale lock
  不自动回收（避免 TOCTOU），需人工确认无写入者后移除。不支持多进程
  并发写入。
- 目录元数据 flush 在 Node/Windows 无可靠实现，未执行；文件内容在
  rename 前已 flush。
- 提交 rename 失败返回 `commitState: "unknown"` 并关闭 store；调用方
  必须重新 open 并用原 `mutationId` 对账。
- 父目录缺失时自动创建；损坏文件不会被当作空 Registry 覆盖。

## 已知限制

- 无 IR/Validator/Resolver；发布只校验已锁定精确依赖集合，不解析
  `latest`、不生成调用绑定。
- 无 CapabilityProvider/P7 投影、无 L7 管理工具、无 P6/L4 执行桥。
- `disable` 在没有 release 时可停用 base registration；物理 delete
  不提供。
- 派生产物以内嵌字符串进入定义；不读取外部 artifact 路径。
- `lockedClosureValidator` 当前只接收 root、精确依赖和游戏版本要求；
  artifact 内容校验留给 L6.3。
- 无分布式锁、多主复制或跨存储事务。
- 旧 C 期候选记录含已移除的 `status` 字段时按未知字段 fail closed；
  当前没有已发布持久数据。

## 验证（根 workspace 安装后）

```bash
# 在仓库根执行：
npm run typecheck --workspace @ludens/capabilities
npm test --workspace @ludens/capabilities

# 在 packages/capabilities 目录执行：
node --test --experimental-test-coverage "test/**/*.test.ts"
```

测试覆盖合同、canonicalization、Store 恢复/损坏/锁/并发、Registry
读写边界、发布与生命周期，以及独立进程 E3 恢复
（`test/registry-recovery.test.ts`）。
