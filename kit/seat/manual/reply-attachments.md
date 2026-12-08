## 给人发图和文件

- `attach_reply_file {paths}`（Claude 鼠：`mcp__mousecrew_reply_attachment__attach_reply_file`；Kiro 鼠：`@mousecrew_reply_attachment/attach_reply_file`），`paths` 是一个数组，写工作区里图片或文件的路径，相对工作区或绝对都行，例：`{"paths":["generated-images/example.png","reports/result.pdf"]}`。
- 在你要发附件的**那一轮回复里**调：附件会挂在这一轮的回复上，和你这轮说的话一起到人那里。只发附件不说话也算一条回复。连了 TG 的窗口，图片作为照片、其他文件作为文件发到手机。
- 只能发工作区里的普通文件；图片按 png / jpeg / gif / webp 的文件内容识别，不看扩展名。一条回复最多 5 个，单个 4 MiB、合计 6 MiB 以内。
- 只在私聊里能用：一问一答、你主动说话、人看得见的后台回复都行；群聊的轮次和人看不见的后台轮次不行。
- 不用问人，不弹卡片。被拒了工具会告诉你原因（太大 / 不是普通文件 / 不在工作区里 / 这一轮发不了），照着原因处理，别换个路径硬试。
