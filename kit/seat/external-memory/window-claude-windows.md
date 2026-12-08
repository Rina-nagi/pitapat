## 三、召回怎么接

**Claude 窗口**（你跑在 Claude Code 里）：在工作区的 `.claude/settings.json` 加一个 `UserPromptSubmit` 钩子。文件已经有了就合并进去，别动别的设置。钩子从标准输入读一个 JSON，我这句话在 `prompt` 里；要塞进这一轮的字从标准输出打出来，退出码 0。

钩子写完等这个窗口下次起来才生效，验收照第六节直接喂脚本。

Claude Code 在 Windows 上用 Git Bash 跑钩子；没装时改用 PowerShell，命令写成 `& "…/node.exe" "…/hook.js"`（前面加 `&` 和空格）。先看有没有 Git Bash 再挑一种，写完照第六节验一次。

命令那一行照下面写（Windows：程序和脚本两段都写绝对路径、各自用双引号包住，分隔符用 `/`）：

```json
{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"\"C:/Program Files/nodejs/node.exe\" \"C:/我的仓库/工作区/.mousecrew/external-memory/recall_hook.js\""}]}]}}
```
