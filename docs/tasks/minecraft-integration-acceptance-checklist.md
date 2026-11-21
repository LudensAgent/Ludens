# Minecraft 联调验收

## 本轮合并验收已完成

两仓候选为 Ludens `ff027c9` 和 Adapter `6810933`。以下检查已执行，记录对应同一对候选提交。

| 检查 | 结果 |
| --- | --- |
| 合并与工件 | 两个 worktree 干净。复核四份合同工件和 Adapter tarball 的 SHA-256，合同 manifest 指向候选 Ludens 提交 |
| 受控测试 | Ludens 3,207 项、Adapter 927 项全部通过。类型检查、构建和资产检查通过 |
| 独立安装 | 重新检查了独立消费者的类型和运行结果。六个 Adapter 入口、43 份资产和三个 Base 的可信绑定通过 |
| Minecraft 1.20.1 实机基线 | 27 项真实服务器场景通过，另有 1 项真实快照摄入 L5 的组合验证通过，0 失败。测试结束后已确认本地监听端口释放 |

实机覆盖连接、感知、移动、挖放、取消、断开和单次副作用对账。现有脚本的两个已知例外仍为未运行：精确下坐骑、保持连接时验证未加载区块。第一次启动遇到 Java 默认 Unix 域套接字路径错误。最小探针确认短临时路径可用后，在全新临时世界重跑通过。启动修正只应用于测试子进程。

证据：[实机逐项结果](../../.claude/worktrees/minecraft-integration/real-merge-20261119-170733-f994fb2/evidence/adapter-e4.json) · [候选与工件记录](../../.claude/worktrees/minecraft-integration/real-merge-20261119-170733-f994fb2/evidence/candidate-pair.json) · [首次启动日志](../../.claude/worktrees/minecraft-integration/real-merge-20261119-170344-056ab95/evidence/adapter-e4-console.log) · [独立消费者日志](../../.claude/worktrees/minecraft-integration/evidence/consumer-verify.log)。

## 最终集成后的手动验收

等 `@ludens/minecraft-integration` 宿主把 MindRuntime、技能执行和 Minecraft Adapter 接通后，手动验收三步：

1. 启动宿主并连到测试世界，确认 Agent 能读到当前位置和可见环境。
2. 给 Agent 一条有界任务，例如挖掉眼前指定的一块方块。亲眼核对游戏结果，并确认宿主回执对应同一个目标和动作。
3. 在同一世界重启宿主，确认会话或执行记录能恢复，已完成动作没有再次执行。

完整宿主和真实进度回放留在最终集成阶段。分层依据和完整测试矩阵见[联调手册](minecraft-final-integration-and-acceptance.md)。
