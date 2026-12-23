# DSH-SLOP

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：让 Agent 在 HPC 集群上干活，也让你更容易检查结果。

[English](README.md) · [安装](INSTALL.md) · [文档](docs/README.md) · [移植到你的 harness](PROMPT.md)

<img src="docs/images/story.gif" width="800" alt="动画：任务夜里失败，Agent 自己修好，早上猫在折叠屏手机上打开结果">

[看完整动画](docs/images/film.mp4)（50 秒，无声）。故事和数据是虚构的，屏幕里是真实界面。

## 为什么做这个

**Agent 可以替你跑模拟，但结果还是要人来检查，而检查应该很容易。**

编程工具正在从编辑器走向聊天，检查主要靠看 diff。但模拟的错误很少出现在 diff 里：原子重叠、晶胞不对、结构跑散了，播放一下轨迹就能看出来。检查越麻烦，人就越少检查。

<img src="docs/images/viewer.gif" width="800" alt="在查看器里播放、旋转、切开并测量一块正在熔化的 NaCl 晶体">

所以 DSH-SLOP 把文件、输入和轨迹放在聊天旁边，也补上 Agent 在集群上缺的另外三样：

| | 缺什么 | DSH-SLOP 做什么 |
| --- | --- | --- |
| **看得清** | 在聊天里很难看结果 | 在旁边直接打开文件、结构和轨迹 |
| **进得去** | VPN、密码和 2FA | 复用你登录好的连接，模型看不到密码 |
| **等得起** | 任务比聊天跑得久 | 跟踪每个任务，有变化就通知你 |
| **按你的做法做** | Agent 不知道你的组怎么做事 | 用 Skill 和 Knowledge 记下流程和经验 |

Agent 跑在你自己的电脑上，集群上什么都不用装。它发的命令仍在登录节点执行，所以重活请交给调度器。

（当然，如果 `tmux` 和 `claude rc` 已经够用，你的集群也允许，继续用它们也行。）

## 快速上手

| 要求 | 版本 |
| --- | --- |
| DeepSeek Harness | 必须是 **0.3.0-rc.4**；其他版本未验证 |
| Node.js | `^24.22.3 \|\| >=26.13.1`，仅独立 CLI 需要 |
| SSH | macOS 和 Linux 使用 OpenSSH 客户端；Windows 需要 OpenSSH Client 功能 |

### 1. 安装

从 [v0.1.0](https://github.com/zrzrv5/dsh-slop/releases/tag/v0.1.0) 下载 `dsh-slop-0.1.0.tgz` 和对应的 `.sha256` 文件，也可以[从源码构建](INSTALL.md#build-the-installation-package)。不要解压 `.tgz`。

- **桌面 App：** **Plugins → Add plugin**，粘贴文件的绝对路径，依次选择 **Install**、**Enable now**。如果仍有组件显示 *Not running*，完全退出并重新打开 Harness 一次。
- **命令行：**

```sh
dsh plugin --profile web add /absolute/path/to/dsh-slop-0.1.0.tgz
dsh web
```

这个包没有发布到 npm，所以只输入 `dsh-slop` 无法安装。升级、卸载和故障排查见[安装指南](INSTALL.md)（英文）。

### 2. 连接一台机器

在新的 Chat 中输入：

```text
/onboard-slop
```

从 `~/.ssh/config` 中选择 SSH 主机，检查连接卡片，然后点击 **Connect**。如果集群要求密码或 2FA，直接在登录卡片里输入；遇到 Duo 这类需要选择的菜单时，卡片会展开终端。如果希望 Agent 检查环境，就勾选 **Deep Discovery**；它提议保存的机器信息需要你批准。

### 3. 试一试

> 显示这台机器上的当前目录，并检查有哪个调度器可用。

远程命令和结果会显示在 Chat 里。然后看看那里已有的结构或轨迹：

> 打开这个目录里的结构让我看看。

<img src="docs/images/chat-card.webp" width="640" alt="聊天里的两张结构卡片">

点一下卡片就能转动，也可以在侧栏打开，播放整条轨迹。接着可以让 Agent 在运行某个项目已有脚本之前，先回忆之前项目的笔记，并跟踪它提交的任务。

## 组件

插件给你已有的 DSH Chat 增加五个组件。它不创建第二个 Agent、shell 或会话；实际工作仍由 DSH 自带的工具和你的领域 Skill 完成。

| 组件 | 作用 | 边界 |
| --- | --- | --- |
| [**Machine**](docs/machine.md) | 复用 SSH 登录来执行远程命令、传输文件，并保存经批准的机器信息。 | 密码和 2FA 在受保护的终端中输入。macOS/Linux 用 OpenSSH，Windows 用原生 SSH。 |
| [**Knowledge**](docs/knowledge.md) | 按需搜索的 Markdown 笔记，可在本机共享或限定于当前 Workspace。 | 写入需通过 digest 校验，无删除工具。使用其他 memory 插件时可停用。 |
| [**Queue**](docs/queue.md) | 跟踪已提交的 Slurm、PBS 和本地任务，状态变化时通知所属 Chat。 | 不提交、取消或重试任务。 |
| [**Workbench**](docs/workbench.md) | 在 DSH 侧栏中浏览、编辑 Machine 上的文件，在那里打开终端，并在侧栏和 Chat 中查看结构和轨迹。 | 只使用 Machine 已有的连接，从不登录。文件已被修改时先对比，不会直接覆盖。 |
| **Queue webhook**（可选） | 接收任务脚本的回调，让 Queue 更早获知任务开始和退出。 | 默认关闭。需要通过你自己的隧道或代理提供公网 HTTPS 地址。 |

各组件都可以在 Plugin Manager 中启用或停用。即使关闭 Machine，Queue 仍然可以跟踪本地任务；Workbench 则只能显示 Chat 自己工作区里的结构。各部分如何配合见[架构](docs/architecture.md)。

## 常见问题

**支持哪些平台？** 我主要在 macOS 上开发和测试。Windows 预计可以正常使用；Linux 理论上也能运行，但我还没有亲自测试。已知限制见[状态](docs/status.md)。

**数据存在哪里？** Machine 和 Queue 的数据在 `~/.dsh/slop-plugin/slop`（设置了 `$DSH_HOME` 时在其下），位于安装包之外，所以卸载插件不会删除数据。Home Knowledge 默认是 `~/.slop/knowledge`，Workspace Knowledge 是 Workspace 里的 `.dsh/knowledge`。不会在多台电脑之间同步。Chat 和凭据仍由 DSH 管理。

**能和我现有的 DSH 分开试用吗？** 可以：`pnpm install --frozen-lockfile && pnpm build && pnpm dev` 会启动一个独立的数据目录。见[独立运行](INSTALL.md#run-as-a-standalone-app)。

**可以直接用在我的集群上吗？** [状态](docs/status.md)列出了哪些已检查、哪些没有。

## 移植到其他 harness

DSH-SLOP 建立在 DSH 的插件 API 之上，所以本仓库是一个参考实现，不是通用库。思路是可以移植的：[PROMPT.md](PROMPT.md) 是一份给你自己的编程 Agent（例如 Claude Code）的任务书，让它为另一个 harness 实现同样的 Machine、Knowledge 和 Queue。

## 参与开发

从 [docs/README.md](docs/README.md) 和 [AGENTS.md](AGENTS.md) 开始。检查命令：

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm plugin:smoke
```

[发布说明](CHANGELOG.md) · [MIT 许可证](LICENSE)
