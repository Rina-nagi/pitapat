# 出包入口

版本只读仓库根 `package.json`；内部名、显示名、appId 只读 `desktop/main/AppIdentity.js`。
内部名同时固定数据目录与 Electron 的内部 App 名，不随显示名改动。源码开发时不另造“关于”版本，保留 Electron 默认；正式包从 Info.plist 取包版本。

## 更新源

装好的 App 自己从公开仓 `Rina-nagi/pitapat` 的 Releases 查新版：`builder.cjs` 的 `publish` 就是这个 github 源，出包时 electron-builder 把 provider / owner / repo 写进包里的 `app-update.yml`，`scripts/package-contents.cjs` 在 afterPack 和成品解包后各核一次（这三样、且不带令牌）。出包本身不发布、不带令牌。

更新器只在装好的 App 里建（`app.isPackaged`）：启动 60 秒查一次、之后每 6 小时一次，查到就后台下；下好以后本机没有窗口在干活（agent 状态 `busy` / `starting`）才弹「新版 X 已经下好」，点［现在重启］等 App 自己的退出收尾跑完再装、装完自己起来，点［稍后］这次启动不再问同一版、退出也不顺手装。后台查、下出的错只写日志；设置页「版本 X」旁有［检查更新］和一行状态。从源码跑不建更新器、不连网。

只有公开仓里**已发布**的 Release 对更新器可见：草稿和私有仓都不算。

## 发版

在一棵干净的检出（不是平时开发用的那棵）上，一条命令出 Mac、Windows 两个系统的包，外加一个给远处 Linux 用的后台包，传到公开仓 `Rina-nagi/pitapat` 的一份**草稿** Release：

```sh
npm --prefix desktop run release -- <版本> <发版目录（绝对路径）>
```

第一次跑时发版目录不存在（会建），之后重跑用同一个目录。命令先核：工作区干净、`HEAD` 等于私有仓 `origin/main`、`<版本>` 等于根 `package.json`、`CHANGELOG.md` 里有以 `## <版本>` 开头的一节、公开仓没有这个版本的 Release / tag（本命令自己建的那份草稿除外）、`<版本>` 比公开仓最新的已发布高。任何一条不过就停下说人话，什么都不动。

Linux 后台包同时在本机出（发版目录下 `server-<第几次>`）：`pitapat-server-<版本>-linux-x64.tar.xz` 里顶层一个同名文件夹，下面 `node/`（官方 Node 22 linux-x64）、`server/`（后台代码和手机页）、`pi/`，外加 `BUNDLE.json`；同名 `.json` 记版本、平台、Node / pi 版本、提交和包的字节数 / sha256 / 解开后的大小。它跟两个安装包进同一份草稿、一起读回，远处那台和装好的 App 都用 `.json` 核。出包脚本 `scripts/package-server.cjs`，Node 的版本和指纹钉在 `scripts/server-node.cjs`。

接着：把 `HEAD` 推到私有仓分支 `windows-package/v<版本>`，`.github/workflows/windows-package.yml` 由这次 push 触发，在 GitHub 的 Windows 机器上跑现成的 `npm run package:win`，把 exe、exe 的 blockmap、`latest.yml` 和 `evidence/` 当 artifact 传回；同时在本机跑现成的 `npm run package:mac`（输出在发版目录下 `mac-<第几次>`）。三样到齐才在公开仓建草稿 `v<版本>`，标题先写「Pitapat <版本>（没传完，别点发布）」，正文是 CHANGELOG 那一节；传完读回每个文件的名字、字节数、sha256 都和本地对上，才把标题改成「Pitapat <版本>」。最后打出草稿网址——**去那里点发布**。命令自己不发布。

断了重跑同一条命令：Mac 已出好的不重出、Linux 包已出好的不重出、Windows 已下到的不重下、草稿里已传对的不重传、传错的删了重传；推过的 `windows-package/v<版本>` 分支远端不是这次的 `HEAD` ⇒ 停下，不强推。推完分支每 10 秒找一次这次的工作流运行（GitHub 推完几秒后才建出来），5 分钟还没有算没起来（额度）；工作流红了或没起来 ⇒ 停下，不建草稿。每个文件上传、读回下载最多等一小时；哪条命令被时限掐掉，都报「超过 N 秒没跑完，被掐掉了」，读回被掐的也照这样报、不报成摘要对不上。

令牌只在这台 Mac 的 `gh` 登录里：不进工作流（不用任何 secret、`permissions: contents: read`）、不进三道出包子进程的环境（`package:mac` / `package:win` / `package:server` 自己会删 `GH_TOKEN` / `GITHUB_TOKEN`）。

⚠️ 公开仓 `Rina-nagi/pitapat` 的 Release 只发 Pitapat：装好的 App 都去**最新一个** Release 里找 `latest-mac.yml` / `latest.yml`，发别的东西会让所有 App 查不到更新。


## 图标

`icon.png` 是源码跑时 Dock 上那张（`desktop/main/index.js` 的 `app.dock.setIcon`），用猫爪印 1024 白纸版里 Mac 那一张，原样放，不缩。

`icon.icns` / `icon.ico` 是把出好的各尺寸 png 逐帧原样装进容器的：icns 收 16、32、64、128、256、512、1024，ico 收 16、20、24、30、32、36、40、48、60、64、72、80、96、256。每一帧都是那一档的原图，不拿一张缩成别的尺寸；没有的档就不放，让系统自己从大图缩。四个角、透明与留白都随图走，脚本不修边。

手机加到主屏的图标是 `desktop/renderer/public/assets/pitapat-icon-512.png`，`mobile/manifest.webmanifest` 的 icons 与 `mobile/index.html` 的 apple-touch-icon 都指它；首页插画 `dashboard-mascot.png` 不在这里用，也不随图标改。

## Mac 开发机

需要 Apple Silicon、两层开发依赖、已安装的 Xcode 命令行工具、指定 Developer ID 证书及 `mousecrew-notary` 公证配置。隔离与限时使用本仓 `bin/mousecrew-tool test-run` 和 `bin/mousecrew-tool timeout`，不依赖个人目录中的工具。

在 `desktop/` 运行一条命令；两个参数均为绝对路径，前者必须不存在，后者是已有的私用缓存目录，且是前者的直接父目录：

```sh
npm run package:mac -- /absolute/private-cache/release-r1 /absolute/private-cache
```

不要把整条命令放进 `test-run`：签名、公证和票据工具需要真实 HOME。入口内部用最小环境拆开：标准双界面构建、Electron 安装器、production staging 和 App 验收走假家；签名公证走真实 HOME。缓存只写给定私用目录；没有 GH_TOKEN / GITHUB_TOKEN，发布始终为 never。

流程：证书名检查及私有副本签名探针 → Electron 安装确认 → `npm run build`（同时生成桌面、手机 dist）→ 共用 staging → 安装内容检查 → arm64 App 签名、公证、钉票据 → ZIP/DMG → DMG 签名、公证、钉票据 → 根据最终字节生成 blockmap / latest-mac.yml → 验签、Gatekeeper、quarantine 挂载 → 官方入口隔离验收。

隔离验收先在同一假家用源码创建出厂工位窗口，经工作区默认模型启动真实 Pi，连接本机假模型；模型调用 Pi 自带 bash 执行 recall，工具确认只允许这条测试命令一次。源码活着时起正式包，后起者应退出；关闭源码再起 ZIP 解出的正式包，确认旧窗口和话都在，再用另一个出厂工位验证包内 Pi。真实界面验 Markdown 表格 / Mermaid、图标、xterm / node-pty 与设置版本；不把 DOM 里不支持的位图当成已验。

官方入口执行产品代码前先暂停并读原生 appData，运行后再读 userData、home、logs；都须落在同一假家。正式包官方入口起动前先留真实 HOME 快照；退出、自己进程清完后，导出其真实系统偏好域并只读键名。前快照已有该域时只比键名，绝不删除；只有前快照无、退出后新建且键名属于四系统键才删除域与文件，并用明确缺域信息和文件不存在双读回。未知新增键或旧键消失立即停止，保留域，不输出值。源码 Electron 的共享域不这样清理。真实日用数据目录由日用 App 持续写入，不计入三道元数据门，但变动条目名仍保留；其余目录的新增、删除、工位与打包相关变化照旧阻断。唯一精确例外是 HOME 顶层 `.sogouinput`：修改、删除、新建只记 `sogouinput_changes` 与完整差异、不阻断，不放宽到子路径、同前缀或其他第三方程序。真家元数据前后两次快照之间，不往快照覆盖的目录里写任何文件，笔记和文档也算；量完再记。这一流程不主动读取旧 Cookie 或钥匙串条目，也不声称验证了旧登录解密。

## Windows 开发机

需要 Windows x64、Node 22 以上、Git，不需要签名证书。出包要从一个已提交的干净检出起，依赖从干净的 `npm ci` 来，不借开发机现成的 `node_modules`；npm / Electron 的下载缓存可以用 `npm_config_cache`、`electron_config_cache`、`ELECTRON_MIRROR` 指到自己的目录。

一条命令先跑 `npm --prefix desktop run build`（桌面和手机两份 dist），再准备打包目录、出包（前一个参数必须不存在，后一个是它的直接父目录）：

```bat
npm run package:win -- D:\pitapat-build\release-r1 D:\pitapat-build
```

产物在 `release-r1\artifacts\`：`Pitapat-<版本>-win-x64.exe`（NSIS、x64、装给当前用户、不签名）、`latest.yml`、`<exe>.blockmap`；`release-r1\evidence\result.json` 记着干净候选、exe 字节、stage 文件数、各段耗时，`latest.yml` 同步留一份。日志最后一行 `WIN_PACKAGE_READY … published=false`。出包环境里不带 `GH_TOKEN` / `GITHUB_TOKEN`（带了也当场删掉，`result.json` 里列出删掉了哪几个名字）。这条命令就是以后 GitHub 工作流要包的那一层，工作流不另写出包步骤。

装、起、卸要一台真机器，而且普通优先级、在登录用户的桌面会话里量（ssh 进的进程在会话 0，画不了也量不准）。用 `scripts/win-session-task.ps1` 起一次性计划任务（写死 `Priority 4`、`/RL LIMITED /IT`），由它调下面两条：

```bat
:: 装 / 卸（量用时、读回都在这份里）
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -ExecutionPolicy Bypass -File desktop\scripts\win-session-task.ps1 -Name install -Evidence <证据目录> -Command "& '<repo>\desktop\scripts\verify-win-package.ps1' -Action install -Exe '<exe>' -Evidence '<证据目录>' -ProductName Pitapat -AppId com.anqinou.mousecrew -DataDir '%APPDATA%\mousecrew-desktop' -Checkout '<repo>'"
:: 起（隔离、假家）；装完以后再跑，卸之前
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -ExecutionPolicy Bypass -File desktop\scripts\win-session-task.ps1 -Name runtime -Evidence <证据目录> -Command "& '<node.exe 的路径>' '<repo>\desktop\scripts\verify-win-runtime.cjs' '<装好的 exe>' '<证据目录>\runtime' '%LOCALAPPDATA%\Programs\mousecrew-desktop'"
```

`verify-win-package.ps1` 的 `install` 读回：装好的目录与文件数/字节/最长路径、开始菜单与桌面 `.lnk`（`TargetPath`、参数、`System.AppUserModel.ID`）、`HKCU\…\Uninstall` 项、安装目录 ACL 的 SDDL、装好的树里搜一遍出包那台的痕迹、`%TEMP%\ns*.tmp`、Defender 状态、整机门（`local-windows` 协调器与 `lock-owner.json`）。`uninstall` 读回：目录、入口、注册表项、`%LOCALAPPDATA%\<内部名>-updater` 整份副本都没了，数据目录留着（数据目录是它自己造的时候放一个标记文件，卸完读回还在再删掉）。`<内部名>-updater` 那份副本 electron-builder 的模板不删，靠 `build/installer.nsh` 的 `customUnInstall` 收。

`verify-win-runtime.cjs` 用假的家（`USERPROFILE` / `APPDATA` / `LOCALAPPDATA` / `TEMP` 都指证据目录下的私有树，ACL 照 `scripts/windows-check` 那套给 Users 与两个应用包组 RX，而 App 数据目录上面那层 `Roaming` 照干净的真实用户目录建——本人、SYSTEM、Administrators 三条继承下来、继承开着，数据目录自己不带别的 ACE）起装好的 App：产品代码跑起来前先暂停、读回 `appData` 在假家，`userData` 落在 `<假家>\AppData\Roaming\mousecrew-desktop`；`/healthz` 的 version 跟根 `package.json` 一个数；出厂工位开一扇 pi 窗口（`pi.command[0]` 是装好的 exe、入口在包的 `desktop\node_modules` 下），接本机假模型回一句这一轮现编的话，recall 走 pi 自己的 bash；截一张窗图；开内嵌终端跑一条命令。收场按自己那条进程树收，收完读回没有带自己目录的进程。

## 输出与失败

- `artifacts-N/`：DMG、ZIP、blockmap、latest-mac.yml 及签名 App 原件。文件名由共用配置生成。
- `mac-build-N/`：Apple 提交号、Accepted 结果、公证日志与耗时。
- `control/`、`verification/`、`runtime/`：命令原文、版本、元数据差异、原生路径、真实 Pi / recall / 终端输出、Console 和样张。
- `result.json`：实际干净候选、产物大小/安装文件数、耗时及各证据位置；不会发布。

只对明确的瞬态服务故障有限重试。App 签完以后不外层重投整次构建；公证等待超时只沿原提交号继续等。失败保留原目录，不覆盖、不清掉差异；仍在 Apple 排队时人工查原提交号，不重新上传。钥匙串授权框只能用户操作；命令等授权到限即停，不自动点击或换证书。测试红、读回越界或缺运行依赖都不能算完成。

成功后收掉自己进程及隔离临时目录，保留产物与证据。原生“关于”面板另在同一候选签名 App 上隔离取证，不把人工截图等待塞进自动命令。

## 两个系统共用与 Windows 接点

共用 `builder.cjs`、`main/AppIdentity.js` 与 `scripts/stage-package.cjs`；staging 保留根目录的 LICENSE 和 NOTICE、bin、两层 production 依赖、kit/skills、主进程/preload、双 dist，禁止把两套准备脚本分开复制。共用 files 显式整层纳入 `desktop/node_modules`，不能只靠 `**/*`（builder 会默认排除嵌套依赖）。只裁 node-pty 的非目标平台预编译；Mac 补 spawn-helper 执行位。两层 `node_modules` 里运行时不读的三类文件（`*.map`、`*.d.ts` / `*.d.mts` / `*.d.cts`、`*.md`）在准备目录那一步按类别删掉，删了多少打在 `PRUNED` 那行；名字以 LICENSE / LICENCE / NOTICE / COPYING / AUTHORS / PATENTS 开头的一个不删，`kit/`、`bin/`、`src/`、`skills/` 与 node-pty 的 conpty 预编译目录也不碰。两个系统吃同一步，Mac 那半改完要在隔离的地方真起一次。

共用 `scripts/package-contents.cjs` 在 afterPack 签名前、最终 ZIP 解包后各验一次：Pi、node-pty 等生产入口齐全；desktop 依赖的包路径/名字/版本名单与 stage 完全相同；仅目标预编译及 Mac helper 执行位正确。以成品那次为交付证据，成品名单留在 verification/result.json。marked 即使也是界面开发依赖，只要它是生产 stage 的 Pi 传递依赖就应保留，不按包名硬删。

Windows 出包接共用配置和同一 staging，另写自己的 target / NSIS / 检查工作流；本入口不提供这些配置。可在目标系统运行：

```sh
npm run package:stage -- /absolute/new-stage win32 x64
```

`package-candidate.cjs`、`package-directory.cjs` 是纯 Node 的候选/路径检查。`mac.cjs`、entitlements、Mac 总入口、签名公证、系统放行、元数据与隔离验收脚本是 Mac 路径，不从 Windows 调用。
