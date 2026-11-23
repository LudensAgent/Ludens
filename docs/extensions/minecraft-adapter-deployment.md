# Minecraft 参考适配器部署手册（F6-T4）

| 项目 | 内容 |
|---|---|
| 范围 | 把 `@ludens/minecraft-adapter` 作为静态链接模块加入控制面部署 |
| 设计基线 | `docs/tasks/framework-integration/F6-adapter-injection-and-acceptance.md` F6-T4 |
| 契约 | `docs/architecture/l3-composition-and-trust-boundary.md` §2–§4；`docs/architecture/l3-game-integration-package-spec.md` |
| 适配器 | `E:/LudensAgent/curio-minecraft-adapter`（`feature/framework-integration`） |
| 状态 | 代码接入、36 Base 安装与启用完成；真实服务器 E4 / 真实模型 E5 与 Agent 自驱验证未运行（§6） |

本手册描述操作者如何把 Minecraft 适配器装入一个**已有**的 Ludens
部署，并在网页端完成安装、启用与新建 Session。它不规定 Agent 选择什么
目标或策略，也不授予任何执行权限。

> 安装、启用与新建 Session 都不会创建 grant，也不会自动启动 Run。
> 只有操作者启动 Session 且 Agent 自己调用 `skill__execute` 时，适配器
> 才执行动作。

## 1. 信任边界

- 适配器运行时是**随宿主构建静态 import 的 builtin 代码**。网页端不能
  安装代码；新增模块需要修改依赖并重启（L3-E §4、D2 = A）。
- `ludens.game.json` 只提供数据。manifest 不能声明自己可信；Loader 会
  校验身份、路径、schema 与 integrity。
- 适配器内部不注册 L6。Host 只接收组合层从 L6 注册结果构建的
  可信 `BaseImplementationCatalogInput`。

## 2. 构建适配器工件

在 `E:/LudensAgent/curio-minecraft-adapter`：

```bash
# 1. 从固定 Ludens 提交生成五包契约工件（含 composition）。
node scripts/build-contract-artifacts.mjs

# 2. 编译并打包适配器。
npm run build
npm test
npm run typecheck
npm pack --pack-destination .
```

产物：`ludens-minecraft-adapter-0.1.0.tgz`。该 tarball 内的
`dist/module.js`、`dist/operations/port.js` 与 `assets/ludens.game.json`
即部署使用的工件。契约提交记录在
`docs/tasks/minecraft-adapter-migration.md` §27.1。

## 3. 把模块加入部署目录

在部署目录（与 `@ludens/*` 包同一 `node_modules` 解析范围）：

```bash
npm install --save-exact <path-to>/ludens-minecraft-adapter-0.1.0.tgz
```

创建或修改部署的静态目录文件，例如：

```ts
// examples/control-plane/adapters.catalog.minecraft.ts is the template.
import { defineAdapterCatalog } from "@ludens/composition/packages";
import { createMinecraftAdapterModule } from "@ludens/minecraft-adapter/module";

// Opt in to block visibility, entity visibility and protocol sound clues.
// The generic adapter package keeps every sampler off by default.
export default defineAdapterCatalog([
  createMinecraftAdapterModule({
    visibility: {},
    entities: {},
    sound: {},
  }),
]);
```

同一部署可以同时包含其它适配器；`moduleId` 必须唯一。

采样器启用后，P7 `spatial` 资源还要求部署显式声明世界代次。控制面在
`LUDENS_WORLD_GENERATION` 或 `config.json` 的 `worldGeneration` 中读取该
值；未声明时保持隐式 `default`，composition 不绑定生产空间（不把
`default` 冒充声明代次），但可见性采样仍写入适配器私有空间。需要读取
体素时设置例如 `LUDENS_WORLD_GENERATION=save-2026-11`，并用模块的
`spatialReadWindow` 覆盖实际要查询的有界区域。

## 4. 启动控制面

```bash
ludens serve --data <data-dir> --catalog <path>/adapters.catalog.minecraft.ts
```

启动时控制面会：

1. 导入 catalog（静态模块）；
2. 用 Package Loader 校验 `ludens.game.json`、资产路径与 integrity；
3. 计算 module / manifest digest，写入目录视图。

任一步失败时控制面抛出 `AdapterCatalogError`、在启动日志中报告并以非零
状态退出；该进程内的目录页不会出现。修复 catalog 后重启。

## 5. 网页端流程

1. **预检/安装**：导入 34 篇知识、72 个数据合同、1 个事件合同
   （`player.death`）与 36 个 base skill 声明。安装不创建 Session、不启动
   Run、不授予 grant。
2. **启用**：操作者写入 allowlist（`packageId + packageVersion + adapterId
   + runtimeVersion + digest`）。
3. **Agent 档案**：配置人格与 fast/deliberate 两套模型；不决定何时使用
   哪套。
4. **新建 Session**：选择已启用适配器，填写连接参数：

   ```json
   { "host": "127.0.0.1", "port": 25565, "username": "Ludens", "version": "1.20.1" }
   ```

   初始目标可选；它是建议，Agent 可以修改或放弃。
5. **启动**：控制面创建 `MindRuntimeInst`，Host 打开连接、发布首份观察、
   开启事件源。

## 6. 验收状态与证据边界

| 项 | 状态 | 证据 |
|---|---|---|
| 模块身份、connectionSchema、Host/Lease | 通过 | 适配器 `test/module.test.ts`、`test/conformance.test.ts` |
| 一致性套件 C1–C11 | 适用检查通过 | minecraft；C4 因现有 base skill 不报告进度而 skip |
| 安装 / 启用（离线步骤） | 2026-11-20 执行 | 新数据目录（保留 profiles/providers/secrets）上 install → enable：`34 document(s)`、`36 registration(s)`、`36 validation(s)`、`36 published, 0 reused`、73 个 contract refs，`baseRegistrations` 36 个全部 `releaseStatus: active`；manifest digest `d7a592…` |
| 新建 Session | 未执行 | 创建只校验 `connectionSchema`，启动才建立连接；由操作者完成 |
| Session 启动 / 真实连接 | 未执行 | 需要 Minecraft Java 1.20.1 / Java 17 测试服 |
| E4 真实动作验证 | 未运行 | 见 F6-T5（由操作者执行） |
| E5 真实模型自驱 | 未运行 | 见 F6-T6（由操作者执行） |

「适配器测试通过」不等于「端到端验收通过」。真实服务器上的安装、连接、
动作与恢复证据必须单独记录。

## 7. 已知限制

- 当前声明 36 个 base skill（B18）：既有 3 个 + 18 个动作原语 + `travel_to`/`explore_toward` + 13 个能力辅助（approach/descend/swim/pickup/hold/fish/excavate/place_torch/vehicle/portal/glide）。
- 现有 base skill 没有普通 progress reporter，因此 C4（进度回放）在
  minecraft 上 skip；这不是通过。
- 在线换 owner（同一 Session 热重连）由 Host 的 `reconnect()` 提供，
  composition 何时调用它仍由部署的 supervisor 决定。
- 离线期间的时间与变化标为 unknown，不写成 Agent 经历。

## 8. 空间认知 Resource Provider（2026-11-20）

- `GameAdapterModule.spatialFor` 由适配器提供：space 使用会话当前的
  `dimension`，frame 为 `minecraft:voxel-grid/v1`，source 为
  `minecraft-spatial-facts`，读目标是部署配置的有界窗口
  （`spatialReadWindow`，默认 `[-16,-64,-16]..[16,128,16]`）。
- composition 仅在 `host.spatialFacts` 存在时装配 P7 spatial provider；
  `spatial:false` 或缺少 hook 时不装配，不伪造能力。
- 适配器报告已观察 `dimension`、`spatialSourceEpoch` 与其自有
  `readSpatialIdentity`（scope 与 binding 一次读取）；组合层在显式初始化
  租约后解析 `spatialFor`，因此不会用默认维度代填。该自动初始化只发生在
  模块声明 `spatialFor`、Host 暴露 `spatialFacts` 且世界 generation 不是
  `default` 的 Session 组装路径；其它适配器保持原有启动顺序。
- 受控 E2（`test/ludens-perception-e2.test.ts`）验证 B08 `readWindow`
  可读回扫描格，`resource__query` 的 spatial 摘要可返回；真实服 E4 与
  真实模型 E5 仍未运行。
- Agent 使用既有工具，不需要新增 `spatial__*` 或修改 allowlist：

  ```json
  { "source": "spatial", "query": "..." }
  ```

  `resource__read` 使用 `providerId: "minecraft-spatial-facts"` 与
  `documentId: "spatial:<id>"`。
- 已知限制：L5.4 provider 的读目标是创建时固定的窗口，不能动态重定心；
  窗口外的格不可通过该 provider 读取。需要更大/不同区域时由部署调整
  `spatialReadWindow` 并重启。

### 8.1 重装注意事项

> 同版本 tarball 的 `manifestDigest` 变化时，旧 `packages.json` 记录会让 install 以
> `registration_conflict` 拒绝；即使清掉旧记录，`disable_releases` 已把旧 release
> 标为 `disabled`，reinstall 只能“reused”，不会重新发布，导致这 3 个 Base 不再可见。
> 当前 registry 没有“enable release”反向操作。
>
> 本次采用的操作路径：新建数据目录，复制 `profiles/`、`providers.json`、`secrets/`，
> 在新目录上重新 install → enable；得到 `36 published, 0 reused`，全部 active。
> 旧目录 `E:/LudensAgent/ludens-minecraft-data` 保留为备份（无活动 Session）。
> 后续若需原地升级，应提升这些 Skill 的版本或实现 release 重新发布/启用语义。

历史尝试（已放弃，不要作为当前步骤）：

1. disable → uninstall；确认 state 为 `available`；
2. 停止控制面，删除 `deployment/packages.json` 中该包的旧记录（通过
   `PackageStateStore.mutate` 递增 revision，不要手写 JSON）；
3. 重启控制面，重新 install → enable。

该路径得到 33 published / 3 reused，但 reuse 的 3 个 release 仍是
`disabled`，因此不满足“36 个 Base 可用”。当前步骤以上方引用块为准。
