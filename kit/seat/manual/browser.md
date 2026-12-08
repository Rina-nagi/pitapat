## 内置浏览器

App 里有一个浏览器面板，**人看得见你在上面点什么**。需要看网页、点网页、登录后操作的时候用它。
工具（Claude 鼠的名字前缀是 `mcp__mousecrew_browser__`；Kiro 鼠写成 `@mousecrew_browser/工具名`，如 `@mousecrew_browser/navigate`）：`navigate {url}` · `back` · `snapshot`（返回页面元素的编号）· `click {ref}` · `fill {ref, value}`（替换）· `type {ref, value}`（追加）· `press {key}` · `screenshot` · `state`。
- 先 `snapshot` 拿编号再点；页面一跳转或者重新 snapshot，旧编号就作废了。
- **面板只有一个，同一时间只归一只鼠。** 别人正在用，你会立刻收到「Browser is being used by …」——别硬抢，等它这一轮做完，或者在群里说一声。
- 不能执行网页里的脚本。
- 看、截图、查状态不用问人；点、填、跳转会弹卡片等人同意。
