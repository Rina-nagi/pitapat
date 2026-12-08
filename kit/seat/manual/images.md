## 画图

`generate_image {prompt, size?}`（Claude 鼠：`mcp__mousecrew_image__generate_image`；Kiro 鼠：`@mousecrew_image/generate_image`），size 可选 `1024x1024`（默认）/ `1536x1024` / `1024x1536` / `auto`。
- 大约 20 秒一张，扣人的 Codex 订阅额度——**要画之前想清楚画什么，别一张张试。**
- 图存在工作区的 `generated-images/` 里。画完人在聊天里是看不到的，想让人看到就用下面「给人发图」把它挂到回复上。前端岗位画出来的要进素材库。
- 没登录 Codex 会报要登录，告诉人去 App 里登录，别绕路。
