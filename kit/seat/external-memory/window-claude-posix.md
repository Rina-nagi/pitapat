## 三、召回怎么接

**Claude 窗口**（你跑在 Claude Code 里）：在工作区的 `.claude/settings.json` 加一个 `UserPromptSubmit` 钩子。文件已经有了就合并进去，别动别的设置。钩子从标准输入读一个 JSON，我这句话在 `prompt` 里；要塞进这一轮的字从标准输出打出来，退出码 0。

钩子写完等这个窗口下次起来才生效，验收照第六节直接喂脚本。

命令那一行照下面写（Mac / Linux：程序和脚本两段都写绝对路径、各自用双引号包住）：

```json
{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"\"/opt/homebrew/bin/node\" \"/opt/工作区/.mousecrew/external-memory/recall_hook.js\""}]}]}}
```
