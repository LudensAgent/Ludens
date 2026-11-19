# L3-B — Game Integration Package Specification

| 项目 | 内容 |
|---|---|
| 文档状态 | L3-B 交付物；`code-review`（Standards + Spec）与 `codebase-design` 复审 PASS |
| 修订日期 | 2026-11-18 |
| 目标分支 | `integration/l3-platform` |
| 代码基线 | `41debeb`（只读核对；本阶段不实现 Loader） |
| 证据等级 | E0（规范设计）；无运行时实现、无真实包、无 E4/E5 |
| 唯一进度入口 | `docs/tasks/l3-architecture-freeze.md` |
| 关联 schema | `docs/architecture/schemas/ludens-game-manifest.schema.json`（草案） |

> **定位**：本文件冻结 Game Integration Package 的**声明格式**和**资产
> 所有权边界**。它不是 Package Loader 实现规范，不授予权限，不创建
> 第二 Registry、第二 Knowledge DB 或第二执行器。

---

## 0. 范围与非目标

### 0.1 本文件冻结

- Package 的逻辑目录与资产类型；
- `ludens.game.json` manifest 字段与 schema 版本；
- package / adapter / game / skill / implementation / contract 的独立
  版本维度；
- Knowledge、Contract、Base Skill、Derived Skill、Observation/Event
  contract、Runtime 的资产描述与引用；
- 数据资产与可执行实现的信任等级；
- 完整性、provenance、依赖、升级与回滚策略；
- package 资产到 L5.2 / L6 的映射（不含 Loader 实现）。

### 0.2 本文件不冻结

- Package Loader、schema 校验器、manifest 解析器、安装 CLI；
- 外部包签名、沙箱、运行时下载/安装；
- 真实 Minecraft 包、Knowledge 内容、Base Skill 实现；
- Skill 内容哈希算法（由 L6 拥有）；
- Knowledge document/revision 算法（由 L5.2 拥有）；
- 执行身份/环境身份映射（L3-D）与安装编排（L3-E）。

### 0.3 设计约束

1. Package Manifest 是声明，不是权限授予。
2. L3 不分配 Skill 身份、版本或 contentHash；不分配 Knowledge
   document/revision。
3. 任何字段都必须能落入现有 L4/L5/L6/Core 合同，或明确标为 Gap/
   Deferred。
4. 游戏差异只出现在 package 资产与 `gameSpecific` 中，不进入通用
   L4/L5/L6 类型。

---

## 1. Package 的性质与逻辑布局

Game Integration Package 是**可版本化的游戏接入资产单元**，不是单个
Adapter class，也不要求把所有资产压成一个 npm package。纯数据资产与
可执行实现可以分开交付；manifest 只负责把它们关联成一个 release。

```text
game-integration-package/
├── ludens.game.json
├── knowledge/
│   ├── mechanics/
│   ├── entities/
│   ├── items/
│   ├── structures/
│   └── recipes/
├── contracts/
│   └── *.contract.json
├── skills/
│   ├── base/
│   │   └── *.skill.json
│   └── derived/            # 可选；仍由 L6 生命周期管理
│       └── *.skill.json
├── implementations/
│   └── bindings.json       # 可选清单；声明文件为权威
├── observation/
│   └── *.schema.json
├── events/
│   └── *.schema.json
└── README.md
```

规则：

- 目录是逻辑布局；资产可以分散在多个构建产物中，但 manifest 必须
  用包内相对路径引用。
- Knowledge 可使用 Markdown/plain text；Skill、Contract、Observation/
  Event schema 使用 JSON（本阶段不引入新解析器）。
- `runtime/` 代码不通过 manifest 内的路径动态加载；可执行实现按可信
  部署方式单独交付（§6）。
- 所有路径必须是包内 POSIX 相对路径：只允许 ASCII 字母、数字、
  `.`、`_`、`/`、`-`；不得以 `/` 开头、不得包含 `..`、反斜杠、
  空格、非 ASCII 字符或 symlink 逃逸。路径大小写敏感。

---

## 2. 身份与版本维度

### 2.1 字段与所有权

| 字段 | 含义 | 声明/计算者 | 是否可跨版本复用 |
|---|---|---|---|
| `format` | 固定为 `"ludens.game"` | Package | 是 |
| `manifestSchemaVersion` | 包格式规范版本（整数） | L3 spec | 是 |
| `packageId` | 接入包稳定身份 | Package | 是；改名视为新包 |
| `packageVersion` | 资产集合 release（SemVer） | Package release | 每次 release 新值 |
| `game.gameId` | 游戏类型 | Package | 是 |
| `game.supportedVersions` | 支持的 `GameVersionRequirement` | Package | 可增补，但不改语义 |
| `skillNamespace` | 该包的 L6 namespace | Package 声明 + 组合校验 | 包内稳定 |
| `adapter.adapterId` | Adapter 实现家族身份 | Package 声明 + Core `GameAdapterManifest` 一致 | 是 |
| `adapter.runtimeVersion` | Adapter 代码 release（SemVer） | Adapter release + Core `extensionVersion` 一致 | 每次代码发布新值 |
| Skill `version` | Skill 资产版本 | L6 / package 定义 | 语义变更时新值 |
| Skill `contentHash` | Skill 内容身份 | **L6 计算** | 内容不变则不变 |
| `implementationVersion` | Base 实现精确版本 | Adapter / package 声明 | 代码变更时新值 |
| `providerRegistrationRevision` | 单条 Base 注册的声明修订 | **L3 loader 计算；公式与身份映射在 L3-C** | 该注册声明不变则不变 |
| Contract `version` | 合同 schema 版本 | Package 声明 | 语义变更时新值 |
| Observation/Event contract `version` | 接入 schema 版本 | Package 声明 | 语义变更时新值 |
| Knowledge document `revision` / `contentHash` | 文档身份 | **L5.2 计算** | 内容/parser/元数据不变则不变 |

### 2.2 禁止合并的版本

```text
manifestSchemaVersion ≠ packageVersion
packageVersion        ≠ gameVersion
packageVersion        ≠ adapter.runtimeVersion
adapter.runtimeVersion ≠ gameVersion
packageVersion        ≠ skill.version
skill.version         ≠ implementationVersion
gameVersion           ≠ implementationVersion
```

`packageVersion` 永不替代 `SkillRef.version`，`adapter.runtimeVersion`
永不替代 `GameVersion`。所有比较必须使用各自字段。

### 2.3 标识符格式（L3 规范，不声称 L6 强制）

- `packageId`：`^[a-z0-9][a-z0-9._-]{0,127}$`，推荐反向域名风格，
  例如 `ludens.minecraft.java`。
- `skillNamespace`：必须是 L6 接受的标识符（非空、无控制字符）；
  Package 规范额外要求 `^[a-z0-9][a-z0-9._-]*$`。
- `adapterId`、`gameId`：非空字符串，无控制字符。
- `packageVersion`、`adapter.runtimeVersion`：SemVer 2.0.0。
- Skill `version`、`implementationVersion`、contract `version`：
  非空精确字符串；不得为 `"latest"`。
- `game.supportedVersions` 复用 L6 `GameVersionRequirement`：
  只允许 `exact` / `one_of`，不新增范围语法。

这些是 L3 的声明格式要求；L6 的实际校验仍以自身 `readIdentifier` /
`readVersion` 为准。

### 2.4 Adapter 身份对账（Frozen）

Manifest 与 Core 运行时各自持有 Adapter 身份；两者必须精确相等，
不允许“以运行时为准静默覆盖”：

| Manifest | Core `GameAdapterManifest` | 规则 |
|---|---|---|
| `adapter.adapterId` | `adapterId` | 必须完全相等 |
| `game.gameId` | `gameId` | 必须完全相等 |
| `adapter.runtimeVersion` | `extensionVersion` | 必须完全相等（显式映射，不默认省略） |

- Core `GameAdapterManifest.gameVersion` 只是展示信息，不是可信 L4
  环境身份；真实版本来自 `AdapterEnvironmentSnapshot.gameVersion`。
- 任一字段缺失或不一致 → 拒绝激活，不启动 Adapter。
- 本阶段不引入 `adapterApiVersion` 字段：现有两个 Adapter Port 都没有
  版本常量，增加该字段会成为无调用路径的声明。若未来需要，必须与
  L3 Adapter 合同版本一起单独批准。
- `runtimeVersion` 与 `implementationVersion` 是不同维度：前者是
  Adapter release，后者是某个 Base 实现的精确版本。

---

## 3. Manifest 结构（规范性）

完整 JSON Schema 草案见
`docs/architecture/schemas/ludens-game-manifest.schema.json`。本节冻结
字段语义；schema 是字段形状的机器可读表达，冲突时以本文件为准，并在
L3-G 统一修正。

### 3.1 顶层字段

```json
{
  "format": "ludens.game",
  "manifestSchemaVersion": 1,
  "packageId": "ludens.minecraft.java",
  "packageVersion": "1.0.0",
  "game": {
    "gameId": "minecraft",
    "supportedVersions": {
      "type": "one_of",
      "scheme": "minecraft-java",
      "values": ["1.20.1"]
    }
  },
  "skillNamespace": "minecraft.java",
  "adapter": {
    "adapterId": "minecraft-mineflayer",
    "runtimeVersion": "1.0.0",
    "runtime": {
      "language": "typescript",
      "moduleId": "@ludens/minecraft-adapter"
    }
  },
  "dependencies": [],
  "assets": {
    "knowledgeDomains": [],
    "knowledge": [],
    "contracts": [],
    "skills": { "base": [], "derived": [] },
    "observationContracts": [],
    "eventContracts": []
  },
  "integrity": { "algorithm": "sha256", "files": [] },
  "provenance": { "publisher": "ludens", "source": "repo", "builtAt": "2026-11-18T00:00:00Z" },
  "gameSpecific": {}
}
```

必填：`format`、`manifestSchemaVersion`、`packageId`、`packageVersion`、
`game`、`skillNamespace`、`adapter`、`assets`、`integrity`、`provenance`。
`dependencies` 缺省为 `[]`；`gameSpecific` 缺省为 `{}`。

顶层不允许未知字段。所有权限、grant、信任自述、模型指令、世界事实、
SDK 对象字段都被拒绝（§6.3、§8）。

### 3.2 `game.supportedVersions`

直接复用 `GameVersionRequirement`。Package 支持范围与该包内每个
Base Skill 的 `gameVersionRequirement` 必须相容：

- Package 的 `supportedVersions` 是安装/激活的准入条件；
- 每个 Skill 的 requirement 是该 Skill 的精确适用条件；
- 一个 Skill 的 `one_of` 值不得超出 Package `supportedVersions`
  的集合；
- `exact` 必须被 Package 集合包含；
- 不同 scheme 视为不相容，不得做隐式转换。

### 3.3 `dependencies`

```json
"dependencies": [
  {
    "packageId": "ludens.minecraft.core",
    "version": { "type": "exact", "value": "1.0.0" }
  }
]
```

- 只允许 `exact` / `one_of`，与 L6 版本条件一致。
- 不做动态依赖求解；组合层检查已安装 package 集合。
- 依赖环拒绝。
- 本阶段不支持 optional dependency；不存在“缺失也可用”的引用。
- 依赖只证明资产可用性前提，不授予 Skill/执行权限。
- 格式在本阶段冻结；**检查/求解由未来 loader 执行**（Deferred）。
  没有 loader 时，该字段只是声明，不能被当作已执行的约束。

### 3.4 `integrity`

```json
"integrity": {
  "algorithm": "sha256",
  "files": [
    { "path": "knowledge/mechanics/blocks.md", "sha256": "sha256:...", "bytes": 1234 }
  ]
}
```

- `algorithm` 固定 `"sha256"`；digest 格式 `sha256:` + 64 位小写 hex，
  与 L4/L6 现有 contentHash 格式一致。
- `files` 必须覆盖 manifest 引用的每个数据资产、contract、skill 声明、
  observation/event schema。本阶段 manifest 不声明包内 runtime
  entrypoint；builtin 代码由构建系统单独校验。
- manifest 自身不进入自己的 `files`（避免自引用）；manifest 摘要由
  外部 release descriptor 或组合层 allowlist 持有。
- 缺失、重复路径或 digest 不匹配 → fail closed；不做部分激活。

### 3.5 `provenance`

- `publisher`：发布者标签，元数据，不是身份认证。
- `source`：来源描述（仓库/构建号/URL），不作为信任证明。
- `builtAt`：RFC 3339 时间。
- 本阶段不包含签名、证书或自报 `verified` 字段。

### 3.6 `gameSpecific`

- 类型：JSON object；规范要求最大 64 KiB（规范化 JSON 字节）。
- 64 KiB 由未来 loader 强制；JSON Schema 只能表达 `maxProperties`，
  不能表达字节上限。没有 loader 时，该上限尚未被代码执行。
- 只允许该游戏的 Adapter/loader 读取；L4/L5/L6/Core 通用层必须忽略。
- 不得包含可执行代码、绝对路径、凭据、整份世界状态或模型指令。
- `gameSpecific` 不替代任何通用合同字段；缺失时通用流程必须仍能运行。

---

## 4. 资产描述

### 4.1 Knowledge domain

```json
{
  "domainId": "minecraft.java.mechanics",
  "title": "Minecraft Java Mechanics",
  "description": "Static block, item and recipe documentation.",
  "authority": "community"
}
```

- 对应 L5 `KnowledgeDomainDescriptor`；`authority` 必填。
- `sourceProviderIds` 不由 package 声明；L5 provider 身份由组合层
  注入。
- Domain 元数据只描述静态知识分组，不创建任务、抓取或执行。
- Package **不声明** Knowledge Provider/Backend/数据库/索引技术；
  这些由组合层选择和装配。来源身份（sourceProviderId）与存储后端
  身份（providerId/backend）是不同维度，见
  `docs/architecture/l5-knowledge-backend-and-provider-composition.md`。

### 4.2 Knowledge asset

```json
{
  "assetId": "mechanics-blocks",
  "domainId": "minecraft.java.mechanics",
  "path": "knowledge/mechanics/blocks.md",
  "mediaType": "text/markdown",
  "title": "Blocks",
  "canonicalId": "package:ludens.minecraft.java/mechanics-blocks",
  "sourceRevision": "1.0.0",
  "authority": "community",
  "verification": "unverified",
  "applicability": { "gameVersion": "1.20.1", "edition": "java" }
}
```

字段语义：

| 字段 | 必需 | 说明 |
|---|---|---|
| `assetId` | 是 | 包内唯一；不能以路径代替 |
| `domainId` | 是 | 必须引用 `assets.knowledgeDomains` 中声明的 domain |
| `path` | 是 | 包内相对路径 |
| `mediaType` | 是 | `text/markdown` 或 `text/plain` |
| `title` | 否 | 文档标题；缺省由 L5 parser 推导 |
| `canonicalId` | 否 | 缺省 `package:<packageId>/<assetId>`；若提供必须以 `package:<packageId>/` 开头 |
| `sourceRevision` | 否 | **缺省省略**；若提供，必须是来源自身稳定修订（例如上游 commit/wiki revision），不得使用 `packageVersion` |
| `authority` | 是 | `official` / `community` / `unknown` |
| `verification` | 否 | `verified` / `unverified` / `disputed` |
| `applicability` | 否 | 只允许 L5 `KnowledgeApplicability` 的精确单值；**不允许范围** |

**关键决定**：

- `canonicalId` 在 package 版本之间**稳定**；内容更新不改变文档身份
  （`knowledgeDocumentKey` 只由 `canonicalId` 派生，
  `ingestion.ts:195`）。
- `sourceRevision` 参与 L5 revision 元数据指纹
  （`ingestion.ts:214`）。把它默认成 `packageVersion` 会让每个 package
  release 都产生新的 document revision，即使内容与元数据完全相同；
  因此缺省省略。需要来源修订时使用稳定的上游修订。
- L5 `contentHash` 由 L5.2 对内容计算；manifest 的 `integrity.sha256`
  只用于包完整性，不进入 Knowledge identity。
- `applicability.gameVersion` 是单值，不是范围。若一个资产适用于多个
  版本，必须拆成多个 asset（不同 `assetId`），或省略 `gameVersion`
  并明确它不是“适用于所有版本”。本阶段不发明范围适用性；范围选择
  由 manifest `game.supportedVersions` 与安装时的实际版本决定。
- 当前静态 Knowledge 不得包含当前世界坐标、背包、实体位置等动态
  Observation。

### 4.3 Contract asset

```json
{
  "id": "ludens.minecraft.java.contract.block.mine.input",
  "version": "1",
  "path": "contracts/block-mine.input.contract.json"
}
```

文件内容是完整的 L6 `ContractDefinition`：

```json
{
  "ref": { "id": "ludens.minecraft.java.contract.block.mine.input", "version": "1" },
  "input": { "type": "object", "fields": { } },
  "output": { "type": "object", "fields": { } }
}
```

- 必须符合 L6 `SkillDataSchema` / `ContractDefinition` 的封闭 DSL
  （`packages/capabilities/src/validation/contracts.ts`），不引入 JSON
  Schema 作为 Skill 合同。
- 文件的 `ref` 必须与 manifest 清单项的 `id`/`version` 完全一致；
  不一致 fail closed。
- **Contract id 必须全局唯一**（跨所有已安装 package），因为
  `ContractRef` 没有 package namespace，`ContractResolver` 只按
  `{id, version}` 查找。推荐以 `packageId` 前缀命名，例如
  `ludens.minecraft.java.contract.block.mine.input`。
- 若两个已安装 package 声明相同 `{id, version}` 但 definition 不同，
  安装/激活 fail closed；相同 definition 的重复声明视为同一合同。
  同一规则适用于 observation/event contract id。
- 每个 Skill 的 `inputContract` / `outputContract` 必须在该
  `assets.contracts` 中存在；缺失 → fail closed。
- `execution.contract` 是 Base 执行合同标识，与 L6 注册记录比对
  （`validation/validator.ts:412`–`:418`），不作为数据 schema 解析；
  它不需要 `assets.contracts` 条目，但必须在注册时与登记合同一致。
- 组合层构造 `ContractResolver` 读取这些定义；L6 `SkillValidator` /
  `SkillResolver` 使用。
- Contract 没有独立 registry；它随 package 安装，由组合层 resolver
  持有。

### 4.4 Base Skill asset

Manifest 清单项：

```json
{
  "path": "skills/base/block-mine.skill.json",
  "skillId": "block.mine",
  "version": "1.0.0",
  "bindingKey": "minecraft-mineflayer/base/dig_block",
  "implementationId": "minecraft.base.dig_block",
  "implementationVersion": "1.0.0"
}
```

声明文件：

```json
{
  "definition": {
    "kind": "base",
    "namespace": "minecraft.java",
    "skillId": "block.mine",
    "version": "1.0.0",
    "gameVersionRequirement": { "type": "exact", "scheme": "minecraft-java", "value": "1.20.1" },
    "description": "Break one observed block within the delegated target.",
    "inputContract": { "id": "ludens.minecraft.java.contract.block.mine.input", "version": "1" },
    "outputContract": { "id": "ludens.minecraft.java.contract.block.mine.output", "version": "1" },
    "dependencyRefs": [],
    "execution": { "type": "base", "contract": { "id": "ludens.minecraft.java.contract.base.dig_block", "version": "1" } },
    "lineage": null
  },
  "implementation": {
    "bindingKey": "minecraft-mineflayer/base/dig_block",
    "implementationId": "minecraft.base.dig_block",
    "implementationVersion": "1.0.0"
  }
}
```

冻结规则：

- `definition` 必须精确映射到 L6 `BaseSkillDefinitionInput`
  （`packages/capabilities/src/registry/types.ts:66`）。
- `namespace` 必须等于 manifest `skillNamespace`。
- `definition.version` 是 Skill 版本；`implementationVersion` 是实现
  版本；两者不得互相替代。
- `definition.execution.contract` 是 Base 执行合同；`inputContract` /
  `outputContract` 是数据合同，三者独立。
- `implementation` 必须与 manifest 清单项完全一致；声明文件是权威，
  manifest 清单用于完整性与安装计划，二者不一致 fail closed。清单项
  是有意的重复：没有它，loader 必须先解析每个声明文件才能知道安装
  计划的绑定集合；它不是第二份定义，禁止从清单项生成 Skill。
- `providerRegistrationRevision` **不出现在包中**，由 loader 计算；
  精确公式与 `BaseImplementationIdentity` 映射在 L3-C 冻结。L3-B
  只冻结一条事实：该值不得包含 `packageVersion`，该注册的声明与
  implementation binding 不变时必须保持不变。
- `registrationId`、`contentHash`、release 状态由 L6 生成。
- `definition.dependencyRefs` 在 v1 默认必须为空。若确实需要引用另一个
  已注册 Skill：
  - 只能引用**已安装依赖 package** 中的精确 `SkillRef`，且必须携带
    L6 计算的 `contentHash`；
  - 不得引用同一 package 内的其他 Skill（其 `contentHash` 在注册前
    不存在；同包内部组合属于 Base 实现内部行为，不是 L6 依赖边）；
  - 未解析的引用 fail closed。
- `registerBase` 的 `contract` 输入必须等于
  `definition.execution.contract`（L6 validator 会核对，
  `validation/validator.ts:412`–`:418`）；loader 不得另行构造不同的
  contract。

### 4.5 Derived Skill asset（可选，Deferred）

- Manifest 可列出 `{path, skillId, version}`；文件是
  `DerivedSkillDefinitionInput`。
- 导入只能通过 L6 `createCandidate` → validation → trial → publish
  生命周期；不得直接 `registerBase`，不得跳过证据。
- 本阶段不实现导入器；列为 Deferred。Package 不得声称 Derived 资产
  已发布或已验证。

### 4.6 Observation / Event contract

```json
"observationContracts": [
  { "id": "ludens.minecraft.java.observation.world-snapshot", "version": "1", "path": "observation/world-snapshot.schema.json" }
],
"eventContracts": [
  { "id": "ludens.minecraft.java.event.game-signal", "version": "1", "path": "events/game-signal.schema.json" }
]
```

- Schema 文件使用 JSON Schema 2020-12，仅描述 Adapter 输出/输入信封，
  不复制 L5 `WorldObservationBatch` 或 Core `GameSignal` 的权威类型。
- Schema 版本不匹配时组合层 fail closed；不得用旧 normalizer 静默
  解析新 schema。
- observation/event contract id 与 Contract asset 一样必须跨已安装
  package **全局唯一**；相同 id/version 不同 schema → fail closed。
- 本阶段不实现 schema 校验器；schema 作为包资产记录并由 loader 在
  实现时校验。没有第二个 schema registry。

### 4.7 Runtime reference

```json
"runtime": {
  "language": "typescript",
  "moduleId": "@ludens/minecraft-adapter"
}
```

- 描述**实现代码的身份**，不是权限或信任声明。
- 本阶段首期采用同仓 builtin：组合层静态导入模块并核对 `moduleId` /
  manifest / runtimeVersion；不按包内路径动态 import。
- 外部 runtime 不在本阶段支持（§6）。
- 本阶段不声明 `entrypoint` 或包内 runtime 路径：builtin 代码由构建
  系统解析，外部 runtime 尚未支持。未来若支持外部 runtime，必须
  新增 manifest schema 版本并同时定义完整性/签名规则。

---

## 5. 权威边界与映射

### 5.1 谁声明、谁计算、谁管理

| 项 | Package 声明 | L5/L6/L4 计算 | 权威管理者 |
|---|---|---|---|
| packageId/version | 是 | 否 | Package release |
| gameId/supportedVersions | 是 | 匹配结果由 Resolver 计算 | Package + 实际环境 |
| skillNamespace | 是 | 校验 | Package + L6 |
| Base Skill definition | 是（输入） | contentHash、SkillRef、registrationId、release | **L6** |
| implementation binding | 是（声明） | L4 精确匹配 | Package + Adapter + L4 |
| providerId (L6) | **否** | 组合层注入 | 可信 composition |
| providerRegistrationRevision | **否** | loader 计算 | L3 loader + L6 存储 |
| Knowledge document/revision/contentHash | 否 | L5.2 计算 | **L5.2** |
| Knowledge canonicalId | 是（或规则派生） | L5.2 使用 | Package + L5.2 |
| Contract definitions | 是 | 组合层 resolver 使用 | Package + composition |
| Observation/Event schema | 是 | 组合层 normalizer 使用 | Package + composition |
| Environment/world identities | 否 | Adapter + composition | L3-D / composition |
| Grant | **否** | Grant Authority | 可信 composition/操作者 |

### 5.2 Knowledge → L5.2 映射

```text
package asset
  │ validate path/mediaType/authority/applicability
  ▼
KnowledgeIngestionInput
  domain: package-declared KnowledgeDomainDescriptor (authority)
  source.canonicalId: stable package asset identity
  source.sourceRevision: omitted by default / stable upstream revision
  source.authority: descriptor.authority
  source.fetchedAt: install clock (trusted composition)
  contentMediaType: descriptor.mediaType
  content: file text (UTF-8; L5 parser owns LF normalization)
  applicability: exact values only
  verification: descriptor.verification
  │
  ▼
L5.2 ingest / update
  │
  ▼
Knowledge documentKey / revision / contentHash (L5-owned)
```

字段对照（必须显式，不能依赖 L5 默认值）：

| Package descriptor | L5 `KnowledgeIngestionInput` / `KnowledgeSourceIdentity` |
|---|---|
| `mediaType` | `contentMediaType`（`ingestion.ts:145`）；缺省不是安全默认，必须显式传入 |
| `authority` | `source.authority`（`ingestion.ts:61`） |
| `verification` | `verification`（可选） |
| `canonicalId` | `source.canonicalId` |
| `sourceRevision` | `source.sourceRevision`（可省略） |
| `applicability` | `applicability`（精确单值） |
| manifest `provenance.publisher` | **不下传到 L5**；L5 没有 publisher 字段 |
| sourceProviderId | **不由 package 自报**；由 composition 按安装来源配置；不得从 packageId 自动派生 |
| Provider/Backend/数据库 | **不由 package 声明**；composition 负责选择与装配 |

Publisher provenance：

- Package 级 provenance 保留在 manifest/release descriptor 中；
  L5.2 的 `KnowledgeSourceIdentity` 没有 publisher 字段，本阶段不新增。
- 文档级 publisher 若必须持久化，只能使用现有 `canonicalUrl` 或文档
  内容，不得伪造 `sourceProviderId`。把 publisher 加入 L5 合同属于
  跨层合同变更，Deferred。
- L5 `providerId`、L6 `RegistryContext.providerId`、manifest
  `packageId`、`adapterId`、`skillNamespace` 是不同身份；不得默认
  相等或互相派生。

幂等规则：

- 首次导入：`ingest`。
- 已存在同一 `documentKey`：
  - 若 `contentHash`、`parserVersion`、revision 元数据指纹都相同 →
    L5 返回 `unchanged`；
  - 若内容或元数据变化 → `update`，产生新 revision；
  - 旧 revision 保留，可被旧 ref 精确读取。
- `sourceRevision` 缺省省略，因此无内容/元数据变化的 package release
  仍可走 `unchanged`；不得用 `packageVersion` 作为默认
  `sourceRevision`。
- 新 package 版本删除某 asset：**不自动删除** L5 文档；删除/弃用需要
  显式运维动作和单独设计。L5.2 当前没有 delete API。
- `canonicalId` 变化视为新文档，不是更新；Package 不得用它做“重命名
  同一文档”。

### 5.3 Base Skill → L6 映射

```text
package declaration
  │ schema/identity/implementation consistency
  ▼
typed SkillDefinitionInput
  │ trusted RegistryContext (installer actor, providerId from composition)
  ▼
L6 registerBase
  │ registrationId / contentHash / BaseRegistration
  ▼
L6 validate (createSkillValidator + ContractResolver)
  │ passed validation record (bound to exact contentHash)
  ▼
optional L6 publish (base target)
  │ release / lifecycle record
  ▼
Discovery / Resolver
```

关键规则：

1. `providerId` 由可信 composition 配置提供，**不是** packageId、
   adapterId 或 namespace 的自动映射。组合层可以配置
   `packageId → providerId`，但必须显式。
2. `providerRegistrationRevision` 由 loader 计算；精确的规范化公式
   与 `BaseImplementationIdentity` 映射在 L3-C 冻结。L3-B 只冻结：
   - 该值不得包含 `packageVersion`；
   - 该注册的声明/implementation binding 不变时必须保持不变；
   - 该注册的声明/实现变化必须产生新注册，并得到新的该值；
   - 规范化必须复用 L6 `canonicalizeJson` 规则，不得定义第二套 JSON
     规范化。
3. `registerBase` 是正式注册入口；`registrationId` 由 L6 派生
   （`registry.ts:1532`），Package 不得提供。
4. 重复注册与幂等：
   - L6 `registerBase` 对**任何**已存在的精确 `SkillRef` 都抛
     `identity_conflict`（`registry.ts:1549`–`:1565`）；它不会因为
     provider/implementation 相同就返回成功。
   - L6 的幂等键是 `(actorId, mutationId)` + payload fingerprint
     （`registry.ts:1049`–`:1065`），不是 provider/binding。
   - 因此 loader 必须先按精确 ref 读取现有注册：
     - 已存在且 `providerId`、`contract`、implementation binding 与
       本次声明完全一致 → 视为已满足，**不再调用** `registerBase`；
     - 已存在但任一字段不同 → fail closed，不得覆盖；
     - 不存在 → 调用 `registerBase`。
   - 因而 implementation binding 更新不能原地替换：必须发布新的
     Skill `version`（新 `SkillRef`）并以新绑定注册。L6 当前没有
     rebind/update 合同；该 Gap 在 L3-C §3.5 冻结。
5. `recordValidation` 使用 L6 validator 的真实结果和
   `validatorId/Version`；不得伪造 passed。
6. `publish` 只在发布策略要求时调用；必须使用 passed validation 记录
   绑定的确切 content。Package 不得伪造验证/试用证据。
7. `mutationId` / `expectedRevision` 由组合层生成/读取；Package 不
   提供。`expectedRevision` 是 namespace/skill 聚合 revision；组合层
   必须通过 L6 读面取得当前值，不能猜 0。同一逻辑安装重试复用同一
   `mutationId`；冲突时按 L6 语义重读，不得用新 payload 复用旧 id。
8. `registerBase` 的 `contract` 必须等于
   `definition.execution.contract`；loader 不得另行构造。
9. 安装失败不会部分“自动修复”；部分注册保留为事实，由 L3-E 的
   安装计划/回滚处理，不得静默激活 Adapter。

### 5.4 Derived Skill 映射

- 仅 `createCandidate`；不直接注册 base。
- 需要 validation/trial 证据才能 publish；Package 不携带“已发布”状态。
- 本阶段 Deferred；不得在 L3-B 声称已实现。

### 5.5 共享合同包（不做预设）

- 本阶段**不新增** `@ludens/adapter-contracts` 或类似共享合同包。
- Package 资产消费现有公开合同：L4 `@ludens/execution`、L5
  `@ludens/cognitive-resources`、L6 `@ludens/capabilities`、Core
  `@ludens/core` 的组合/事件/资源类型。
- 是否需要共享包由 L3-E 依据真实依赖图判断：是否出现循环依赖、
  是否至少两个独立 Adapter 需要同一稳定公共面、以及 Core 私有实现
  是否被迫暴露。没有这些证据前，不搬运 Core 类型。
- 游戏专属 Adapter 不得导入 Core 私有 Session/Runtime 实现；只使用
  公开合同与组合层注入的对象。

---

## 6. 资产可信等级与可执行代码

### 6.1 三个等级

| 等级 | 内容 | 处理 |
|---|---|---|
| Data-only | Knowledge、Contract、skill definition、observation/event schema | schema + integrity + provenance 检查后导入；仍不授予执行权限 |
| Builtin runtime | 同仓构建、随宿主发布的 Adapter 实现 | 构建/评审信任；组合层静态导入；核对 module/version/digest |
| External runtime | 外部可执行包/插件 | **本阶段不支持**；无沙箱、无运行时下载/安装 |

### 6.2 首期参考 Adapter 的信任模型（Frozen）

- 采用 **builtin / 同仓可信实现**：Adapter 代码随宿主构建、评审和
  部署；不是通用插件沙箱。
- Package manifest 可以声明 runtime 身份，但**不能声明自己可信**。
- 组合层维护可信 allowlist：`packageId + packageVersion +
  adapterId + runtimeVersion + artifact digest → allowed`。
- 未在 allowlist 中的 runtime → 拒绝激活，即使 manifest 的
  schema/integrity 都通过。
- 部署信任边界必须写入运维文档：同仓构建并不等于“任意第三方包安全”。

### 6.3 拒绝的信任设计

- Manifest 自带 `permissions` / `grant` / `trusted: true`；
- 安装 package 自动执行任意 JS / `eval` / 运行时 npm install；
- 用 Knowledge `authority: "official"` 或 Skill 的 `effects` 声明
  代替运行期 grant；
- 把包完整性 digest 当作代码签名；
- 让模型参数提供 providerId、environment binding、actor、scope 或
  grant。

---

## 7. 完整性、依赖、升级与回滚

### 7.1 完整性

- Loader 必须验证所有被引用文件的 digest；任一缺失/不匹配 → 拒绝。
- Manifest 自身摘要由外部 release descriptor/allowlist 持有；不允许
  manifest 自哈希自证。
- Provenance（publisher/source/builtAt）是元数据，不是真实性证明。
- 本阶段没有签名；不得把“digest 匹配”写成“发布者已认证”。

### 7.2 版本变化的影响矩阵

| 变化 | 影响 | 必须动作 |
|---|---|---|
| Manifest schema major | Loader 可能无法解析 | 拒绝新 schema；升级 loader 需单独批准 |
| Package patch（仅内容修复） | Knowledge revision 可能变化 | 重新 ingest/update；SkillRef 不变 |
| Package minor（新增资产/版本） | 新 Knowledge/Skill 可用 | 导入新增项；旧项保持 |
| Package major（删除/改名/不兼容） | 旧资产引用可能失效 | 显式迁移；不自动删除 |
| Adapter runtime patch/minor/major | 实现代码/操作语义可能变化 | 受影响 Base Skill 必须新增 `version`（新 SkillRef/contentHash）+ 新绑定注册；不能原地只 bump `implementationVersion` |
| Skill definition 语义变化 | 新 Skill version/contentHash | 新 SkillRef；旧 fixed description 仍指向旧内容 |
| Game version 变化 | 环境不兼容 | L4 `stale_environment`；重新 resolve |
| Observation schema 变化 | 旧 ingestion 不兼容 | 新 schema/version + 新映射；旧队列拒绝 |
| Event schema 变化 | 旧 normalizer 不兼容 | 新 normalizer；不得静默解析 |
| Implementation-only 修复 | 必须新 Skill version + 新绑定注册 | 不能 rebind 同一 SkillRef；旧描述需旧实现仍在或重新 resolve |

### 7.3 升级与回滚规则

- 一个组合对同一 `(packageId, adapter host)` 只激活一个 package
  version；历史注册/release 保留在 L6，不删除。
- 升级顺序：验证新包 → 导入/更新 Knowledge → 注册/验证新 Base →
  （可选发布）→ 激活新 Adapter → 停止旧 Adapter。失败时不得激活
  新 Adapter。
- 回滚 = 重新激活旧 package version；Knowledge 以旧内容产生新
  revision（不删除新 revision）；L6 注册/release 不可变。
- 撤回一个 Skill 使用 L6 `disable` / `revokeRegistration` 生命周期，
  不是从包中“删除”即生效。
- 旧 FixedExecutionDescription 的 L4 执行**不读取 L6**；它仍可执行，
  除非：
  - 精确 `implementationVersion` 不再由 Adapter 提供 →
    `binding_unavailable`；
  - environment/gameVersion/environmentRevision 变化 →
    `stale_environment`；
  - grant 被撤销 → `permission_denied`。
  - L6 `revokeRegistration`/`disable` 不会自动使已构建 material 失效；
    新的解析可能因 inactive registration 返回 L6 `binding_unknown`
    （不是 L4 错误码）。若要求撤销立即阻止旧 material，需组合层在
    Adapter 目录或 material 准入层实施策略（L3-E）。
- 兼容窗口只允许“同时提供旧的精确实现”，不允许版本别名或
  `latest` 回退。

---

## 8. 拒绝的设计（Rejected）

| 设计 | 原因 |
|---|---|
| Package 自带 Skill/Knowledge Registry | 与 L6/L5 双重权威；身份/版本会漂移 |
| 把 manifest 当权限或安装即授权 | 违反 grant 可信来源与 Agent 自主边界 |
| 一个 `version` 字段代表所有版本 | 无法区分游戏、包、Adapter、Skill、实现 |
| 从 packageId 自动派生 L6 providerId/namespace | 隐式映射会让安装身份冒充可信身份 |
| 从 manifest 路径动态 import 代码 | 无沙箱、无签名；等于任意代码执行 |
| 用包完整性 digest 冒充代码签名 | 摘要不证明发布者身份 |
| 删除 package asset 即删除 L5 文档 | L5 保留历史；删除需单独设计 |
| 用 `latest` 或隐式版本替换实现 | 破坏 FixedExecutionDescription 精确身份 |
| 把动态世界状态写进静态 Knowledge asset | 混淆 Knowledge 与 Observation |

---

## 9. 决策状态

| 项 | 状态 | 说明 |
|---|---|---|
| 逻辑目录与资产类型 | Frozen | §1 |
| Manifest 字段与 schema 版本 | Frozen | §3；schema 草案随 L3-B 交付 |
| 版本维度分离 | Frozen | §2 |
| Knowledge → L5.2 映射 | Frozen | §5.2；F2 已实现（T3） |
| Base Skill → L6 `registerBase` | Frozen | §5.3；F2 已实现（T3） |
| `providerRegistrationRevision` 公式/身份映射 | Frozen（L3-C §2.3.2） | §2.1、§5.3；F2 已实现 |
| Derived Skill 导入 | Deferred | 需 L6 生命周期实现与证据 |
| Builtin runtime 信任 | Frozen | §6.2；首个参考 Adapter 的部署模式 |
| External runtime / 沙箱 / 签名 | Deferred | 明确不支持，不是“已实现” |
| 完整性/依赖/升级/回滚 | Frozen（规范） | §7；完整性校验已实现（F2）；依赖执行与升级执行仍 Deferred |
| `gameSpecific` 64 KiB 上限 | Frozen（规范）/ 已强制（F2） | §3.6；schema 只表达 `maxProperties`，Loader 强制 canonical 上限 |
| Package Loader | 已实现（F2） | `packages/composition/src/packages/loader.ts`；进度见 F2 tracker |
| Schema 校验测试 | 部分实现（F2） | 手写结构校验（无 JSON Schema 运行时）；见 `packages/composition/test/packages-loader.test.ts` |
| 外部包安装审批 | Deferred | 需要信任模型与运维流程 |

---

## 10. 验收映射

| L3-B 验收项 | 本文件位置 |
|---|---|
| Manifest identity/schema/package/game 版本分离 | §2、§3 |
| Knowledge/Skill/Implementation/Observation/Event 资产目录与引用 | §1、§4 |
| 纯数据与可执行代码信任边界 | §6 |
| package dependency/integrity/provenance/upgrade/rollback | §3.3–3.5、§7 |
| Manifest 不授予执行权限 | §0.3、§6.3、§8 |
| 明确 package 声明 vs L5/L6 计算 | §5.1 |
| 无第二 Registry/Knowledge DB | §5、§8 |
