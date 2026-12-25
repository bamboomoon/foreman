<p align="center">
  <img src="assets/icon.png" alt="Foreman" width="64" />
</p>

<h1 align="center">Foreman</h1>

<p align="center">
  简体中文 | <a href="README.en.md">English</a>
</p>

Foreman 是一个桌面客户端，把打了标签的 GitHub Issue 交给本地 AI 编程工具完成开发、检查和修改，直到 PR 可以合并。

![Foreman 主界面](docs/screenshot.png)

## 它解决什么问题

用 AI 编程工具做日常需求时，人往往要一直盯着每一步：开分支、让 AI 写代码、提 PR、等 CI、再开一个会话审代码、修审核意见、处理冲突。

用 Foreman 时，流程变成这样：

1. 你在 GitHub 上写好一张 Issue（比如“优惠券叠加规则”），给它打上 `auto:queued` 标签。
2. Foreman 在你的电脑上新建独立工作区，调用 Alma 或 Paseo 写代码、推送分支并创建 PR。
3. CI 通过后，Foreman 自动开启独立的审核会话检查代码。
4. 审核发现问题、CI 失败或出现冲突时，Foreman 自动继续修改并重新检查；遇到需求歧义，它会停下来把问题列给你。
5. 你在客户端里写一句答复并点击继续，Foreman 接着推进，直到 CI 和审核全部通过，提示你去合并 PR。

## 工作流程

虚线边框的步骤需要你操作，其余步骤由 Foreman 自动完成。

```mermaid
flowchart LR
    classDef human stroke-dasharray: 5 5,stroke-width: 2px

    A["给 Issue 打 auto:queued（人）"]:::human --> B["新建工作区并开发提 PR"]
    B --> C["等 CI 并开启审核"]
    C -->|通过| F["PR 标记可以合并，由你合并（人）"]:::human
    C -->|不通过 / 失败 / 冲突| D["自动修改并推送"]
    D --> C
    B -->|需求不清或出错| E["停下等你处理（人）"]:::human
    D -->|超过上限或无法解决| E
    E -->|答复并继续| B
```

## 适合谁、不适合谁

**适合你，如果：**

- 你的团队或个人项目用 GitHub Issue 管理需求，希望自动跑完“写代码 → 过 CI → 审核修改”这一段。
- 你已经在使用 Alma 或 Paseo，希望把几张单排成队列，让电脑按顺序处理。
- 你希望几台电脑分担任务，又不想自己搭服务器。

**不适合你，如果：**

- 你需要全自动合并 PR。**Foreman 不会自动合并 PR**，最后一步始终由人确认并合并。
- 你希望自动接管仓库里的所有 Issue 或 PR。**Foreman 只处理打了 `auto:queued` 的 Issue 和打了 `auto:pr` 的 PR**，没打标签的一律不碰。
- 你目前使用 GitLab，或不打算在本地运行 AI 编程工具。

## 快速开始

### 1. 准备环境

在电脑上提前安装并配置好：

- `git`
- [GitHub CLI (`gh`)](https://cli.github.com/)，并运行 `gh auth login` 完成登录
- [Node.js](https://nodejs.org/) 24 或更高版本
- 一个本地 AI 编程工具：Alma 或 Paseo
- 把你的目标仓库先克隆到本地

### 2. 启动客户端

```sh
git clone https://github.com/bamboomoon/foreman.git
cd foreman
npm ci
npm start
```

### 3. 添加项目

1. 打开窗口后，点左下角**设置**按钮，选择你使用的编程工具（Alma 或 Paseo）。
2. 点击**添加项目**，选择本地已经克隆好的代码目录。
3. 在左侧项目列表点开刚添加的项目，配置开发模型、审核者和修改次数，点右上角**保存**。
4. 切到项目页的**本机**一栏，点击**新建**创建团队设置 Issue，然后将**运行方式**改为**启用**。如果想先观察它会做什么，可以先选**只读试跑**。

### 4. 跑第一张单

打开 GitHub，给这个仓库里的一张 Issue 打上 `auto:queued` 标签。回到 Foreman 窗口，单子会出现在列表中并自动开始处理。

## 常用操作

### 单子停下来问我怎么办

点击左侧**待你处理**，在右侧详情页查看问题，输入你的决定后点击**答复并继续**。Foreman 会用你的 GitHub 账号发出评论，并让单子继续往下走。

### 想暂停或停掉一张单怎么办

- **临时暂停再继续**：点开正在进行的单子，点击右上角**暂停**，会按单子停掉它名下所有正在跑的会话并停止推进；点击**恢复**后继续处理。
- **彻底停掉**：点击详情页右上角菜单中的**停手**（已有 PR）或**不做了**（还没有 PR）。你也可以直接在 GitHub 上关闭对应 Issue 或 PR，或者去掉 PR 的 `auto:pr` 标签。

### 几台电脑怎么一起用

第一台电脑在项目的**本机**一栏点击**新建**，生成一个保存团队设置的 Issue。其他电脑添加同一个项目后，在**本机**一栏填入这个 Issue 编号即可同步所有流程配置。每张单同一时间只会由一台电脑处理，不会冲突。

完整标签列表、定时任务、依赖顺序与各种异常情况的处理办法，请看[使用指南](docs/usage.md)。

## 现在的限制

- **只支持 GitHub**：GitLab 支持尚未实现。
- **安装包没有正式签名**：首次打开打包后的应用时系统会拦截。macOS 请在“系统设置 → 隐私与安全性”点击“仍要打开”；Windows 请点“更多信息 → 仍要运行”。
- **Windows 未做真机测试**：目前已配置打包脚本，但尚未在真实 Windows 机器上完整验证。
- **同项目需用同一种编程工具**：共同处理同一个项目的几台电脑，必须统一使用 Alma 或统一使用 Paseo，并具备团队设置里指定的模型。

## 开发与打包

```sh
npm start          # 构建并启动桌面客户端
npm run build      # 构建渲染进程与主进程代码
npm run check      # 类型检查并运行全部单元测试与多机模拟
npm run test:ui    # 在真实 Electron 窗口中运行界面端到端测试
npm run dist       # 在 Apple 芯片 Mac 上打包 macOS (arm64) 与 Windows (x64) 安装包到 release/
```

## 更多文档

- [使用指南](docs/usage.md)：全部标签、异常恢复、定时任务与数据目录说明。
- [架构文档](docs/architecture.md)：状态流转、多机协同、工作区隔离与模块边界。
