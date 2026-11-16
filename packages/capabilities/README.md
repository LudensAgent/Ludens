# @ludens/capabilities

Ludens 的能力域包，负责能力定义、版本与生命周期等 L6 业务。
首期以同仓源码方式消费，不发布构建产物。

## 当前状态（L6.0-D/E）

- workspace 与两个公共入口已建立。
- `./contracts` 已导出最小公共合同：`SkillKind`、`SkillRef`、
  `GameVersion`、`GameVersionRequirement`、`GameVersionMatch`，以及
  纯函数 `matchGameVersion`。
- L6.0-E 已验证仓库外隔离消费者与同仓消费者；本包本身仍不包含
  消费者实现。
- 本包不包含 Registry、Resolver、Provider、消费者、执行器或游戏
  SDK 类型，也不读取真实游戏版本。

## 公共合同

- `SkillKind`：`"base" | "derived"`。
- `SkillRef`：`namespace`、`skillId`、`version`、`contentHash` 四个
  只读字段。本批只定义引用维度，不做运行时校验或哈希计算。
- `GameVersion`：`scheme` 与 `value` 均为原样字符串；`scheme` 由
  可信接入方提供，不是内置枚举。
- `GameVersionRequirement`：`exact`（单个值）或 `one_of`（非空值
  集合）的可辨识联合。不支持 `range`。
- `GameVersionMatch`：`compatible`、`incompatible`（版本不匹配）或
  `unknown`（版本不可得或 scheme 不同）。
- `matchGameVersion(requirement, actual)`：纯函数，只读取参数。

比较语义：同一 scheme 下使用严格字符串相等或集合成员关系，不 trim、
不改大小写、不补齐版本段；scheme 不同返回 `unknown`。非法输入抛出
`TypeError` 并指出字段路径，不会降级为 `unknown`。

`compatible` 只表示这一项版本条件匹配，不表示 Skill 有效、依赖齐全、
已授权、已试用，也不表示任何目标完成。

## 最小用法

```ts
import { matchGameVersion } from "@ludens/capabilities/contracts";

matchGameVersion(
  {
    type: "one_of",
    scheme: "fixture-build",
    values: ["fixture-r1", "fixture-r2"],
  },
  { scheme: "fixture-build", value: "fixture-r2" },
); // { status: "compatible" }

matchGameVersion(
  { type: "exact", scheme: "fixture-build", value: "fixture-r1" },
  { scheme: "fixture-build", value: "fixture-r2" },
); // { status: "incompatible", reason: "version_mismatch" }

matchGameVersion(
  { type: "exact", scheme: "fixture-build", value: "fixture-r1" },
  undefined,
); // { status: "unknown", reason: "actual_version_unavailable" }
```

## 消费方式

- 通过源包名导入，不通过相对源码路径：

  ```ts
  import { matchGameVersion } from "@ludens/capabilities/contracts";
  ```

- 根入口重导出 `./contracts`。
- 需要 Node 24 或等价的 TypeScript 源码执行环境。

## 边界

- 不导入 `@ludens/core`、Session、Run、AgentLoop、L4 或游戏 SDK。
- 不声明运行时依赖；导入时不读写文件、不联网、不启动计时器。
- 合同只描述事实与能力，不包含目标选择、策略或资源支出决定。
- 当前不包含 Registry、Resolver、Provider 或消费者实现；L6.0-E 的
  两类消费者验证见上节，且不证明真实游戏集成。

## 已验证的消费方式（L6.0-E）

- **仓库外隔离消费者**：把本包的 `package.json`、`tsconfig.json` 与
  `src/` 复制到 Ludens 仓库之外的独立 workspace，使用公共包名
  `@ludens/capabilities/contracts` 导入；TypeScript 类型检查与
  Node 运行时调用均通过，`realpath` 指向仓库外副本，不经过指向原仓库
  的 symlink、`npm link` 或原仓库 `node_modules`；workspace 内部链接
  仅指向临时副本。
- **同仓消费者**：在仓库根执行
  `node scripts/verify-capabilities-package.mjs`。该脚本从
  `@ludens/core` 公共入口导入 `createMindRuntimeInst`，从
  `@ludens/capabilities/contracts` 导入 `matchGameVersion`，验证
  exact / one_of / unknown / 非法输入，并完成一次最小 Session
  创建、状态读取、关闭与 Runtime 清理。
- 这些证据只证明源码副本消费与同仓公共入口消费，不证明 npm 发布、
  dist 产物、Registry、L4 执行或真实游戏集成。

## 验证（根 workspace 安装后）

```bash
# 在仓库根执行：
npm run typecheck --workspace @ludens/capabilities
npm test --workspace @ludens/capabilities

# 在 packages/capabilities 目录执行：
node --test --experimental-test-coverage test/contracts.test.ts
```

安装与根 lock 由 L6.0-C 建立。行为测试只从
`@ludens/capabilities/contracts` 公共入口导入，覆盖 exact / one_of
匹配、非法输入、`unknown` 与不匹配（V01--V14）。
