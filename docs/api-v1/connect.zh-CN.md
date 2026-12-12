# 自己做前端，接我们的后台（接口 v1）

> **v1 还会改，不保证兼容。** 口子、字段、类型在以后的版本里都可能删、改名、改类型。按版本号走：接的是哪个版本的后台，就以那个版本源码里的这份和参考为准；升级以后照新版本的对一遍。

这份是手写的「怎么接」。每个口子要带什么、回什么，看生成的 [接口 v1 参考](reference.zh-CN.md)：那份从代码生成，口子有多少、叫什么都以它为准，这里不抄。

能直接跑的例子在 [example.js](example.js)，只用 Node 自带的东西：

```sh
node docs/api-v1/example.js <后台地址> <配对码> <窗口编号> [要发的话]
```

它会拿码换钥匙、连实时流、发一句、收回复。这一轮中间要你确认的，它先断开流、在命令行里问你（`y` 允许这一次、`s` 这次会话都允许、别的算拒绝），把你的决定发回去，再从编号续上；没有要确认的，收到回话就结束。实时流连不上或中途被断开，它报错退出，不会一直等。根测试里有一份对隔离起的后台真跑它，它过时了测试会红。

每跑一次它都拿一张新码配一部叫「最小例子」的手机，跑完不会自己收回；不用了到电脑「手机」页「配过的手机」里点「收回」。

## 先讲清楚这把钥匙

- **从哪来**：电脑上「手机」页出一张码。出了码，页面上除了二维码和配对链接，还另显示一行「配对码」，自己的 App、后台用的就是这一串（跟配对链接里 `#pair=` 后面那一段是同一个）。码 10 分钟内有效，只能换一次；再出一个，之前没用过的码就作废。
- **能做什么**：手机版能做的全部，包括跟会跑命令的窗口说话、替它点「允许」。别把它放在别人拿得到的地方。
- **怎么收回**：电脑上「手机」页「配过的手机」里点「收回」。收回以后这把钥匙再打任何口子都回 401；收回那一刻它开着的连接（比如一直连着的实时流）被后台直接断开，你读到的是连接断了，不是一条 401。断开以后重连拿到 401，就当这把钥匙被收回了，别一直重试。
- **怎么带**：每个请求带 `Authorization: Bearer <钥匙>`。钥匙只走 `/api/v1/...`，打别的地址一律不给。

## 一、自己的手机 App（或网页）直连

### 1. 拿码换钥匙

```http
POST /api/v1/phone/pair
Content-Type: application/json

{ "code": "<配对码>", "name": "我的 App" }
```

回 `{ token, phone: { id, name, ... } }`。`token` 就是钥匙，存好；码不对、过期、用过了，或者正文里没带 `code`（不是字符串也算没带），都回 401 `{ "error": "invalid pairing code" }`。

手机版自己就是这么换的（片段从手机版源码原样贴，测试会对源码比）：

<!-- 片段 desktop/renderer/mobile/webDeviceSource.js -->
```js
        const response = await fetcher(`${origin}${phoneApiRoute('/api/phone/pair')}`, { method: 'POST', redirect: 'error',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name: '' }) });
        if (!response.ok) { update('welcome', invalidPairMessage); return; }
        const data = await response.json();
        if (typeof data.token !== 'string' || !data.token) { update('welcome', invalidPairMessage); return; }
```

手机版所有请求都经这一处换成 `/api/v1`，没有别的路：

<!-- 片段 desktop/renderer/src/phoneApiRoute.js -->
```js
export const phoneApiVersion = 'v1';
export const phoneApiRoute = route => `/api/${phoneApiVersion}${route.slice('/api'.length)}`;
```

### 2. 连实时流

`GET /api/v1/agents/events` 是一条 SSE 流：每条事件是一行 `data: {...}`，事件之间空一行。所有窗口的状态、正文、工具、等确认、回话都从这一条来，每种事件带哪些字段见参考里的「实时流事件」。

流里每 15 秒还会来一行冒号开头的注释（`:` 或 `: heartbeat`），那是心跳、不是事件，跳过就行；v1 里的三条流（`agents/events`、`group/events`、`home-group/events`）都有。

浏览器自带的 `EventSource` 带不了 `Authorization` 头，用 `fetch` 读流。手机版是这样连的：

<!-- 片段 desktop/renderer/src/sse.js -->
```js
        const response = await fetchImpl(apiUrl(config, target), { signal: attempt.signal, redirect: 'error', headers: { Authorization: `Bearer ${config.token}`, Accept: 'text/event-stream' } });
        if (!response.ok) throw new Error(`Stream HTTP ${response.status}`);
        if (!response.headers.get('content-type')?.includes('text/event-stream')) throw new Error('Expected an event stream');
```

连上第一条一定是 `hello`，带着 `server`（这次后台启动的标记）和 `seq`（现在的编号）。

### 3. 断线了，带编号补

记住 `hello.server`，和你**处理过**的最后一条事件的 `seq`：`hello.seq` 是这次连接的切点，整份重置时从它记起；之后每处理完一条窗口事件，记下它的 `seq`（`turn`、`stale` 不带 `seq`）。收到了还没处理就断开的不要记，重连时后台会补回来。重连时带上：

```
GET /api/v1/agents/events?server=<hello.server>&since=<最后一条 seq>
```

- `hello.reset` 是 `true`（后台重启过、`server` 对不上、`since` 没带、不是非负整数或者比 `hello.seq` 还大）：整份重来，窗口列表、状态都重新读一遍（比如 `GET /api/v1/agents/status`），编号从 `hello.seq` 记起。正在跑一轮的窗口会先补一条 `turn`。
- `hello.reset` 是 `false`：从 `since` 的下一条补到 `hello.seq`（含这一条），再接着发新的。断开期间的事件都还在后台缓冲里时，编号连着，不缺不重。
- 断开得太久、缓冲已经挤掉了某几扇窗口在 `since` 之后的事件：`hello.reset` **仍然是 `false`**，这几扇窗口各先来一条 `stale`（带着它当前这一轮的快照 `turn`，没在跑时是 `null`），按它只重置这几扇。它们到 `hello.seq` 为止的事件不再补，所以补过来的编号会跳号；别拿「编号连着」判断丢没丢，看有没有 `stale`。别的窗口照常补。
- 连着的时候读得太慢、落后到后台缓冲里已经没有还没发给你的事件，后台会直接断开这条流。照上面带编号重连就行。

手机版的续传就是这几行：

<!-- 片段 desktop/renderer/src/liveFeed.js -->
```js
    route: () => cursor.server === null
      ? '/api/agents/events'
      : `/api/agents/events?server=${encodeURIComponent(cursor.server)}&since=${cursor.last}`,
```

<!-- 片段 desktop/renderer/src/liveFeed.js -->
```js
      if (data.type === 'hello') {
        if (typeof data.server !== 'string' || !sequence(data.seq) || typeof data.reset !== 'boolean') { stream.reconnect(); return; }
        const reset = data.reset || cursor.server === null || data.server !== cursor.server;
        cursor.server = data.server;
        cut = data.seq;
        if (reset) { cursor.last = data.seq; onReset(); }
```

### 4. 发消息

```http
POST /api/v1/agent/<窗口编号>/chat
Content-Type: application/json

{ "message": "你好" }
```

回 200 只表示收下了。回包是两种里的一种，按回包里带的是 `inbox` 还是 `dmId` 认，别按窗口在不在这台后台上去猜：
- `{ ok, inbox }`：这台后台直接交给窗口了（正好插进它正在跑的那一轮时多一个 `interjected: true`）。
- `{ ok, dmId }`：消息先记下、再转送到窗口。三种窗口会这样：从别的机器拉过来的窗口；终端里的窗口；还有这台后台是接在别的「家」下面的设备、窗口的私聊归家时，本机窗口的消息也先转给家里那台。

`inbox` 的值是实际收下这条消息的那扇窗口的编号，不是这条消息的编号。一般就是你发给的那扇；这扇窗口正把对话转接给另一扇时（陪伴换窗口时会这样），回的是另一扇的编号，这句话也记在那扇的聊天记录里。

想把自己发的这句跟聊天记录里的那条对上，发的时候带一个 `clientMessageId`：

```json
{ "message": "你好", "clientMessageId": "<自己生成的 UUID>" }
```

它必须是版本 1～5 的 UUID（`crypto.randomUUID()` 生成的是版本 4，可以用），别的版本（比如版本 7）和不是 UUID 的都回 400 `clientMessageId must be a UUID`。回 `inbox` 的那种，在 `inbox` 那扇窗口的聊天记录里（第 7 步），你这句那条 `role` 是 `user` 的消息，`metadata`（JSON 文本）里原样带着它；实时流里参考事件表列的那些事件都不带它。别拿它当去重用：回 `inbox` 的那种，同一个值发两次会记成两条。

回话从实时流里来：正文一段段来 `chunk`，说完来一条 `reply`（带整句回话）；这一轮出错时来 `error`。窗口忙完、可以接下一句时，`state` 回到 `idle`。

流里还会夹着事件表以外的 type（比如 `message:stored`、`queue:update`、`activity`、`text:end`、`context`），那些不承诺，不认得的直接跳过。

用户拒绝了某个工具（见下一步）以后，后台只保证把这个决定交给窗口、流里来一条 `approval:resolved`。被拒的那个工具来不来 `tool` 结束事件、`isError` 是真是假、窗口后面还说不说话，都看窗口背后是哪种脑子，不承诺。这一轮一般以 `reply` 或 `error` 收尾，两种都要接住，但不保证每一轮都有（比如被撤回、重新生成的那一轮）。别拿 `state` 判这一轮完没完：它说的是整扇窗口，这一轮回完话、窗口还欠着一句插话的接话时，`state` 会一直是 `busy`。

### 5. 等确认、点允许

窗口要用一个得先问你的工具时，流里来一条 `approval`。一定带的是 `requestId`、`tool`、`source`（`builtin` 或 `mcp`）；`title`、`input`（工具参数的 JSON 文本，最多 1000 字）、`server`（只有 MCP 工具带）可能没有，显示的时候别当它们一定在。把它给用户看，用户选了以后发回去：

```http
POST /api/v1/agent/<窗口编号>/approval/<requestId>
Content-Type: application/json

{ "decision": "allow" }
```

`decision` 是 `allow`（这一次）、`allow_session`（这次会话里同一种请求以后不再问）或 `deny`。处理完流里来一条 `approval:resolved`。

### 6. 读和换窗口的型号

先读这扇窗口现在的设置：

```http
GET /api/v1/agents/<窗口编号>/seat
```

要看的几个字段：

- 现在用的型号按 `runner` 看：`pi` 看 `pi.model`，`acp`（Kiro、Antigravity）看 `acp.model`，`claude` 看 `model`；是空的就是用这家的默认型号。`effort` 是推理档位，空的也是默认。
- `capabilities.modelSelection`：是 `true` 才能换型号和档位；`capabilities.modelRequired` 是 `true` 时型号不能换成空的。
- `modelProvider`：查可选型号时带的服务商。

列可选型号：

```http
GET /api/v1/login/models?provider=<seat 里的 modelProvider>
```

`provider` 必填，不带回 400 `unknown login provider`。回 `{ models: [{ id, name, ... }] }`。每个模型除了 `id`、`name`，还可能带 `provider`、`reasoning`、`input`、`thinkingLevels`（这个型号能选哪几档）、`contextWindow`（可能是 `null`），参考里只列了测试见过的几个，别的照「拿到不认得的字段忽略」处理。**Claude 窗口（`modelProvider` 是 `claude`）这份清单永远是空的**，型号名让用户自己填；手机版也是这样，只给「默认模型」和一格自己填的。别拿别家的清单（比如 `anthropic`）给 Claude 窗口用，那是 pi 窗口的服务商。

Kiro、Antigravity 窗口（`modelProvider` 是 `kiro`、`antigravity`）的清单可能读不到，这时回 502 `{ "error": "…", "code": "acp_models_unavailable", "provider": "kiro" }`。别当成后台坏了：让用户自己填型号，或者过一会儿再读一次。

换型号、换档位：

```http
PATCH /api/v1/agents/<窗口编号>/settings
Content-Type: application/json

{ "model": "<型号 id>", "effort": "high" }
```

- 后台**不核**型号在不在上面那份清单里，写错了这一步也回 200。要防写错，在你自己的界面上从清单里挑。
- 成功回包带这次改了的字段，另外总带 `restart`；换型号或改 `autoWash` 时还带 `autoWash`、`washRule`、`autoWashActive`。`restart.queued` 是 `true`：窗口正忙，等这一轮（和它的后台任务）忙完才用新设置重开；`false`：不用排队，新设置已经交给窗口（窗口没起着的，下次起的时候用上）；这不代表新型号已经起来、能用。
- 正文是空的 `{}`、带了不认得的字段名（包括已经不用的 `localMcp`）、或者 `permissions`、`kimiCu`、`lifetick` 这类开关的值不对（比如 `permissions` 写了 `ask`、`never` 以外的），都回同一句 400 `settings accepts …`，这句不指明是哪一项错。别的出错（档位不在这扇窗口支持的范围里、这扇窗口不能换型号、`wakeItems` 或 `autoWash` 写得不对）回 400，各带各的一句话。窗口编号不存在回 404；窗口的 `transport` 不是 `local`（`GET /api/v1/agents/status` 里能看到）回 409 `window_not_local`；改 `autoCompact` 时窗口设置正好被别处改了也回 409，重新读一遍再试。
- 档位能选哪几个跟着服务商：Claude 窗口是 `low`、`medium`、`high`、`xhigh`、`max`（没有 `off`、`minimal`）；pi 窗口是 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`，具体某个型号支持哪几档看上面清单里它的 `thinkingLevels`；Kiro、Antigravity 窗口不能设档位，只能留空。空串 `""` 永远可以，意思是用默认。
- 换回默认写空串 `""`。型号能不能清空看 `capabilities.modelRequired`：是 `true` 的窗口（pi 窗口）型号不能清空，`model` 写 `""` 回 400 `请输入模型名称。`；它的档位照样能写 `""`。写 `null` 回 400：`model` 是 `null` 回 `Model must be a model ID.`，`effort` 是 `null` 回 `Choose a supported effort level.`（两个都写 `null` 时回前一句）。
- 同一个口子还能改别的设置（权限、闲时叫醒这些），能带哪些字段看参考。

### 7. 翻聊天记录

```http
GET /api/v1/agent/<窗口编号>/history?limit=50
```

回 `{ messages: [...], older }`，`messages` 每页按从旧到新排。里面除了 `user`、`assistant`，还会有 `role` 是 `system` 的行：换会话时的分隔、没送到就过期的消息、连不上家时的提示，不想显示就按 `role` 跳过；`metadata` 一般是一段 JSON 文本，也可能是 `null`。不带 `limit` 回最新 50 条，最多给 200；`limit` 取开头的整数（`20abc` 算 20），读不出来或是 0 就用默认，超出 1～200 按边算。

往前翻：把上一页回的 `older` 原样当 `before` 传（`?before=<older>&limit=50`）；`older` 是 `null` 就翻到头了。`before` 只认 `older` 给的那个串，拿消息编号去当 `before` 回 400 `invalid_before`。

这个口子不查窗口在不在：编号对不上任何窗口也不报 404，照这个编号去读记录，有就回、没有就是空的 `messages`（所以回空不代表窗口不存在，回了消息也不代表窗口还在）。带 `around` 时它指的那条消息找不到回 404 `message_not_found`。

另外两种读法：带 `after=<newer>` 往新的翻，回 `{ messages, newer }`（`newer` 是 `null` 就到最新了，`after` 不对回 400 `invalid_after`），`limit` 是这一页最多几条，不带默认 25、最多 100；带 `around=<消息编号>` 读那条前后，回 `{ messages, older, newer, target }`，`limit` 是那条前面、后面各最多几条（不带各 25、最多 100），所以 `messages` 最多 2×`limit`+1 条（含那条本身）。

### 网页做的前端：先登记网址

浏览器不让一个网址的页面随便读另一个网址的回包。网页做的前端要把自己的网址（只要 `https://` 加域名、不带路径，比如 `https://app.example.com`）写在配对码上。后台对这几种网址放行跨域读回包：

- 写在一张还没过期、还没用掉的配对码上的：**出码那一刻起就放行**，网页拿码换钥匙靠的就是这个。码过期、用掉了，或者又出了一张新码（旧的作废），就不再因为这张码放行。
- 用这种码配上、钥匙还在「配过的手机」里的：一直放行。
- 这把钥匙被收回了的：照样放行，好让网页读得到 401、知道这个后台不要它了。

放行只是让浏览器把回包交给网页，不替你过钥匙那一关：除了拿码换钥匙那一个口子，别的口子照样要带钥匙，没带照样 401。

出码之前，在出码页「自己做的网页版的地址（可不填）」那一格填上这个网址，再生成码；填的不是 `https://` 开头、或者带了路径，页面不出码。要用程序出码，也可以拿电脑的桌面令牌调 `POST /api/phone/codes`，正文带 `{ "origin": "https://app.example.com" }`。手机 App、自己的后台不经过浏览器，那一格空着就行。

## 二、自己的后台对我们的后台

上面 1～7 步一样，在你的后台里做。多一件事：用户不在线时，我们把通知推到你的后台。

### 登记推送地址

```http
PUT /api/v1/phone/push/webhook
Content-Type: application/json

{ "url": "https://my-server.example.com/mousecrew-push" }
```

回 `{ url, secret }`。`secret` 只在这一回给，存好；再登记一次就换一把新的，旧的作废。只收 `https://` 地址。`GET` 读回登记的地址（不回 secret），`DELETE` 删掉。

### 收推送

我们往你登记的地址发 `POST`，正文是 JSON：

- `kind`：`reply`（回你了）、`approval`（等你确认）、`login`（要重新登录）、`report`、`order_review`、`ask`
- `windowId`、`orderId` 或 `askId`：是哪扇窗口、哪张单、哪件待拍板
- `title`、`body`：可以直接拿来显示的标题和一句话
- `notificationId`：`report`、`order_review` 才有
- `phoneId`：是发给哪把钥匙的

回 2xx 算收到。不是 2xx 或连不上，隔 2 秒、10 秒、30 秒各重试一次，还不行就丢掉，不落盘；不跟跳转。

**你的钥匙有请求开着的时候（比如一直连着实时流），除了 `report` 都不推**：这时候直接从流里拿。

### 验签名

每条推送带两个头：`X-Mousecrew-Timestamp`（秒）和 `X-Mousecrew-Signature`（`sha256=` 加十六进制）。签名是拿 `secret` 对「时间戳 + `.` + 原始正文」算的 HMAC-SHA256。`secret` 原样当字符串用，不要先解码；正文用收到的原始字节，别先解析再拼回去。例子里的验法（测试拿后台真发出去的那一条验过）：

<!-- 片段 docs/api-v1/example.js -->
```js
function verifyWebhook(secret, timestamp, signature, rawBody, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!/^\d+$/.test(String(timestamp)) || Math.abs(nowSeconds - Number(timestamp)) > 300) return false;
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
  const given = Buffer.from(String(signature));
  return given.length === expected.length && crypto.timingSafeEqual(given, Buffer.from(expected));
}
```

## 约定

- **名字照原样**：路径里 `agent` 和 `agents` 单复数混着用（`/agent/<编号>/chat`、`/agents/<编号>/settings`），照参考里写的用。
- **「数字或字符串」的字段当不透明值**：参考里标了「可能是数字也可能是字符串」的（比如有些消息编号），拿来比较时先转成字符串，别做加减。
- **会变**：v1 还会改、不保证兼容（见开头）。拿到不认得的字段忽略它。
- **实时流**：参考里事件表以外的 `type` 和字段都可能变，别依赖。
- **网页前端要登记网址才能跨域**，见上面。
- **这把钥匙能做手机版能做的全部**，随时能在电脑上「配过的手机」里收回。
- **出错**：后台按这个先后查，判断靠状态码：
  - 先查名单：地址不在 v1 名单里回 404 `{ "error": "not in api v1" }`，带不带钥匙都一样。
  - 再读正文：正文照 `Content-Type: application/json` 读，不是合法 JSON 回 400 `{ "error": "invalid JSON" }`。这一道排在钥匙前面，所以没带钥匙、钥匙不对也先回这个 400；拿码换钥匙的口子也是回这个 400，不是 401。不带这个 `Content-Type` 时这一道不查、正文不按 JSON 解析；只收 JSON 的口子（比如改设置）这时当成没带正文。
  - 再查钥匙：没带、不对、已经收回回 401；钥匙是对的但这件事不给它做（比如只有电脑能做的）回 403。拿码换钥匙（`POST /api/v1/phone/pair`）不用钥匙，没带码、码不对、过期或用过了都回 401。
  - 过了这几道，口子自己出错：常见的是 400（参数不对）、404（要找的窗口、单子这类东西不存在）；个别口子还回 409、413、5xx 等，每个口子在测试里见过哪些看参考。5xx 是后台这一下没做成，过一会儿再试。
  - 出错的回包是 JSON 对象，一般带字符串 `error`：那是给人看的一句话，有英文也有中文，别拿来比较。有的还多带 `code`、`details`，v1 不承诺、可能没有；个别口子的个别出错只回 `code`、不带 `error`，显示时别假定 `error` 一定在。
  - 翻页游标不对都回 400，样子分两种：聊天记录这类拿 `before` 往前翻的（`/agent/<编号>/history`、`/group/history`、`/home-group/history`、`/meetings/<编号>/history`、`/messages/search`）回 `{ "error": "invalid_before" }`（`/agent/<编号>/history` 的 `after` 不对是 `invalid_after`）；列表拿 `cursor` 翻页的回 `code: "invalid_cursor"`，其中 `/agents/seats`、`/orders`、`/threads`、`/asks`、`/side-windows` 只回 `code`，`/agents/<编号>/sessions`、`/meetings` 同时带 `error`。
