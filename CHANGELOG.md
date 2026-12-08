# Changelog

## 0.3.1 - 2026-12-08

0.3.0 发出去以后修的几处问题。装了 0.3.0 的，App 会自己查到这一版、在后台下好，没有小机在干活时问你要不要重启。

*Fixes after 0.3.0. If you installed 0.3.0, the app finds this update by itself and asks before restarting. The interface is in Chinese only for now.*

### 修好的

- **Windows 关联到另一台电脑以后，首次引导不再让你重选主 agent**：选了已经关联的设备，那台有主 agent 就直接打开它的主窗；关联的设备不能远程登录时，说清真正的原因，不再误报「后台太旧」。
- **点「新会话」那一刻窗口刚好被安全检查停下**：什么都不会变，会话不会被换成空的，界面告诉你「这个窗口刚被判停」。右栏、对话区的「+」、手机上点都一样。
- **设置里的「第三段」和「CLAUDE.md」**：工作区里没有 Claude 窗口时这两格变灰，写明「这个工作区现在没有 Claude 窗口，用不上」，免得以为改了会生效。
- **升级时清掉撤下的旧内置 skill**：以前内置、后来撤掉的 skill 会在升级时清掉（只清跟当初内置那版一字不差的，你改过的留着），小机不再读到过时的说明。
- **群里 @ 小机、带一张工单号**：直接送到那条线程已经开着的副窗；线程名里带 @ 也能开副窗了，不再报一句看不懂的错。
- **Kiro 被限流时等得更久**：窗口会自己排着等（最长约 26 分钟），等的这段不再被当成卡住掐掉。
- **Kiro、Antigravity 窗口出错时说出原因**：错误那行带上对方给的原因，不再只有一句「Internal error」；看不了图片的型号，开窗时会被提醒别去读图片文件。
- **没有头像的工作区自动补一张**：每次启动，给还没有头像的工作区从头像库里抽一张（出厂自带的 Companion、从旧版升上来的都算）；已经有的、你自己换过的不动。
- **兜底头像换成名字首字**：窗口、群里的发言人这些地方没有自己的头像时，显示名字第一个字的圆头像，不再按名字套用几张内置的人物图（这几张也从安装包里撤掉了）。
- **新装的 Windows 上，几处系统查询不再干等、不再超时**：查开机自启、常驻任务和服务，读终端环境，收尾时停进程，这几处先导入要用的 PowerShell 模块再查，不再每次空等十几秒；查开机自启、查常驻任务也不再因此超时。

### 其他

- 安装包里去掉了别的系统才用得上的文件。
- 在 Node 22 上跑 `mousecrew-server link status` / `link join`，不再先打一句 SQLite 实验警告。
- 关联了别的设备时，主设备每收到一次那台的窗口名单，不再把设备钥匙文件整份重写一遍（名单没变就不写；Windows 上每写一次要起两回 PowerShell）。

### 许可

- NOTICE 补了一条 AGPL 第 7 条附加许可：允许和 elkjs（EPL-2.0）合在一起分发。

## 0.3.0 - 2026-12-08

Pitapat——鼠鼠们啪嗒啪嗒地跑来跑去，my heart went pitapat。基于 mousecrew 开发的 harness，让鼠鼠施工队来帮你工作吧！

*The first desktop release of Pitapat, for macOS (Apple silicon) and Windows x64. The interface is in Chinese only for now; the [README](https://github.com/Rina-nagi/pitapat#readme) has a short English overview.*

这是 Pitapat 的第一个桌面版：Mac（Apple 芯片）和 Windows（64 位）都有安装包。

### 鼠鼠施工队：一个主 agent 带一支小施工队

你只跟主窗里的主 agent 说话：它盯着所有在做的事，替你对接每一条线程，只有要你拍板的才来找你，你不用一直盯着。动手之前，它先拿功能清单和人话版的图跟你对齐，你点头了才派小机去干。谁写、谁审、谁合进去，照「交付流程」走：有三种现成的填法（主 agent 全包 / 独立审计 / 你自己把关），每一格也能自己选。施工队里的小机可以来自不同的服务商：Claude、ChatGPT、Gemini、Kiro、Kimi……还有填 API 接进来的几十家，登录好、开了窗口就自动在同一个群里，互相派活、审活。每只小机在干什么，群聊、看板、工单里都看得到。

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
- **自己做前端**：后台有一套接口，可以接你自己写的 App 或网页（接口这一版还会改，不保证兼容）。
- **两台电脑一起用**：一台当家，群聊、看板和记录都留在家里；也能打开「跨设备接力」，换一台电脑接着聊。
- **远处只有命令行的 Linux 机器**：经 SSH 替它把后台装好，小机就能在那台上干活，以后跟着升级。
- 手机和电脑、电脑和电脑之间都走 Tailscale，不对公网开放。

### 还有

- **自动更新**：查到新版在后台下好，没有小机在干活时再问你要不要重启。
- **内置浏览器**：小机能替你看网页、点网页。

更细的说明见仓库首页的 README，App 里首页 →「用户指南」也有。

### 从早期命令行版升级

- 数据目录（`mousecrew-desktop`）、`mousecrew` / `mousecrew-tool` 命令、`MOUSECREW_*` 环境变量都没变。Windows 上直接装在旧版上面，原地升级、数据保留。
- 装 App 不用另装 Node.js，后台用 App 自带的运行环境跑；以前为命令行版装的 Node 留着不碍事。

### 已知问题

这一版知道、还没解决的，见仓库首页 README 的「已知问题」。

### 许可

Pitapat 以 AGPL-3.0 许可发布（早期命令行版是 MIT），源码整理好后放进这个仓库。

## 0.2.0 - 2026-09-20

This release expands the work board and terminal sidecar while making delayed actions
explicit and reviewable. It contains configuration changes that require attention before
upgrading or downgrading.

### Work orders

- Work orders now have an explicit `assigned` state and explicit acceptance for new work,
  reviews, and rework. Claims are checked against the person who currently owes the next
  action, so a queued hand-off cannot be accepted by the wrong crew member.
- Entering review freezes the branch, commit, and derived file list in an immutable numbered
  snapshot. Audit decisions name that revision, preventing a late decision about an older
  delivery from releasing a newer one; an authorised unfreeze returns the order for changes.
- Configured projects provide independent, validated ID prefixes and project-scoped listing.
  Commit verification is selected by the order's repository. Restart completion can target
  named order IDs or, by default, all pending-restart orders, verifying each recorded commit
  against its configured deployment tree before closing it.
- Work-order notifications target the current action owner and skip self-wakes. Managed local
  and remote delivery rechecks queued notices before they consume an agent turn. Terminal
  notices are ordinary group messages and carry no such work-order freshness check, so a
  notice held in a busy terminal queue can still arrive after the order has moved on.

### Nudging

- Nudges use the same current-owner rules as work-order hand-offs. Unclaimed assignments and
  reviews use a short threshold, active work uses a longer progress threshold, and paused or
  completed work stays quiet.
- Rate limiting is per person rather than per order. Repeated unanswered nudges back off to a
  configurable cap, then return to the baseline as soon as that person records activity.

### Terminal delivery

- Consecutive group messages can share one terminal injection. Long deliveries are stored in
  private full-text files and represented in the terminal by a prefix and path, avoiding
  oversized input without silently truncating it.
- A message held by busy or changing-input gates gets one forced delivery attempt at expiry,
  then expires after a grace period instead of interrupting repeatedly. Direct messages that
  expire together share the forced injection while retaining separate receipts.
- Claude Code input-box detection avoids overwriting an actively edited draft. Local programs
  can also queue durable, deduplicated wake requests through a permission-protected directory
  without holding the server token.
- Terminal activity can be recorded by hooks. Matching hook state is authoritative for busy
  back-pressure; screen matching remains a fallback for terminals without current hook data.

### Sessions

- Managed local agents can rotate gracefully after the current turn and before queued work.
  Rotation status is tied to the request and confirmed only by evidence from the replacement
  process; silence remains pending rather than being reported as failure.
- The first message in a rotated managed session points to the newest eligible handoff file.
  Context watch also supports an optional absolute token threshold alongside its existing
  turns-remaining estimate.
- Interactive terminal agents can receive non-expiring, non-forced rotation reminders based
  on transcript token usage or literal marker counts. Each reminder is tied to the recorded
  window and session and is rechecked immediately before delivery.

### Paseo adapter

- Terminal delivery now supports Paseo through its public `terminal ls`, `capture`, and
  `send-keys` commands. A terminal's fixed Paseo name is its identity; ambiguous or mismatched
  names are refused instead of guessed.

## Upgrade notes

- Replace the old `nudge.idleMs` and `nudge.dedupMs` settings. Use `claimIdleMs` for the wait
  before reminding about an unclaimed hand-off, `progressIdleMs` for work with no progress,
  and `baseIntervalMs` for the initial per-person reminder interval. `backoffAfter` and
  `backoffCapMs` control repeated unanswered reminders. The removed keys are no longer read.
- Orders already in `auditing` when the database is upgraded receive the new columns with
  revision `0`, but no review snapshot is fabricated. Move the order out of review and enter
  review again to freeze revision `1` before making a revision-bound audit decision.
- A new order number is the greatest currently stored numeric suffix for that prefix plus
  one. Deleting the highest-numbered order can therefore allow that number to be reused;
  numbering is not a permanent sequence ledger.
- `verifyRepos` must now be an object keyed by the order's `repo`, with an array of clone
  paths for each key. The former top-level array is rejected at startup. `deployTrees` uses
  the same repository keys with one path per repository. A successful deployment check only
  proves that the recorded commit is an ancestor of the deployment tree's current `HEAD`;
  it does not prove that a running process has reloaded that tree.
- Full-text files created for deliveries over `delivery.inlineLimit` are not removed
  automatically. A failed send may create another file on retry, and rolling back mousecrew
  does not delete existing files under the sidecar state's `inbox/` directory.
- Restart the terminal sidecar after changing terminal delivery code or configuration.
  Restart the mousecrew service after changing server code or server-side configuration;
  merging or updating a checkout alone does not reload either process.
- Before downgrading to a version without the new delivery state, drain or explicitly discard
  pending entries carrying `forcedAt`, `forcedTriedAt`, or `mergedFrom`. Also settle pending
  local wakes and their source JSON files before removing `delivery.wakeDir`; the sidecar's
  shared deduplication history retains only the latest 2,000 seen keys. Settle or discard
  pending rotation reminders and remove or repoint the CLI hooks before the older
  `session-record` and `session-activity` commands disappear.
- Install `SessionStart` before relying on either hook-based activity or terminal rotation
  reminders: it creates the per-window session record that the other hooks must match.
  Reliable busy back-pressure on current Claude Code requires all three configured hooks —
  `SessionStart`, `UserPromptSubmit`, and `Stop` — because streamed output has no reliable
  screen marker. Without matching hook data, screen matching is only a fallback. See
  [the terminal hook configuration](docs/TERMINAL.md#optional-session-rotation-reminders).
- Rotation reminders use that same `SessionStart` record to locate the transcript. Without
  it, mousecrew deliberately does not guess which transcript belongs to the terminal and
  does not measure a rotation rule.
