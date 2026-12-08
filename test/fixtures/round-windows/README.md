# 真 Claude CLI 管道与会话骨架

CLI 2.1.322，真实 ClaudeRunner 的启动/初始化/写 prompt 方式。假家、假 CLAUDE_CONFIG_DIR、假 TMPDIR、假钥匙；macOS sandbox 出站仅回环，另拒读真 Claude 登录目录和钥匙串；上游是进程内本地 HTTP SSE。

一场录像先做一轮文字加 Monitor 工具，工具事件与结束各叫起一轮；每个上游回答分两个块。未访问真实模型、未使用真登录。

保留 62 个管道事件、44 行会话的类型、顺序、主链 UUID 和父链，消息只含假上游生成的内容。删了 init 的机器/工具清单和 API 请求体；attachment 只保留类型；临时路径统一到 /fixture。8 个主链 assistant 的 UUID 全在文件恰好一行；两个自起 init 前末条都是文件中的上一轮末条；通知在其后。

本版闲时 Monitor 通知是 queue-operation + user（origin.kind=task-notification）。跑着时的 attachment 通知不在这一场，不伪装成录到了。

原始录制脚本、原件及 sandbox 规则留在录制档案中。首次核验误把通知类型锁成 attachment，红；重读同一场原件修正形状假设后过，未重录。产品代码仍未修改。
