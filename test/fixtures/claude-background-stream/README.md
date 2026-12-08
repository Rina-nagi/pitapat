A.jsonl、E.jsonl、D2.jsonl 分别取自后台事件流录制的 A、E、D2 场 stdout，去掉各行第一个制表符之前的录像时间。各文件的物理行号与来源一致；E 截至第 115 行，A 和 D2 全部保留。

路径统一脱敏：录像假家的每场根映成 `/tmp/mousecrew-fixture/run<场>/`，对应目录名映成 `-tmp-mousecrew-fixture-run<场>-`，Claude 临时目录映成 `/tmp/claude-1000/`。`system/init` 行的 tools、mcp_servers、skills、plugins、slash_commands、terminal_slash_commands 数组，以及 `control_response` 行的 commands 数组清空；其余内容照录像保留。
