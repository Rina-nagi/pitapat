# Claude 自己起的轮次

2026-11-08 使用真实 Claude Code 2.1.314（`/opt/homebrew/bin/claude`）录制，本机假上游回话，不消耗模型额度。录制驱动通过监视器、续接和轮中后台事件三类场景采集 stdout；原始目录、启动命令与验证日志保存在录制档案，不把本机个人路径提交到仓库。

实际调用 ClaudeRunner.buildSpawnArgs：stream-json 输入输出、verbose、include-partial-messages、replay-user-messages、临时生成的 system-prompt-file 与 settings、permissions never；录制窗口禁用本机 MCP 和 kimi-cu（无真实工具端点）。先由 ClaudeRunner.initialize 发 perTaskStopAffordance，再由 runner.write 写用户那句。纯假环境及 stdin 保存在各场原始 `out/commands.json` 和 `*.stdin.jsonl`。sandbox-exec 限制出站仅回环地址，HOME / CLAUDE_CONFIG_DIR / TMPDIR 独立，假钥匙和本机 ANTHROPIC_BASE_URL，不读取真实登录。

每行 `{at, ev}`：at 是该场起录以来毫秒，ev 是 Claude Code stdout 原始事件。完整保留每场全部事件、次序、时间和字段（以下脱敏除外），不是手写模型事件：
- idle.jsonl：原 idle 场 `out/idle-1.jsonl`，70 行。空闲监视器的三条事件各另起一轮；监视器结束隔三秒，带 runId 的那次单独一轮。
- mid.jsonl：原 mid 场 `out/mid-1.jsonl`，79 行。首条事件落在末次慢输出中，原轮先结束，事件另起一轮。
- tool.jsonl：原 tool 场 `out/tool-1.jsonl`，76 行。首条事件落在前台 sleep 5 内，回放 user 无 runId，并进 App 那一轮；后两条及监视器结束另起轮。
- resume-1.jsonl：原 resume 场 `out/resume-1.jsonl`，28 行。后台 sleep 60，首轮完关 stdin，200ms 后 SIGTERM，退出 143（刻意模拟 App 停法）。
- resume-2.jsonl：同场 `out/resume-2.jsonl`，15 行。真实 --resume，启动立即写 MOU555-RESUME-MARK；补 stopped 通知、零轮空 result 后才是那句的真实回话。
- content.jsonl：补录同场两条监视器事件，原 `out/content-1.jsonl` 完整 75 行。第一条事件的 self-wake 先吐思考，再出字；第二条先调 Bash，再出字；监视器结束另起一轮。仍用同一 buildSpawnArgs + initialize 起法，驱动在同场依次触发两条监视器事件。真实 thinking/start/delta/end 与工具调用、结果均在原 stdout 中，不是手写事件。脱敏同下述规则，假根映成 `/tmp/mousecrew-fixture/mou555-content`。

事件形状与合同的独立探针相符。假上游回的文本只用于识别事件归属，不能证明真实模型如何回答。

脱敏：每场假根映成 `/tmp/mousecrew-fixture/mou555-<场>`，路径对应 slug 同步映射；Claude 临时任务根映成 `/tmp/claude-1000/`；system/init 的 tools、mcp_servers、skills、plugins、slash_commands、terminal_slash_commands 数组和 control_response 的 commands 数组清空，其余照录制保留。录像里没有真实用户回话或真钥匙。

录制前后真实 claude.json 修改时间、projects 目录数、钥匙串 Claude Code-credentials 的 mdat 一致；只读元数据证据保存在工单交付的录制前后文件中。
