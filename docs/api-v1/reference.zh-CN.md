<!-- 生成的文件，别手改：改了名单、锁、事件表或重录了请求样子以后跑 npm run api-v1-docs。 -->
# 接口 v1 参考

> **v1 还会改，不保证兼容。** 口子、字段、类型在以后的版本里都可能删、改名、改类型。按版本号走：接的是哪个版本的后台，就以那个版本源码里的这份参考为准；升级以后照新版本的对一遍。

从代码生成：口子和说明来自 `src/lib/api-v1-routes.tsv`，成功回什么来自 `test/fixtures/api-v1-shapes.lock.json`，要带什么、见过哪些出错码来自 `docs/api-v1/requests.json`（跑根测试时录的，只有名字和类型，没有值），实时流事件来自 `src/lib/api-v1-events.tsv`。

怎么拿钥匙、怎么连、出错怎么回、哪些字段要当不透明值，看 [怎么接](connect.zh-CN.md)。

口子 111 个。按读法分开算，回包样子还没录到的 5 个、测试里没发过请求的 1 个，列在最后。

「测试里没带过」「没见过」只说明根测试里没出现过，不等于这个口子不收、不会出错。

「成功回」列的是测试里见过的字段合在一起，不是每次都全有：有的字段只在某些情况下才带，这次回包里没有就是这次没有；在的时候就是写的那个类型。

## messages

### `GET /api/v1/messages/search`

聊天记录字面搜索、20条一页、游标往旧翻

- 路径参数：无
- 查询参数：`before`、`group`、`meeting`、`q`、`window`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401、403、503
- 成功回（JSON）：

```text
object
  hits: array
    []: object
      cursor: string
      id: number | string
      kind: string
      localSessionId: null | string
      marks: array
        []: array
          []: number
      meetingId: null | string
      role: string
      sender: null | string
      snippet: string
      ts: string
      windowId: null | string
      windowName: null | string
  indexing: boolean
  more: boolean
  references: array
    []: object
      archiveId: null | number
      id: number
      key: null | string
      pairGeneration: null | number
      sourceId: null | number
  total: null | number
  watermark: number
```

## agent

### `POST /api/v1/agent/:id/abort`

看板页的停止键、设备页小机卡的「停下」

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、404、409
- 成功回（JSON）：

```text
object
  ok: boolean
  reason: string
```

### `POST /api/v1/agent/:id/approval/:requestId`

对话页/看板页点同意或拒绝确认卡

- 路径参数：`id`、`requestId`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  decision: string
```

- 测试里见过的出错状态码：400、401、404、409
- 成功回（JSON）：

```text
object
  decision: string
  ok: boolean
  requestId: string
```

### `GET /api/v1/agent/:id/attachment`

对话里看小机发来的附件/图

- 路径参数：`id`
- 查询参数：`path`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403、404
- 成功回：文件内容，状态码 200，内容类型 application/octet-stream、image/png、text/markdown、text/plain

### `GET /api/v1/agent/:id/background-tasks`

打开某窗口时自动读后台任务（手机界面没有单独展示它，请求照发）

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  sessionId: string
  tasks: array
    []: object
      description: string
      kind: string
      lastActivity: null
      name: null
      observedTimes: array
        []: string
      runId: string
      startedAt: string
      status: string
      subagentType: null
      taskId: string
  updatedAt: string
```

### `POST /api/v1/agent/:id/chat`

私聊页发消息

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  attachments: array
    []: object
      data: string
      name: string
      type: string
  clientMessageId: string
  delivery: string
  message: string
  source: string
```

- 测试里见过的出错状态码：400、401、403、404、409、500、502
- 成功回（JSON）：

```text
object
  dmId: string
  inbox: string
  interjected: boolean
  ok: boolean
```

### `POST /api/v1/agent/:id/command`

看板页输入框发 / 命令

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  clientMessageId: string
  command: string
```

- 测试里见过的出错状态码：400、401、409
- 成功回（JSON）：

```text
object
  interjected: boolean
  ok: boolean
```

### `GET /api/v1/agent/:id/commands`

看板页输入 / 时读命令清单

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、409
- 成功回（JSON）：

```text
object
  commands: array
    []: object
      description: string
      execution: string
      name: string
  known: boolean
```

### `GET /api/v1/agent/:id/history`

私聊页读聊天记录（含向上翻页）；不查窗口在不在，编号对不上任何窗口也照这个编号读、不报 404（回空不代表窗口不存在）；带 around 时那条消息找不到回 404；默认和带 before 回 messages、older，带 after 回 messages、newer，带 around 回 messages、older、newer、target

- 路径参数：`id`
- `messages[].id` 可能是数字也可能是字符串，当不透明值、比较时转成字符串。
- 查询参数：`after`、`around`、`before`、`limit`、`localSessionId`、`sinceId`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401、403、404、409、500、502、503
- 成功回（JSON）：

```text
object
  messages: array
    []: object
      content: string
      id: number | string
      metadata: string
      pairGeneration: null | number
      role: string
      sourceId: null | number
      ts: string
  newer: null | string
  older: null | string
  target: number | string
```

### `POST /api/v1/agent/:id/restart`

设备页小机卡「重启」（会打断这一轮；要先点确认）；需后台 agent-restart-wake 能力

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、404、409
- 成功回（JSON）：

```text
object
  interrupted: boolean
  ok: boolean
```

### `GET /api/v1/agent/:id/rounds`

私聊页读每轮边界，给「重新生成/撤回」按钮用

- 路径参数：`id`
- 查询参数：`from`、`limit`、`messageId`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403、404、409
- 成功回（JSON）：

```text
object
  next: null
  reason: string
  round: object
    after: number
    clientMessageId: null | string
    directMessage: boolean
    messageId: number
    turnId: null | string
  rounds: array
    []: object
      clientMessageId: null | string
      directMessage: boolean
      messageId: number
      turnId: null | string
```

### `POST /api/v1/agent/:id/rounds/regenerate`

私聊页某轮「重新生成」（删这一轮和后面的对话再重答）

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  messageId: number
```

- 测试里见过的出错状态码：401、403、404、409、500
- 成功回（JSON）：

```text
object
  ok: boolean
  removed: object
    messageIds: array
      []: number
    rounds: number
```

### `POST /api/v1/agent/:id/rounds/retract`

私聊页某轮「撤回」（删这一轮和后面的对话，不留备份）

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  messageId: number
```

- 测试里见过的出错状态码：401、403、404、409、500
- 成功回（JSON）：

```text
object
  attachments: array
    []: object
      data: string
      name: string
      type: string
  ok: boolean
  removed: object
    messageIds: array
      []: number
    rounds: number
  text: string
```

### `GET /api/v1/agent/:id/todo`

窗口顶栏「待办」

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、404
- 成功回（JSON）：

```text
object
  items: array
    []: object
      status: string
      title: string
  lastReminderAt: null
  sessionId: null | string
  turnsSinceUpdate: number
  updatedAt: null | string
```

### `POST /api/v1/agent/:id/wake`

设备页小机卡「唤醒」

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、404、409
- 成功回（JSON）：

```text
object
  ok: boolean
  reason: string
```

## agents

### `PATCH /api/v1/agents/:id`

私聊页点名字改小机名（仅 local 窗口）

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  displayName: string
```

- 测试里见过的出错状态码：400、401
- 成功回（JSON）：

```text
object
  displayName: string
  id: string
```

### `GET /api/v1/agents/:id/avatar`

各处显示小机头像

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、404、409
- 成功回：文件内容，状态码 200，内容类型 image/png

### `PUT /api/v1/agents/:id/avatar`

私聊页点头像换小机头像（仅 local 窗口）

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401、404、409、415
- 成功回（JSON）：

```text
object
  ok: boolean
```

### `GET /api/v1/agents/:id/seat`

读一扇窗口的设置和当前型号（model、effort、modelProvider、capabilities 等）

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、404
- 成功回（JSON）：

```text
object
  acp: object
    model: string
    provider: string
  autoCompact: boolean
  autoCompactAvailable: boolean
  autoWash: object
    by: string
    enabled: boolean
    limit: number
  autoWashActive: boolean
  capabilities: object
    accountSelection: boolean
    approvalCards: boolean
    autoCompact: boolean
    backgroundTasks: boolean
    backgroundWake: string
    canImport: boolean
    claudeDocs: boolean
    compactionCount: boolean
    contextUsage: string
    directImages: boolean
    fixedContextLimit: boolean
    handoffPrewrite: boolean
    idleShutdown: boolean
    interjectMode: string
    interjectOnSlashCommand: boolean
    liveCommandList: boolean
    liveQuota: boolean
    modelRequired: boolean
    modelSelection: boolean
    modelTurns: boolean
    ownLogin: boolean
    persistent: boolean
    resume: boolean
    retract: boolean
    sessionFile: boolean
    slashCommands: boolean
    systemPrompt: boolean
    textSegments: boolean
    wakeItems: boolean
  compactKind: string
  contextLimit: number
  contextWindow: null | number
  displayName: string
  effort: null | string
  extraArgs: array
    []: string
  homeIdentity: object
    aliases: array
      []: string
    id: string
    name: string
  id: string
  idleShutdown: boolean
  kimiCu: boolean
  lifetick: boolean
  localMcp: boolean
  model: null | string
  modelProvider: null | string
  permissions: string
  pi: object
    model: string
    provider: string
  quotaSwap: object
    from: object
      account: string
      model: string
      provider: string
      runner: string
    provider: string
    resetsAt: string
    state: string
    to: object
      model: string
      provider: string
      runner: string
  runner: string
  wakeItems: array
    []: object
      command: array
        []: string
      maxBytes: number
      mode: string
      name: string
      path: string
      timeoutMs: number
  wakeMessage: null | string
  washRule: object
    compactionPercent: number
    fixedLimit: null | number
    hintOnlyWhenOff: boolean
    hintTokens: null | number
    modes: array
      []: string
  workDir: string
  workDirOverride: string
  workspace: null | string
```

### `POST /api/v1/agents/:id/session/new`

设备页/记录页「新建会话（洗脸）」

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、409
- 成功回（JSON）：

```text
object
  localSessionId: string
  ok: boolean
  previous: null | string
  reason: string
  sessionId: string
  washed: boolean
```

### `POST /api/v1/agents/:id/session/switch`

记录页点某条历史会话切过去

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  localSessionId: string
```

- 测试里见过的出错状态码：401、404、409
- 成功回（JSON）：

```text
object
  localSessionId: string
  ok: boolean
  previous: null
  sessionId: string
```

### `GET /api/v1/agents/:id/sessions`

记录页读会话列表

- 路径参数：`id`
- 查询参数：`cursor`、`q`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401
- 成功回（JSON）：

```text
object
  current: null | string
  currentLocalSessionId: null | string
  currentTitle: null | string
  nextCursor: null | string
  sessions: array
    []: object
      handoff: string
      lastActiveAt: string
      localSessionId: string
      orders: array
        []: object
          id: string
          title: string
      runner: string
      sessionId: null | string
      startedAt: string
      title: string
  total: number
```

### `PATCH /api/v1/agents/:id/settings`

窗口设置里改模型、权限(用工具前先问我)、闲时叫醒、自动洗脸、交接模式等；回这次改了的字段，另带 restart，换型号或改 autoWash 时还带 autoWash、washRule、autoWashActive；不核型号在不在可选清单里；档位按窗口的服务商核（Kiro、Antigravity 窗口不收档位）；窗口 transport 不是 local 回 409

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  autoCompact: boolean
  autoWash: object
    by: string
    enabled: boolean
    limit: number
  compactKind: string
  effort: string
  homeIdentity: null | object
    aliases: array
      []: string
    id: string
    name: string
  idleShutdown: boolean
  kimiCu: boolean
  lifetick: boolean
  localMcp: boolean
  model: string
  permissions: string
  wakeItems: array
    []: object
      command: array
        []: string
      maxBytes: number
      mode: string
      name: string
      path: string
      timeoutMs: number
  wakeMessage: string
```

- 测试里见过的出错状态码：400、401、404、409
- 成功回（JSON）：

```text
object
  autoCompact: boolean
  autoWash: object
    by: string
    enabled: boolean
    limit: number
  autoWashActive: boolean
  compactKind: string
  effort: string
  homeIdentity: null | object
    aliases: array
      []: string
    id: string
    name: string
  idleShutdown: boolean
  kimiCu: boolean
  lifetick: boolean
  localMcp: boolean
  model: string
  permissions: string
  restart: object
    queued: boolean
  wakeItems: array
    []: object
      command: array
        []: string
      maxBytes: number
      mode: string
      name: string
      path: string
      timeoutMs: number
  wakeMessage: string
  washRule: object
    fixedLimit: null | number
    hintOnlyWhenOff: boolean
    hintTokens: null | number
    modes: array
      []: string
```

### `GET /api/v1/agents/:id/status`

后台状态补读（兜底分支）

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、404
- 成功回（JSON）：

```text
object
  activity: null | object
    phase: string
    since: string
  approvals: array
    []: object
      input: string
      requestId: string
      source: string
      title: string
      tool: string
      type: string
  autoWash: object
    by: string
    enabled: boolean
    limit: number
  autoWashActive: boolean
  avatarRevision: null | string
  backgroundTasksActive: number
  compactions: number
  context: object
    limit: number
    sessionBytes: null | number
    tokens: null | number
    window: null | number
  humanReviewHold: null
  id: string
  lastBrainSwitch: null | object
    agent: string
    at: string
    by: string
    carried: string
    crossedAccount: boolean
    from: object
      account: string
      model: null | string
      provider: string
      runner: string
    ok: boolean
    reason: null | string
    to: object
      account: string
      model: string
      provider: string
      runner: string
    wasWorking: boolean
  lastRotate: null | object
    at: string
    forced: boolean
    from: string
    ok: boolean
    to: string
    waitedMs: number
  localSessionId: null | string
  login: null
  modelFailure: null
  online: boolean
  process: null | object
    at: null | string
    nextRestartAt: string
    reason: string
    restartAttempt: number
  processAlive: boolean
  queueLength: number
  quota: object
    billing: string
    now: string
    observedAt: null | string
    provider: null | string
    resetCredits: object
      availableCount: number
      cards: array
        []: object
          expiresAt: null
          id: string
          title: string
      observedAt: string
    windows: array
      []: object
        minutes: number
        resetsAt: string
        usedPercent: number
  registeredAt: null
  rotateQueued: boolean
  rotationStatus: null | string
  rotationWaitMs: null
  runner: string
  sessionId: null | string
  sessionMessages: number
  shell: null
  speed: null
  state: string
  stats: object
    errors: number
    lastActiveAt: null | string
    messages: number
  transport: string
  turn: null | object
    lastActivityAt: string
    startedAt: string
  washFailure: null
  washLocked: boolean
  washRule: object
    fixedLimit: null | number
    hintOnlyWhenOff: boolean
    hintTokens: null | number
    modes: array
      []: string
```

### `GET /api/v1/agents/events`

小机状态/确认卡的实时事件流（SSE）

- 路径参数：无
- 查询参数：`server`、`since`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403
- 成功回：实时流（text/event-stream），事件见下面「实时流事件」

### `GET /api/v1/agents/seats`

批量读窗口的设置和当前型号（每扇同 seat）：不带参数回没收起的、按窗口 id 作键；带 limit/cursor 按页回全部

- 路径参数：无
- 回包样子里写成 `*` 的那一层是以编号为键的表，`*` 代表每一个键。

**不带 limit、cursor**

- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403
- 成功回（JSON）：

```text
object
  *: object
    acp: object
      model: string
      provider: string
    autoCompact: boolean
    autoCompactAvailable: boolean
    autoWash: object
      by: string
      enabled: boolean
      limit: number
    autoWashActive: boolean
    capabilities: object
      accountSelection: boolean
      approvalCards: boolean
      autoCompact: boolean
      backgroundTasks: boolean
      backgroundWake: string
      canImport: boolean
      claudeDocs: boolean
      compactionCount: boolean
      contextUsage: string
      directImages: boolean
      fixedContextLimit: boolean
      handoffPrewrite: boolean
      idleShutdown: boolean
      interjectMode: string
      interjectOnSlashCommand: boolean
      liveCommandList: boolean
      liveQuota: boolean
      modelRequired: boolean
      modelSelection: boolean
      modelTurns: boolean
      ownLogin: boolean
      persistent: boolean
      resume: boolean
      retract: boolean
      sessionFile: boolean
      slashCommands: boolean
      systemPrompt: boolean
      textSegments: boolean
      wakeItems: boolean
    compactKind: string
    contextLimit: number
    contextWindow: null | number
    displayName: string
    effort: null
    extraArgs: array
    homeIdentity: object
      aliases: array
      id: string
    id: string
    idleShutdown: boolean
    kimiCu: boolean
    lifetick: boolean
    localMcp: boolean
    model: null
    modelProvider: null | string
    permissions: string
    pi: object
      model: string
      provider: string
    runner: string
    wakeItems: array
    wakeMessage: null
    washRule: object
      compactionPercent: number
      fixedLimit: null | number
      hintOnlyWhenOff: boolean
      hintTokens: null | number
      modes: array
        []: string
    workDir: string
    workDirOverride: string
    workspace: null | string
```

**分页读（带 limit 或 cursor）**

- 查询参数：`cursor`、`limit`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、403
- 成功回（JSON）：

```text
object
  nextCursor: null | string
  seats: array
    []: object
      acp: object
        model: string
        provider: string
      autoCompact: boolean
      autoCompactAvailable: boolean
      autoWash: object
        by: string
        enabled: boolean
        limit: number
      autoWashActive: boolean
      capabilities: object
        accountSelection: boolean
        approvalCards: boolean
        autoCompact: boolean
        backgroundTasks: boolean
        backgroundWake: string
        canImport: boolean
        claudeDocs: boolean
        compactionCount: boolean
        contextUsage: string
        directImages: boolean
        fixedContextLimit: boolean
        handoffPrewrite: boolean
        idleShutdown: boolean
        interjectMode: string
        interjectOnSlashCommand: boolean
        liveCommandList: boolean
        liveQuota: boolean
        modelRequired: boolean
        modelSelection: boolean
        modelTurns: boolean
        ownLogin: boolean
        persistent: boolean
        resume: boolean
        retract: boolean
        sessionFile: boolean
        slashCommands: boolean
        systemPrompt: boolean
        textSegments: boolean
        wakeItems: boolean
      compactKind: string
      contextLimit: number
      contextWindow: null | number
      displayName: string
      effort: null
      extraArgs: array
      homeIdentity: object
        aliases: array
        id: string
      id: string
      idleShutdown: boolean
      kimiCu: boolean
      lifetick: boolean
      localMcp: boolean
      model: null
      modelProvider: null | string
      permissions: string
      pi: object
        model: string
        provider: string
      runner: string
      wakeItems: array
      wakeMessage: null
      washRule: object
        compactionPercent: number
        fixedLimit: null | number
        hintOnlyWhenOff: boolean
        hintTokens: null | number
        modes: array
          []: string
      workDir: string
      workDirOverride: string
      workspace: null | string
```

### `GET /api/v1/agents/status`

小机列表/状态点的总表，手机最核心的一条读

- 路径参数：无
- 回包样子里写成 `*` 的那一层是以编号为键的表，`*` 代表每一个键。
- 查询参数：`scope`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403
- 成功回（JSON）：

```text
object
  *: object
    activity: null | object
      phase: string
      since: string
    approvals: array
    autoWash: object
      by: string
      enabled: boolean
      limit: number
    autoWashActive: boolean
    avatarRevision: null | string
    backgroundTasksActive: number
    claudeAccount: string
    compactions: number
    context: object
      limit: number
      sessionBytes: null
      tokens: null | number
      window: null | number
    detail: null
    humanReviewHold: null
    id: string
    lastBrainSwitch: null
    lastRotate: null | object
      at: string
      forced: boolean
      from: string
      ok: boolean
      to: string
      waitedMs: number
    localSessionId: null | string
    login: null
    modelFailure: null
    online: boolean
    process: null | object
      at: null | string
      nextRestartAt: string
      reason: string
      restartAttempt: number
    processAlive: boolean
    queueLength: number
    quota: object
      account: string
      billing: string
      now: string
      observedAt: null | string
      provider: null | string
      resetCredits: object
        availableCount: number
        cards: array
          []: object
            expiresAt: null
            id: string
            title: string
        observedAt: string
      windows: array
        []: object
          minutes: number
          resetsAt: string
          usedPercent: number
    registeredAt: null
    reportedAt: string
    residence: object
      collected: boolean
      device: string
      kind: string
      mouse: string
      name: null | string
      thread: null | string
    rotateQueued: boolean
    rotationStatus: null | string
    rotationWaitMs: null
    runner: string
    sessionId: null | string
    sessionMessages: number
    shell: null
    speed: null
    state: string
    stats: object
      errors: number
      lastActiveAt: null | string
      messages: number
    transport: string
    turn: null | object
      lastActivityAt: string
      startedAt: string
    washFailure: null
    washLocked: boolean
    washRule: object
      fixedLimit: null | number
      hintOnlyWhenOff: boolean
      hintTokens: null | number
      modes: array
        []: string
```

## asks

### `GET /api/v1/asks`

待拍板列表、首页「N 件等你拍」、通知点开时取单条

- 路径参数：无
- `id` 可能是数字也可能是字符串，当不透明值、比较时转成字符串。
- 查询参数：`cursor`、`id`、`include_archived`、`limit`、`project`、`space`、`space[0]`、`space[]`、`state`、`thread`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401、403、502
- 成功回（JSON）：

```text
object
  asks: array
    []: object
      asked_at: string
      asked_at_estimated: boolean
      asked_by: string
      asker: object
        name: string
        window: string
      can_dismiss: boolean
      closed: null | object
        at: string
        by: string
        decision: string
      id: number | string
      order_id: null | string
      project: string
      reply: null | object
        at: string
        cc: array
        text: string
        to: string
      state: string
      text: string
      thread: string
  nextCursor: null | string
```

### `POST /api/v1/asks/:id/dismiss`

待拍板卡片上的「收起」

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403、409
- 成功回（JSON）：

```text
object
  ask: object
    asked_at: string
    asked_at_estimated: boolean
    asked_by: string
    asker: object
      name: string
      window: string
    can_dismiss: boolean
    closed: object
      at: string
      by: string
      decision: string
    id: number
    order_id: null | string
    project: string
    reply: null | object
      at: string
      cc: array
      text: string
      to: string
    state: string
    text: string
    thread: string
  ok: boolean
  order: null | object
    id: string
    reason: string
    resumed: boolean
```

### `POST /api/v1/asks/:id/reply`

待拍板卡片「同意」、回复页「发送」

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  cc: array
    []: string
  text: string
  to: string
```

- 测试里见过的出错状态码：400、401、403、404、502
- 成功回（JSON）：

```text
object
  ask: object
    asked_at: string
    asked_at_estimated: boolean
    asked_by: string
    asker: object
      name: string
      window: string
    can_dismiss: boolean
    closed: null
    id: number | string
    order_id: null | string
    project: string
    reply: object
      at: string
      cc: array
        []: string
      text: string
      to: string
    state: string
    text: string
    thread: string
  ok: boolean
  original: object
    text: string
    to: string
  undelivered: array
    []: string
```

### `GET /api/v1/asks/recipients`

待拍板回复时「回给谁、抄送谁」名单

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  recipients: array
    []: object
      id: string
      name: string
```

## attachments

### `GET /api/v1/attachments/limits`

发附件前读条数上限

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403
- 成功回（JSON）：

```text
object
  count: number
  fileBytes: number
  imageTypes: array
    []: string
  requestBytes: number
  totalBytes: number
```

## board

### `POST /api/v1/board/thread/forward`

线详情页「和主窗聊」把线交给工作区主窗

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回：回包样子还没录到

### `POST /api/v1/board/thread/side-window`

线详情页「开副窗聊」

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回：回包样子还没录到

## browser

### `GET /api/v1/browser/owner`

后台自动读「谁占着浏览器」；手机界面不展示 browserOwner，只是请求会发

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  available: boolean
  displayName: string
  owner: null | string
  releasePending: boolean
```

## device

### `GET /api/v1/device/prerequisites`

设备页「这台设备」下的前置条件警告

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  gitBash: null
  platform: string
  python: object
    state: string
    version: string
```

### `GET /api/v1/device/resources`

设备页磁盘、内存剩余

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  disk: object
    freeBytes: number
    low: boolean
    totalBytes: number
  memory: object
    availableBytes: number
    low: boolean
    totalBytes: number
```

## files

### `GET /api/v1/files/directory`

手机「文件 · 只读」里点进文件夹

- 路径参数：无
- 查询参数：`location`、`path`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、404
- 成功回（JSON）：

```text
object
  entries: array
    []: object
      kind: string
      modifiedAt: string
      name: string
      restricted: boolean
      size: number
      symbolicLink: boolean
  location: string
  path: string
  returned: number
  total: number
  truncated: boolean
```

### `GET /api/v1/files/file`

看文本文件、聊天里点路径打开文件页

- 路径参数：无
- 查询参数：`location`、`path`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403、404
- 成功回（JSON）：

```text
object
  content: string
  encoding: string
  location: string
  mimeType: string
  modifiedAt: null | string
  name: string
  path: string
  returnedBytes: number
  size: number
  truncated: boolean
  type: string
```

### `GET /api/v1/files/image`

看图片文件

- 路径参数：无
- 查询参数：`location`、`path`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403、404、413、415
- 成功回：文件内容，状态码 200，内容类型 image/png

### `GET /api/v1/files/locations`

文件页根目录的位置列表

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  locations: array
    []: object
      id: string
      kind: string
      name: string
      workspaceId: string
```

## group-names

### `GET /api/v1/group-names`

群列表读群名

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  app: null | string
  home: null
```

## group

### `GET /api/v1/group/attachment`

工单群里看附件

- 路径参数：无
- 查询参数：`path`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403、404、500
- 成功回：文件内容，状态码 200，内容类型 application/octet-stream、text/plain

### `POST /api/v1/group/chat`

工单群发消息

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  attachments: array
    []: object
      data: string
      name: string
      type: string
  message: string
  sender: string
  to: array
    []: string
```

- 测试里见过的出错状态码：400、401、403、415
- 成功回（JSON）：

```text
object
  mentions: array
    []: string
  ok: boolean
```

### `GET /api/v1/group/events`

群通道 SSE，同时决定 projectsReady（手机「连上了没」靠它）

- 路径参数：无
- 查询参数：`rooms`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403
- 成功回：实时流（text/event-stream），事件见下面「实时流事件」

### `GET /api/v1/group/history`

工单群读历史

- 路径参数：无
- 查询参数：`after`、`around`、`before`、`limit`、`localSessionId`、`paged`、`room`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401、404
- 成功回（JSON）：

```text
object
  messages: array
    []: object
      before: string
      content: string
      id: number
      metadata: string
      role: string
      ts: string
  newer: null | string
  older: null | string
  target: number
```

## home-group

### `GET /api/v1/home-group`

「家里的群」读群信息

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  connected: boolean
  device: null | string
  enabled: boolean
  kind: string
  members: array
  messages: array
    []: object
      attachments: array
      before: string
      content: string
      displayName: string
      homeMessageId: number
      id: string
      orderRef: object
        id: null
        kind: null
        mentions: array
        revision: null
      sender: string
      system: boolean
      time: string
      timeSource: string
  name: null | string
  older: null | string
  roster: array
    []: object
      collected: boolean
      id: string
      kind: string
      mouse: string
      mouseAliases: array
      mouseName: string
      name: string
      thread: null
      window: string
```

### `GET /api/v1/home-group/attachment`

家里群里看附件

- 路径参数：无
- 查询参数：`path`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、502
- 成功回：文件内容，状态码 200，内容类型 application/octet-stream

### `POST /api/v1/home-group/chat`

「家里的群」发消息

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回：回包样子还没录到

### `GET /api/v1/home-group/events`

家里群实时流

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403
- 成功回：实时流（text/event-stream），事件见下面「实时流事件」

### `GET /api/v1/home-group/history`

家里群往前翻页

- 路径参数：无
- 查询参数：`before`、`limit`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  messages: array
    []: object
      attachments: array
      before: string
      content: string
      displayName: string
      homeMessageId: number
      id: string
      orderRef: object
        id: null
        kind: null
        mentions: array
        revision: null
      sender: string
      system: boolean
      time: string
      timeSource: string
  older: null
```

## login

### `GET /api/v1/login/models`

窗口卡片换模型：按 provider 读可选型号；provider 必填，取窗口 seat 的 modelProvider，Claude 窗口回空清单（型号名自己填）；每个模型还可能带 input、thinkingLevels，contextWindow 可能是 null，这里只列测试见过的字段

- 路径参数：无
- 查询参数：`provider`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401、403、409、502
- 成功回（JSON）：

```text
object
  models: array
    []: object
      contextWindow: number
      id: string
      name: string
      provider: string
      reasoning: boolean
```

## logs

### `GET /api/v1/logs`

设备日志页

- 路径参数：无
- 查询参数：`limit`、`q`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、500
- 成功回（JSON）：

```text
object
  entries: array
    []: object
      agent: null
      kind: string
      level: string
      seq: number
      text: string
      ts: string
  newest: number
  oldest: number
```

## main-agent

### `GET /api/v1/main-agent`

线详情页读主 Agent；手机设置页读主 Agent 设置

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  problem: null | string
  window: null | string
  workspace: null | string
```

### `PUT /api/v1/main-agent`

手机设置页「主 Agent 工作区」下拉改选（手机真能改）

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  workspace: string
```

- 测试里见过的出错状态码：400、401、403
- 成功回（JSON）：

```text
object
  problem: null
  window: string
  workspace: string
```

### `GET /api/v1/main-agent/brains`

手机工作区设置「模型和环境」里选兜底模型的目录

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403、409
- 成功回（JSON）：

```text
object
  providers: array
    []: object
      accounts: array
        []: object
          id: string
          loggedIn: boolean
          subscriptionType: string
      billing: string
      catalogCheckedAt: null
      defaultLoggedIn: boolean
      id: string
      loggedIn: boolean
      models: array
        []: object
          id: string
          name: string
          thinkingLevels: array
            []: string
      name: string
      runner: string
```

### `PUT /api/v1/main-agent/orders/:id/flow`

工单详情「交付流程 · 改这张」保存

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  after_merge: string
  merge: string
  review: string
```

- 测试里见过的出错状态码：400、401、403、409
- 成功回（JSON）：

```text
object
  flow: object
    after_merge: object
      who: string
      workspace: null | string
    at: string
    merge: object
      who: string
      workspace: string
    review: object
      who: string
      workspace: null | string
    source: string
  ok: boolean
```

### `GET /api/v1/main-agent/workspaces/:workspace/fallback`

手机工作区设置读兜底配置

- 路径参数：`workspace`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403、404
- 成功回（JSON）：

```text
object
  fallback: null | object
    at: number
    brain: object
      model: string
      provider: string
      runner: string
  swaps: array
    []: object
      fallback: object
        model: string
        provider: string
        runner: string
      provider: string
      resetsAt: string
      windows: array
        []: object
          agent: string
          from: object
            account: string
            model: string
            provider: string
            runner: string
          reason: string
          state: string
          to: object
            model: string
            provider: string
            runner: string
  workspace: string
```

### `PUT /api/v1/main-agent/workspaces/:workspace/fallback`

手机工作区设置保存或清除兜底模型（手机真能改）

- 路径参数：`workspace`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  allow_metered: boolean
  at: number
  brain: object
    model: string
    provider: string
    runner: string
  clear: boolean
```

- 测试里见过的出错状态码：400、401、403
- 成功回（JSON）：

```text
object
  fallback: null | object
    at: number
    brain: object
      model: string
      provider: string
      runner: string
  ok: boolean
  status: number
  workspace: string
```

## maps

### `GET /api/v1/maps/:project`

项目卡进度、功能地图页、线详情上的地图项文字

- 路径参数：`project`
- 查询参数：`item`、`parent`、`root`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401、404
- 成功回（JSON）：

```text
object
  generated_at: string
  has_items: boolean
  item: null | object
    children_count: number
    children_done: number
    done: boolean
    id: number
    idx: number
    leaf_progress: object
      done: number
      total: number
    parent_id: number | string
    text: string
    thread_count: number
  items: array
    []: object
      children: array
        []: object
          children: array
            []: object
              children: array
              done: boolean
              id: number
              idx: number
              legacy_done: boolean
              parent_id: number
              project: string
              text: string
              threads: array
                []: object
                  holder: string
                  name: string
                  progress: object
                    current_idx: null
                    done: number
                    total: number
                  status: string
          done: boolean
          id: number
          idx: number
          legacy_done: boolean
          parent_id: number
          project: string
          text: string
          threads: array
            []: object
              holder: string
              name: string
              progress: object
                current_idx: null | number
                done: number
                total: number
              status: string
      children_count: number
      children_done: number
      done: boolean
      id: number
      idx: number
      leaf_progress: object
        done: number
        total: number
      legacy_done: boolean
      parent_id: number | string
      project: string
      text: string
      thread_count: number
      threads: array
        []: object
          holder: string
          name: string
          progress: object
            current_idx: null | number
            done: number
            total: number
          status: string
  progress: object
    done: number
    total: number
  project: string
  threads: array
    []: object
      blocked_by: string
      holder: string
      kind: string
      name: string
      next: string
      progress: object
        current_idx: null
        done: number
        total: number
      status: string
```

## meeting-requests

### `GET /api/v1/meeting-requests`

工单群里会议申请卡、群列表「会议待批准 N」

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  requests: array
    []: object
      createdAt: string
      decisionReason: null
      id: string
      meetingId: null
      members: array
        []: string
      reason: string
      requester: string
      resolvedAt: null
      status: string
      topic: string
```

### `GET /api/v1/meeting-requests/:id`

补读单条会议申请

- 路径参数：`id`
- 查询参数：`limit`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  request: object
    createdAt: string
    decisionReason: null | string
    id: string
    meetingId: null | string
    members: array
      []: string
    reason: string
    requester: string
    resolvedAt: string
    status: string
    topic: string
  requests: array
    []: object
      createdAt: string
      decisionReason: string
      id: string
      meetingId: null
      members: array
        []: string
      reason: string
      requester: string
      resolvedAt: string
      status: string
      topic: string
```

### `POST /api/v1/meeting-requests/:id/approve`

工单群里批准会议申请（可改主题/成员）

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  members: array
  topic: string
```

- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  request: object
    createdAt: string
    decisionReason: null
    id: string
    meetingId: string
    members: array
      []: string
    reason: string
    requester: string
    resolvedAt: string
    status: string
    topic: string
  room: object
    archiveFile: null
    closing: null
    conclusion: null
    createdAt: string
    id: string
    initiator: string
    members: array
      []: string
    nextSpeaker: string
    status: string
    topic: string
```

### `POST /api/v1/meeting-requests/:id/reject`

工单群里拒绝会议申请

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  reason: string
```

- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  request: object
    createdAt: string
    decisionReason: string
    id: string
    meetingId: null
    members: array
      []: string
    reason: string
    requester: string
    resolvedAt: string
    status: string
    topic: string
```

### `GET /api/v1/meeting-requests/resolved`

读最近处理过的会议申请

- 路径参数：无
- 查询参数、正文、出错状态码：测试里没发过
- 成功回：回包样子还没录到

## meetings

### `GET /api/v1/meetings`

群页读会议室列表

- 路径参数：无
- 查询参数：`cursor`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401
- 成功回（JSON）：

```text
object
  endedTotal: number
  meetings: array
    []: object
      archiveFile: null
      closing: null
      conclusion: null
      createdAt: string
      id: string
      initiator: string
      members: array
        []: string
      nextSpeaker: null | string
      status: string
      topic: string
  nextCursor: null | string
```

### `GET /api/v1/meetings/:id/history`

手机会议室读历史、向上翻页

- 路径参数：`id`
- `messages[].id` 可能是数字也可能是字符串，当不透明值、比较时转成字符串。
- 查询参数：`after`、`around`、`before`、`limit`、`localSessionId`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401、403、404
- 成功回（JSON）：

```text
object
  meeting: object
    archiveFile: null | string
    closing: null
    conclusion: null | string
    createdAt: string
    id: string
    initiator: string
    members: array
      []: string
    nextSpeaker: null | string
    status: string
    topic: string
  messages: array
    []: object
      before: string
      content: string
      id: number | string
      metadata: string
      role: string
      ts: string
  newer: null | string
  older: null | string
  target: number
```

### `POST /api/v1/meetings/:id/chat`

手机会议室输入框「发送」

- 路径参数：`id`
- `messageId` 可能是数字也可能是字符串，当不透明值、比较时转成字符串。
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  message: string
```

- 测试里见过的出错状态码：401、403
- 成功回（JSON）：

```text
object
  messageId: number | string
  room: object
    archiveFile: null
    closing: null
    conclusion: null
    createdAt: string
    id: string
    initiator: string
    members: array
      []: string
    nextSpeaker: null | string
    status: string
    topic: string
```

### `POST /api/v1/meetings/:id/pause`

手机会议室「停一下」

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403
- 成功回（JSON）：

```text
object
  meeting: object
    archiveFile: null
    closing: null
    conclusion: null
    createdAt: string
    id: string
    initiator: string
    members: array
      []: string
    nextSpeaker: string
    status: string
    topic: string
```

### `POST /api/v1/meetings/:id/close`

手机会议室「结束」并选纪要鼠

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  scribe: string
```

- 测试里见过的出错状态码：401、403
- 成功回（JSON）：

```text
object
  meeting: object
    archiveFile: null
    closing: object
      scribe: string
      since: string
    conclusion: null
    createdAt: string
    id: string
    initiator: string
    members: array
      []: string
    nextSpeaker: string
    status: string
    topic: string
```

### `POST /api/v1/meetings/:id/members`

手机会议室「加人」

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  member: string
```

- 测试里见过的出错状态码：401、403、409
- 成功回（JSON）：

```text
object
  meeting: object
    archiveFile: null
    closing: null
    conclusion: null
    createdAt: string
    id: string
    initiator: string
    members: array
      []: string
    nextSpeaker: string
    status: string
    topic: string
```

### `DELETE /api/v1/meetings/:id/members/:windowId`

手机会议室成员栏「移出」

- 路径参数：`id`、`windowId`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403
- 成功回（JSON）：

```text
object
  meeting: object
    archiveFile: null
    closing: null
    conclusion: null
    createdAt: string
    id: string
    initiator: string
    members: array
    nextSpeaker: null
    status: string
    topic: string
```

## orders

### `GET /api/v1/orders`

待拍板里「等你验收」列表、工单栏分页列表

- 路径参数：无

**分页读（带 limit 或 cursor）**

- 查询参数：`assignee`、`cursor`、`limit`、`open`、`project_id`、`q`、`status`、`thread`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、403
- 成功回（JSON）：

```text
object
  nextCursor: null | string
  orders: array
    []: object
      assignee: string
      audit_revision: number
      blocked_by: null
      brain: null
      commit_hash: null
      completed_at: null
      created_at: string
      created_by: string
      delivery_flow: null
      files_changed: null
      frozen: number
      git_branch: null
      id: string
      needs_restart: number
      parent_order_id: null
      pause_reason: null
      priority: number
      project_id: null | string
      repo: null | string
      status: string
      thread: null | string
      title: string
      updated_at: string
```

**按编号读（带 ids、open 或 thread）**

- 查询参数：`assignee`、`brief`、`ids`、`open`、`project_id`、`status`、`thread`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400
- 成功回（JSON）：

```text
array
  []: object
    assignee: null | string
    audit_revision: number
    blocked_by: null
    brain: null | string
    commit_hash: null
    completed_at: null
    created_at: string
    created_by: string
    delivery_flow: null | object
      after_merge: object
        who: string
        workspace: null | string
      at: string
      merge: object
        who: string
        workspace: string
      review: object
        who: string
        workspace: null | string
      source: string
    description: null | string
    files_changed: null
    frozen: number
    git_branch: null
    id: string
    needs_restart: number
    parent_order_id: null
    pause_reason: null
    priority: number
    project_id: null | string
    repo: null | string
    status: string
    thread: null | string
    timeline: string
    title: string
    updated_at: string
```

**limit、cursor、ids、open、thread 都不带**

- 查询参数：`assignee`、`brief`、`project_id`、`status`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401
- 成功回：这种读法不录回包样子

### `GET /api/v1/orders/:id`

工单详情；通过前重读一次单

- 路径参数：`id`
- 查询参数：`full`、`logs_cursor`、`since`、`timeline_cursor`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401、403、404
- 成功回（JSON）：

```text
object
  allow_metered: boolean
  assignee: null | string
  audit_revision: number
  blocked_by: null | string
  brain: null | object
    effort: string
    model: string
    permissions: string
    provider: string
    runner: string
  commit_hash: null | string
  completed_at: null
  created_at: string
  created_by: string
  delivery_flow: null | object
    after_merge: object
      who: string
      workspace: null | string
    at: string
    merge: object
      who: string
      workspace: string
    review: object
      who: string
      workspace: null | string
    source: string
  description: null | string
  files_changed: null | string
  frozen: number
  git_branch: null | string
  id: string
  logs: array
    []: object
      action: string
      agent_name: string
      detail: string
      id: number
      ts: string
      work_order_id: string
  logs_count: number
  logs_cursor: null | string
  needs_restart: number
  parent_order_id: null
  pause_reason: null | string
  priority: number
  project_id: null | string
  repo: null | string
  revisions: array
    []: object
      audit_revision: number
      commit_hash: null | string
      files_changed: null | string
      frozen_at: string
      frozen_by: string
      git_branch: null | string
      order_id: string
  status: string
  thread: null | string
  timeline: array
    []: object
      actor: string
      cancelled: boolean
      comment: string
      delivery_flow: string
      delivery_forced: object
        problems: array
          []: object
            line: string
            why: string
        reason: string
      from: string
      git_branch: string
      status: string
      ts: string
  timeline_count: number
  timeline_cursor: null | string
  title: string
  updated_at: string
```

### `POST /api/v1/orders/:id/accept`

submitted 状态时点「通过」先发的那一下

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  actor: string
```

- 测试里见过的出错状态码：400、401、403、404、409、502
- 成功回（JSON）：

```text
object
  from: string
  frozen: object
    audit_revision: number
    snapshot: object
      audit_revision: number
      commit_hash: null | string
      files_changed: null | string
      frozen_at: string
      frozen_by: string
      git_branch: null | string
      order_id: string
  ok: boolean
  order: object
    assignee: string
    audit_revision: number
    blocked_by: null
    brain: null
    commit_hash: null | string
    completed_at: null
    created_at: string
    created_by: string
    delivery_flow: null | string
    description: null | string
    files_changed: null | string
    frozen: number
    git_branch: null | string
    id: string
    needs_restart: number
    parent_order_id: null
    pause_reason: null
    priority: number
    project_id: null | string
    repo: null | string
    status: string
    thread: null | string
    timeline: string
    title: string
    updated_at: string
  original: object
    actor: string
  to: string
```

### `POST /api/v1/orders/:id/transition`

通过 accepted 或退回 rejected

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  actor: string
  audit_revision: number
  cancelled: boolean
  comment: string
  commit_hash: string
  delivery: object
    handled_to: string
    repos: array
      []: object
        base: string
        head: string
        name: string
    tier: string
    types: array
      []: string
  force_reason: string
  git_branch: string
  to_status: string
```

- 测试里见过的出错状态码：400、401、403、409、500
- 成功回（JSON）：

```text
object
  assignee: null | string
  audit_revision: number
  blockedSkipped: array
    []: string
  blocked_by: null
  brain: null
  commit_hash: null | string
  commit_verify: null | object
    commit: string
    files: array
      []: string
    reason: string
    repo: string
    verified: boolean
  completed_at: null
  created_at: string
  created_by: string
  delivery_flow: null | string
  description: null
  files_changed: null | string
  frozen: number
  git_branch: null | string
  id: string
  needs_restart: number
  ok: boolean
  original: object
    actor: string
    to_status: string
  parent_order_id: null
  pause_reason: null
  priority: number
  project_id: null | string
  repo: null | string
  status: string
  thread: null | string
  timeline: string
  title: string
  updated_at: string
```

### `GET /api/v1/orders/meta/states`

工单栏状态筛选下拉

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  states: array
    []: string
```

## project-tree

### `GET /api/v1/project-tree/projects/:project/documents/:document`

文件页读项目文档（功能地图、架构图）

- 路径参数：`project`、`document`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403、404
- 成功回（JSON）：

```text
object
  document: object
    confirmation: object
      confirmedAt: null | string
      confirmedBy: null | string
      state: string
    contentHash: string
    markdown: string
    modifiedAt: string
    name: string
    project: string
```

### `GET /api/v1/project-tree/projects`

文件页「项目」目录的项目摘要

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  projects: array
    []: object
      hasFeatureMap: boolean
      modifiedAt: string
      name: string
```

## phone

### `GET /api/v1/phone/offers`

手机回前台时查有没有电脑发来的直连卡

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  offers: array
    []: object
      code: string
      deviceName: string
      expiresAt: string
      id: string
      residenceDevice: null | string
      url: string
```

### `DELETE /api/v1/phone/offers/:id`

手机上点「忽略」或连上后清卡

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、404
- 成功回：空回包，状态码 204，内容类型 null

### `POST /api/v1/phone/pair`

拿配对码换钥匙（不带钥匙）；码缺、错、过期、用过都回 401；正文不是合法 JSON 或超过大小上限时，全局解析层先回 400（不是这个口子自己回的）

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  code: string
  name: string
```

- 测试里见过的出错状态码：400、401
- 成功回（JSON）：

```text
object
  phone: object
    createdAt: string
    homePhoneId: null | string
    id: string
    name: string
    origin: null | string
  token: string
```

### `DELETE /api/v1/phone/push`

手机设置里关推送

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403
- 成功回：空回包，状态码 204，内容类型 null

### `GET /api/v1/phone/push`

手机设置里读推送状态

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403
- 成功回（JSON）：

```text
object
  enabled: boolean
  publicKey: string
```

### `PUT /api/v1/phone/push`

手机设置里开推送

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  contact: string
  subscription: object
    endpoint: string
    keys: object
      auth: string
      p256dh: string
```

- 测试里见过的出错状态码：400、401
- 成功回：空回包，状态码 204，内容类型 null

### `PUT /api/v1/phone/push/webhook`

自建前端登记推送接收地址并换签名密钥

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  url: string
```

- 测试里见过的出错状态码：400、401、403、503
- 成功回（JSON）：

```text
object
  secret: string
  url: string
```

### `GET /api/v1/phone/push/webhook`

自建前端读自己的推送接收地址

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403
- 成功回（JSON）：

```text
object
  url: null | string
```

### `DELETE /api/v1/phone/push/webhook`

自建前端删除自己的推送接收地址

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403、503
- 成功回：空回包，状态码 204，内容类型 null

## preview

### `POST /api/v1/preview`

在手机文件页打开 .html 的网页预览

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  location: string
  path: string
```

- 测试里见过的出错状态码：401、403、404、413、415
- 成功回（JSON）：

```text
object
  expiresAt: string
  url: string
```

## profile

### `GET /api/v1/profile`

读她的名字头像资料

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403、500
- 成功回（JSON）：

```text
object
  avatarRevision: null | string
  name: string
  version: string
```

### `GET /api/v1/profile/avatar`

读她的头像图

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403、404
- 成功回：文件内容，状态码 200，内容类型 image/png

### `PUT /api/v1/profile/avatar`

手机设置或聊天里换她自己的头像

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401、403
- 成功回（JSON）：

```text
object
  avatarRevision: string
  name: string
  version: string
```

### `PUT /api/v1/profile/name`

手机设置里改她的名字

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  name: string
```

- 测试里见过的出错状态码：400、401、403
- 成功回（JSON）：

```text
object
  avatarRevision: null | string
  name: string
  version: string
```

## projects

### `GET /api/v1/projects`

看板项目栏、项目卡名称、侧栏项目列表

- 路径参数：无
- 查询参数：`archived`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、409
- 成功回（JSON）：

```text
array
  []: object
    archived: boolean
    description: string
    folder: string
    id: string
    name: string
    prefix: string
    repos: array | null
      []: string
```

## side-windows

### `GET /api/v1/side-windows`

读副窗列表

- 路径参数：无
- 查询参数：`collected`、`cursor`、`ids`、`limit`、`thread`、`thread[x]`、`workspace`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401
- 成功回（JSON）：

```text
object
  nextCursor: null | string
  queued: array
    []: object
      count: number
      parent: string
      since: string
      thread: string
      workspace: string
  sides: array
    []: object
      brain: object
        account: string
        model: null | string
        provider: null | string
        runner: string
      displayName: string
      effort: null | string
      id: string
      mouseName: string
      side: object
        branch: string
        collected: boolean
        collectedAt: number
        parent: null | string
        parentThread: string
        reported: object
          logs: array
          orders: array
            []: string
        resume: string
      workspace: string
  workspaces: array
    []: object
      awake: number
      collectedCount: number
      limit: number
      workspace: string
```

## threads

### `GET /api/v1/threads`

看板「线」栏、项目卡线数、侧栏线列表

- 路径参数：无
- `map_item` 可能是数字也可能是字符串，当不透明值、比较时转成字符串。
- 查询参数：`archived`、`counts`、`cursor`、`kind`、`limit`、`mapped`、`owner`、`parent`、`project`、`space`、`space[0]`、`space[]`、`status`、`thread`、`ui`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401、403、502
- 成功回（JSON）：

```text
array | object
  counts: array
    []: object
      building: number
      discussing_main: number
      lines: number
      project: string
  nextCursor: null | string
  threads: array
    []: object
      archived: boolean
      archived_at: null | string
      blocked_by: string
      created_at: null | string
      design_doc: string
      goal: string
      goal_head: string
      holder: string
      kind: string
      map_item: number | string
      name: string
      needs_human: string
      next: string
      owner: string
      parent: string
      prev: null
      progress: object
        current_idx: null | number
        done: number
        total: number
      project: string
      settled: string
      snapshot: string
      space: string
      status: string
      updated_at: null | string
  []: object
    archived: boolean
    archived_at: null | string
    blocked_by: string
    branches: array
      []: object
        holder: string
        name: string
        progress: object
          done: number
          total: number
        status: string
    created_at: null | string
    design_doc: string
    discussion_log: array
      []: object
        date: string
        phase: string
        what: string
        who: string
    extra: object
      preserved: boolean
    goal: string
    goal_head: string
    holder: string
    kind: string
    log: array
    map_item: number | string
    name: string
    needs_human: string
    next: string
    owner: string
    parent: string
    pending_owner: string
    plan: array
      []: object
        done: boolean
        idx: number
        order: string
        order_id: string
        text: string
    prev: null | string
    progress: object
      current_idx: null | number
      done: number
      total: number
    project: string
    settled: string
    snapshot: string
    source: string
    space: string
    status: string
    updated_at: null | string
```

### `GET /api/v1/threads/:name`

线详情、更早日志、讨论卡

- 路径参数：`name`
- 查询参数：`discussion`、`discussion_cursor`、`log`、`log_cursor`、`paged`、`part`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401、403、404、502
- 成功回（JSON）：

```text
object
  archived: boolean
  archived_at: null | string
  asks: array
    []: object
      asked_at: string
      asked_at_estimated: boolean
      asked_by: string
      asker: object
        name: string
        window: string
      can_dismiss: boolean
      closed: null
      id: number
      order_id: null | string
      project: string
      reply: null
      state: string
      text: string
      thread: string
  blocked_by: string
  branches: array
    []: object
      holder: string
      name: string
      progress: object
        current_idx: null
        done: number
        total: number
      status: string
  created_at: null | string
  design_doc: string
  discussion_cursor: null | string
  discussion_log: array
    []: object
      at: string
      date: string
      id: number
      phase: string
      what: string
      who: string
  discussion_log_count: number
  extra: object
    preserved: boolean
  goal: string
  holder: string
  kind: string
  log: array
    []: object
      at: string
      date: string
      id: number
      phase: string
      what: string
      who: string
  log_count: number
  log_cursor: null | string
  map_item: number | string
  name: string
  needs_human: string
  next: string
  orders: array
    []: object
      id: string
      n: number
      status: string
      title: string
  owner: string
  parent: string
  plan: array
    []: object
      done: boolean
      idx: number
      order: string
      order_id: null | string
      text: string
  prev: null
  progress: object
    current_idx: null | number
    done: number
    total: number
  project: string
  settled: string
  snapshot: string
  source: string
  space: string
  status: string
  updated_at: null | string
```

## usage

### `GET /api/v1/usage`

设备用量页（按小机、按型号）

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  by: string
  from: string
  groups: array
  to: string
```

### `GET /api/v1/usage/balances`

用量页 API 栏的余额

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回：回包样子还没录到

### `GET /api/v1/usage/rows`

用量页 API 按次详情

- 路径参数：无
- 查询参数：`limit`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  nextCursor: null
  rows: array
```

## workspace-archives

### `GET /api/v1/workspace-archives`

手机设置页「已归档的工作区」列表

- 路径参数：无
- 查询参数：`cursor`、`limit`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401
- 成功回（JSON）：

```text
object
  archives: array
    []: object
      active: boolean
      archivedAt: string
      avatarSkipped: boolean
      id: string
      mouseName: string
      restoredAt: null
      unreadable: boolean
      windowCount: number
      workDir: string
      workDirExists: boolean
      workspaceId: string
      workspaceName: string
  nextCursor: null | string
```

### `POST /api/v1/workspace-archives/:id/restore`

手机设置页恢复已归档工作区

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、409、422、500
- 成功回（JSON）：

```text
object
  archive: object
    active: boolean
    archivedAt: string
    avatarSkipped: boolean
    id: string
    mouseName: string
    restoredAt: string
    windowCount: number
    workDir: string
    workDirExists: boolean
    workspaceId: string
    workspaceName: string
  workspace: object
    companion: boolean
    defaultCompactKind: string
    displayName: string
    homeIdentity: object
      aliases: array
        []: string
      id: string
      name: string
    id: string
    lockedMouse: null
    mouseName: string
    windows: array
      []: string
    workDir: string
```

## workspaces

### `GET /api/v1/workspaces`

小机列表按工作区分组

- 路径参数：无
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401
- 成功回（JSON）：

```text
object
  workspaces: array
    []: object
      activeMain: null | string
      companion: boolean
      conversationRelay: object
        content: string
        enabled: boolean
      defaultCompactKind: string
      displayName: string
      homeIdentity: object
        aliases: array
          []: string
        id: string
        name: string
      id: string
      lockedMouse: null | string
      mouseName: string
      sideLimit: number
      windows: array
        []: string
      workDir: string
```

### `PATCH /api/v1/workspaces/:id`

工作区设置里改名、鼠名、陪伴开关

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  companion: boolean
  conversationRelay: object
    content: string
    enabled: boolean
  displayName: string
  mouseName: string
```

- 测试里见过的出错状态码：400、401、404、409
- 成功回（JSON）：

```text
object
  workspace: object
    activeMain: null | string
    companion: boolean
    conversationRelay: object
      content: string
      enabled: boolean
    defaultCompactKind: string
    displayName: string
    homeIdentity: object
      aliases: array
        []: string
      id: string
      name: string
    id: string
    lockedMouse: null | string
    mouseName: string
    windows: array
      []: string
    workDir: string
```

### `POST /api/v1/workspaces/:id/archive`

工作区设置「数据管理」里归档整个工作区（有确认框）

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、404、409、500
- 成功回（JSON）：

```text
object
  archive: object
    active: boolean
    archivedAt: string
    avatarSkipped: boolean
    id: string
    mouseName: string
    restoredAt: null
    windowCount: number
    workDir: string
    workDirExists: boolean
    workspaceId: string
    workspaceName: string
```

### `GET /api/v1/workspaces/:id/docs`

工作区设置「系统提示词」页读五份说明书状态

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：401、403、404、409
- 成功回（JSON）：

```text
object
  baseSource: string
  docs: object
    agents: object
      bytes: null | number
      empty: boolean | null
      exists: boolean
      file: string
      key: string
      readable: boolean | null
      regular: boolean | null
      state: string
      symlink: boolean
      tooLarge: boolean
    base: object
      bytes: null | number
      empty: boolean | null
      exists: boolean
      file: string
      key: string
      readable: boolean | null
      regular: boolean | null
      state: string
      symlink: boolean
      tooLarge: boolean
    claude: object
      bytes: null | number
      empty: boolean | null
      exists: boolean
      file: string
      key: string
      pointer: boolean
      readable: boolean | null
      regular: boolean | null
      state: string
      symlink: boolean
      tooLarge: boolean
    mainAgent: object
      bytes: null | number
      empty: boolean | null
      exists: boolean
      file: string
      key: string
      readable: boolean | null
      regular: boolean | null
      state: string
      symlink: boolean
      tooLarge: boolean
    system: object
      bytes: null | number
      empty: boolean | null
      exists: boolean
      file: string
      key: string
      readable: boolean | null
      regular: boolean | null
      state: string
      symlink: boolean
      tooLarge: boolean
    user: object
      bytes: null | number
      empty: boolean | null
      exists: boolean
      file: string
      key: string
      readable: boolean | null
      regular: boolean | null
      state: string
      symlink: boolean
      tooLarge: boolean
  mainAgent: object
    name: string
    workspace: string
  mainAgentInclude: boolean | null
  mainAgentSource: string
  usesClaude: boolean
```

### `GET /api/v1/workspaces/:id/docs-sync`

工作区设置里两台设备说明书不一致的提示

- 路径参数：`id`
- 查询参数：`extra`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401
- 成功回（JSON）：

```text
object
  conflicts: array
    []: object
      homeDevice: null | string
      homeModifiedAt: string
      homeSha: string
      localModifiedAt: string
      localSha: string
      path: string
  connected: boolean
  enabled: boolean | null
  error: null | string
  issues: array
  lastSyncedAt: null | string
  total: number
  truncated: boolean
```

### `DELETE /api/v1/workspaces/:id/docs/:key`

手机上清空 SP 三段/CLAUDE.md/AGENTS.md（点保存才发）

- 路径参数：`id`、`key`
- 查询参数：测试里没带过
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401、403、404、409、422、500
- 成功回（JSON）：

```text
object
  backedUp: null | string
  deleted: boolean
  file: string
  key: string
```

### `GET /api/v1/workspaces/:id/docs/:key`

手机上打开某份说明书编辑器读正文

- 路径参数：`id`、`key`
- 查询参数：`source`
- JSON 正文：测试里没带过
- 测试里见过的出错状态码：400、401、403、404、409、413、422
- 成功回（JSON）：

```text
object
  bytes: number
  content: string
  file: string
  key: string
  source: string
```

### `PUT /api/v1/workspaces/:id/docs/:key`

手机上改写/覆盖说明书并保存

- 路径参数：`id`、`key`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  content: string
  include: boolean
```

- 测试里见过的出错状态码：400、401、403、404、409、413、422、500
- 成功回（JSON）：

```text
object
  backedUp: null | string
  bytes: number
  created: boolean
  file: string
  include: boolean
  key: string
```

### `PUT /api/v1/workspaces/:id/side-limit`

工作区设置「副窗设置」里副窗上限加减

- 路径参数：`id`
- 查询参数：测试里没带过
- JSON 正文：

```text
object
  limit: number
```

- 测试里见过的出错状态码：400、401、403、404、409
- 成功回（JSON）：

```text
object
  awake: number
  collectedCount: number
  limit: number
  workspace: string
```

## 实时流事件

`GET /api/v1/agents/events` 上承诺不改的事件。**表外的 type、行里没列的字段一律可能变**，拿到了别依赖它。

事件表自己的说明（原样）：

> /api/v1/agents/events 上承诺不改的事件。表里没有的 type、行里没列的字段一律可能变。
> 格式：type<TAB>phase<TAB>required<TAB>optional<TAB>missing<TAB>note
> required/optional 是逗号分隔的 字段名:类型；类型只认 string/number/boolean/object/array/null/any；没有写 -。
> missing 是 该行缺这段的牌子（Brand:Claude 或 Brand:pi），都发就写 -。
> 信封：state、chunk、thinking、tool、approval、approval:resolved、reply、error 另带 windowId、seq、ts；hello、stale、turn 是连接框，字段见各行。
> phase 只对 thinking / tool 有值，其余写 -。窗口事件里 turnId、group、background、showReply 等控制字段不在承诺内。

| 事件 | 阶段 | 一定有的字段 | 可能有的字段 | 哪家不发 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `hello` | — | `server` string、`seq` number、`reset` boolean | — | — | 连接建立那一刻的切点。server 不对、since 没带或不是非负整数、或 since 大于这一条的 seq 时 reset=true，客户端整份重置，并给每扇正在跑一轮的窗口补一条 turn；同一个 server、since 合法时 reset=false，从 since 的下一条开始补。 |
| `stale` | — | `windowId` string、`turn` any | — | — | 同一个 server、since 合法时，某扇窗口在 since 之后的事件已被挤出缓冲：连接不整份重置（hello.reset=false），这扇窗口先收一条 stale，它到 hello.seq 为止的事件不再补，客户端按 stale 带的 turn 重置这一扇窗口；别的窗口照常补。turn 是该窗口当前轮快照，那扇窗口没有在跑的轮时是 null（不是对象）。 |
| `turn` | — | `windowId` string、`turn` object | — | — | 连上时已有窗口正在跑一轮，先补它的当前轮快照；turn 内部结构不承诺。 |
| `state` | — | `state` string | — | — | 窗口状态：idle/busy/waiting_model/waiting_approval/error 等。 |
| `chunk` | — | `text` string | `turnId` string | — | 流式正文的一段（内部 type 叫 delta，v1 里是 chunk）。 |
| `thinking` | start | `id` string、`startedAt` number | `turnId` string | — | 思考开始。id 形如 thought-N。 |
| `thinking` | delta | `id` string、`text` string | `turnId` string | — | 思考正文增量。 |
| `thinking` | end | `id` string、`durationMs` number | `turnId` string | — | 思考结束。 |
| `tool` | start | `id` string、`name` string、`input` string | `display` object | — | 工具开始。input 截到 300；display 是给界面的友好名/文件名，可有可无。 |
| `tool` | update | `id` string、`name` string、`output` string | — | Claude | 工具执行中的输出增量，output 截到 2000；name 与同一 id 的 start 相同（end 可能更准，以 end 为准）。Claude 没有 update 段。 |
| `tool` | end | `id` string、`output` string、`isError` boolean | `name` string | — | 工具结束，output 截到 2000。pi 的 MCP 代理调用到 end 才拿到规范名，可能跟 start / update 不同，以 end 为准。Claude 续跑没见 start 时 name 可能没有，按 id 对 start 补。 |
| `approval` | — | `requestId` string、`tool` string、`source` string | `title` string、`input` string、`server` string | — | 等用户确认：某工具要先批准。source 目前是 builtin 或 mcp；input 是截到 1000 的 JSON 文本，server 只有 MCP 带。 |
| `approval:resolved` | — | `requestId` string、`decision` string | — | — | 确认已处理。decision=allow/allow_session/deny/cancelled 等。 |
| `reply` | — | `text` string | `attachments` array、`turn` object、`incomplete` boolean | — | 这一轮的回话正文；turn 是整轮快照，内部不承诺。 |
| `error` | — | — | `reported` boolean、`text` string | — | 出错。reported=true 表示另处已报（此时不带 text），否则带一句 text。 |

## 测试里没发过请求的口子

- `GET /api/meeting-requests/resolved`

## 回包样子还没录到的口子

- `POST /api/board/thread/forward`
- `POST /api/board/thread/side-window`
- `POST /api/home-group/chat`
- `GET /api/meeting-requests/resolved`
- `GET /api/usage/balances`
