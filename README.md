# Foreman

Paseo 插件。自动认领 GitHub 或 GitLab 的 Issue，完成开发、审核和返工，直到 PR 可以合并。合并由人来做。

> 开发中。目前只支持 GitHub，GitLab 还没做。

## 流程

```text
排队 → 开发 → CI 和审核 ⇄ 修改 → 完成 → 人工合并
                  ↓
           停下，等人处理
```

- 一张单固定归一台机器，对应 Paseo 的一个工作区。
- 每台机器默认同时做 2 张单，完成后才开始下一张。
- 前置单全部完成后才开始后续单，新分支包含它们的全部提交。
- 自己开的 PR 打上 `auto:pr`，也会自动审核和返工，不需要 Issue。没打标签的程序不碰。
- PR 打上 `auto:ready` 后，程序不再改代码。只有前置都合并后，会把 PR 的目标改成主干。
- 审核不过算一次返工，默认最多 4 次。CI 失败和冲突连续 5 次没修好会停下，人工评论不限次数。次数都能改。
- 不想做了，关闭 Issue 或 PR 就会停下并让出名额。

## 开始用

先在本机装好 `gh` 并登录，把代码克隆下来。需要 Paseo 0.22.4 以上和 npm。

安装和更新，每台机器各做一次：

```bash
paseo plugin add git:bamboomoon/paseo-foreman
paseo plugin update foreman
```

也可以在 Settings → Plugins 里填 `git:bamboomoon/paseo-foreman`。

1. 打开 Paseo 的 Settings → Plugins → Foreman，在“添加项目”里选项目或填代码目录。
2. 点进项目，再点“开发流程”的“设置”，改好模型、审核者、返工表和提示词，点“保存”。
3. 在“设置 Issue”那里点“新建”。别的机器加同一个项目时，填这个编号，设置就一样了。
4. 运行方式选“启用”。想先看看它会做什么，选“只读试跑”，打算会写在“最近记录”里。

同时做几张单在“本机”里设，默认合计 2 张，也可以给每个项目单独设。

不想让这台机器管某个项目了，在项目列表里点“移除”。标签、PR、代码和团队设置都留着；做到一半的单要先换机器，否则会停在那里。

## 任务

项目页列出这个项目的全部任务，每个都能单独暂停，暂停对全队的机器生效：

- **开发流程**：从 Issue 到可以合并的 PR。暂停后不开始新的一步，正在跑的会话会跑完。
- **定时任务**：到点开一个会话，按提示词做一件事。可以从“每日 QA”“整理审核规则”“维护验证技能”开始，也可以从空白写起；时间、模型和提示词都能改，不要了就删除。新加的默认是暂停的，要点“启用”。

几台机器同时在线时，每次只有一台会跑。到点时都不在线，最先上线的那台补跑最近一次。每个任务有一张记录 Issue，添加任务时程序自动建好，写着最近几次的结果；QA 发现的问题另外开 Issue，打 `auto:qa` 等你决定。不想让某台机器跑，在它的项目页关掉“参与定时任务”。

## 任务面板

Paseo 侧边栏的“Foreman”，一张卡片是一张单，分排队、进行中、待你处理、已完成四列。点卡片打开它的工作区，能看到全部会话。继续、停手、换机器等按钮和手动打标签效果一样，用哪个都行。

定时任务在看板上方，能看到上次结果和下次时间，也可以“立即跑一次”。

## 你要打的标签

只有四个：

| 标签 | 打在 | 作用 |
|---|---|---|
| `auto:queued` | Issue | 开始做；还没有 PR 就停下时，继续 |
| `auto:pr` | 自己开的 PR | 开始自动审核和返工；Issue 做出来的 PR 由程序打 |
| `auto:resume` | PR | 继续审核和修改，次数从零算 |
| `auto:release` | Issue，或没有 Issue 的 PR | 换一台机器做 |

记法：**还没有 PR，标签打在 Issue 上；有了 PR，打在 PR 上。** 只有换机器例外，有 Issue 就打在 Issue 上。

## 什么情况打什么标签

### 开始

| 情况 | 怎么做 |
|---|---|
| 想让程序做一张 Issue | Issue 打 `auto:queued` |
| 几张 Issue 有先后 | 先写好依赖，再全部打 `auto:queued`，程序按顺序做。GitHub 用 `blocked by`，GitLab 在正文写一行 `依赖：#12、#15` |
| 自己开的 PR，想自动审核和返工 | PR 打 `auto:pr`，不需要 Issue。草稿要先转成正式 PR；从 fork 开来的 PR 不支持 |
| 巡检发现的问题（`auto:qa`） | 要做就打 `auto:queued`，不做就关闭 Issue |

### 停下了，要继续

先看 Issue 或 PR 上的评论，里面写了原因和需要你做什么。处理完再打标签，只评论或只推代码不会自动继续。

| 情况 | 怎么做 |
|---|---|
| Issue 是 `auto:blocked` 或 `auto:failed`，还没有 PR | 评论答复或排除故障，然后 Issue 打 `auto:queued` |
| PR 是 `auto:stopped`，想让程序接着改 | 在 PR 上评论怎么改，然后 PR 打 `auto:resume` |
| PR 是 `auto:stopped`，你自己改好了 | 推送代码，然后 PR 打 `auto:resume`，程序重新检查 |
| 带 `auto:quota` | 额度恢复后，打开这张单的会话发一句“继续”，不用打标签。装了 Usage Auto Resume 插件就不用管 |

### 完成之后（PR 是 `auto:ready`）

| 情况 | 怎么做 |
|---|---|
| 没问题 | 你来合并。评论写了“先合并 #A”就按顺序合并 |
| 还想改 | 在 PR 上评论怎么改，然后打 `auto:resume` |
| 有冲突，或前置合并后差异变乱 | PR 打 `auto:resume` |

### 不做了，或换人做

| 情况 | 怎么做 |
|---|---|
| 这个 PR 我自己来，程序别碰 | 去掉 PR 的 `auto:pr` |
| 又想交回给程序 | 打回 `auto:pr`，再打 `auto:resume` |
| 整件事不做了 | 有 PR 就关闭 PR，没有就关闭 Issue |
| 关掉之后想重做 | 重开 Issue，打 `auto:queued` |
| 负责的机器坏了或长期不开机 | Issue 打 `auto:release`；没有 Issue 的 PR 打在 PR 上 |

机器只是临时关机时不用打标签，开机后会接着做。

## 程序打的标签

这些是给你看进度的，不用手动打。

| 阶段 | Issue | PR |
|---|---|---|
| 巡检发现，等你决定 | `auto:qa` | |
| 开发 | `auto:in-progress` | |
| 等 CI、审核 | `auto:in-progress` | `auto:reviewing` |
| 修改 | `auto:in-progress` | `auto:fixing` |
| 等你答复 | `auto:blocked` | `auto:stopped` |
| 失败 | `auto:failed` | `auto:stopped` |
| 完成 | `auto:done` | `auto:ready` |

模型额度用完时另加 `auto:quota`，会话继续后自动去掉。停下的原因写在评论里。

详细规则见[架构文档](docs/architecture.md)。
