# 变更制品

每次开发先定位需求与验收标准，使用唯一 WQT 编号组织制品。版本基线已有编号时，在 spec 中引用原 ID，不替换原验收体系。

```sh
npm run change:new -- WQT-005 short-topic
npm run check:artifacts
npm run test:artifacts
```

生成器创建 `docs/changes/WQT-005-short-topic/` 下的 `spec.md`、`plan.md`、`evidence.md`，不会覆盖既有目录或复用编号。草案和未执行检查不等于确认或通过。

| 变更 | 内容 |
|---|---|
| [WQT-001](WQT-001-platform-artifacts/spec.md) | 仓库更名、团队文档、制品流程与 CI |
| [WQT-002](WQT-002-subagents-refactor/spec.md) | 模块化架构、固定组织归属、管理登录与隔离验证 |
| [WQT-003](WQT-003-pre-release-rehearsal/spec.md) | CI 合成数据备份恢复演练（技术完成，待验收） |
| [WQT-004](WQT-004-staging-startup-guards/spec.md) | 启动保护、完整schema合成数据与PG18验证 |

| [WQT-010](WQT-010-scoring-activity-review/spec.md) | 活动预置、自动关联与行式复盘反馈 |

小改动仍可使用[单文件模板](../development/change-template.md)，以相同 `WQT-编号-主题` 目录内的 `change.md` 保存目标、验收、计划、证据。检查器支持三文件及单文件两种形式；完成状态由证据与验收人决定，结构检查不代替审批。

- [WQT-017：玩家个人主页走查](WQT-017-player-walkthrough/change.md) · 稳定布局、字体与交互反馈。

- [WQT-019：六类下载资料接入](WQT-019-download-catalog/change.md) · 新版资料分类、独立版本与真实资料导入验证。
- [WQT-018：顶栏操作指南](WQT-018-player-tutorial/change.md) · 登录后在线观看 V4 1080p 教程。
