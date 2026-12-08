# Pitapat

Pitapat——鼠鼠们啪嗒啪嗒地跑来跑去，my heart went pitapat。基于 mousecrew 开发的 harness，让鼠鼠施工队来帮你工作吧！

> **In English:** Pitapat puts AI agents from different providers (Claude, ChatGPT, Gemini, Kiro, Kimi, GitHub Copilot, Grok, and dozens more through API keys) into one small crew that works for you: one main agent you talk to, the others take orders, review and merge each other's work. Desktop apps for macOS (Apple silicon) and Windows x64, plus a mobile web front end, Telegram bots, and an API for your own front end.
>
> **The app's interface and built-in guide are in Chinese only for now.** Installers are on the [Releases](https://github.com/Rina-nagi/pitapat/releases) page. Issues in English are welcome.
>
> **Building from source:** the engineering notes in English are in [docs/ENGINEERING.md](docs/ENGINEERING.md).

## Pitapat 是什么

Pitapat 让不同服务商的 AI 组成一支小施工队帮你干活：Claude、ChatGPT、Gemini、Kiro、Kimi、GitHub Copilot、Grok 用你已有的订阅登录，OpenCode、DeepSeek 这些几十家填 API key 也行；登录好、开了窗口就自动在同一个群里，一起写、一起审。

它有 Mac 和 Windows 的桌面 App，也有手机网页版；每扇窗口还能连一个 Telegram Bot，离开电脑也能接着聊；想自己做前端，可以接它后台的接口。

### 鼠鼠施工队：一个主 agent 带一支小施工队

你只跟主窗里的主 agent 说话：它盯着所有在做的事，替你对接每一条线程，只有要你拍板的才来找你，你不用一直盯着。动手之前，它先拿功能清单和人话版的图跟你对齐，你点头了才派小机去干。谁写、谁审、谁合进去，照「交付流程」走：有三种现成的填法（主 agent 全包 / 独立审计 / 你自己把关），每一格也能自己选。施工队里的小机可以来自不同的服务商，比如 Claude 写、ChatGPT 审。每只小机在干什么，群聊、看板、工单里都看得到。

### 线程和副窗：多线程并发

一件没做完的事就是一条线程：从讨论、定方案、拆成工单，到做完结题，都记在同一条线上。每扇副窗专管一条线程，每只小机可以同时开好几扇副窗，几条线程各走各的、一起往前推，彼此不抢上下文。主窗空出来，接着陪你聊、接新活；副窗有事要主窗知道，会自己递话过去。

### 会话洗衣机：一扇窗口随时换服务商

会话由 Pitapat 自己存一份哪家都认得的，换到哪家就现拼成那家的格式。所以同一扇窗口能随时换成另一家的模型接着聊，聊过的不丢：Claude 额度用完了，换 ChatGPT 接着干。以前在 Claude Code、Codex、pi 里聊过的会话，也能导进来接着用。

登录用的是你已有的订阅和额度：Claude 经 Claude Code 登录，Gemini 经 Antigravity（agy）、Kiro 经 kiro-cli 接进来；App 自带的 pi 能直接登 ChatGPT、Kimi、GitHub Copilot、Grok 这些订阅。另外几十家服务商（OpenCode、DeepSeek……）填 API key 就能用，真要按次付费时会先问你；这台电脑上跑着 magpie 的话，App 会自己认出来，直接列出它的供应商和模型，不用一个个填。常用的几个模型放在输入框旁边，一键切换。

### Companion 区：几个模型轮流陪你聊

开了「陪伴」的工作区能开好几扇主窗，每扇可以是不同的模型。你跟哪扇说话哪扇就醒着，切过去时之前的对话会自动带过去（想连工具记录一起带也行），话接得上，还是那个 TA。

### 内置记忆库

记忆条目按触发词和意思召回，聊着聊着就能想起旧事；可以导入清单和世界书，也能接你自己的外部记忆库。每一轮翻出了哪几条、为什么，在「召回监控」里看得到。

### 无缝换窗：换窗不失忆

上下文快满时，到了你设的线就自动换窗，也可以自己点。换窗有三种模式：

- **工作**：写一份工作交接，新窗口一打开就接着干活。
- **陪伴**：写一份压缩块，记着你们聊了什么、你的心情，新窗口还是那个 TA。
- **工作+陪伴**：压缩块照写、开窗就带；另外写一份工作交接，TA 要干活时自己去翻。

### 不只是桌面：手机、Telegram、自己的前端、几台电脑、远处的服务器

- **手机**：扫码配对，用手机网页版看消息和进度、回话。
- **Telegram**：每扇窗口可以连一个你自己的 Telegram Bot，离开电脑也能在 Telegram 里接着跟它聊（消息经过 Telegram 的服务器）。
- **自己做前端**：后台有一套接口，可以接你自己写的 App 或网页（接口这一版还会改，不保证兼容）。说明见 [docs/api-v1/connect.zh-CN.md](docs/api-v1/connect.zh-CN.md)。
- **两台电脑一起用**：一台当家，群聊、看板和记录都留在家里；也能打开「跨设备接力」，换一台电脑接着聊。
- **远处只有命令行的 Linux 机器**：经 SSH 替它把后台装好，小机就能在那台上干活，以后跟着升级。
- 手机和电脑、电脑和电脑之间都走 Tailscale，不对公网开放。

### 还有

- **自动更新**：查到新版在后台下好，没有小机在干活时再问你要不要重启。
- **内置浏览器**：小机能替你看网页、点网页。

App 里首页 →「用户指南」有更细的说明，第一次打开时的引导也会带你走一遍。

## 下载哪个包

到本仓库的 [Releases](https://github.com/Rina-nagi/pitapat/releases) 页面，下载最新一版：

| 你的电脑 | 下载 |
|---|---|
| Mac（Apple 芯片：M1 及以后） | `Pitapat-<版本>-mac-arm64.dmg`（或同名的 `.zip`） |
| Windows（64 位） | `Pitapat-<版本>-win-x64.exe` |

Intel 芯片的 Mac 和 Linux 桌面这一版没有包，见下面「已知问题」。

Pitapat 以 AGPL-3.0 许可发布，源码就在这个仓库里，怎么从源码跑见下面「从源码跑」。早期的命令行版本在 [Rina-nagi/mousecrew](https://github.com/Rina-nagi/mousecrew)（MIT 许可）。

## 怎么装

**Mac**：打开 `.dmg`，把 Pitapat 拖进「应用程序」，再从「应用程序」里打开。包是签过名、经过苹果公证的，正常打开就行。

**Windows**：双击 `.exe`，它会直接装好，不用选目录、不要管理员权限，只装给当前这个 Windows 用户；装完桌面和开始菜单里都有 Pitapat。

这一版的 Windows 包**没有签名**，所以：

- 浏览器下载时可能提醒这个文件不常见，选择保留即可。
- 第一次运行时 Windows 可能会拦一下，提示这个程序来路不明。这时点开提示里的更多信息，选择仍要运行。

装新版时直接装在旧版上面，原来的数据都还在。

## 第一次打开之前要装的

| 要什么 | 谁需要 | 没装会怎样 | 去哪下 |
|---|---|---|---|
| **Git for Windows** | Windows 都要 | 用 pi 的小机跑不了命令，小机的出厂工具也用不了 | [git-scm.com/download/win](https://git-scm.com/download/win)，安装时一路点默认 |
| **Python 3.9 以上** | Mac 和 Windows 都要 | 只有小机的出厂工具（排队跑测试、查合同这些）用不了，别的照常 | Mac：打开「终端」输入 `xcode-select --install`，照弹窗装好命令行工具（自带 Python）；Windows：[python.org/downloads](https://www.python.org/downloads/) |
| **Claude Code** | 只有用 Claude 订阅登录时要 | 登录那一步会提示先安装 | [Claude Code 安装说明](https://docs.anthropic.com/en/docs/claude-code/setup) |
| **kiro-cli** | 只有用 Kiro 时要 | 登录时显示尚未安装 | [kiro.dev/docs/cli](https://kiro.dev/docs/cli/) |
| **Antigravity（agy）** | 只有用 Gemini（Antigravity）时要 | 登录时显示尚未安装 | [antigravity.google/docs/getting-started](https://antigravity.google/docs/getting-started) |

缺了 Git 或 Python，App 会在设备页的「这台设备」和第一次引导的登录那一步告诉你缺哪个、去哪下。装好以后把 App **完全退出再打开**。

不用另装 Node.js；小机常用的 pi 已经带在 App 里了。

## 登录模型

第一次引导的第 3 步就是登录，以后也可以从首页的登录入口再加。两种方式：

- **登录账号**：用浏览器登录你已有的订阅，比如 Claude 订阅、ChatGPT 订阅。用的是订阅里的额度，不按次另外扣钱。Kiro 要先在终端里用 kiro-cli 登一次。
- **填 API**：填 key、按次付费。**默认不用**：存了 key 也不等于同意调用，真要用 API 建窗时 App 会单独问你一次。

登录是按设备算的：这台电脑登过的订阅，所有工作区都能用，不用每个岗位各登一次，只登一家也能开始。登录和钥匙只留在你选的那台设备上，不会抄到别的设备。

## 用手机看、两台电脑一起用

两件事都要用 [Tailscale](https://tailscale.com)：一个只给你自己的设备用的私人网络。Pitapat 不对公网开放，所以不是「连同一个 Wi-Fi」就行，要两边都装好 Tailscale、登进同一个网络。

**手机**：首页的「手机配对」卡片。电脑和手机都连进同一个 Tailscale 以后，点「帮我开」，由 Pitapat 准备一个只在你的 Tailscale 里能访问的手机入口，再用手机扫码配对。配好以后在手机上看消息和进度。

**两台电脑**：两台都装好 Pitapat。在想让主 agent 住的那台（主设备）上，点侧栏顶上的连接菜单 →「设备与关联…」→「关联一台设备」，生成关联码（24 小时内有效，只能用一次）；在另一台上同样打开「设备与关联…」，选「关联到主设备」，粘贴关联码。两台都要在同一个 Tailscale 里，主设备的电脑和 App 要保持开着。群、看板和记录都留在主设备上。

## 连一台远处只有命令行的机器

比如一台 Linux 服务器：那台不用装 App，Pitapat 经 SSH 替你把后台装上去，小机就能在那台上干活。

那台要满足：

- Intel / AMD 的 64 位 Linux，glibc 2.28 以上，有 systemd 的用户服务，装了 `tar`、`xz`、`flock`、`sha256sum`（常见发行版都自带）。缺哪样，App 会直接说缺什么。
- 你这台电脑平时能直接 `ssh <地址>` 登上去、不用敲密码（用密钥登录）。Windows 上用的是系统自带的 OpenSSH。

怎么连、怎么装：

1. 点侧栏顶上的连接菜单 →「＋ 连一台设备…」，地址填你平时敲在 `ssh` 后面的那个词，起个名字，点「完成」。
2. 那台还没有后台时，到它的设备页点「替我装上」。App 先看一眼那台，再把后台送过去（几十 MB，线路慢时要几分钟，这时别关 App），解包、起好、核对一遍。装在那台这个用户自己的家里，不用管理员密码。
3. 装好以后关掉 App，那台的后台照常跑。设备页要是提示「那台退出登录以后，后台就会停」，照提示在那台开一个设置（要那台的管理员密码），可以点「在终端里打好」。

**升级**：App 更新以后比那台新，设备页会写那台在跑哪一版，点「升级到 …」。升级要重启那台的后台，会打断那台上正在干活的小机，确认框里会写明。新版起不来时 App 会尝试换回上一版，换没换回来看设备页上的结果。那台的后台比 App 还新时不降级，先更新 App。那台上的后台要是你自己装的，App 不动它。

## 怎么更新

Pitapat 会自己检查新版：打开 App 一分钟后查一次，之后每 6 小时查一次，查到就在后台下载。

下好以后，如果这台电脑上没有小机在干活，会弹一个对话框告诉你新版已经下好，问你现在重启还是稍后。有小机正在干活时不打扰，等它们都停下来再问。

- 点**现在重启**：App 收好手上的东西，装上新版，自己重新打开。
- 点**稍后**：这次不再问；退出 App 时也不会顺手装，下次打开时再问你。

想马上查一次：打开全局设置（侧栏最下面的齿轮），版本号旁边有「检查更新」。

从源码运行的 App 不自动更新，设置页版本号旁边会写「从源码运行，不自动更新」。

## 遇到问题

**先看日志**：点侧栏里的设备名字，打开设备页的「日志」，可以只看报错、按词搜索。后台自己挂了的时候，这一页照样打得开。

**报告问题**：菜单「帮助 → 报告问题…」会在浏览器里打开本仓库的新建 issue 页面，版本号和系统已经填好，你写下发生了什么就行（要有 GitHub 账号）。也可以直接到 [Issues](https://github.com/Rina-nagi/pitapat/issues) 提。

提之前看一眼下面的「已知问题」，可能已经在里面了。

## 数据放在哪、怎么卸

| | Mac | Windows |
|---|---|---|
| App 的数据（设置、聊天记录、登录） | `~/Library/Application Support/mousecrew-desktop` | `%APPDATA%\mousecrew-desktop` |
| 工作区（每个岗位的文件夹） | `~/mousecrew` | `%USERPROFILE%\mousecrew` |

**卸载**：

- Mac：退出 Pitapat，把它从「应用程序」拖进废纸篓。
- Windows：在系统设置的「应用」里找到 Pitapat，点卸载。

两边卸载都**不删你的数据**，重新装回来一切都在。真想清干净，卸完再手动删掉上面表里那两个文件夹。

## 已知问题

这一版里我们知道、还没解决的：

- **Mac 只有 Apple 芯片的包**，Intel 芯片的 Mac 装不上。
- **Linux 桌面版这一版不做。**
- **Windows 包没签名**：下载和第一次打开时 Windows 可能拦一下（怎么过见上面「怎么装」）；自动更新只能核对下载的文件完整没坏，核不了是谁发的。
- **Windows 的菜单里没有「关于」。** 版本号在全局设置（侧栏最下面的齿轮）里看。
- **群聊里的消息按纯文本显示**，里面的网页链接点不开，要复制出来再打开。
- **用 ChatGPT 订阅登录的，小机现在画不了图**：画图只认 Codex 老办法那种登录。
- **App 不是系统沙箱**：同一台电脑上、用同一个系统用户跑的别的程序，有心的话能在 App 的数据目录里找到后台的令牌。别在这台电脑的同一个用户下跑你不信任的程序。
- **头像传 HEIC、HEIF、TIFF 只有 Mac 收**，Windows 上先转成 JPG 或 PNG。
- **App 只会替 Intel / AMD 的 64 位 Linux 装后台**：ARM 的 Linux、只能 SSH 的 Mac 或 Windows，这一版装不了。有屏幕的电脑请装桌面 App，用「关联到主设备」。
- **Windows 上电脑很忙的时候，停掉小机正在跑的命令，偶尔会有进程没停干净**，可以到任务管理器里结束它。
- **Windows 上点 App 弹的通知，可能显示成别的程序的名字，点了也不一定回到 App 窗口。**
- **极少数时候 App 内置的浏览器内核自己会崩**，App 会自己恢复过来。

## 从源码跑

想改代码、自己加功能，可以从源码把 App 跑起来。先装好：

- **Node.js**：22.x 要 22.13 以上，或者 23.4 以上。
- **Git**：Windows 上装 Git for Windows。
- **Python 3.9 以上**：跟上面「第一次打开之前要装的」那一行一样。

然后：

```sh
git clone https://github.com/Rina-nagi/pitapat.git
cd pitapat
npm ci
npm --prefix desktop ci
npm run desktop
```

`npm run desktop` 先构建界面，再打开 App。跑测试用 `npm test`。

- 装依赖那两步（`npm ci`）不下载 Electron 本体，第一次 `npm run desktop` 才从 GitHub 下（装好约 300 MB）。网慢下不动的话，可以设环境变量 `ELECTRON_MIRROR` 换一个下载源。
- 从源码跑的 App 和装好的 Pitapat 用**同一个数据目录**（见上面「数据放在哪、怎么卸」），同一时间只能开一个：已经有一个开着，后打开的那个会直接退出。
- 从源码跑的不自动更新。
- 英文的开发说明（后台怎么单独起、接口、测试）在 [docs/ENGINEERING.md](docs/ENGINEERING.md)，中文的在 [docs/README.zh-CN.md](docs/README.zh-CN.md)。

## 参与开发

问题和建议到 [Issues](https://github.com/Rina-nagi/pitapat/issues) 提；代码欢迎提 Pull Request。中文、英文都行。

- 提之前在本地跑一遍 `npm test`，PR 里写清改了什么、为什么。
- 不用签 CLA。你提交的代码按本仓同样的许可授出：AGPL-3.0-only，加上 [NOTICE](NOTICE) 里的附加许可。
- 这个仓库里的源码是每一版整理好以后放上来的，PR 不在 GitHub 上直接合并：收下以后先合进我们这边的主干，跟着下一版的源码一起出现，你会记成那一版提交的共同作者。

## 许可

Copyright (C) 2026 Rina-nagi。Pitapat 以 [GNU AGPL-3.0](LICENSE) 许可发布：可以自用、修改、再分发；分发它（改没改过都算），或者拿改过的版本通过网络给别人用，都要按同样的许可把对应的源码提供给对方。

图标不在 AGPL 授权范围内：图标用 [pencil-case](https://github.com/Qizhan7/pencil-case) 画，按 pencil-case 的 PolyForm Noncommercial 1.0.0 许可。

「Pitapat」这个名字和图标不授予商标上的使用权（AGPL 第 7 条 e 款）：改过再发布的版本，请换一个名字和图标。详见 [NOTICE](NOTICE)。

## 图标

图标由凪用 pencil-case（盏 & North）手绘 · https://github.com/Qizhan7/pencil-case
