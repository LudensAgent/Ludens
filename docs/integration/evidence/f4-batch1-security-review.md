# F4 批次 1 安全差分审查记录（`@ludens/control-plane`）

- 日期：2026-11-20
- 范围：`packages/control-plane`（F4-T1：鉴权、审计、幂等、请求解析、静态资源）与根 `package.json` workspace 入口
- 方式：`differential-review` skill 的对抗式审查（`differential-review:adversarial-modeler` 在本环境不可用，改用同范围 general-purpose 安全审查；静态检查 + 针对性探测 + 全量测试）
- 基线：`F4-control-plane-api.md` §3/§5、`AGENTS.md` §2.4
- 结论：**无 critical / high 发现**；MEDIUM 3 项、其余为 LOW/条件性；已修复项与接受项见下

## 威胁模型

单操作员本地机器，默认绑定 `127.0.0.1`。Bearer token 是默认唯一凭据；
`requireToken: false` 只在操作员显式参数下生效（本地开发）。远程绑定必须
显式 `allowRemote`，且要求 TLS 反向代理。

## 发现与处置

| # | 严重度 | 发现 | 处置 |
|---|---|---|---|
| 1 | MEDIUM | 审计脱敏只按字段名，`baseUrl` 中的 URL 凭据、查询串密钥、`sk-*` 等值可能明文 | **已修复**：URL userinfo 清除、敏感查询名替换、Bearer/API-key 形态值替换；`__proto__` 键用 `defineProperty` 保留 |
| 2 | MEDIUM | 审计写入失败时动作已发生，响应带 `x-ludens-audit-failed` 继续返回真实结果 | **接受并记录**：本地单操作员；回滚不可行。失败经 `onError` 上报、响应显式标记、不伪装成成功审计；不改变已发生的动作 |
| 3 | MEDIUM（条件） | `staticDir` 在鉴权前提供静态资源；配置可指向任意目录 | **接受并记录**：`staticDir` 由操作员配置（等同信任代码）；静态资源是同源 UI 资产；`/api/*` 始终要求 token。默认不启用 |
| 4 | MEDIUM/LOW | 静态路径包含性检查是词法的，符号链接可逃逸 | **已修复**：`realpath(root)` / `realpath(target)` 后复核包含性；新增 junction 逃逸测试（平台不支持时跳过） |
| 5 | LOW/MEDIUM | 关闭鉴权时无 Host/Origin 校验，DNS rebinding 可获得写权限 | **已修复**：`requireToken:false` 时 Host 必须是配置主机或回环名，否则 403；新增原始 HTTP 用例 |
| 6 | LOW | 审计仅保留一个轮转备份；`read()` 整体读文件 | **接受并记录**：默认 5 MiB 上限、本地部署；轮转保留 `.1`。后续可按需改流式读取 |
| 7 | LOW | 路由存在性在 401 之前回答，可枚举端点 | **已修复**：API 路径先鉴权，再匹配路由 |
| 8 | LOW | Windows 忽略 0o600/0o700 | **接受并记录**：平台限制；威胁模型为单操作员 |
| 9 | LOW | 5xx 释放幂等预约，假定 handler 未产生持久副作用 | **接受并记录**：F2 安装 saga 可重入；后续 handler 必须自身幂等，F4-T2 记录 |
| 10 | LOW | 参数中的 `__proto__` 键被静默丢弃 | **已修复**：`defineProperty` 保留为数据键；新增用例 |
| 11 | LOW | 幂等键无长度/来源约束；路径编码差异可绕过指纹 | **已修复**：键长度 ≤200；指纹包含 actor、方法、规范化 pathname、查询串与原始 body |
| 12 | LOW | 域/HttpError `details` 原样返回 | **接受并记录**：只由可信 route handler 构造；后续 handler 不得把凭据放入 details |

## 覆盖限制

- 未做符号链接（平台权限）、远程静态暴露、Host/rebinding（已由 Host 校验
  降低）、Windows ACL、重复 header 的集成测试；
- `content-length` 不匹配依赖 Node 解析器；
- 结论基于静态审查、针对性探测与全量测试（73/73 通过）。

## 复验

安全修复后的代码由第 4 轮 `code-review` 复审；结果记录在
`docs/integration/F4-execution-tracker.md` §7。
