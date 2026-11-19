# Ludens F5 控制台实施指南

这套文档面向实现 `apps/console` 的开发者和验收人员。依据 F5 网页端任务 与 F4 控制面接口，把现有 Curio Dashboard 设计整理成可分批实现和验收的前端规格。技术栈为 **Vite + React 18 + TypeScript**，样式使用 CSS Modules。

## 阅读顺序

| 文档 | 用途 |
| --- | --- |
| [01 界面设计](01-interface-design.md) | 左侧菜单与右侧工作区、Curio 配色、总览卡片、自定义布局、图表与响应式 |
| [02 页面与流程](02-pages-and-workflows.md) | 登录、适配器、模型、档案、Session 创建与观察、审计，含字段、状态与文案 |
| [03 前端实现](03-implementation.md) | 工程结构、路由、REST、SSE、数据规约与布局图表接入 |
| [04 交付与验收](04-delivery-and-acceptance.md) | F5-T1 至 T5 的实施顺序、测试范围、联调和交付条件 |

## 实施基线

- 默认进入总览，左侧菜单持续可见。右侧显示总览、Session、适配器、模型、档案或审计。登录成功后恢复原访问目标。
- 总览展示当前 Session、适配器、Token / 缓存、Run 耗时和最近活动。图表用于比较用量和耗时，状态与活动保留为可扫读的标签和列表。所有示例名称、数值和游戏观测都来自设计样例。
- 控制台显示运行事实并提交获准的操作员动作。Agent 保有游戏目标、策略、技能使用与工作区的控制权。证据依次区分请求接受、执行开始、执行完成和观测变化。
- 记忆作用域由档案管理，Session 展示或预览其数据范围。记忆与知识的存储后端由部署选择，适配器包负责其随附知识的导入与可见性。

## 文档的约束来源

F4 决定浏览器能读取、提交哪些数据，F2 与 F3 决定操作和状态语义，F5 决定交付边界。本指南明确的视觉和交互约定用于实现页面。涉及接口字段、推送事件或依赖变更时，按 [待对齐项](03-implementation.md#待对齐的接口与依赖) 处理。

GridStack 和 Apache ECharts 均为设计预览中的候选增强。基础版本使用可编辑的 CSS Grid、原生图表和可读数据列表。引入候选库时按 F5 的新增依赖要求评审。

本指南按当前联调规划草案编写。实施时在上一级 `docs/tasks/framework-integration/` 对照下列规范文件和文中章节号，并复核 F4 实际发布的合同。

| 章节简称 | 规划草案 |
| --- | --- |
| 框架联调总方案 | `README.md` |
| F1 | `F1-composition-kernel.md` |
| F2 | `F2-adapter-package-lifecycle.md` |
| F3、F3a | `F3-session-service.md`、`F3a-skill-lifecycle-hooks.md` |
| F4、F5 | `F4-control-plane-api.md`、`F5-web-console.md` |
| F6 | `F6-adapter-injection-and-acceptance.md` |
