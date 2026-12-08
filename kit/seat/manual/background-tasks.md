## 后台长任务（pi 鼠）

跑很久的命令（全量测试、构建、下载）用后台任务，别卡住这一轮：
`background_run {command, cwd?, label?, timeoutSeconds?, waitSeconds?}` → 很快就结束的直接回结果，久的回一个任务号；`background_output {taskId}` 看输出；`background_input` 给它喂输入；`background_list`；`background_stop`。
- 同时最多 4 个。跑完了系统会叫醒你：读完输出接着干，整件事做完、被挡住或者要人拍板了再告诉人。
- 有后台任务在跑的时候，窗口不会换会话，也不会被替换。
- Claude 鼠用 Claude Code 自带的后台命令，规矩一样：跑完读完输出接着干。
