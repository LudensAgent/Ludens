# @ludens/capabilities

Ludens 的能力域包，负责能力定义、版本与生命周期等 L6 业务。
首期以同仓源码方式消费，不发布构建产物。

## 当前状态（L6.0-B）

- workspace 与两个公共入口已建立。
- `./contracts` 在 L6.0-D 之前不导出业务 API。
- 本包不包含 Registry、Resolver、Provider、执行器或游戏 SDK 类型。

## 消费方式

- 通过源包名导入，不通过相对源码路径：

  ```ts
  import type {} from "@ludens/capabilities/contracts";
  ```

- 根入口重导出 `./contracts`。
- 需要 Node 24 或等价的 TypeScript 源码执行环境。

## 边界

- 不导入 `@ludens/core`、Session、Run、AgentLoop、L4 或游戏 SDK。
- 不声明运行时依赖；导入时不读写文件、不联网、不启动计时器。
- 合同只描述事实与能力，不包含目标选择、策略或资源支出决定。

## 验证（根 workspace 安装后）

```bash
npm run typecheck --workspace @ludens/capabilities
npm test --workspace @ludens/capabilities
```

安装与根 lock 由 L6.0-C 建立；B 阶段不提交 lock。B 阶段没有测试
文件，`test` 脚本 exit 0（0 tests），为 L6.0-D 预留。
