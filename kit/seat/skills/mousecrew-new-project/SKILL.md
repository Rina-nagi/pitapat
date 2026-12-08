---
name: mousecrew-new-project
description: 做要写代码的新项目时建代码仓库的整圈：建文件夹、git init、查钥匙、首次提交、连 GitHub、挂到壳子看板；也管给已有项目事后补挂仓库。人说「我想做个东西」而且要写代码时读它。
---

# 新项目建代码仓库

人说一句「我想做个记账 App」，你把代码文件夹、git、GitHub、壳子上的项目一次做完——人不用懂这些，每一步要么你来做，要么她只点一下。

整圈的顺序不能换：**查 → 问放哪 → 建仓 → 查钥匙 → 首次提交 →（可选）连 GitHub → 挂到壳子 → 读回**。

## 一、先查

- `project_list`：这个项目是不是已经在名册上（以前只聊过、没写代码）。**已经在了 ⇒ 整圈照走，只是最后「挂到壳子」那一步换成 `project_add_repo`**，⛔ 另建同名项目。
- `git --version`：没有 ⇒ 先走「装」那一节把人带着装好，再回来。
- 想连 GitHub 再 `gh --version`，没有也走「装」那一节；不连就跳过。

## 二、问一句放哪

问人一句「代码放在哪个文件夹」。人不说就是 `~/mousecrew/repos/<英文名>`。

- 文件夹名和 GitHub 仓库名用**小写英文加连字符**：项目名可以是中文，GitHub 不收中文名。「旅行相册」→ `travel-album`。
- 建之前看一眼父目录是不是已经在别的 git 仓里：`git -C <父目录> rev-parse --show-toplevel`。答得出来 ⇒ 新仓会被外层仓包着，先问人换地方还是就这么放。
- ⛔ 放进 `~/mousecrew/projects/`——那是项目文档文件夹，仓库放这里工作树永远脏。

## 三、建仓、查钥匙、首次提交

1. `mkdir -p <文件夹>`，然后 `git -C <文件夹> init -b main`。读回 `git -C <文件夹> rev-parse --show-toplevel`，答的是这个文件夹才往下走。
2. 写 `.gitignore`，至少这几行：`.env*`、`*.pem`、`*.key`、`auth.json`、`node_modules/`、`.DS_Store`、`.mousecrew/`。再写一份 README，一两句说这是什么。
3. 文件夹里本来就有文件的：先 `git -C <文件夹> status --short` 看一眼都有什么，⛔ 闭眼 `git add .`。
4. `git -C <文件夹> add -A`（上一步看过了才加），然后在文件夹里跑 `mousecrew-tool scrub-scan --all` 查钥匙。**过了才提交；扫出钥匙 ⇒ 停下来告诉人，不提交。**
5. 提交身份只设这一个仓，名字问人：`git -C <文件夹> config user.name "<名字>"`、`git -C <文件夹> config user.email "<邮箱>"`。⛔ 改全局配置（⛔ `--global`）。
6. `git -C <文件夹> commit -m "<一句话>"`。

## 四、连 GitHub（可选）

人没有 GitHub、或不想连 ⇒ 只留本地，直接走下一节挂壳子，以后想连了再回来这一节。

1. `gh auth status` 看登没登。🔴 三条钥匙红线：⛔ `gh auth status --show-token`、⛔ `gh auth token`、⛔ 把环境变量打出来找钥匙。
2. 没登：`gh auth login --web --git-protocol https` 放进后台任务里跑（Pi 用 `background_run`，Claude 用自带的后台命令）。读它的输出，把那串一次性码和网址（`https://github.com/login/device`）告诉人，人在浏览器里点一下。读到登录成功再往下；到点没人点就收掉，什么都不会登上。
3. **推之前先在仓库文件夹里再过一遍 `mousecrew-tool scrub-scan --all`，扫过了才往下**——下一步的 `--push` 一出去，本地提交就上了 GitHub，没有撤回键。
4. `gh repo create <英文名> --private --source <文件夹> --remote origin --push`。**默认私有**；人要公开仓库，得她明说。
5. 推的时候报认证错 ⇒ `gh auth setup-git`——这一步改人的 git 配置，跑之前先告诉人一声。
6. 仓库名被占了：照报错另起一个英文名，问人一声再推。

## 五、挂到壳子上

- 项目还不在名册：`project_create` 带 `name`、`prefix`（2–5 个大写英文字母）和 `repo`。
- 项目已经在名册（第一节查到的）：`project_add_repo` 带 `project` 和 `repo`。
- `repo` 只收**绝对路径**（在仓库文件夹里 `pwd -P` 读出来的那种）：`~` 不展开，相对路径是对着后台的工作目录解析的，不是对着你的窗口。
- 读完回包不算完，`project_list` 再读回一遍：这个项目的 `repos` 里有这个路径才算挂上。
- 最后用人话告诉人三件事：项目在看板上叫什么、代码在哪个文件夹、GitHub 地址（连了的话）。

## 六、装（机器上没有 git / gh 的时候）

- **git**：macOS 跑 `xcode-select --install`——会弹框，要人点一下，命令行工具也带来 python3（装完 `python3 --version` 看一眼）；Windows `winget install --id Git.Git -e`（它带来的 Git Bash 就是小机在 Windows 上敲命令的地方，`claude` 的 Bash 工具也用它）；Linux 用包管理器。
- **Python**：`mousecrew-tool` 的版本要求和 Windows 安装照 `../mousecrew-workflow/windows.md`。
- **gh**：macOS 有 brew 就 `brew install gh`，没有就给人 `https://cli.github.com` 下安装包；Windows `winget install --id GitHub.cli -e`；Linux 照官网。
- ⛔ 装 brew 这种大东西要先问人。
- 装完 `gh` 还是 command not found：App 从 Dock 起的时候，窗口的 PATH 里可能没有 brew 的目录，试全路径 `/opt/homebrew/bin/gh`、`/usr/local/bin/gh`。

## 七、之后干活：工作树开在哪

项目文档在 `~/mousecrew/projects/<项目名>/`，代码在仓库文件夹，两边不混。开单干活另开工作树：`~/mousecrew/worktrees/<仓库名>-<窗口名>`，⛔ 在仓库主树里直接改。
