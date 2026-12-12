// routes/agents.js — status, presence, and direct messages.
//
// Direct messages exist because "tell everyone" and "ask one person" are different acts.
// The transport is the same pipeline as the group; only the recipient changes.

const express = require('express');
const deviceKeyMay = require('../lib/device-key-may');
const { launchOptions, effortLevels } = require('../../kit/launch-options.mjs');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  validateAgents, validateWakeItems,
} = require('../config');
const { createBackendStuckReport } = require('../lib/backend-stuck-report');
const { createMouseReplacement } = require('../lib/mouse-replacement');
const { createBrainSwitch } = require('../lib/brain-switch'), { createBrainFavorites } = require('../lib/brain-favorites');
const { createBrainFavoritesRouter } = require('./brain-favorites');
const { mouseConfigError: mouseConfigCheck } = require('../lib/window-entry');
const { createSideWindows } = require('../lib/side-window'), { uncollectedWindows } = require('../lib/uncollected-windows');
const sessionIndex = require('../lib/session-index');
const { createSideCollectOnMerge } = require('../lib/side-collect-on-merge');
const WorktreeSweep = require('../lib/WorktreeSweep');
const WorktreeSweepTriggers = require('../lib/WorktreeSweepTriggers');
const worktreeSweepInputs = require('../lib/worktreeSweepInputs');
const { createWorktreeSweepRouter } = require('./worktree-sweep');
const { createWindowAvatarRouter } = require('./window-avatar');
const { createAgentImportRouter } = require('./agent-import');
const { createAgentSeatsRouter, autoCompactAvailable, contextWindowFor } = require('./agent-seats');
const { createSideQueue } = require('../lib/side-queue');
const { createSideDispatch } = require('../lib/side-dispatch');
const { createSideTiming, toLogLines } = require('../lib/side-timing');
const WashFailure = require('../lib/wash-failure');
const { createHomeFailureReporter } = WashFailure;
const { UserReports } = require('../lib/user-reports');
const createGaveUpReport = require('../lib/gave-up-report');
const createCybersecurityRiskHold = require('../lib/cybersecurity-risk-hold');
const createSessionRejectedHold = require('../lib/session-rejected-hold');
const { humanReviewHoldResponse, respondHoldNewSession, heldSinceOffered } = require('../lib/human-review-hold-response');
const { createWindowOpening } = require('../lib/window-opening');
const { sendLocalDmReported } = require('../lib/send-local-dm');
const { createOrderBrain, windowBrain } = require('../lib/order-brain');
const { createQuotaSwap } = require('../lib/quota-swap');
const { createAcpCreditLedgers } = require('../lib/acp-providers');
const { createQuotaSwapStore } = require('../lib/quota-swap-store');
const { createQuotaSwapOpening } = require('../lib/quota-swap-opening');
const { createWorkspaceFallback } = require('../lib/workspace-fallback');
const { createWorkspaceFallbackRouter } = require('./workspace-fallback');
const { capabilitiesFor, isRunner } = require('../lib/runner-capabilities');
const { brainOfRow, modelPatch } = require('../lib/runners/window-config');
const { createThread } = require('../lib/thread-create');
const { createBackendStuckRouter } = require('./backend-stuck');
const { createSideWindowsRouter } = require('./side-windows');
const { createWindowEnvRouter } = require('./window-env');
const { createWorkspacesRouter } = require('./workspaces');
const { createWorkspaceMemorySwitchesRouter } = require('./workspace-memory-switches');
const { createWorkspaceMemorySwitches } = require('../lib/workspace-memory-switches');
const { createExternalMemory } = require('../lib/external-memory');
const { createAgentLiveFeed } = require('../lib/agent-live-feed');
const { createDmMessageWriter } = require('../lib/dm-message-writer');
const { createExternalMemoryRouter } = require('./external-memory');
const createMemoryVectorRouter = require('./memory-vector-settings');
const { createWindowsSelfRouter } = require('./windows-self');
const { createRosterRouter } = require('./roster');
const { createCompactionTracker } = require('../lib/compaction-record');
const { createProvider: createCompactThreadsProvider } = require('../lib/compact-thread-log');
const { ensure: ensureMetadataSchema } = require('../lib/schema-metadata');
const DmAttachments = require('../lib/dm-attachments');
const KimiCu = require('../lib/KimiCu');
const washSession = require('../lib/session-wash');
const { autoWashSettings, validateAutoWash, validateAutoWashShape } = require('../lib/auto-wash');
const readProfile = require('../../kit/profile');
const claudeProjectDirectory = require('../../kit/import/claudeProjectDirectory');
const windowAvatarPath = require('../../kit/windowAvatarPath');
const workspaceAvatarPath = require('../lib/workspace-avatar-path');
const { setAttachmentHeaders } = require('./group');
const { createHistoryPager } = require('../lib/message-history');
const { createSay } = require('../lib/logbook');
const { createBridgedRoster } = require('../lib/bridged-roster');
const {
  applyHomeIdentityClaim, settleHomeIdentityClaim, deriveMissingHomeIdentities, homeIdentityValid,
} = require('../lib/home-identity');
const { createHomeReply, noteHomeSendFailure } = require('../lib/home-reply');
const { createAgentDoneHandler } = require('../lib/agent-done');
const { isSilentGroupReply } = require('../lib/group-reply');
const { createPendingDms } = require('../lib/pending-dms');
const createLocalDmDelivery = require('../lib/local-dm-delivery');
const { createHomeDmForward } = require('../lib/home-dm-forward');
const { createHomeDmAttachments } = require('../lib/home-dm-attachments');
const { createHomeDmHistory } = require('../lib/home-dm-history');
const { createHomeDmMatches } = require('../lib/home-dm-matches');
const { createHomeReplyPush } = require('../lib/home-reply-push');

const PRESENCE_STATES = new Set(['idle', 'busy', 'needs_input', 'stopped']);
const DELIVERY_MARKERS = Object.freeze({
  group: '收到一条群消息',
  lifetick: '——lifetick——',
  watch: '——盯梢——',
  background: '收到后台消息',
});
const SHELL_OWNED_COMMANDS = new Set(['clear', 'compact', 'model']);
function commandName(value) {
  if (typeof value !== 'string' || value[0] !== '/') return null;
  const match = /^\/([^\s]+)/.exec(value);
  return match ? match[1] : null;
}

function pathIsInside(candidate, parent) {
  const relative = path.relative(parent, candidate);
  return relative !== '' && relative !== '..'
    && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function pathsOverlap(left, right) {
  return left === right || pathIsInside(left, right) || pathIsInside(right, left);
}

function realPathIfPresent(candidate) {
  try {
    return fs.realpathSync(candidate);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function archiveFileList(root) {
  const files = [];
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(absolute);
      else if (entry.isFile() && entry.name !== 'manifest.json') files.push(absolute);
    }
  }
  return files.sort().map((absolute) => {
    const bytes = fs.readFileSync(absolute);
    return {
      path: path.relative(root, absolute).split(path.sep).join('/'),
      size: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    };
  });
}

function verifyArchive(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  for (const file of manifest.files) {
    const bytes = fs.readFileSync(path.join(root, file.path));
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== file.size || digest !== file.sha256) {
      throw new Error(`archive verification failed for ${file.path}`);
    }
  }
}

function createAgentsRouter({
  manager, identity, workspace, store, requireToken, config, rosterStore, agentsFile, meetings,
  telegram, phonePush, lifetick, serverStartedAt, conversationArchive, pi, homeBridge, logbook, mainAgent,
  projects, login, deviceNameForKey, deviceBindings, dispatcher = null, memoryRecall, deliveryFlow, homeFilesSync, mouseCopy,
}) {
  const router = express.Router();
  const userReports = new UserReports({
    dataDir: path.dirname(config.dbPath || config.tokenFile), manager, mainAgent, phonePush, logbook,
  });
  new WashFailure({ manager, mainAgent, homeBridge, dispatcher, userReports });
  const respondToHold = (res, runtime) => res.status(409).json(humanReviewHoldResponse(runtime.status()));
  const insertDirectMessage = createDmMessageWriter({ store, manager, conversationArchive, agentBroadcast, dmMetadata });
  router.use(requireToken);
  require('./background-tasks')({ router, manager, agentBroadcast, insertDirectMessage });
  router.use(require('./rounds')({ manager, store, conversationArchive, logbook, userReports, dbPath: config.dbPath, agentBroadcast,
    sendMessage: args => sendLocalDmReported({ manager, sides, enqueueLocalDirectMessage, ...args }, agentBroadcast) }));
  router.use(
    createWindowsSelfRouter({ manager, homeBridge }),
    require('./relay-handoff')({ manager, relay: identity.relay, requireToken }),
    createMemoryVectorRouter({ store, config, requireToken }),
    require('./home-recall')({ manager, homeBridge, conversationArchive, search: store.search, logbook }),
    require('./conversation-export')({ manager, workspace, homeBridge, conversationArchive }),
  );
  const bridged = createBridgedRoster({ manager, identity, workspace, deviceNameForKey, deviceBindings,
    say: createSay({ logbook, kind: 'bridged-roster' }),
    // 名册撤掉一扇经桥窗口那一下：家里给它存着的后台话按过期收掉，那条线记一行。
    // 成员那头的回执这时候本来就被门挡着（窗口已经不在名册上），所以由家里自己收。
    onWindowDropped: (id, name) => pendingDms.expireBackgroundsFor(id, name) });
  router.use(createRosterRouter({ manager, bridged }));
  router.use(createBackendStuckRouter({
    reporter: createBackendStuckReport({
      manager, mainAgent, homeBridge, dispatcher, userReports, logbook,
    }),
  }));
  const kimiCu = new KimiCu();

  if (config.homeBridge?.kind === 'mousecrew') {
    deriveMissingHomeIdentities({ rosterStore, manager, say: createSay({ logbook, kind: 'home-identity' }) });
  }
  router.use(createWindowEnvRouter({ manager, rosterStore, validateConfig: validateAgents }));
  const orderBrain = createOrderBrain({
    rosterStore, validateConfig: mouseConfigError, claudeAccountsDir: config.claudeAccountsDir,
    login, logbook, mainAgent, manager, identity, queue: () => sideQueue,
  });
  ensureMetadataSchema(store.db);
  const sideSay = (text) => logbook?.append({ level: 'warn', kind: 'side-dispatch', text });
  // 叫回一扇收着的副窗从收下到进程起来每一站的用时。
  const sideTiming = createSideTiming({
    write: (line) => toLogLines(line).forEach((text) => logbook?.append({ level: 'info', kind: 'side-timing', text })),
  });
  const backgroundSay = createSay({ logbook, kind: 'home-background' });
  let sideQueue, sideDispatch;
  const sides = createSideWindows({ manager, rosterStore, store, homeBridge, logbook, timing: sideTiming,
    createThread: (input) => createThread({ store, config: projects, input }),
    threadReads: require('../lib/thread-reads').createThreadReads({ store }),
    onCollect: (id, sideWorkspace) => sideQueue?.onCollected(id, sideWorkspace) });
  manager.setHandoffThreadRows(sides.threads.openRows);
  // 压缩归线：每窗一份名单（同名只留渲染、不进可匹配名单），写线走 side-threads 那两路。
  manager.setCompactThreadsProvider(createCompactThreadsProvider({ sides, manager, logbook, fsImpl: fs }));
  const quotaSay = createSay({ logbook, kind: 'quota-swap' });
  const quotaSwaps = createQuotaSwapStore({ directory: manager.deps.dataDir, say: quotaSay });
  const workspaceFallback = createWorkspaceFallback({
    rosterStore, workspaceBrain: orderBrain.workspaceBrain, say: quotaSay,
  });
  const quotaOpening = createQuotaSwapOpening({
    store: quotaSwaps, manager, quotaStore: manager.deps.quotaStore,
    workspaceBrain: orderBrain.workspaceBrain, validateConfig: mouseConfigError, say: quotaSay,
  });
  const openings = createWindowOpening({
    manager, rosterStore, sides, homeBridge, validateConfig: mouseConfigError, workspaceBrain: orderBrain.workspaceBrain, orderBrain, quotaOpening, brainSwitch: () => brainSwitch,
  });
  sideQueue = createSideQueue({ sides, openings, threads: sides.threads, rosterStore, say: sideSay,
    failMessage: (message, failure) => sideDispatch?.failMessage(message, failure) });
  openings.setQueue(sideQueue);
  manager.on('state', sides.onState);
  createSideCollectOnMerge({ manager, sides, openings, say: sideSay, mainAgent, rosterStore, identity, logbook, queue: sideQueue });
  const sweepDataDir = path.dirname(config.dbPath || config.tokenFile);
  const sweep = new WorktreeSweep({ ...worktreeSweepInputs({ projects, store, dataDir: sweepDataDir }),
    orders: sides.threads.allOrders, prefixes: sides.threads.projectPrefixes, dataDir: sweepDataDir, logbook });
  const sweepTriggers = new WorktreeSweepTriggers({ sweep, manager, sides, dataDir: sweepDataDir, logbook });
  router.use(createWorktreeSweepRouter({ sweep, triggers: sweepTriggers, mainAgent, manager }));
  sides.restore();
  // One resolver, both deliveries: the home inbox path calls divertMouse()/divertWindow(),
  // generic group dispatch calls routeOrder()/routeSide() — same lookup underneath.
  const reportMain = createHomeFailureReporter({ manager, mainAgent, homeBridge, dispatcher,
    userReports, log: (_agent, text) => sideSay(text) });
  createGaveUpReport({ manager, report: reportMain,
    nameFor: agent => manager.get(agent)?.displayName || agent });
  createCybersecurityRiskHold({ manager, report: reportMain });
  createSessionRejectedHold({ manager, report: reportMain });
  const { holdAtLine } = require('../lib/quota-hold')({ manager, report: reportMain });
  require('../lib/model-failure')({ manager, report: reportMain });
  require('../lib/disk-low-alert')({ manager, mainAgent, report: reportMain, directory: sweepDataDir, logbook });
  // 待递那一头由家桥自己造，计时在这里安上。
  homeBridge?.delivery?.wakes?.use?.(sideTiming);
  sideDispatch = createSideDispatch({
    openings, rosterStore, homeBridge, threads: sides.threads, queue: sideQueue, say: sideSay,
    timing: sideTiming,
    reportGroup: (sender, content, reDispatch) => homeBridge?.reportGroup(sender, content, reDispatch),
    reportMain: (agent, sender, content, report = {}) => reportMain(agent, content,
      { sender, mentionHuman: true, caller: 'side-routing-failure',
        eventName: report.eventName, userWindowId: report.userWindowId,
        userWindowName: report.userWindowName }),
  });
  if (homeBridge) homeBridge.setSideRouter?.(sideDispatch);
  dispatcher?.setSideRouter?.(sideDispatch);
  if (homeBridge && dispatcher) {
    homeBridge.setBackgroundDeliver?.((id, text, options) => dispatcher.deliverDirect(id, text, options));
  }
  router.use(createSideWindowsRouter({
    sides, queue: sideQueue, mainAgent, openings, manager, dispatcher,
    identity, workspaceBrain: orderBrain.workspaceBrain, userReports, deliveryFlow, store, phonePush,
  }));
  const currentRoster = rosterStore.roster, currentWorkspaces = rosterStore.workspaces;
  const replacement = createMouseReplacement({ rosterStore, manager, config, mouseConfigError });
  const brainSwitch = createBrainSwitch({ manager, prepare: replacement.prepare, validate: replacement.validate,
    commit: replacement.commit,
    afterReplace: id => { lifetick?.cancel(id); agentBroadcast(id, { type: 'seat', occupied: true }); } },
  { windowSize: cfg => contextWindowFor(cfg, pi) });
  manager.setBrainSwitch(brainSwitch);
  const favorites = createBrainFavorites({ directory: path.dirname(config.dbPath || config.tokenFile),
    workspaceBrain: orderBrain.workspaceBrain, say: createSay({ logbook, kind: 'brain-favorites' }) });
  router.use(createBrainFavoritesRouter({ favorites, workspaceBrain: orderBrain.workspaceBrain,
    brainSwitch, manager, applyWindowSettings, requireToken }));
  // A workspace avatar lands in .mousecrew/avatar.png; a window avatar in
  // .mousecrew/avatars/<id>.png. The directory being judged is whichever .mousecrew that is.
  const avatarTargetFor = (cfg) => {
    const owner = currentWorkspaces.find(item => item.id === cfg.workspace);
    return owner
      ? { workDir: owner.workDir, levels: [], file: workspaceAvatarPath(owner.workDir) }
      : { workDir: cfg.workDir, levels: ['avatars'], file: windowAvatarPath(cfg.workDir, cfg.id) };
  };
  const avatarPathFor = (cfg) => avatarTargetFor(cfg).file;
  router.use(createWorkspacesRouter({ manager, rosterStore, validateConfig: validateAgents, config,
    sideQueue, mainAgent, lifetick, homeFilesSync, workspaceBrain: orderBrain.workspaceBrain, say: createSay({ logbook, kind: 'home-identity' }) }),
    require('./mouse-copy')({ ...mouseCopy, manager, rosterStore, validateConfig: validateAgents, config,
      homeFilesSync, homeBridge, requireToken, say: createSay({ logbook, kind: 'mouse-copy' }) }));
  const memorySwitches = createWorkspaceMemorySwitches({ rosterStore, manager });
  const externalMemory = createExternalMemory({ switches: memorySwitches, manager });
  router.use(createWorkspaceMemorySwitchesRouter({ rosterStore, manager, homeBridge, switches: memorySwitches }));
  router.use(createExternalMemoryRouter({ rosterStore, manager, homeBridge, switches: memorySwitches }));
  const { writeRosterContent, commitRoster } = rosterStore;
  const historyPager = createHistoryPager({ db: store.db });
  const mayReadHistory = req => require('../lib/device-key-history')(req, manager);
  const readHistory = createHomeDmHistory({ db: store.db, manager, homeBridge, historyPager,
    mayRead: mayReadHistory, say: createSay({ logbook, kind: 'home-dm-history' }) });
  const setMessageMetadata = store.db.prepare('UPDATE messages SET metadata = ? WHERE id = ?');

  // Terminal agents report themselves; the manager cannot see their processes.
  const terminalPresence = {};

  const dmClients = new Map();
  // Hold leading whitespace until a background turn has something to say.
  const backgroundPrefixes = new Map();
  const liveFeed = createAgentLiveFeed({ manager, serverStartedAt, backgroundPrefixes });

  function dmBroadcast(data) {
    const json = JSON.stringify(data);
    for (const [res, req] of dmClients) {
      if (!deviceKeyMay(req, { window: data.target })) continue;
      try { res.write(`data: ${json}\n\n`); } catch { /* closing */ }
    }
  }

  function agentBroadcast(id, data) {
    liveFeed.publish(id, data);
  }

  function localSessionId(id) {
    const runtime = manager.runtime(id);
    if (!runtime) return null;
    return runtime.localSessionId;
  }

  function dmMetadata(id, values = {}, session = undefined) {
    return JSON.stringify({
      ...values,
      localSessionId: session === undefined ? localSessionId(id) : session,
    });
  }

  function postAgentReply(
    id, content, session = undefined, broadcast = true, attachments = [], turn = null,
    incomplete = false, caller = null, replyPairId,
  ) {
    const attachmentMetadata = attachments.length ? { attachments } : {};
    const turnMetadata = turn ? { turn } : {};
    insertDirectMessage(
      id,
      'assistant',
      content,
      new Date().toISOString(),
      dmMetadata(id, {
        sender: id, caller, ...attachmentMetadata, ...turnMetadata, ...(replyPairId ? { replyPairId } : {}),
      }, session),
    );
    if (broadcast) agentBroadcast(id, {
      type: 'reply', text: content, ...(attachments.length ? { attachments } : {}),
      ...(turn ? { turn } : {}), ...(incomplete ? { incomplete: true } : {}),
    });
  }

  const findDmIdByClient = store.db.prepare(
    "SELECT json_extract(metadata, '$.dmId') AS dmId FROM messages WHERE channel = ? AND role = 'user' AND json_extract(metadata, '$.clientMessageId') = ? ORDER BY id DESC LIMIT 1");
  // 后台话过期那一下，家里只有窗口 id 和存这条时一起存下的字段：哪一件待拍板、
  // 那件在哪条线上（回复造出来那一刻就跟着递下来了，见 thread-asks 的 replyTx、
  // ask-dm 的 deliverAskDm）。⛔ 从正文解析；⛔ 退到窗口自己所在的线。
  // 线名查不到就只记家日志。
  function noteBackgroundExpired(event, droppedName) {
    const cfg = manager.get(event.target);
    const name = droppedName || cfg?.displayName || event.target;
    // 线归档了（只认没归档的线）、或者盘是旧的没存下这两个字段：退到家日志里一行，只写待拍板号和
    // 窗口，⛔ 写出 undefined。
    if (!event.ask) {
      backgroundSay('warn', `待拍板回复没递到 ${name}（那话存的时候没记下待拍板号）`);
      return;
    }
    if (!store.thread.getLive.get(event.ask.thread)) {
      backgroundSay('warn', `待拍板 #${event.ask.id} 的回复没递到 ${name}（那件所在的线查不到）`);
      return;
    }
    store.threadLog.insert.run(event.ask.thread, 'system', `待拍板 #${event.ask.id} 的回复没递到 ${name}`);
  }
  const homeDmAttachments = createHomeDmAttachments({ directory: path.dirname(config.dbPath || config.tokenFile),
    manager, homeBridge, mayRead: mayReadHistory, setHeaders: setAttachmentHeaders, postDm, notePresence: bridged.notePresence,
    say: createSay({ logbook, kind: 'home-dm-attachments' }) });
  const pendingDms = createPendingDms({ directory: path.dirname(config.dbPath || config.tokenFile),
    say: createSay({ logbook, kind: 'pending-dms' }), insertDirectMessage, dmBroadcast, agentBroadcast,
    displayNameOf: id => identity.displayNameOf(id),
    homeScopeFor: id => identity.relay.handoffState(manager.get(id)?.workspaceIdentity?.id)?.scope,
    onBackgroundExpired: noteBackgroundExpired,
    findDmIdByClientMessageId: (id, clientMessageId) => findDmIdByClient.get(`dm-${id}`, clientMessageId)?.dmId || null });
  // A bridged window is on another device and pulls its mail, so the one place
  // that hands a line to a window stores it here instead of pushing.
  dispatcher?.setBackgroundDm?.((id, message, options) =>
    pendingDms.offerBackground({ id, message, ts: new Date().toISOString(), ask: options?.ask }));
  const companionActive = new (require('../lib/companion-active'))({
    manager, workspace, telegram, directory: path.dirname(config.dbPath || config.tokenFile), lifetick, logbook,
    conversationArchive, historyPager, windowSize: cfg => contextWindowFor(cfg, pi),
  }), localDm = createLocalDmDelivery({
    manager, insertDirectMessage, setMessageMetadata, dmMetadata, lifetick, postAgentReply, agentBroadcast, memoryRecall,
    externalMemory, companionActive,
  }), relayHandoffs = new (require('../lib/RelayHandoffs'))({ manager,
    localCoverage: id => localDm.coverage(id), say: createSay({ logbook, kind: 'relay-handoff' }) });
  const { enqueueMessage: enqueueLocalDirectMessage, enqueueCommand: enqueueLocalCommand } = localDm;

  function mouseConfigError(body) {
    return mouseConfigCheck(body, { claudeAccountsDir: config.claudeAccountsDir });
  }

  manager.on('delivery', ({ agent, delivery, localSessionId: session, turnId, from, excerpt, content }) => {
    const marker = DELIVERY_MARKERS[delivery];
    if (!marker) return;
    const text = delivery === 'group' && excerpt ? `${marker}：${from}：${excerpt}` : marker;
    const ts = new Date().toISOString();
    insertDirectMessage(
      agent, 'system', text, ts,
      dmMetadata(agent, {
        type: 'delivery', delivery, ...(content ? { content } : {}), ...(turnId ? { executionTurnId: turnId } : {}),
      }, session),
    );
    agentBroadcast(agent, { type: 'delivery', delivery, text, ...(content ? { content } : {}), ...(turnId ? { turnId } : {}), ts });
  });

  manager.on('shell:start', ({ agent, ...shell }) => {
    agentBroadcast(agent, { type: 'shell:start', ...shell });
  });
  manager.on('shell:output', ({ agent, ...shell }) => {
    agentBroadcast(agent, { type: 'shell:output', ...shell });
  });
  manager.on('shell:done', ({ agent, formatted, output, command, id, localSessionId,
    exitCode, cancelled, truncated, durationMs, startedAt, error }) => {
    const ts = new Date().toISOString();
    const fullCommand = `!${command}`;
    const text = output || (error ? `Command failed to start: ${error}` : output);
    insertDirectMessage(
      agent, 'system', text, ts,
      dmMetadata(agent, {
        sender: 'system', type: 'command-output', command: fullCommand, id, startedAt,
        text, output, error, exitCode, cancelled, stopped: cancelled, truncated, durationMs,
      }, localSessionId),
    );
    agentBroadcast(agent, {
      type: 'shell:done', id, command: fullCommand, text, output, error,
      exitCode, cancelled, stopped: cancelled, truncated, durationMs, startedAt, ts,
    });
    agentBroadcast(agent, {
      type: 'command-output', command: fullCommand, text, ts,
    });
  });

  manager.on('delta', ({ agent, text, background, turnId }) => {
    if (background) {
      const prefix = backgroundPrefixes.get(agent);
      if (prefix !== null) {
        text = (prefix || '') + text;
        if (!text.trim()) { backgroundPrefixes.set(agent, text); return; }
        backgroundPrefixes.set(agent, null);
      }
    }
    agentBroadcast(agent, { type: 'chunk', text, ...(turnId ? { turnId } : {}) });
  });
  manager.on('text:end', ({ agent, content, showInConversation, turnId }) => {
    if (!showInConversation) return;
    if (backgroundPrefixes.has(agent)) backgroundPrefixes.set(agent, null);
    agentBroadcast(agent, {
      type: 'text:end', content, ...(turnId ? { turnId } : {}),
    });
  });
  const phoneDisplayName = (agent) => manager.get(agent)?.displayName || identity.displayNameOf(agent);
  const homeReply = createHomeReply({ manager, homeBridge, say: createSay({ logbook, kind: 'home-reply' }) });
  const replyPush = createHomeReplyPush({ phonePush, homeBridge, displayName: phoneDisplayName });
  const homeDmForward = createHomeDmForward({ homeBridge, humanMessage: id => lifetick?.humanMessage(id),
    fail: (agent, code) => noteHomeSendFailure({ manager, say: createSay({ logbook, kind: 'home-dm-forward' }), agent, code }) });
  function postDm(id, content, replyPairId, attachments) {
    const cfg = manager.get(id);
    homeDmForward.relayReply(cfg, content, replyPairId,
      pair => postAgentReply(id, content, undefined, true, attachments, null, false, 'dm:post', pair));
    replyPush.bridgedReply(cfg, content, attachments);
  }
  const quotaSwap = createQuotaSwap({
    manager, rosterStore, quotaStore: manager.deps.quotaStore, store: quotaSwaps,
    fallback: workspaceFallback, workspaceBrain: orderBrain.workspaceBrain, brainSwitch, holdAtLine, postDm, say: quotaSay,
    describeTarget(id, body) {
      const prepared = replacement.prepare(id, body);
      const checked = prepared.ok ? replacement.validate(prepared) : prepared;
      return checked.ok ? { ok: true, to: windowBrain(checked.config) } : checked;
    },
  });
  const takeCredits = createAcpCreditLedgers(manager);
  manager.on('done', ({ agent }) => { takeCredits(agent); });
  quotaSwap.start();
  router.use(createWorkspaceFallbackRouter({
    manager, mainAgent, identity, workspaceBrain: orderBrain.workspaceBrain, fallback: workspaceFallback, swaps: quotaSwaps,
  }));
  manager.on('done', createAgentDoneHandler({
    manager, agentBroadcast, insertDirectMessage, dmMetadata, postAgentReply,
    homeReply, replyPush, telegram, backgroundPrefixes, isSilentGroupReply,
  }));
  manager.on('activity', ({ agent, showInConversation, ...activity }) => {
    if (showInConversation) agentBroadcast(agent, { type: 'activity', ...activity });
  });
  manager.on('thinking', ({ agent, showInConversation, ...thinking }) => {
    if (showInConversation) agentBroadcast(agent, { type: 'thinking', ...thinking });
  });
  manager.on('tool', ({ agent, background, showReply, group, ...tool }) => {
    agentBroadcast(agent, { type: 'tool', ...tool });
  });
  manager.on('queue:update', ({ agent, conversation }) => {
    if (Array.isArray(conversation)) {
      agentBroadcast(agent, { type: 'queue:update', messages: conversation });
    }
  });
  require('./conversation-flow')({ manager, db: store.db, agentBroadcast, insertDirectMessage, dmMetadata });
  manager.on('context', ({ agent, tokens, window, sessionBytes }) => (
    agentBroadcast(agent, { type: 'context', tokens, window, sessionBytes })
  ));
  const compactions = createCompactionTracker();
  manager.on('compaction', ({ agent, background, showReply, turnId, ...compaction }) => {
    if (compaction.phase === 'start') {
      const event = compactions.begin(agent, localSessionId(agent), turnId);
      agentBroadcast(agent, { type: 'compaction', ...compaction, ...event });
      return;
    }
    const { broadcast, record } = compactions.finish(agent, compaction);
    agentBroadcast(agent, { type: 'compaction', ...compaction, ...broadcast });
    if (record) {
      insertDirectMessage(
        agent, 'system', record.content, record.ts,
        dmMetadata(agent, record.metadata, record.metadata.localSessionId),
      );
    }
  });
  manager.on('self-compaction', ({ agent, ...event }) => (
    agentBroadcast(agent, { type: 'self-compaction', ...event })
  ));
  manager.on('wash', ({ agent, ...event }) => agentBroadcast(agent, event));
  manager.on('quota', ({ agent, ...quota }) => agentBroadcast(agent, { type: 'quota', ...quota }));
  manager.on('speed', ({ agent, ...speed }) => agentBroadcast(agent, { type: 'speed', ...speed }));
  manager.on('todo', ({ agent, ...todo }) => agentBroadcast(agent, { type: 'todo', ...todo }));
  manager.on('approval', ({ agent, ...approval }) => {
    agentBroadcast(agent, approval);
    userReports?.approvalOpened(agent, approval);
    if (phonePush) void phonePush.notify('approval', agent, phoneDisplayName(agent));
  });
  manager.on('approval:resolved', ({ agent, ...approval }) => {
    agentBroadcast(agent, { type: 'approval:resolved', ...approval });
    userReports?.approvalResolved(agent, approval.requestId);
  });
  manager.on('state', ({ agent, state }) => {
    if (state === 'idle' || state === 'stopped') backgroundPrefixes.delete(agent);
    agentBroadcast(agent, { type: 'state', state });
  });
  manager.on('session', ({ agent, sessionId, localSessionId, sessionNumber, reason }) => {
    if (Number.isInteger(sessionNumber) && sessionNumber > 0
        && typeof localSessionId === 'string' && localSessionId
        && (reason === 'new' || reason === 'switch' || reason === 'wash')) {
      insertDirectMessage(
        agent,
        'system',
        'session-separator',
        new Date().toISOString(),
        JSON.stringify({
          type: 'session-start', localSessionId, sessionNumber,
          ...(reason === 'wash' ? { reason: 'wash' } : {}),
        }),
      );
    }
    agentBroadcast(agent, {
      type: 'session', sessionId, localSessionId, sessionNumber, reason,
    });
  });
  telegram.on('message', ({ agent, text, attachments, updateId, chatId }) => {
    const target = manager.companionActive?.()?.tgInbox(agent) || agent, cfg = manager.get(target);
    if (!cfg || cfg.transport !== 'local') throw new Error('telegram target is unavailable');
    if (homeDmForward.handleTelegram({ agent: target, cfg, text, attachments, updateId, chatId,
      username: telegram.status?.(agent)?.username, send: line => void telegram.send(agent, line) })) return;
    let attachmentStore = null;
    let saved = { records: [], images: [], batchDirectory: null };
    try {
      if (attachments !== undefined) {
        attachmentStore = new DmAttachments(cfg.workDir, target);
        saved = attachmentStore.save(attachments);
      }
    } catch (error) {
      const reason = error.statusCode === 400
        ? '附件数量或大小超过了限制'
        : '附件保存失败';
      void telegram.send(agent, `没有收下这条消息：${reason}。`);
      return;
    }
    const metadata = {
      dm: true, source: 'telegram', telegramUpdateId: updateId,
      ...(saved.records.length ? { attachments: saved.records } : {}),
    };
    const directImages = capabilitiesFor(cfg.runner, cfg.acp?.provider).directImages;
    const runnerMessage = attachmentStore
      ? attachmentStore.deliveryText(text, saved.records, directImages)
      : text;
    let work;
    try {
      work = enqueueLocalDirectMessage(
        target, text, metadata, runnerMessage,
        directImages ? saved.images : [],
      );
    } catch (error) {
      if (attachmentStore) attachmentStore.removeBatch(saved.batchDirectory);
      void telegram.send(agent, '没有收下这条消息：附件保存失败。');
      return;
    }
    void work.catch((error) => {
      agentBroadcast(target, {
        type: 'error', ...(error.reported ? { reported: true } : { text: error.message }),
      });
    });
  });

  // ---------- status ----------

  function statusWithAvatarRevisions(configs) {
    const out = manager.status(configs.map(cfg => cfg.id));
    const revisionOf = readProfile.avatarRevisionReader();
    for (const cfg of configs) {
      const { id } = cfg;
      if (cfg.transport === 'local' && cfg.workDir && out[id]) {
        out[id] = {
          ...out[id],
          avatarRevision: revisionOf(avatarPathFor(cfg)),
        };
      }
    }
    return out;
  }

  router.get('/api/agents/status', (req, res) => {
    const out = statusWithAvatarRevisions(uncollectedWindows(manager.list()));
    for (const [id, p] of Object.entries(terminalPresence)) {
      if (out[id]) out[id] = { ...out[id], state: p.state, detail: p.detail, reportedAt: new Date(p.ts).toISOString() };
    }
    for (const [id, entry] of bridged.statusEntries()) if (out[id]) {
      out[id] = { ...out[id], ...entry, ...(entry.online ? {} : { state: 'offline' }) };
    }
    res.json(out);
  });

  router.get('/api/integrations/kimi-cu', (req, res) => {
    res.json(kimiCu.status());
  });

  router.get('/api/agents/:id/status', (req, res) => {
    const one = statusWithAvatarRevisions(manager.list().filter(cfg => cfg.id === req.params.id))[req.params.id];
    if (!one) return res.status(404).json({ error: 'unknown agent' });
    res.json(one);
  });

  router.use(createAgentSeatsRouter({ manager, pi, rosterStore, quotaSwaps }));

  router.get('/api/agents/:id/telegram', (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (cfg.transport !== 'local') {
      return res.status(409).json({ error: 'only local windows can pair Telegram', code: 'window_not_local' });
    }
    if (!telegram.available) {
      return res.status(404).json({ error: 'Telegram integration is unavailable', code: 'telegram_unavailable' });
    }
    return res.json(telegram.status(req.params.id));
  });

  router.post('/api/agents/:id/telegram', async (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (cfg.transport !== 'local') {
      return res.status(409).json({ error: 'only local windows can pair Telegram', code: 'window_not_local' });
    }
    if (!telegram.available) {
      return res.status(404).json({ error: 'Telegram integration is unavailable', code: 'telegram_unavailable' });
    }
    try {
      return res.json(await telegram.connect(req.params.id, req.body?.token));
    } catch (error) {
      const status = error.code === 'telegram_bot_in_use' ? 409 : 400;
      return res.status(status).json({ error: error.message, code: error.code || 'telegram_connection_failed' });
    }
  });

  router.delete('/api/agents/:id/telegram', (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (cfg.transport !== 'local') {
      return res.status(409).json({ error: 'only local windows can pair Telegram', code: 'window_not_local' });
    }
    if (!telegram.available) {
      return res.status(404).json({ error: 'Telegram integration is unavailable', code: 'telegram_unavailable' });
    }
    try { return res.json(telegram.disconnect(req.params.id)); }
    catch { return res.status(500).json({ error: 'Telegram 配置未能保存，请重试。' }); }
  });

  router.post('/api/workspaces/:id/windows', async (req, res) => {
    try {
      const body = req.body || {};
      if (body.wakeItems !== undefined) {
        if (!isRunner(body.runner) || !capabilitiesFor(body.runner).wakeItems) {
          return res.status(400).json({ error: 'wakeItems are only supported by Claude and Pi windows' });
        }
        const errors = validateWakeItems(body.wakeItems);
        if (errors.length) return res.status(400).json({ error: errors[0], details: errors });
      }
      const result = await openings.open({
        workspaceId: req.params.id,
        topic: body.topic ?? body.thread,
        project: body.project ?? body.projectId,
        body,
      });
      if (!result.ok) return res.status(result.status).json(result);
      return res.status(result.status || 200).json(result);
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

  router.patch('/api/agents/:id', (req, res) => {
    const id = req.params.id;
    const cfg = manager.get(id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (cfg.transport !== 'local') {
      return res.status(409).json({ error: 'only local windows can be renamed', code: 'window_not_local' });
    }
    const body = req.body || {};
    if (typeof body.displayName !== 'string' || !body.displayName.trim()) {
      return res.status(400).json({ error: 'displayName must be a non-empty string' });
    }
    const index = currentRoster.findIndex((agent) => agent.id === id);
    if (index < 0) return res.status(500).json({ error: 'agent roster is out of sync' });
    const oldDisplayName = cfg.displayName;
    const workspaceIndex = currentWorkspaces.findIndex(item => (
      item.id === currentRoster[index].workspace && item.mouse
    ));
    const nextRoster = currentRoster.map((agent, at) => {
      if (at !== index) return agent;
      const renamed = workspaceIndex >= 0 ? { ...agent } : { ...agent, displayName: body.displayName.trim() };
      if (Array.isArray(renamed.aliases)) {
        renamed.aliases = renamed.aliases.filter((alias) => (
          String(alias).toLowerCase() !== String(oldDisplayName).toLowerCase()
        ));
      }
      return renamed;
    });
    const nextWorkspaces = currentWorkspaces.map((item, at) => (
      at === workspaceIndex
        ? { ...item, mouse: { ...item.mouse, displayName: body.displayName.trim() } }
        : item
    ));
    const { errors } = validateAgents(nextRoster, nextWorkspaces);
    if (errors.length) {
      return res.status(400).json({ error: 'agent roster is invalid', details: errors });
    }
    try {
      commitRoster(nextRoster, nextWorkspaces, (nextAgents) => {
        if (!manager.rename(id, nextAgents.find((agent) => agent.id === id))) {
          throw new Error('agent is no longer registered');
        }
      });
    } catch (error) {
      return res.status(500).json({ error: `agent roster update failed: ${error.message}` });
    }
    return res.json({ id, displayName: manager.get(id).displayName });
  });

  async function applyWindowSettings(id, body) {
    const cfg = manager.get(id);
    if (!cfg) return { status: 404, body: { error: 'unknown agent' } };
    if (cfg.transport !== 'local') {
      return { status: 409, body: { error: 'only local windows have process settings', code: 'window_not_local' } };
    }
    const keys = Object.keys(body);
    const allowed = new Set([
      'permissions', 'kimiCu', 'model', 'effort',
      'compactKind', 'lifetick', 'wakeMessage', 'wakeItems', 'idleShutdown', 'autoCompact', 'autoWash', 'homeIdentity',
    ]);
    if (!keys.length || keys.some(key => !allowed.has(key))
        || (body.permissions !== undefined && !['ask', 'never'].includes(body.permissions))
        || (body.kimiCu !== undefined && typeof body.kimiCu !== 'boolean')
        || (body.compactKind !== undefined && !require('../lib/window-validation').isHandoffMode(body.compactKind))
        || (body.idleShutdown !== undefined && typeof body.idleShutdown !== 'boolean')
        || (body.autoCompact !== undefined && typeof body.autoCompact !== 'boolean')
        || (body.lifetick !== undefined && typeof body.lifetick !== 'boolean')
        || (body.homeIdentity != null && !homeIdentityValid(body.homeIdentity))
        || (body.wakeMessage !== undefined && body.wakeMessage !== null
          && (typeof body.wakeMessage !== 'string' || body.wakeMessage.length > 2000))) {
      return { status: 400, body: {
        error: 'settings accepts permissions, kimiCu, model, effort, compactKind, lifetick, wakeMessage, wakeItems, idleShutdown, autoCompact, autoWash, and homeIdentity',
      } };
    }
    if (body.wakeItems !== undefined) {
      if (!capabilitiesFor(cfg.runner).wakeItems) {
        return { status: 400, body: { error: 'wakeItems are only supported by Claude and Pi windows' } };
      }
      const errors = validateWakeItems(body.wakeItems);
      if (errors.length) return { status: 400, body: { error: errors[0], details: errors } };
    }
    let settings;
    try {
      settings = { ...body, ...launchOptions({ ...body, runner: cfg.runner }) };
      if (keys.includes('model') || keys.includes('effort')) {
        if (!capabilitiesFor(cfg.runner).modelSelection) throw new Error('这个窗口暂不支持修改模型或推理档位。');
        if (settings.effort && cfg.runner !== 'acp' && !effortLevels(brainOfRow(cfg).provider).includes(settings.effort)) throw new Error('请选择这个窗口支持的推理档位。');
        if (capabilitiesFor(cfg.runner).modelRequired && keys.includes('model') && !settings.model) throw new Error('请输入模型名称。');
      }
      if (keys.includes('autoWash')) {
        const nextConfig = { ...cfg, ...settings,
          ...(keys.includes('model') ? modelPatch(cfg.runner, cfg, settings.model) : {}),
        };
        // Turning off an existing inactive rule must remain possible after a model
        // change. Editing its mode or threshold still requires a valid new rule.
        const turningOffStoredRule = settings.autoWash?.enabled === false
          && settings.autoWash.by === cfg.autoWash?.by && settings.autoWash.limit === cfg.autoWash?.limit;
        const error = turningOffStoredRule
          ? validateAutoWashShape(settings.autoWash) : validateAutoWash(settings.autoWash, nextConfig);
        if (error) throw new Error(error);
      }
    } catch (error) { return { status: 400, body: { error: error.message } }; }
    if (keys.includes('autoCompact')) {
      const contextWindow = capabilitiesFor(cfg.runner).autoCompact
        ? await pi.modelContextWindow(cfg.pi.provider, keys.includes('model') ? settings.model : cfg.pi.model)
        : null;
      if (manager.get(id) !== cfg) {
        return { status: 409, body: { error: '读取型号期间窗口设置已变化，请刷新后重试。' } };
      }
      if (!autoCompactAvailable(cfg.runner, contextWindow)) {
        return { status: 400, body: {
          error: '只有真实上下文窗口达到 1M 的 Pi 型号可以设置自动压缩。',
          code: 'auto_compact_unavailable',
        } };
      }
    }
    const index = currentRoster.findIndex(agent => agent.id === id);
    if (index < 0) return { status: 500, body: { error: 'agent roster is out of sync' } };
    const workspaceIndex = currentWorkspaces.findIndex(item => item.id === currentRoster[index].workspace);
    const lockedWorkspace = workspaceIndex >= 0 && currentWorkspaces[workspaceIndex].mouse;
    if (lockedWorkspace && keys.includes('homeIdentity')) {
      return { status: 400, body: { error: 'homeIdentity is not supported in a locked workspace' } };
    }
    if (workspaceIndex < 0 && keys.includes('homeIdentity')) {
      return { status: 400, body: { error: 'homeIdentity belongs to a workspace' } };
    }
    const { homeIdentity, ...windowSettings } = settings;
    const settingsRoster = lockedWorkspace ? currentRoster : currentRoster.map((agent, at) => (
      at === index ? { ...agent, ...windowSettings,
        ...(keys.includes('model') ? modelPatch(cfg.runner, agent, settings.model) : {}),
      } : agent));
    const claim = keys.includes('homeIdentity')
      ? applyHomeIdentityClaim({
        roster: settingsRoster, workspaces: currentWorkspaces, workspaceId: cfg.workspace,
        homeIdentity, mouseName: cfg.mouseName,
      })
      : null;
    const nextRoster = claim ? claim.nextRoster : settingsRoster;
    const nextWorkspaces = currentWorkspaces.map((item, at) => {
      if (at !== workspaceIndex) return item;
      if (lockedWorkspace) return { ...item, mouse: { ...item.mouse, ...windowSettings,
        ...(keys.includes('model') ? modelPatch(cfg.runner, item.mouse, settings.model) : {}),
      } };
      return claim ? claim.nextWorkspaces[at] : item;
    });
    if (lockedWorkspace || keys.includes('homeIdentity')) {
      const errors = [...validateAgents(nextRoster, nextWorkspaces).errors, ...(claim?.errors || [])];
      if (errors.length) {
        return { status: 400, body: { error: 'agent roster is invalid', details: errors } };
      }
    }
    let restart;
    try {
      commitRoster(nextRoster, nextWorkspaces, (nextAgents) => {
        const restartRuntime = keys.some(key => (
          ['permissions', 'kimiCu', 'model', 'effort', 'wakeItems', 'autoCompact'].includes(key)
        ));
        const updates = keys.includes('homeIdentity')
          ? nextAgents.filter(agent => agent.workspace === cfg.workspace)
          : [nextAgents.find(agent => agent.id === id)];
        for (const agent of updates) {
          const result = manager.updateConfig(agent.id, agent, agent.id === id && restartRuntime);
          if (!result) throw new Error('agent is no longer registered');
          if (agent.id === id) restart = result;
        }
      });
    } catch (error) {
      return { status: 500, body: { error: `agent settings update failed: ${error.message}` } };
    }
    if (claim) {
      settings.homeIdentity = settleHomeIdentityClaim(claim, homeBridge?.delivery?.queue,
        createSay({ logbook, kind: 'home-identity' }));
    }
    if (settings.lifetick === false) lifetick?.cancel(id);
    if (keys.includes('autoWash') || keys.includes('model')) {
      Object.assign(settings, autoWashSettings(manager.get(id)));
    }
    agentBroadcast(id, { type: 'settings', ...settings });
    return { status: 200, body: { ...settings, restart } };
  }

  router.patch('/api/agents/:id/settings', async (req, res) => {
    const result = await applyWindowSettings(req.params.id, req.body || {});
    return res.status(result.status).json(result.body);
  });

  router.use(createWindowAvatarRouter({ manager, avatarTargetFor, say: createSay({ logbook, kind: 'window-avatar' }) }),
    require('./window-call-background')({ manager, avatarTargetFor, say: createSay({ logbook, kind: 'call-background' }) }));

  router.post('/api/agents/:id/archive', (req, res) => {
    const id = req.params.id;
    const cfg = manager.get(id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    const rosterIndex = currentRoster.findIndex((agent) => agent.id === id);
    if (rosterIndex < 0) return res.status(500).json({ error: 'agent roster is out of sync' });
    const ready = manager.prepareRemove(id);
    if (!ready.ok) return res.status(ready.code === 'agent_busy' ? 409 : 500).json({
      error: ready.code === 'agent_busy' ? 'agent is busy' : 'session save failed',
      code: ready.code,
      ...(ready.systemCode ? { systemCode: ready.systemCode } : {}),
    });
    const runtime = manager.runtime(id);
    const piSessionDir = cfg.runner === 'pi' && cfg.pi ? path.resolve(cfg.pi.sessionDir) : null;
    let piSessionSource = null;
    if (piSessionDir) {
      let conflictingWindow = null;
      try {
        piSessionSource = realPathIfPresent(piSessionDir);
        if (piSessionSource) {
          conflictingWindow = manager.list().find((agent) => {
            if (agent.id === id || agent.runner !== 'pi' || !agent.pi) return false;
            const otherRealPath = realPathIfPresent(path.resolve(agent.pi.sessionDir));
            return otherRealPath && pathsOverlap(piSessionSource, otherRealPath);
          });
        }
      } catch (error) {
        return res.status(500).json({ error: `Pi session directory inspection failed: ${error.message}` });
      }
      if (conflictingWindow) {
        return res.status(409).json({
          error: `Pi session directory overlaps window "${conflictingWindow.id}"`,
          code: 'pi_session_directory_shared',
        });
      }
    }
    const originalRoster = [...currentRoster];
    const detachedSideIds = new Set(!cfg.side
      ? currentRoster.filter((agent) => agent.side?.parent === id).map((agent) => agent.id) : []);
    const nextRoster = currentRoster.filter((agent) => agent.id !== id).map((agent) => {
      if (!detachedSideIds.has(agent.id)) return agent;
      const { parent, ...side } = agent.side;
      return { ...agent, side };
    });
    const { errors } = validateAgents(nextRoster, currentWorkspaces);
    if (errors.length) {
      return res.status(400).json({ error: 'agent roster is invalid', details: errors });
    }

    const avatar = windowAvatarPath(cfg.workDir, id);
    const archiveParent = path.join(path.resolve(cfg.workDir), '.mousecrew', 'archive');
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const archiveDir = path.join(archiveParent, `${id}-${timestamp}`);
    const sessions = runtime.listSessions();
    let internalPiSessionDir = null;
    let originalRosterText = null;
    const movedSources = [];

    try {
      conversationArchive.remember(cfg);
      originalRosterText = fs.readFileSync(agentsFile, 'utf8');
      let runtimeSession = null;
      if (ready.saved && fs.existsSync(runtime.sessionFile)) {
        runtimeSession = JSON.parse(fs.readFileSync(runtime.sessionFile, 'utf8'));
      }
      fs.mkdirSync(archiveParent, { recursive: true });
      fs.mkdirSync(archiveDir);
      fs.writeFileSync(path.join(archiveDir, 'window.json'), JSON.stringify({
        window: currentRoster[rosterIndex],
        sessions,
        runtime: runtimeSession,
      }, null, 2) + '\n');
      if (fs.existsSync(runtime.sessionFile)) {
        fs.copyFileSync(runtime.sessionFile, path.join(archiveDir, 'runtime-session.json'));
      }
      if (fs.existsSync(avatar)) fs.copyFileSync(avatar, path.join(archiveDir, 'avatar.png'));

      if (cfg.runner === 'pi' && cfg.pi) {
        if (!piSessionSource) {
          if (sessions.sessions.some((session) => session.sessionId)) {
            throw new Error(`Pi session directory not found: ${piSessionDir}`);
          }
        } else {
          const source = piSessionSource;
          if (!fs.statSync(source).isDirectory()) {
            throw new Error(`Pi session path is not a directory: ${piSessionDir}`);
          }
          if (pathIsInside(fs.realpathSync(archiveDir), source)) {
            throw new Error('Pi session directory cannot contain its archive directory');
          }
          fs.cpSync(source, path.join(archiveDir, 'sessions', 'pi'), {
            recursive: true,
            dereference: true,
          });
          const mousecrewDir = fs.realpathSync(path.join(path.resolve(cfg.workDir), '.mousecrew'));
          if (pathIsInside(source, mousecrewDir)) internalPiSessionDir = source;
        }
      }
      if (cfg.runner === 'claude') {
        const projectDir = path.join(
          path.resolve(cfg.claudeHome), 'projects', claudeProjectDirectory(cfg.workDir),
        );
        const cliSessionIds = [...new Set(sessions.sessions
          .map((session) => session.sessionId)
          .filter(Boolean))];
        for (const sessionId of cliSessionIds) {
          if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) {
            throw new Error(`invalid Claude session id: ${sessionId}`);
          }
          const source = path.join(projectDir, `${sessionId}.jsonl`);
          const target = path.join(archiveDir, 'sessions', 'claude', `${sessionId}.jsonl`);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.copyFileSync(source, target);
        }
      }

      const manifest = { algorithm: 'sha256', files: archiveFileList(archiveDir) };
      fs.writeFileSync(path.join(archiveDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
      verifyArchive(archiveDir);
    } catch (error) {
      fs.rmSync(archiveDir, { recursive: true, force: true });
      return res.status(500).json({ error: `archive preparation failed: ${error.message}` });
    }

    try {
      const sources = [
        ...(fs.existsSync(runtime.sessionFile)
          ? [{
            source: runtime.sessionFile,
            target: path.join(archiveDir, 'runtime-session.json'),
            restoreFromCopy: true,
          }]
          : []),
        ...(fs.existsSync(avatar)
          ? [{ source: avatar, target: path.join(archiveDir, 'avatar.png') }]
          : []),
        ...(internalPiSessionDir
          ? [{
            source: internalPiSessionDir,
            target: path.join(archiveDir, 'sessions', 'pi'),
            restoreFromCopy: true,
            directory: true,
          }]
          : []),
      ];
      for (const move of sources) {
        if (move.restoreFromCopy) {
          if (move.directory) {
            move.staging = `${move.source}.${process.pid}.${crypto.randomUUID()}.remove`;
            fs.renameSync(move.source, move.staging);
            movedSources.push(move);
            fs.rmSync(move.staging, { recursive: true });
            continue;
          }
          fs.rmSync(move.source);
        } else {
          fs.rmSync(move.target, { recursive: true, force: true });
          fs.renameSync(move.source, move.target);
        }
        movedSources.push(move);
      }
      verifyArchive(archiveDir);
      store.transaction(() => {
        commitRoster(nextRoster, currentWorkspaces, (agents) => {
          for (const sideId of detachedSideIds) {
            if (!manager.rename(sideId, agents.find((agent) => agent.id === sideId))) {
              throw new Error('side window disappeared during archive');
            }
          }
          if (!manager.remove(id)) throw new Error('agent became busy during archive');
          meetings.removeMemberFromAll(id);
        });
        if (telegram.available) telegram.disconnect(id);
      })();
      lifetick?.cancel(id);
    } catch (error) {
      const rollbackErrors = [];
      try {
        commitRoster(originalRoster, currentWorkspaces, (agents) => {
          if (!manager.get(id) && !manager.add(agents.find((agent) => agent.id === id))) {
            throw new Error('agent registry rollback failed');
          }
          for (const sideId of detachedSideIds) {
            if (!manager.rename(sideId, agents.find((agent) => agent.id === sideId))) {
              throw new Error('side window rollback failed');
            }
          }
        });
        writeRosterContent(originalRosterText);
      } catch (restoreError) {
        rollbackErrors.push(restoreError);
      }
      for (const move of [...movedSources].reverse()) {
        const temp = `${move.source}.${process.pid}.${crypto.randomUUID()}.restore`;
        try {
          fs.mkdirSync(path.dirname(move.source), { recursive: true });
          if (move.restoreFromCopy) {
            if (move.directory) fs.cpSync(move.target, temp, { recursive: true });
            else fs.copyFileSync(move.target, temp);
            fs.renameSync(temp, move.source);
          } else {
            fs.renameSync(move.target, move.source);
          }
        } catch (restoreError) {
          rollbackErrors.push(restoreError);
          try {
            fs.rmSync(temp, { recursive: true, force: true });
          } catch (cleanupError) {
            rollbackErrors.push(cleanupError);
          }
        }
      }
      for (const move of movedSources.filter((entry) => entry.staging)) {
        try {
          fs.rmSync(move.staging, { recursive: true, force: true });
        } catch (cleanupError) {
          rollbackErrors.push(cleanupError);
        }
      }
      if (rollbackErrors.length === 0) {
        try {
          fs.rmSync(archiveDir, { recursive: true, force: true });
        } catch (cleanupError) {
          rollbackErrors.push(cleanupError);
        }
      }
      const detail = rollbackErrors.length
        ? `${error.message}; rollback failed: ${rollbackErrors.map((entry) => entry.message).join('; ')}`
        : error.message;
      return res.status(500).json({ error: `archive removal failed: ${detail}` });
    }
    return res.json({ path: archiveDir });
  });

  router.put('/api/agents/:id/mouse', async (req, res) => {
    try {
      const result = await brainSwitch.switchManual(req.params.id, req.body);
      if (!result.ok) return res.status(result.status).json(result.body);
      return res.json({ ...manager.status()[req.params.id],
        brainSwitch: { carried: result.carried, reason: result.reason } });
    } catch (error) {
      manager._say('warn', `brain switch failed: ${error.message}`, { agent: req.params.id });
      return res.status(500).json({ error: 'brain switch failed', code: 'failed' });
    }
  });

  /**
   * Presence report from a terminal-window agent's sidecar.
   *
   * Only ids on the roster are accepted: an endpoint that lets a caller invent keys is an
   * endpoint that lets a caller invent crew members.
   */
  router.post('/api/agents/presence', (req, res) => {
    const { agents } = req.body || {};
    if (!agents || typeof agents !== 'object') return res.status(400).json({ error: 'agents object required' });
    const accepted = [];
    for (const [id, v] of Object.entries(agents)) {
      const cfg = manager.get(id);
      if (!cfg || cfg.transport !== 'terminal') continue;
      if (!deviceKeyMay(req, { window: id })) continue;
      const state = PRESENCE_STATES.has(v && v.state) ? v.state : 'stopped';
      terminalPresence[id] = { state, detail: (v && v.detail) || null, ts: Date.now() };
      bridged.notePresence(id);
      accepted.push(id);
    }
    res.json({ ok: true, accepted });
  });

  /** Rotate an agent onto a fresh session (the "new window" button). */
  router.post('/api/agents/:id/session/new', async (req, res) => {
    const rt = manager.runtime(req.params.id);
    if (!rt) return res.status(404).json({ error: 'not a local agent' });
    if (heldSinceOffered(req.body, rt) ? respondToHold(res, rt) : respondHoldNewSession(res, rt)) return;
    try {
      const washFailure = rt.washFailure?.();
      if (washFailure && (washFailure.stage !== 'fallback_failed' || !rt.canArchive()
          || !manager.retryHandoffPrewrite(req.params.id, rt))) {
        return res.status(409).json({ error: 'agent is busy', code: 'agent_busy' });
      }
      const result = await washSession(manager, req.params.id, {
        ...(washFailure ? { auto: true, retry: true } : {}),
        onProgress: event => agentBroadcast(req.params.id, event),
      });
      if (result.status === 'busy') {
        return res.status(409).json({ error: 'agent is busy', code: 'agent_busy' });
      }
      if (result.status === 'cybersecurity_hold') {
        return respondHoldNewSession(res, rt) || respondToHold(res, rt);
      }
      const { status: _status, ...body } = result;
      return res.json({ ok: true, ...body });
    } catch (error) {
      return res.status(500).json({ error: `session wash failed: ${error.message}` });
    }
  });

  router.get('/api/agents/:id/sessions', (req, res, next) => {
    const rt = manager.runtime(req.params.id);
    if (!rt) return res.status(404).json({ error: 'not a local agent' });
    return sessionIndex.sessionPage(rt, req.query, sides.threads.orderTitles, store.db)
      .then(({ status, body }) => res.status(status).json(body), next);
  });

  router.get('/api/agents/:id/sessions/:localSessionId/handoff', (req, res) => {
    const rt = manager.runtime(req.params.id);
    if (!rt) return res.status(404).json({ error: 'not a local agent' });
    const entry = rt._sessionLedger.readSessions().find(
      item => item.localSessionId === req.params.localSessionId);
    if (!entry) return res.status(404).json({ error: 'no such session' });
    if (entry.localSessionId === rt.localSessionId) {
      return res.json({ status: 'open' });
    }
    const handoff = sessionIndex.readHandoffText(fs, entry);
    return res.json(handoff.status === 'written'
      ? { status: 'written', text: handoff.text } : { status: 'none' });
  });

  router.post('/api/agents/:id/session/switch', (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (cfg.transport !== 'local') return res.status(404).json({ error: 'not a local agent' });
    const rt = manager.runtime(req.params.id);
    if (!capabilitiesFor(cfg.runner).resume) {
      return res.status(409).json({
        error: `session rotation is not supported for ${cfg.runner} agents`,
        code: 'session_rotation_unsupported',
      });
    }
    const result = rt.switchSession(req.body && req.body.localSessionId);
    if (result.reason === 'not_found') return res.status(404).json({ error: 'session not found' });
    if (result.reason === 'runner_mismatch') {
      return res.status(409).json({
        error: 'session belongs to a different runner', code: 'session_runner_mismatch',
      });
    }
    if (result.reason === 'busy') return res.status(409).json({ error: 'agent is busy' });
    res.json(result);
  });

  router.use(createAgentImportRouter({ manager, timing: config.piSummary }));

  /** Queue a wash-backed rotation after current, queued, approval, and background work.
   * `{"force": true}` opens an empty session at once, without a model-written handoff:
   * the App's "开空白会话", `rotate --force`, and a held window that cannot write one.
   * It refuses with agent_busy while a turn, background task, approval, or session change is in flight.
   * With `"ifUnheld": true` (here and on session/new) it refuses a window a safety verdict has held since the offer. */
  router.post('/api/agents/:id/session/rotate', (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (cfg.transport !== 'local' || !capabilitiesFor(cfg.runner).resume) {
      return res.status(501).json({
        error: `session rotation is not supported for ${cfg.transport === 'local' ? cfg.runner : cfg.transport} agents`,
        code: 'session_rotation_unsupported',
      });
    }
    if (cfg.side?.collected === true) {
      return res.status(409).json({
        error: 'side window is collected; open it and click Retry wash', code: 'side_collected',
      });
    }
    const force = req.body && req.body.force;
    if (force !== undefined && force !== true) {
      return res.status(400).json({ error: 'force must be true' });
    }
    const runtime = manager.runtime(req.params.id);
    if (force !== true ? runtime.humanReviewHeld?.() : heldSinceOffered(req.body, runtime)) return respondToHold(res, runtime);
    const result = runtime.rotate(force === true ? { force: true } : undefined);
    if (result.reason === 'wash_locked') {
      return res.status(409).json({
        error: 'session wash is locked; open the App and click Retry wash', code: 'wash_locked',
      });
    }
    if (result.reason === 'agent_busy') {
      return res.status(409).json({
        error: 'agent is busy; stop the current turn and try again', code: 'agent_busy',
      });
    }
    res.json(result);
  });

  router.post('/api/agent/:id/abort', (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (cfg.transport !== 'local') return res.status(404).json({ error: 'not a local agent' });
    const rt = manager.runtime(req.params.id);
    const result = rt.abort();
    res.status(result.reason === 'unsupported' ? 409 : 200).json(result);
  });

  router.post('/api/agent/:id/restart', (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (cfg.transport !== 'local') return res.status(404).json({ error: 'not a local agent' });
    const result = manager.runtime(req.params.id).restart();
    res.status(result.reason === 'no-persistent-process' ? 409 : 200).json(result);
  });

  router.post('/api/agent/:id/wake', (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (cfg.transport !== 'local') return res.status(404).json({ error: 'not a local agent' });
    const result = manager.runtime(req.params.id).wake();
    res.status(result.reason === 'no-persistent-process' ? 409 : 200).json(result);
  });

  router.post('/api/agent/:id/approval/:requestId', (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg || cfg.transport !== 'local') return res.status(404).json({ error: 'not a local agent' });
    const decision = req.body && req.body.decision;
    if (!['allow', 'deny', 'allow_session'].includes(decision)) {
      return res.status(400).json({ error: 'decision must be "allow", "deny", or "allow_session"' });
    }
    const result = manager.runtime(req.params.id).answerApproval(req.params.requestId, decision);
    if (result.reason === 'not_found') return res.status(404).json({ error: 'approval request not found' });
    if (result.reason === 'resolved') return res.status(409).json({ error: 'approval request already resolved' });
    return res.json(result);
  });

  // ---------- direct messages ----------

  router.get('/api/dm/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('data: {"type":"connected"}\n\n');
    dmClients.set(res, req);
    const hb = setInterval(() => { try { res.write(': heartbeat\n\n'); } catch {} }, 15_000);
    req.on('close', () => { clearInterval(hb); dmClients.delete(res); });
  });

  /** Catch-up for a sidecar that reconnected: everything still unacknowledged. */
  router.get('/api/dm/pending', (req, res) =>
    res.json({ pending: pendingDms.pending(req.query.since ? String(req.query.since) : null).filter(event => deviceKeyMay(req, { window: event.target })) }));

  router.get('/api/agent/:id/history', readHistory);
  router.post('/api/agent/:id/history/matches', createHomeDmMatches({ db: store.db, mayRead: mayReadHistory }));

  router.get('/api/agent/:id/todo', (req, res) => {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: `unknown agent "${req.params.id}"` });
    if (cfg.transport !== 'local') {
      return res.status(409).json({ error: 'only local windows have todo lists' });
    }
    return res.json(manager.runtime(req.params.id).readTodo());
  });

  router.get('/api/agent/:id/attachment', homeDmAttachments.read);

  /** Every window on one numbered stream: reconnect with `server` and `since` for just the gap. */
  router.get('/api/agents/events', liveFeed.open);

  router.get('/api/agent/:id/commands', async (req, res) => {
    const id = req.params.id;
    const cfg = manager.get(id);
    if (!cfg) return res.status(404).json({ error: `unknown agent "${id}"` });
    if (cfg.transport !== 'local' || !capabilitiesFor(cfg.runner).slashCommands) {
      return res.status(409).json({ error: 'commands require a local Claude or Pi window' });
    }
    return res.json(await manager.runtime(id).readCommands());
  });

  router.post('/api/agent/:id/command', async (req, res) => {
    const id = req.params.id;
    const cfg = manager.get(id);
    if (!cfg) return res.status(404).json({ error: `unknown agent "${id}"` });
    if (cfg.transport !== 'local' || !capabilitiesFor(cfg.runner).slashCommands) {
      return res.status(409).json({ error: 'commands require a local Claude or Pi window' });
    }
    const { command, clientMessageId } = req.body || {};
    if (typeof command !== 'string' || command[0] !== '/') {
      return res.status(400).json({ error: 'command must be a string starting with "/"' });
    }
    if (clientMessageId !== undefined
        && (typeof clientMessageId !== 'string'
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientMessageId))) {
      return res.status(400).json({ error: 'clientMessageId must be a UUID' });
    }
    const name = commandName(command);
    if (!name) return res.status(400).json({ error: 'command name is required after "/"' });
    if (SHELL_OWNED_COMMANDS.has(name)) {
      return res.status(409).json({
        error: `/${name} changes shell-owned session or model state; use the existing window control instead`,
      });
    }
    const runtime = manager.runtime(id);
    if (capabilitiesFor(cfg.runner).liveCommandList) {
      const available = await runtime.readCommands();
      if (!available.known || !available.commands.some(item => item.name === name)) {
        return res.status(409).json({ error: `/${name} is unavailable in this shell` });
      }
    }
    let work;
    try {
      work = enqueueLocalCommand(id, command, name, undefined, clientMessageId);
    } catch (error) {
      return res.status(500).json({ error: `command persistence failed: ${error.message}` });
    }
    await work.dispatched;
    res.json({ ok: true, ...(work.interjected ? { interjected: true } : {}) });
    try {
      await work;
    } catch (error) {
      agentBroadcast(id, {
        type: 'error', ...(error.reported ? { reported: true } : { text: error.message }),
      });
    }
  });

  router.post('/api/agent/:id/shell', (req, res) => {
    const id = req.params.id;
    const cfg = manager.get(id);
    if (!cfg) return res.status(404).json({ error: `unknown agent "${id}"` });
    if (cfg.transport !== 'local' || !capabilitiesFor(cfg.runner).persistent) {
      return res.status(409).json({ error: 'shell commands require a local Claude or Pi window' });
    }
    const { command } = req.body || {};
    if (typeof command !== 'string' || !command.trim()) {
      return res.status(400).json({ error: 'command must be a non-empty string' });
    }
    try {
      const shell = manager.runtime(id).startShell(command);
      return res.status(202).json({ ok: true, id: shell.id, command, startedAt: shell.startedAt });
    } catch (error) {
      if (error.code === 'shell_active') return res.status(409).json({ error: error.message, code: error.code });
      if (error.code === 'shell_invalid') return res.status(400).json({ error: error.message, code: error.code });
      if (error.code === 'shell_unavailable') return res.status(409).json({ error: error.message, code: error.code });
      return res.status(500).json({ error: `shell start failed: ${error.message}` });
    }
  });

  router.post('/api/agent/:id/shell/abort', (req, res) => {
    const id = req.params.id;
    const cfg = manager.get(id);
    if (!cfg) return res.status(404).json({ error: `unknown agent "${id}"` });
    if (cfg.transport !== 'local' || !capabilitiesFor(cfg.runner).persistent) {
      return res.status(409).json({ error: 'shell commands require a local Claude or Pi window' });
    }
    const runtime = manager.runtime(id);
    if (!runtime.abortShell()) {
      return res.status(409).json({ error: 'no shell command is running', code: 'shell_idle' });
    }
    return res.status(202).json({ ok: true });
  });

  /** Human -> one agent. */
  router.post('/api/agent/:id/chat', async (req, res) => {
    if (!manager.get(req.params.id)) return res.status(404).json({ error: `unknown agent "${req.params.id}"` });
    if (!deviceKeyMay(req, { window: req.params.id })) return res.status(403).json({ error: 'forbidden' });
    const id = manager.companionActive()?.inbox(req.params.id) ?? req.params.id;
    const cfg = manager.get(id);
    const { message = '', attachments, delivery, clientMessageId, source } = req.body || {};
    if (typeof message !== 'string') return res.status(400).json({ error: 'message must be a string' });
    if (source !== undefined && (source !== 'telegram'
        || delivery !== undefined || cfg.transport !== 'terminal')) {
      return res.status(400).json({ error: 'source must be "telegram", pulled windows only' });
    }
    if (clientMessageId !== undefined
        && (typeof clientMessageId !== 'string'
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientMessageId))) {
      return res.status(400).json({ error: 'clientMessageId must be a UUID' });
    }
    if (delivery !== undefined
        && (typeof delivery !== 'string' || !['group', 'lifetick'].includes(delivery))) {
      return res.status(400).json({ error: 'delivery must be "group" or "lifetick"' });
    }
    if (delivery !== undefined && attachments !== undefined) {
      return res.status(400).json({ error: 'delivery messages cannot include attachments' });
    }
    if (delivery !== undefined && cfg.transport !== 'local') {
      return res.status(409).json({ error: 'delivery messages require a local window' });
    }
    if (!message && (!Array.isArray(attachments) || attachments.length === 0)) {
      return res.status(400).json({ error: 'message or attachments required' });
    }
    if (attachments !== undefined && !cfg.bridged && (cfg.transport !== 'local' || !cfg.workDir)) {
      return res.status(409).json({ error: 'only local windows accept attachments' });
    }

    const forward = homeDmForward.gate(cfg, { delivery, attachments });
    if (forward) {
      let home;
      try { home = await homeDmForward.file({ id, cfg, message, clientMessageId, attachments }); }
      catch (error) {
        const failure = homeDmForward.statusOf(error);
        return res.status(failure.status).json(failure.body);
      }
      return res.json({ ok: true, dmId: home.dmId });
    }
    if (cfg.bridged) return homeDmAttachments.offer(req, res, cfg, pendingDms);

    if (cfg.transport === 'terminal') {
      const metadata = { dm: true, ...(source ? { source } : {}) };
      const { dmId } = pendingDms.offer({ id, message, ts: new Date().toISOString(), metadata, clientMessageId });
      return res.json({ ok: true, dmId });
    }
    const sent = await sendLocalDmReported({
      manager, sides, enqueueLocalDirectMessage, id, cfg, message, attachments, delivery, clientMessageId, source,
    }, agentBroadcast);
    if (!sent.ok) return res.status(sent.status).json(sent.body);
    await sent.work.dispatched;
    res.json({ ok: true, inbox: id, ...(sent.work.interjected ? { interjected: true } : {}) });
  });

  /** Agent -> human, in the same 1:1 thread. */
  router.post('/api/dm/:id/post', homeDmAttachments.post);

  /** Delivery receipt; `expired` additionally leaves a visible system line in the thread. */
  router.post('/api/dm/:id/ack', (req, res) => {
    if (!deviceKeyMay(req, { window: req.params.id })) return res.status(403).json({ error: 'forbidden' });
    return pendingDms.receipt(req, res);
  });

  return Object.assign(router, { orderBrain, reportMain, relayHandoffs, calls: {
    subscribe: liveFeed.subscribe,
    send: args => sendLocalDmReported({ manager, sides, enqueueLocalDirectMessage, ...args }, agentBroadcast),
  } });
}

module.exports = { createAgentsRouter, PRESENCE_STATES };
