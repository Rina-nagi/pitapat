#!/usr/bin/env node
// server.js — assembly only. Every rule lives in src/lib; this file just wires it up.
const express = require('express');
const http = require('http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const configLoader = require('./config');
const { open } = require('./db');
const { prepareProjects } = require('./lib/project-migration');
const createProjectDiscovery = require('./lib/project-discovery');
const { createArchive } = require('./lib/archive');
const { buildIdentity } = require('./lib/identity'), { createRosterStore } = require('./lib/roster-store');
const { WorkspaceRules } = require('./lib/workspace');
const { GroupHub } = require('./lib/group-hub');
const { AgentManager } = require('./lib/agent-manager'), { sessionShutdownFailure } = require('./lib/session-save');
const QuotaStore = require('./lib/QuotaStore');
const { kimiQuota } = require('./lib/kimi-quota');
const { codexQuota } = require('./lib/codex-quota');
const { ProviderBalance } = require('./lib/provider-balance');
const { removeLegacyGeneratedFiles } = require('./lib/McpConfig');
const TelegramConfig = require('./lib/telegram-config');
const TelegramBotBridge = require('./lib/telegram-bot-bridge');
const HomeBridge = require('./lib/HomeBridge');
const HomeGroupSettings = require('./lib/HomeGroupSettings');
const GroupNames = require('./lib/GroupNames');
const { createDispatcher } = require('./lib/dispatch');
const { MeetingService } = require('./lib/meeting-service');
const { createNudger } = require('./lib/nudge');
const createLifetick = require('./lib/lifetick');
const createWatchdogFollowup = require('./lib/watchdog-followup');
const { createThreadWatchStore } = require('./lib/thread-watch-store');
const { createThreadWatcher } = require('./lib/thread-watcher');
const { createSideThreads } = require('./lib/side-threads');
const { createNotifier } = require('./lib/notify');
const { ScopedTokenRegistry, readTokenFile, tokenMatches } = require('./lib/require-token');
const { installShutdownRoute, runOnce } = require('./lib/shutdown-request');
const createDeviceAccess = require('./lib/createDeviceAccess');
const createErrorFallback = require('./lib/error-fallback');
const { loadServerManifest } = require('./lib/server-manifest');
const { prepareStartupSeats, fillStartupAvatars } = require('./lib/startup-seats');
const { ensureStandaloneConfig } = require('./lib/standalone-config');
const { ensureServerToken } = require('./lib/server-token');
const { assertNoActiveDesktopBackend, assertNoActiveServer, claimStartup, removeRuntime, serverHome, signDesktopServer, waitForListening, writeRuntime } = require('./lib/server-runtime');
const BrowserCommandClient = require('./lib/BrowserCommandClient');
const BrowserMcp = require('./lib/BrowserMcp');
const ImageGeneration = require('./lib/ImageGeneration');
const FileBrowser = require('./lib/file-browser');
const ResidentServices = require('./lib/ResidentServices');
const { createAttachmentsRouter } = require('./routes/attachments');
const { createGroupRouter } = require('./routes/group');
const { createHomeGroupRouter } = require('./routes/home-group');
const { createHomeDataRouter } = require('./routes/home-data');
const { createThreadWatchesRouter } = require('./routes/thread-watches');
const { createOrdersRouter } = require('./routes/orders');
const { createProjectsRouter } = require('./routes/projects');
const { createAgentsRouter } = require('./routes/agents');
const { createMeetingsRouter } = require('./routes/meetings');
const { createThreadsRouter } = require('./routes/threads');
const { createMapItemsRouter } = require('./routes/map-items');
const { createAsksRouter } = require('./routes/asks');
const { createOrderHold } = require('./lib/order-hold');
const { createThreadAsks } = require('./lib/thread-asks');
const { createMainAgent } = require('./lib/main-agent');
const { isCancelClose } = require('./lib/order-state-machine');
const { createBrowserMcpRouter } = require('./routes/browser-mcp');
const { createImageMcpRouter } = require('./routes/image-mcp');
const { createReplyAttachmentMcpRouter } = require('./routes/reply-attachment-mcp');
const { createCrewMcpRouter } = require('./routes/crew-mcp');
const { createTodoMcpRouter } = require('./routes/todo-mcp');
const { createProjectDocumentsRouter } = require('./routes/project-documents');
const { createFilesRouter } = require('./routes/files');
const { createServicesRouter } = require('./routes/services');
const { createHealthRouter } = require('./routes/health');
const { createPreviewRouter } = require('./routes/preview');
const PreviewLinks = require('./lib/preview-links');
const { createLogsRouter } = require('./routes/logs');
const { createUsageRouter } = require('./routes/usage');
const { createQuotaRouter } = require('./routes/quota');
const { createLoginRouter } = require('./routes/login');
const { createPhoneRouter } = require('./routes/phone');
const { createMobileRouter } = require('./routes/mobile');
const { createProfileRouter } = require('./routes/profile');
const { UsageLedger } = require('./lib/usage-ledger');
const { createPhoneDoor } = require('./lib/phone-door');
const { LogBook, createSay, createAskSay } = require('./lib/logbook');
const { createRemoteBridge } = require('./ws/remote-bridge');
const PiLogin = require('./lib/PiLogin');
const { createClaudeLoginRuntime, createLoginService } = require('./lib/claude-login-runtime');
const { APP_PI_ENV, PiPackage } = require('./lib/PiPackage');
const ConversationArchive = require('../kit/core/conversationArchive/ConversationArchive');
const ConversationRepository = require('./lib/ConversationRepository');
const conversationOrigins = require('./lib/conversationOrigins');
const MemoryLibrary = require('./lib/memory-library');
const createMemoryRouter = require('./routes/memory');
const { REQUEST_BYTES: JSON_BODY_LIMIT, REQUEST_TOO_LARGE } = require('./lib/dm-attachments');
const SERVER_PACKAGE = path.join(__dirname, '..', 'package.json');
const WORKSPACE_ROOT = path.join(os.homedir(), 'mousecrew');

// 这个家（后台版默认的数据目录、桌面 App 立牌子的地方）不在就建：Windows 上走私有文件
// 那道门，别处照旧；已经有了就放着，里面的别的文件 ⛔ 碰。
function prepareServerHome(directory) {
  if (process.platform !== 'win32') return fs.mkdirSync(directory, { recursive: true });
  require('../kit/core/private-file/getWindowsPrivateFiles')().createDirectory(directory);
}
function build({ config, agents, roster = agents, agentsFile = null, seatsWarnings = [] }, deps = {}) {
  const serverManifest = loadServerManifest(SERVER_PACKAGE),
    apiV1 = require('./lib/api-v1').createApiV1(deps.apiV1RoutesFile);
  const serverStartedAt = new Date().toISOString();
  for (const cfg of agents) {
    if (cfg.transport === 'local' && typeof cfg.workDir === 'string' && cfg.workDir) {
      removeLegacyGeneratedFiles(cfg);
    }
  }
  const store = open(config.dbPath);
  const watchStore = createThreadWatchStore({ store });
  const logbook = new LogBook(path.dirname(config.dbPath), { mirror: true });
  const { phoneKeys, phonePush, offers: phoneOffers, crossOrigin: phoneCrossOrigin } = createPhoneDoor({
    config, logbook, privateFiles: deps.privateFiles, phonePush: deps.phonePush,
  });
  const { claudeLogin, loginExpiry } = createClaudeLoginRuntime({
    claudeLogin: deps.claudeLogin, loginExpiry: deps.loginExpiry, phonePush, logbook,
  });
  for (const warning of seatsWarnings) {
    logbook.append({ ...warning, level: warning.level || 'warn', kind: warning.kind || 'seats' }, { mirror: false });
  }
  const archive = createArchive(config.archivePath, { logbook }),
    mouseBodies = new (require('./lib/mouse-bodies'))({ file: path.join(path.dirname(config.dbPath), 'mouse-bodies.json'),
      workspaces: () => config.workspaces || [], bindings: () => readDeviceBindings(), writeBinding: (id, binding) => deviceBindings.write(id, binding), say: createSay({ logbook, kind: 'mouse-bodies' }) }),
    mouseFiles = new (require('./lib/mouse-files'))({ directory: path.dirname(config.dbPath), bodies: mouseBodies,
      docFiles: require('./lib/workspace-docs').DOC_FILES, docLimit: require('./lib/workspace-docs').DOC_LIMIT,
      say: createSay({ logbook, kind: 'mouse-files' }) }),
    homeFilesSync = new (require('./lib/home-files-sync'))({ workspaces: () => config.workspaces || [], bodies: mouseBodies,
      files: mouseFiles, getBridge: () => homeBridge }),
    deviceCommands = new (require('./lib/device-commands'))({ directory: path.dirname(config.dbPath),
      bindings: () => readDeviceBindings(), say: createSay({ logbook, kind: 'device-commands' }) });
  const identity = buildIdentity(agents, () => config.workspaces || [], mouseBodies, store);
  const workspace = new WorkspaceRules(agents, () => config.workspaces || []);
  const notifier = createNotifier(config.notify, { logbook });
  const hub = new GroupHub({ store, archive, identity, getManager: () => manager, channel: config.groupChannel || 'group' });
  const { documents: projectDocuments, registry: projectRegistry } = prepareProjects({
    store,
    dataDir: path.dirname(config.dbPath),
    projectsDir: config.projectsDir || path.join(os.homedir(), 'mousecrew', 'projects'),
    configured: config.projects || [], publishChange: data => hub.broadcast(data),
    log: text => logbook.append({ level: 'warn', kind: 'projects', text }),
    homeBridge: config.homeBridge, workspaceRoot: config.workspaceRoot,
  });
  // The only delegated name is the token window's workspace owner, read from the live roster.
  const scopedTokens = new ScopedTokenRegistry({ parentOf: (agent) => manager.get(agent)?.workspaceIdentity?.id || manager.get(agent)?.workspace || null });
  const manager = new AgentManager(agents, {
    dataDir: path.dirname(config.dbPath), store,
    logbook,
    quotaStore: new QuotaStore(path.dirname(config.dbPath), { logbook }),
    kimiQuota: deps.kimiQuota || kimiQuota,
    codexQuota: deps.codexQuota || codexQuota,
    ...(deps.shellSpawn ? { shellSpawn: deps.shellSpawn } : {}),
    scopedTokens,
    loginExpiry, homeFilesSync, identity, relayCommands: deviceCommands,
    startFailureLimit: config.homeBridge ? 0 : 3,
    homeKind: config.homeBridge ? config.homeBridge.kind : null, getMemory: () => memory, getHomeBridge: () => homeBridge,
    getRelayHandoffs: () => agentsRouter.relayHandoffs, archiveLocality: require('./lib/archive-locality'),
  });
  const { discoveryConsent, projectCandidates } = createProjectDiscovery({ config, manager, projects: projectRegistry, logbook, deps });
  // 窗口名册的权威在 manager（运行时新建/改名/归档都进 registry）——files 的附件位置必须读活的，
  // 和旧附件口（agents.js /api/agent/:id/attachment 用 manager.get）认同一个名册，不接启动时数组。
  const files = FileBrowser.fromConfig(config, () => manager.list());
  const residentServices = deps.residentServices || new ResidentServices({ directory: path.dirname(config.dbPath), logbook });
  const previews = deps.previews || new PreviewLinks();
  const conversationArchive = new ConversationArchive({
    directory: path.join(path.dirname(config.dbPath), 'archive'),
    repository: new ConversationRepository(store),
    getOrigins: () => conversationOrigins({ dataDir: path.dirname(config.dbPath),
      windows: manager.list(), workspaces: config.workspaces || [], bindings: readDeviceBindings() }),
    onReport: (level, text) => logbook.append({ level, kind: 'conversation-archive', text }),
  });
  manager.on('flow', (event) => logbook.recordFlow(event));
  const memory = new MemoryLibrary({ store, archive: conversationArchive, tokenFile: config.tokenFile, say: createSay({ logbook, kind: 'memory-vectors' }) });
  manager.on('log', (event) => logbook.recordAgentLog(event));
  // One row per model call, append-only. The only writer of the table.
  const usageLedger = new UsageLedger(store.db);
  manager.on('usage', (row) => usageLedger.record(row));
  const telegramConfig = new TelegramConfig(config.telegramFile);
  const telegram = deps.telegram || new TelegramBotBridge({
    config: telegramConfig,
    isWindow: id => manager.get(id)?.transport === 'local',
    logbook,
  });
  const homeGroupSettings = new HomeGroupSettings(path.dirname(config.dbPath)),
    rosterStore = createRosterStore({ manager, identity, workspace, config, roster, agentsFile });
  const homeBridge = config.homeBridge ? new HomeBridge({
    config: config.homeBridge, heartbeatConfig: config.homeHeartbeat,
    manager, directory: path.dirname(config.dbPath), logbook, groupSettings: homeGroupSettings, getMemoryRecall: () => memoryRecall,
    commandHandlers: deps.commandHandlers ?? require('./lib/home-command-handlers')({ workspaces: () => config.workspaces || [],
      config, rosterStore, manager, validateConfig: configLoader.validateAgents, homeFilesSync, say: createSay({ logbook, kind: 'mouse-copy' }) }),
  }) : null;
  const dispatcher = createDispatcher({ manager, identity, hub, workspace, config, logbook, homeGroupSettings });
  const sideThreads = createSideThreads({ store, homeBridge, threadReads: require('./lib/thread-reads').createThreadReads({ store }) });
  const threadWatcher = createThreadWatcher({ watches: watchStore, threads: sideThreads,
    manager, dispatcher, homeBridge, say: createSay({ logbook, kind: 'thread-watch' }) });
  const meetings = new MeetingService({
    store, identity, manager, dispatcher,
    meetingsDir: path.resolve(config.meetingsDir || path.join(os.homedir(), 'mousecrew', '.meetings')),
    now: () => new Date(),
    idFactory: () => crypto.randomUUID(),
    publishRequest: data => hub.broadcast(data),
    logbook,
  });
  const lifetick = createLifetick({ manager, clock: deps.lifetickClock, logbook });
  const watchdogFollowup = createWatchdogFollowup({ manager, logbook });
  const nudger = createNudger({ store, identity, notifier, config, workspace, logbook });
  const { gate, mount: mountDeviceAccess, deviceNameForKey, readDeviceBindings, deviceBindings, readLocalDeviceNames } = createDeviceAccess({ tokenFile: config.tokenFile, dataDir: path.dirname(config.dbPath), logbook, scopedTokens, phoneKeys, manager, privateFiles: deps.privateFiles }),
    mouseOrigins = new (require('./lib/mouse-bodies-origin'))({ bodies: mouseBodies, store, archive: conversationArchive, memory,
      say: createSay({ logbook, kind: 'mouse-bodies-origin' }) });
  // Express wants (req,res,next); the guard answers true/false and has already written
  // the 401 when it says no.
  const requireToken = (req, res, next) => {
    if (gate(req, res, new URL(req.originalUrl || req.url, 'http://localhost').pathname)) { Object.assign(req, { deviceBindings: readDeviceBindings, deviceLocalNames: readLocalDeviceNames, mouseBodies }); next(); }
  };
  const pi = deps.pi || new PiLogin({ source: new PiPackage({ appContext: Boolean(deps.parentPort) }), catalogOptions: { say: createSay({ logbook, kind: 'model-catalog' }) }, localMagpie: deps.localMagpie ?? true });
  const login = deps.login || createLoginService({
    pi, claudeLogin, loginExpiry, manager,
    claudeAccountsDir: config.claudeAccountsDir,
    connection: deps.loginConnection || (() => ({
      baseUrl: `http://127.0.0.1:${config.port}`,
      token: readTokenFile(config.tokenFile, deps.privateFiles),
    })),
  });
  const app = express();
  // 手机 App 住在家的地址上，问别的设备就是跨地址：这门要挂在所有路由前面，也要挂在解析
  // 正文之前——正文坏了或超限（都回 400）的回包同样要带放行头，手机才读得到那句话
  app.use(phoneCrossOrigin, apiV1);
  app.use(express.json({ limit: JSON_BODY_LIMIT }), require('./lib/request-budget').createRequestBudget({
    report: (agent, message, options) => agentsRouter.reportMain(agent, message, options),
    sender: () => mainAgent.resolve().window
      ?? manager.list().find(cfg => cfg.transport === 'local')?.id
      ?? null,
    logbook,
  }).middleware);
  if (config.crewMcp) app.use(require('./routes/memory-mcp')({ manager, requireToken }));
  app.use(createHealthRouter({ manager, serverManifest, serverStartedAt, homeBridge,
    requireToken, getBrowserMcp: () => browserMcp }), require('./routes/messages')({ store, manager, requireToken, homeBridge, logbook }));
  app.use(createMobileRouter({
    mobileDir: config.mobileDir || path.resolve(__dirname, '..', 'desktop/renderer/dist-mobile'),
  }));
  // 预览的 GET 不带令牌（地址本身就是钥匙），必须挂在所有「router 级全路径认证」之前
  app.use(createPreviewRouter({ files, previews, requireToken }));
  app.use(createPhoneRouter({ phoneKeys, phonePush, phoneOffers, requireToken }));
  mountDeviceAccess(app, requireToken, homeBridge, conversationArchive, memory);
  app.use(createAttachmentsRouter({ requireToken }));
  app.use(createGroupRouter({ hub, dispatcher, identity, requireToken, attachmentDir: path.dirname(config.dbPath), groupNames: new GroupNames(path.dirname(config.dbPath)), logbook, manager, homeKind: homeBridge ? homeBridge.config.kind : null,
    notGroupTurnHint: homeBridge?.config?.replyHints?.notGroupTurn }));
  app.use(createHomeGroupRouter({ group: homeBridge?.group, settings: homeGroupSettings, requireToken, device: () => homeBridge?.rosterDevice() ?? null }), require('./routes/archive-move')({ manager, homeBridge, conversationArchive, requireToken, store, projects: projectRegistry, rosterStore, memory, directory: path.dirname(config.dbPath) }), require('./routes/mouse-bodies')({ bodies: mouseBodies, origins: mouseOrigins, requireToken }), require('./routes/mouse-relay')({ bodies: mouseBodies, relay: identity.relay, homeBridge, deviceNameForKey, requireToken }), require('./routes/mouse-files')({ files: mouseFiles, requireToken }), require('./routes/device-commands')({ commands: deviceCommands, requireToken }));
  app.use(createMeetingsRouter({ meetings, requireToken }));
  app.use(createProjectDocumentsRouter({ projects: projectDocuments, registry: projectRegistry, requireToken, store, isCancelClose, logbook, homeBridge }));
  app.use(createFilesRouter({ files, requireToken, readHomeAttachment: homeBridge?.config?.kind === 'mousecrew'
    ? (id, file) => require('./lib/home-dm-attachments').readHomeAttachment(manager, homeBridge, id, file) : null }));
  app.use(createServicesRouter({ services: residentServices, requireToken, directory: path.dirname(config.dbPath), readResources: deps.deviceResources }));
  const memoryRecall = require('./lib/memory-recall')({ memory, store, manager, homeBridge, logbook });
  app.use(createMemoryRouter({ memory, manager, workspace, homeBridge, requireToken, memoryRecall }),
    require('./routes/home-memory')({ memory, manager, memoryRecall, repository: conversationArchive.repository, requireToken, directory: path.dirname(config.dbPath) }));
  const mainAgent = require('./lib/runners/main-agent-workspace').useMainAgent(createMainAgent({ dataDir: path.dirname(config.dbPath), roster: () => manager.list(), workspaces: () => config.workspaces || [], manager }));
  const deliveryFlow = deps.deliveryFlow || require('./lib/delivery-flow').createDeliveryFlow({ dataDir: path.dirname(config.dbPath), mainAgent, store, workspaces: () => config.workspaces || [] });
  app.use(createHomeDataRouter({ homeBridge, humanField: config.homeBridge?.humanField, manager, requireToken, mainAgent, dispatcher, projects: projectDocuments, identity, say: createAskSay({ logbook }) }));
  app.use(createThreadWatchesRouter({ watches: watchStore, threads: sideThreads, manager, requireToken, homeBridge, say: createSay({ logbook, kind: 'thread-watch' }) }));
  app.use(createProjectsRouter({ projects: projectRegistry, projectCandidates, discoveryConsent, requireToken }));
  const orderHold = createOrderHold({ store, identity, notifier, takeBudget: require('./lib/commit-verify').makeVerifyBudget(config.verifyBudget || {}), verifyRepos: config.verifyRepos || {}, projects: projectRegistry, deliveryFlow });
  const agentsRouter = createAgentsRouter({
    manager, identity, workspace, store, requireToken, config, roster, agentsFile, rosterStore, meetings,
    telegram, phonePush, lifetick, serverStartedAt, conversationArchive, pi, homeBridge, homeFilesSync, logbook, mainAgent, projects: projectRegistry, login, dispatcher, deviceNameForKey, deviceBindings: { ...deviceBindings, mouseBodies }, memoryRecall, deliveryFlow,
    mouseCopy: { bodies: mouseBodies, origins: mouseOrigins, files: mouseFiles, commands: deviceCommands, bindings: readDeviceBindings } });
  app.use(createOrdersRouter({ store, identity, hub, workspace, notifier, requireToken, config, projects: projectRegistry, orderHold, scopedTokens, manager, orderBrain: agentsRouter.orderBrain, deliveryFlow, phonePush }).router, agentsRouter);
  require('./lib/side-rotate-greeting').createSideRotateGreeting({ manager, workspaces: config.workspaces, threads: sideThreads, homeBridge, say: createSay({ logbook, kind: 'side-window' }) });
  const askFlow = !homeBridge && createThreadAsks({ store, hold: orderHold, roster: () => manager.list(), manager, mainAgent, identity, dispatcher, say: createAskSay({ logbook }), phonePush });
  if (askFlow) app.use(createAsksRouter({ requireToken, store, askFlow, manager }));
  app.use(createProfileRouter({ profileDirectory: path.dirname(config.dbPath), requireToken }));
  let imageGeneration = null;
  if (config.imageMcp) {
    imageGeneration = deps.imageGeneration || new ImageGeneration({ manager });
    app.use(createImageMcpRouter({ images: imageGeneration, requireToken }));
  }
  if (config.replyAttachmentMcp) app.use(createReplyAttachmentMcpRouter({ manager, requireToken }));
  if (config.crewMcp) app.use(createCrewMcpRouter({ requireToken, scopedTokens, manager }));
  if (config.todoMcp) app.use(createTodoMcpRouter({ manager, requireToken }));
  let browserClient = null;
  let browserMcp = null;
  if (deps.parentPort) {
    browserClient = new BrowserCommandClient(deps.parentPort);
    browserMcp = new BrowserMcp({
      client: browserClient, manager,
      publishOwner: (event) => hub.broadcast(event),
    });
    app.use(createBrowserMcpRouter({ browser: browserMcp, requireToken }));
  }
  app.use(createThreadsRouter({ store, requireToken, projects: projectRegistry, askFlow, manager, planDone: require('./lib/thread-plan-done').createPlanDone({ store, hold: orderHold, isCancelClose }) }));
  app.use(createMapItemsRouter({ store, requireToken, projects: projectRegistry, isCancelClose }));
  app.use(createLogsRouter({ logbook, requireToken }));
  app.use(createUsageRouter({ usageLedger, requireToken, providerBalance: deps.providerBalance || ProviderBalance.forServer({ pi, logbook }) }));
  app.use(createLoginRouter({ login, requireToken }));
  app.use(createQuotaRouter({ requireToken, quotaStore: manager.deps.quotaStore,
    codexQuota: manager.deps.codexQuota, manager, logbook }));
  app.use(createErrorFallback({ logbook, tooLargeMessage: REQUEST_TOO_LARGE }));

  return {
    app, store, hub, manager, dispatcher, meetings, nudger, identity, workspace, notifier, config, agents,
    browserClient, browserMcp, imageGeneration, projectDocuments, projectRegistry, files, residentServices, telegram, lifetick, watchdogFollowup,
    logbook, serverManifest, usageLedger, login, conversationArchive, scopedTokens, homeBridge, homeGroupSettings, phoneKeys,
    phonePush, phoneOffers, watchStore, threadWatcher, deviceCommands,
  };
}
function loadForStart(opts, parentPort) {
  const agentsFile = configLoader.resolveAgentsFile(opts);
  // Seat warnings happen before the book can exist. Keep them with this one start
  // (not in anything shared), say them on the screen exactly once now, and let
  // build() write them into the book once there is one. A config that fails to load
  // never gets a book — the screen is then the only place they exist.
  const seatsWarnings = prepareStartupSeats({ workspaceRoot: opts.workspaceRoot, agentsFile });
  const loaded = configLoader.load({ ...opts, agentsFile, appContext: !!parentPort });
  loaded.seatsWarnings = [...seatsWarnings, ...fillStartupAvatars(loaded.workspaces)];
  return loaded;
}

function start(opts = {}) {
  const parentPort = opts.parentPort === undefined ? process.parentPort : opts.parentPort;
  const loaded = opts.loaded || loadForStart(opts, parentPort);
  let server = null;
  const loginConnection = () => {
    const address = server?.address();
    if (!address || typeof address !== 'object') throw new Error('login connection is unavailable');
    return {
      baseUrl: `http://127.0.0.1:${address.port}`,
      token: readTokenFile(loaded.config.tokenFile),
    };
  };
  const ctx = build(loaded, {
    parentPort, loginConnection, kimiQuota: opts.kimiQuota,
    codexQuota: opts.codexQuota,
    ...(opts.login ? { login: opts.login } : {}),
  });
  const { config } = loaded;
  server = http.createServer(ctx.app);
  if (config.remoteBridge && config.remoteBridge.enabled) {
    const bridge = createRemoteBridge({
      manager: ctx.manager,
      logbook: ctx.logbook,
      requireTokenValue: (presented) => {
        try { return tokenMatches(presented, readTokenFile(config.tokenFile)); }
        catch { return false; }
      },
    });
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (url.pathname === '/ws/bridge') bridge.handleUpgrade(req, socket, head, url);
      else socket.destroy();
    });
    ctx.bridge = bridge;
  }
  ctx.nudger.start();
  ctx.telegram.start();
  ctx.homeBridge?.start();
  ctx.threadWatcher.start();
  void ctx.manager.refreshQuotas();
  ctx.logbook.attachProcessHandlers();
  server.listen(config.port, config.host, () => {
    const address = server.address();
    ctx.logbook.recordServerStart({
      version: ctx.serverManifest.version,
      pid: process.pid,
      host: config.host,
      port: address && typeof address === 'object' ? address.port : config.port,
      agents: ctx.agents.length,
    });
    // The banner itself is covered by the server-start line (same happening, one line);
    // the roster rows below have no twin, so they are said (and recorded) here.
    const say = createSay({ logbook: ctx.logbook, kind: 'server' });
    for (const a of ctx.agents) {
      say('info', `  @${a.displayName.padEnd(12)} ${a.transport.padEnd(9)} ${a.repos.length ? 'repos: ' + a.repos.join(',') : 'repos: (any)'}`);
    }
    setImmediate(() => {
      if (!server.listening) return;
      const backup = require('./lib/db-maintenance').runDailyMaintenance({ store: ctx.store, dbPath: config.dbPath, say, server });
      ctx.conversationArchive.backfill(backup);
    });
  });

  const shutdown = () => {
    ctx.logbook.recordServerStop('shutdown signal');
    const stopped = stopServices(ctx).then(() => 0, error => sessionShutdownFailure(ctx.logbook, error));
    server.close(() => stopped.then(code => process.exit(code)));
    const t = setTimeout(() => stopped.then(code => process.exit(code)), 3000);
    t.unref?.();
  };
  const shutdownOnce = runOnce(shutdown); // 「已经在收尾」进那一下记上、不清：信号和「请收尾」同时来也只跑一遍
  process.on('SIGINT', shutdownOnce);
  process.on('SIGTERM', shutdownOnce);
  if (process.platform === 'win32') installShutdownRoute(ctx.app, { config, logbook: ctx.logbook, shutdown: shutdownOnce });

  return { ...ctx, server, shutdown: shutdownOnce };
}
function stopServices(ctx) {
  ctx.login.destroy();
  ctx.browserMcp?.destroy();
  ctx.projectDocuments.detach();
  ctx.hub.detach();
  ctx.dispatcher.detach();
  ctx.meetings.detach();
  ctx.browserClient?.destroy();
  ctx.nudger.stop();
  ctx.lifetick.stop();
  ctx.watchdogFollowup.stop();
  ctx.threadWatcher.stop();
  ctx.telegram.destroy();
  ctx.homeBridge?.destroy();
  const stopped = Promise.all([ctx.manager.destroyAll(), ctx.store.search.stop()]);
  return Promise.resolve(ctx.bridge?.stop()).then(() => stopped);
}

async function disposeFailedStart(ctx) {
  process.off('SIGINT', ctx.shutdown);
  process.off('SIGTERM', ctx.shutdown);
  const stopped = stopServices(ctx).catch(error => { process.exitCode = sessionShutdownFailure(ctx.logbook, error); });
  ctx.server.closeAllConnections?.();
  if (ctx.server.listening) await new Promise(resolve => ctx.server.close(resolve));
  await stopped;
  ctx.store.close();
}

async function runStandalone({ dataDir }) {
  const root = path.resolve(dataDir);
  prepareServerHome(root);
  for (const name of Object.values(APP_PI_ENV)) delete process.env[name];
  const releaseStartup = claimStartup(root);
  const startedAt = new Date().toISOString();
  let configFile, loaded, ctx;
  try {
    await assertNoActiveServer(root);
    configFile = await ensureStandaloneConfig(root);
    const agentsFile = path.join(root, 'agents.json');
    const workspaceRoot = path.join(os.homedir(), 'mousecrew');
    loaded = loadForStart({ root, configFile, agentsFile, workspaceRoot }, null);
    ensureServerToken(loaded.config.tokenFile);
    ctx = start({ loaded });
    await waitForListening(ctx.server);
  } catch (error) {
    if (ctx) await disposeFailedStart(ctx);
    releaseStartup();
    if (error.code === 'EADDRINUSE') {
      throw Object.assign(new Error(`端口 ${loaded.config.port} 已被占用；请修改 ${configFile} 里的 port 后重试`), { code: error.code });
    }
    throw error;
  }

  const address = ctx.server.address();
  const record = {
    pid: process.pid,
    address: address.address,
    port: address.port,
    version: ctx.serverManifest.version,
    startedAt,
    dataDir: root,
    tokenFile: loaded.config.tokenFile,
    logFile: path.join(path.dirname(loaded.config.dbPath), 'server-log.jsonl'),
  };
  try {
    writeRuntime(root, record);
  } catch (error) {
    await disposeFailedStart(ctx);
    releaseStartup();
    throw error;
  }
  releaseStartup();
  const cleanRuntime = () => removeRuntime(root, record);
  process.on('SIGINT', cleanRuntime);
  process.on('SIGTERM', cleanRuntime);
  process.once('exit', cleanRuntime);
  return ctx;
}

// 桌面 App 的后台（Electron 的 utilityProcess 起的，带着 process.parentPort）：起之前认牌子，
// 起好立自己那块，退的时候撤掉。直接 node src/server.js 起的（几十份测试、探针）⛔ 不立 ⛔ 不认。
async function runDesktop({ parentPort = process.parentPort } = {}) {
  await assertNoActiveDesktopBackend();
  let ctx;
  try {
    ctx = start({ parentPort, workspaceRoot: WORKSPACE_ROOT });
    await waitForListening(ctx.server);
    prepareServerHome(serverHome());
    signDesktopServer(ctx);
  } catch (error) {
    if (ctx) await disposeFailedStart(ctx);
    throw error;
  }
  return ctx;
}

if (require.main === module) {
  const launched = process.parentPort
    ? runDesktop()
    : Promise.resolve().then(() => start({ workspaceRoot: WORKSPACE_ROOT }));
  launched.catch((e) => {
    console.error(`\nstartup refused: ${e.message}\n`);
    process.exit(1);
  });
}
module.exports = { build, runDesktop, runStandalone, start, loadForStart };
