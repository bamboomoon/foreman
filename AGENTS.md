# Foreman

桌面客户端，把 Issue 一路推进到可以合并的 PR。规则以 [docs/architecture.md](docs/architecture.md) 为准；要改流程或标签，先改文档并让用户确认。

## 边界

- `flow`、`ownership`、`scheduler`、`engine` 不引用编程工具、GitHub 或 GitLab。
- 每个编程工具的接口只出现在 `server/tools/` 里它自己的适配器，平台差异只出现在 `forge`。`app/ui` 只通过 `shared/desktop.ts` 和主进程通信。
- 下一步做什么只由 `flow` 决定，其他模块不另作判断。
- 除架构文档列出的固定项外，行为都做成设置。

## 不能破坏

- 一张单只归一台机器，同一时间只有一个会话改代码；断网的机器恢复后先停旧会话。
- 没有 `auto:queued` 的 Issue、没有 `auto:pr` 的 PR 不碰。
- PR 打上 `auto:ready` 后，没有 `auto:resume` 就不再动它，架构文档第 3 节列出的收尾除外。
- 不自动合并 PR，不丢弃未提交或未推送的代码。

## 改动

- 出问题先找根因，不为单个案例加规则。
- 流程改动要有测试，并通过多机随机模拟：`npm run check`。给模拟加了新规则，要在 `test/mutants.test.ts` 里证明改坏时会报错。
- 界面改动要跑 `cd app && npm run test:ui`，会弹出窗口。
- 用户可见的行为变了，同步更新 README 和架构文档。
