const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const bus = require('../src/lib/event-bus');
const { AgentManager } = require('../src/lib/agent-manager');
const sendBackgroundMessage = require('../src/lib/background-message');
const { createDispatcher } = require('../src/lib/dispatch');
const { createSideDispatch } = require('../src/lib/side-dispatch');
const { createHomeFailureReporter } = require('../src/lib/wash-failure');
const { UserReports } = require('../src/lib/user-reports');
const { createDispatcherNotify } = require('../src/lib/dispatcher-notify');
const { buildIdentity } = require('../src/lib/identity');
const { WorkspaceRules } = require('../src/lib/workspace');
const { normalizeAgent } = require('../src/config');
const HomeInbox = require('../src/lib/HomeInbox');
const { createDispatchWindowRoute } = require('../src/lib/dispatch-window-route');

// Dispatch is where a decision either gets consulted or quietly does not. These tests
// assert the wiring, not the rules — the rules have their own file.

const CREW = [
  { id: 'local-one', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp' },
  { id: 'far-one', transport: 'remote' },
  { id: 'window-one', transport: 'terminal', terminal: { adapter: 'none' } },
].map(normalizeAgent);
const APP_GROUP_CREW = [
  { id: 'local-one', transport: 'local', runner: 'pi', workDir: '/tmp',
    pi: { command: ['pi'], provider: 'test', model: 'test', extensions: [] } },
].map(normalizeAgent);

function harness({ agents = CREW, workspaces, homeGroupSettings = null, runtimeFactory = null } = {}) {
  const identity = buildIdentity(agents, workspaces || []);
  const posted = [];
  const broadcasts = [];
  const hub = {
    post: (m) => { posted.push(m); return identity.normalizeAgentId(m.sender); },
    broadcast: (event) => broadcasts.push(event),
  };
  const sent = [];
  const manager = new EventEmitter();
  manager.registry = new Map(agents.map((a) => [a.id, a]));
  manager.remotes = new Map();
  manager.get = (id) => manager.registry.get(id) || null;
  let replyText = null;   // set per test when the reply itself needs to mention someone
  manager.runtime = runtimeFactory || ((id) => ({
    send: async (text, opts) => {
      sent.push({ id, text, opts });
      // Mirror AgentRuntime exactly, including its fail-open contract: a freshness check
      // that throws must not propagate, it must deliver. A stub that lets the throw escape
      // would be testing a runtime that does not exist.
      if (typeof opts.freshness === 'function') {
        let v = null;
        try { v = opts.freshness(); } catch { v = null; }
        if (v && v.skip) return { text: '', skipped: 'stale', reason: v.reason };
      }
      if (typeof opts.onStart === 'function') opts.onStart();
      return { text: replyText || `reply from ${id}` };
    },
  }));
  manager.waitForRemote = async () => true;

  const dispatcher = createDispatcher({
    manager, identity, hub,
    workspace: new WorkspaceRules(agents, workspaces || []),
    config: {
      remoteBridge: { reconnectWaitMs: 10 },
      workspaces: workspaces === undefined
        ? [{ id: 'empty', displayName: 'Empty', workDir: '/tmp/empty' }]
        : workspaces,
    },
    homeGroupSettings,
  });
  const setReply = (t) => { replyText = t; };
  return { dispatcher, hub, posted, broadcasts, sent, manager, identity, setReply };
}

function realRuntimeReportRig(t, { mode }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dispatch-report-${mode}-`));
  const workspaces = [
    { id: 'front', displayName: 'Front', workDir: dir },
    { id: 'main-ws', displayName: 'Main', workDir: dir },
  ];
  const crew = [
    { id: 'worker', displayName: '前窗', workspace: 'front', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: dir },
    { id: 'main', displayName: '主窗', workspace: 'main-ws', transport: 'local',
      runner: mode === 'start-failure' ? 'claude' : 'pi',
      autoWash: { enabled: false }, localMcp: false, kimiCu: false,
      pi: { provider: 'fake', model: 'fake', sessionDir: dir, extensions: [], args: [] }, workDir: dir },
  ].map(normalizeAgent);
  const loginExpiry = mode === 'login' ? {
    register: () => ({
      locked: () => true, status: () => ({ needed: true, message: 'login required' }),
      updateConfig() {}, close() {}, retry: job => job,
    }),
  } : null;
  const spawned = [];
  const manager = new AgentManager(crew, {
    dataDir: dir, loginExpiry,
    spawn: () => {
      if (mode !== 'start-failure') {
        return assert.fail('held, locked, or busy reports must not start a process');
      }
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.stdin = new PassThrough();
      proc.kill = () => proc.emit('close', 143);
      spawned.push(proc);
      return proc;
    },
  });
  const runtime = manager.runtime('main');
  if (mode === 'busy') {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.kill = () => {};
    runtime.proc = proc;
    runtime.state = 'busy';
    runtime.currentJob = { message: 'already running', opts: {}, _chunks: [] };
  } else if (mode === 'hold') runtime.holdForHumanReview();
  const dispatcher = createDispatcher({
    manager, identity: buildIdentity(crew, workspaces),
    hub: { post() {}, broadcast() {} }, workspace: new WorkspaceRules(crew, workspaces),
    config: { workspaces },
  });
  const pushes = [];
  const mainAgent = { resolve: () => ({
    workspace: 'main-ws', window: 'main', problem: null, agent: crew[1],
  }) };
  const userReports = new UserReports({
    dataDir: dir, manager, mainAgent,
    phonePush: { notify: async (...args) => { pushes.push(args); return { targets: 1 }; } },
    randomUUID: (() => { let n = 0; return () => `${mode}-${++n}`; })(),
  });
  const report = createHomeFailureReporter({ manager, mainAgent, dispatcher, userReports });
  t.after(() => {
    dispatcher.detach();
    runtime.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { report, pushes, runtime, userReports, dir, spawned };
}

async function settlesWithin(work, milliseconds = 100) {
  return Promise.race([
    Promise.resolve(work).then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), milliseconds)),
  ]);
}

test('a local agent gets the message and its reply reaches the group', async () => {
  const { dispatcher, posted, sent, manager } = harness();
  const deliveries = [];
  manager.on('delivery', event => deliveries.push(event));
  const reply = await dispatcher.dispatchTo('local-one', 'do the thing', 'human');
  assert.equal(reply, 'reply from local-one');
  assert.equal(sent.length, 1);
  assert.equal(posted[0].sender, 'local-one');
  assert.deepEqual(deliveries, [{ agent: 'local-one', delivery: 'group', from: 'human', excerpt: 'do the thing' }]);
});

test('a listed App-group sender interjects a busy visible turn and a silent follow-up posts nothing', async () => {
  const sends = [];
  const interjections = [];
  let resolveNormal;
  const runtime = {
    currentTurnIsAppGroup: () => false,
    send: (text, opts) => {
      sends.push({ text, opts });
      if (text.includes('补一次群里的回复机会')) return Promise.resolve({ text: '「 不回群 」。' });
      return new Promise(resolve => { resolveNormal = resolve; });
    },
    interject: (message, opts) => {
      interjections.push({ message, opts });
      opts.onInterjectionStatus('delivered');
      return Promise.resolve({ delivered: true });
    },
  };
  const h = harness({
    agents: APP_GROUP_CREW,
    homeGroupSettings: { get: () => ({ senders: ['human'], fallbackMinutes: 10 }) },
    runtimeFactory: () => runtime,
  });
  h.dispatcher.dispatchMentions('@local-one hello', 'human');
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(interjections.length, 1);
  assert.match(interjections[0].message, /插进来的群消息/);
  assert.match(interjections[0].message, /\[group\] human: @local-one hello/);
  assert.equal(typeof sends[0].opts.groupTurn, 'string');
  assert.equal(interjections[0].opts.groupTurn, sends[0].opts.groupTurn);
  assert.equal(sends.filter(item => item.text.includes('补一次群里的回复机会')).length, 1);
  assert.deepEqual(sends[0].opts.freshness(), { skip: true, reason: 'app_group_interjected' });
  resolveNormal({ text: '', skipped: 'stale' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.posted.length, 0, 'neither the stale ordinary turn nor 不回群 posts to the group');
  h.dispatcher.detach();
});

test('symbol-wrapped 不回群 stays silent while mid-sentence mentions still post', async () => {
  for (const reply of ['`不回群`', '```\n不回群\n```', '~不回群~', '> 不回群', '<不回群>', '不回群～', 'done, but 不回群 here']) {
    const runtime = {
      currentTurnIsAppGroup: () => false,
      send: async (text) => (text.includes('补一次群里的回复机会')
        ? { text: reply } : { text: '', skipped: 'stale' }),
      interject: (message, opts) => {
        opts.onInterjectionStatus('delivered');
        return Promise.resolve({ delivered: true });
      },
    };
    const h = harness({
      agents: APP_GROUP_CREW,
      homeGroupSettings: { get: () => ({ senders: ['human'], fallbackMinutes: 10 }) },
      runtimeFactory: () => runtime,
    });
    h.dispatcher.dispatchMentions('@local-one hello', 'human');
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    const silent = reply.startsWith('done');
    assert.equal(h.posted.length, silent ? 1 : 0,
      `${JSON.stringify(reply)} should ${silent ? 'post' : 'stay silent'}`);
    h.dispatcher.detach();
  }
});

test('a cold-started window logs no unavailable line for its first App-group message', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-cold-'));
  const logs = [];
  const procs = [];
  const logbook = { append: entry => logs.push(entry) };
  const cfg = normalizeAgent({
    id: 'cold-one', transport: 'local', runner: 'pi', workDir: dir,
    autoWash: { enabled: false }, localMcp: false, kimiCu: false,
    pi: { provider: 'fake', model: 'fake', sessionDir: dir, extensions: [], args: [] },
  });
  const manager = new AgentManager([cfg], {
    dataDir: dir, logbook,
    spawn: (_command, args) => {
      const proc = new EventEmitter();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.stdin = new PassThrough();
      proc.kill = () => proc.emit('close', 143);
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        process.nextTick(() => {
          proc.stdout.write(JSON.stringify({ status: 'ready', authType: 'api_key' }) + '\n');
          proc.emit('close', 0);
        });
      } else procs.push(proc);
      return proc;
    },
  });
  const dispatcher = createDispatcher({
    manager, identity: buildIdentity([cfg]), logbook,
    hub: { post() {}, broadcast() {} }, config: {},
    homeGroupSettings: { get: () => ({ senders: ['human'], fallbackMinutes: 10 }) },
  });
  dispatcher.dispatchTo('cold-one', 'first cold-start message', 'human', { sender: 'human' }).catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(procs.length, 1, 'the ordinary turn spawned the process');
  assert.equal(logs.filter(row => row.kind === 'app-group-interjection').length, 0,
    'the first attempt stays silent while the port is not ready');
  dispatcher.detach();
  manager.destroyAll();
});

test('an interjected order message keeps the ordinary start markers', async () => {
  const agents = [{
    id: 'side-one', transport: 'local', runner: 'pi', workDir: '/tmp/side',
    side: { parent: 'main-one', branch: 'b', parentThread: 't', collected: false },
    pi: { command: ['pi'], provider: 'test', model: 'test', extensions: [] },
  }].map(normalizeAgent);
  let resolveOriginal;
  const runtime = {
    currentTurnIsAppGroup: () => true,
    send: () => new Promise(resolve => { resolveOriginal = resolve; }),
    interject: (_message, opts) => {
      opts.onInterjectionStatus('delivered', 'session-one');
      return Promise.resolve({ delivered: true, localSessionId: 'session-one' });
    },
  };
  const h = harness({
    agents,
    homeGroupSettings: { get: () => ({ senders: ['human'], fallbackMinutes: 10 }) },
    runtimeFactory: () => runtime,
  });
  const recorded = [];
  const deliveries = [];
  h.manager.recordOrder = (id, orderId) => recorded.push([id, orderId]);
  h.manager.on('delivery', event => deliveries.push(event));

  const mention = `${String.fromCharCode(64)}side-one`;
  const orderId = ['MOU', '1'].join('-');
  h.dispatcher.dispatchMentions(mention, 'human', { orderRef: { id: orderId, record: true } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(recorded, [['side-one', orderId]]);
  assert.deepEqual(deliveries, [{
    agent: 'side-one', delivery: 'group', from: 'human', excerpt: mention,
    localSessionId: 'session-one',
  }]);
  // 只是知会（没带「有活」标的单号）不记单，消息照送（B3：和记单同一张表）
  h.dispatcher.dispatchMentions(mention, 'human', { orderRef: { id: 'APP-9' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(recorded, [['side-one', orderId]]);
  assert.equal(deliveries.length, 2);
  resolveOriginal({ text: '', skipped: 'stale' });
  h.dispatcher.detach();
});

// 带着 record 标记递进来的单（负责人/审理人收到「有活」）记进会话
// 索引；只是知会（不带标或 record:false）不记。记到收到那段，主窗也记——
// 和侧窗的改名是两个口，同一张单同一段不重复。
test('orderRef with record:true records the order on the receiving window only', async () => {
  const agents = [
    { id: 'main-one', transport: 'local', runner: 'pi', workDir: '/tmp/m',
      pi: { command: ['pi'], provider: 'test', model: 'test', extensions: [] } },
    { id: 'dispatcher-one', transport: 'local', runner: 'pi', workDir: '/tmp/d',
      pi: { command: ['pi'], provider: 'test', model: 'test', extensions: [] } },
  ].map(normalizeAgent);
  const h = harness({ agents });
  const recorded = [];
  h.manager.recordOrder = (id, orderId) => recorded.push([id, orderId]);

  h.dispatcher.dispatchMentions('派下来了', 'system',
    { orderRef: { id: 'APP-7', record: true }, to: ['main-one'] });
  await new Promise(resolve => setImmediate(resolve));
  h.dispatcher.dispatchMentions('只是知会', 'system',
    { orderRef: { id: 'APP-8' }, to: ['main-one'] });
  h.dispatcher.dispatchMentions('催一下', 'system',
    { orderRef: { id: 'APP-8', record: false }, to: ['main-one'] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(recorded, [['main-one', 'APP-7']],
    '只有带 record 标的那条记了；同窗不同单、知会都不记');
  h.dispatcher.detach();
});

test('a one-hop forwarded App-group message keeps its follow-up one-hop', async () => {
  const agents = [
    { id: 'sender-one', transport: 'local', runner: 'pi', workDir: '/tmp/a',
      pi: { command: ['pi'], provider: 'test', model: 'test', extensions: [] } },
    { id: 'target-one', transport: 'local', runner: 'pi', workDir: '/tmp/b',
      pi: { command: ['pi'], provider: 'test', model: 'test', extensions: [] } },
    { id: 'third-one', transport: 'local', runner: 'pi', workDir: '/tmp/c',
      pi: { command: ['pi'], provider: 'test', model: 'test', extensions: [] } },
  ].map(normalizeAgent);
  let resolveOriginal;
  let thirdCalls = 0;
  const target = {
    currentJob: { opts: { source: 'dm' } },
    currentTurnIsAppGroup: () => false,
    send: text => (text.includes('补一次群里的回复机会')
      ? Promise.resolve({ text: '@third-one do next' })
      : new Promise(resolve => { resolveOriginal = resolve; })),
    interject: (_message, opts) => {
      opts.onInterjectionStatus('delivered');
      return Promise.resolve({ delivered: true });
    },
  };
  const third = {
    send: async () => { thirdCalls++; return { text: 'done' }; },
  };
  const h = harness({
    agents,
    homeGroupSettings: { get: () => ({ senders: ['sender-one'], fallbackMinutes: 10 }) },
    runtimeFactory: id => (id === 'target-one' ? target : third),
  });

  h.dispatcher.fireReplyDispatches('@target-one do this', 'sender-one');
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  resolveOriginal({ text: '', skipped: 'stale' });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(thirdCalls, 0);
  assert.deepEqual(h.posted.map(message => message.sender), ['target-one']);
  h.dispatcher.detach();
});

test('an interjection into the current App-group turn needs no follow-up', async () => {
  const sends = [];
  let resolveNormal;
  const runtime = {
    currentTurnIsAppGroup: () => true,
    send: (text, opts) => {
      sends.push({ text, opts });
      return new Promise(resolve => { resolveNormal = resolve; });
    },
    interject: (_message, opts) => {
      opts.onInterjectionStatus('delivered');
      return Promise.resolve({ delivered: true });
    },
  };
  const h = harness({
    agents: APP_GROUP_CREW,
    homeGroupSettings: { get: () => ({ senders: ['human'], fallbackMinutes: 10 }) },
    runtimeFactory: () => runtime,
  });
  h.dispatcher.dispatchMentions('@local-one hello', 'human');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends.length, 1, 'only the stale ordinary copy exists; no group follow-up is queued');
  resolveNormal({ text: '', skipped: 'stale' });
  h.dispatcher.detach();
});

test('three App-group messages interjected into one visible round queue one follow-up', async () => {
  const sends = [];
  const normalResolvers = [];
  let resolveFollowup;
  const runtime = {
    currentTurnIsAppGroup: () => false,
    send: (text, opts) => {
      sends.push({ text, opts });
      if (text.includes('补一次群里的回复机会')) {
        return new Promise(resolve => { resolveFollowup = resolve; });
      }
      return new Promise(resolve => normalResolvers.push(resolve));
    },
    interject: (_message, opts) => {
      opts.onInterjectionStatus('delivered');
      return Promise.resolve({ delivered: true });
    },
  };
  const h = harness({
    agents: APP_GROUP_CREW,
    homeGroupSettings: { get: () => ({ senders: ['human'], fallbackMinutes: 10 }) },
    runtimeFactory: () => runtime,
  });
  h.dispatcher.dispatchMentions('@local-one one', 'human');
  h.dispatcher.dispatchMentions('@local-one two', 'human');
  h.dispatcher.dispatchMentions('@local-one three', 'human');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends.filter(item => item.text.includes('补一次群里的回复机会')).length, 1);
  for (const resolve of normalResolvers) resolve({ text: '', skipped: 'stale' });
  resolveFollowup({ text: '' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.posted.length, 0);
  h.dispatcher.detach();
});

test('an agent reply carries its window id into the App-group sender list', async () => {
  const agents = [
    { id: 'sender-one', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp/a' },
    { id: 'target-one', transport: 'local', runner: 'pi', workDir: '/tmp/b',
      pi: { command: ['pi'], provider: 'test', model: 'test', extensions: [] } },
  ].map(normalizeAgent);
  let interjected = 0;
  let resolveNormal;
  const runtime = {
    currentTurnIsAppGroup: () => true,
    send: () => new Promise(resolve => { resolveNormal = resolve; }),
    interject: (_message, opts) => {
      interjected++;
      opts.onInterjectionStatus('delivered');
      return Promise.resolve({ delivered: true });
    },
  };
  const h = harness({
    agents,
    homeGroupSettings: { get: () => ({ senders: ['sender-one'], fallbackMinutes: 10 }) },
    runtimeFactory: () => runtime,
  });
  h.dispatcher.fireReplyDispatches('@target-one take this', 'sender-one');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(interjected, 1);
  resolveNormal({ text: '', skipped: 'stale' });
  h.dispatcher.detach();
});

test('mentioning an empty workspace posts one explicit system notice', () => {
  const { dispatcher, posted, sent } = harness();
  assert.deepEqual(dispatcher.dispatchMentions('@Empty please start', 'human'), []);
  assert.equal(sent.length, 0);
  assert.deepEqual(posted, [{
    role: 'system',
    content: 'The Empty workspace does not have any windows yet.',
    sender: 'system',
    extraMeta: { mentions: [] },
  }]);
});

// C-005（修订 4）：家存进群的鼠回话也带「叫谁」栏，和真叫的同一次结果。
const BRIDGED_CFG = { id: 'zz9-main', displayName: '测二主窗',
  aliases: ['ce2shu', '测二鼠', 'TestMouse2'], bridged: true, transport: 'terminal',
  workspace: null, workspaceIdentity: { id: 'ce2shu', name: '测二鼠', aliases: ['TestMouse2'] } };

test('C-005：鼠的回话 @ 住在别处的窗 ⇒ 存下的栏是那扇窗、叫鼠标记对（成员照它递）', async () => {
  const { dispatcher, posted, setReply } = harness({ agents: [...APP_GROUP_CREW, BRIDGED_CFG] });
  setReply('@测二鼠 看一下');
  const reply = await dispatcher.dispatchTo('local-one', '干活', 'human');
  assert.equal(reply, '@测二鼠 看一下');
  const row = posted.find(m => m.content === '@测二鼠 看一下');
  assert.deepEqual(row.extraMeta.mentions, [{ id: 'zz9-main', mouseTarget: true }],
    '栏里是经桥那扇窗、按鼠名叫的标 mouseTarget');
  dispatcher.detach();
});

test('C-005：不往下叫的那一跳 ⇒ 栏在、是空（⛔ 不带，带了成员会按正文多叫一跳）', async () => {
  const { dispatcher, posted, setReply } = harness({ agents: [...APP_GROUP_CREW, BRIDGED_CFG] });
  setReply('@测二鼠 看一下');
  await dispatcher.dispatchTo('local-one', '被回话叫醒的一轮', 'display', { reDispatch: false });
  const row = posted.find(m => m.content === '@测二鼠 看一下');
  assert.deepEqual(row.extraMeta.mentions, [], '不往下叫：栏在、是空');
  assert.equal(row.extraMeta.noDispatch, true, '「不再叫人」记号照旧');
  dispatcher.detach();
});

test('C-005 回归：本机鼠 @ 本机鼠照旧叫醒一次，栏里是它、叫的同一次', async () => {
  const crew = [
    { id: 'local-one', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp' },
    { id: 'local-two', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp' },
  ].map(normalizeAgent);
  const { dispatcher, posted, sent, setReply } = harness({ agents: crew });
  setReply('@local-two 看一下');
  await dispatcher.dispatchTo('local-one', '干活', 'human');
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.filter(s => s.id === 'local-two').length, 1, 'local-two 被叫醒一次');
  const row = posted.find(m => m.sender === 'local-one');
  assert.deepEqual(row.extraMeta.mentions, [{ id: 'local-two', mouseTarget: false }]);
  // 被叫醒的那一跳存的回话：栏是空、带记号（上面那格的规矩）
  const secondHop = posted.find(m => m.sender === 'local-two');
  assert.deepEqual(secondHop.extraMeta.mentions, []);
  assert.equal(secondHop.extraMeta.noDispatch, true);
  dispatcher.detach();
});

// C-008（修订 7）：家写进群的错误行家自己一个都没叫 ⇒ 照「不往下叫写空」带空叫谁栏，
// ⛔ 不带——不带的话成员会按正文认 @（#10048：错误正文带 @名字，成员真 inbox 叫到了人）。
test('C-008：三处错误行都带空叫谁栏，成员真 HomeInbox 照栏叫 0 个（不按正文认）', async () => {
  const crew = [
    { id: 'local-ok', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp' },
    { id: 'local-bad', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp' },
    { id: 'remote-err', displayName: '远窗', transport: 'remote' },
  ].map(normalizeAgent);
  const { dispatcher, posted, broadcasts, manager } = harness({ agents: crew,
    runtimeFactory: (id) => ({ send: async () => {
      if (id === 'local-bad') throw new Error('boom');
      return { text: '@local-bad 看一下' };
    } }) });
  const flush = () => new Promise(resolve => setImmediate(resolve));

  // #10048 的输入：远程链路报错，错误正文里带着一个本机鼠的名字
  manager.remotes.set('remote-err', { online: true,
    sendFn: async () => { throw new Error('@local-bad lookup failed'); } });
  await dispatcher.dispatchTo('remote-err', '干活', 'human');
  const remoteErr = posted.find(m => m.error && m.sender === 'remote-err');
  assert.ok(remoteErr.content.includes('@local-bad'), '错误正文真的带着 @（不然这格白搭）');
  assert.deepEqual(remoteErr.extraMeta, { mentions: [] }, '远程失败的错误行：带空叫谁栏');

  // dispatchMentions catch：叫本机鼠失败存的错误行
  dispatcher.dispatchMentions('@local-bad 在吗', 'human');
  await flush(); await flush();
  const mentionErr = posted.find(m => m.archiveType === 'error');
  assert.ok(mentionErr, '叫人失败存了错误行');
  assert.deepEqual(mentionErr.extraMeta, { mentions: [] }, '叫人失败的错误行：带空叫谁栏');

  // fireReplyDispatches 那条广播：回话 @ 了人、叫那一跳失败
  await dispatcher.dispatchTo('local-ok', '干活', 'human');
  await flush(); await flush();
  const relayErr = broadcasts.find(f => f.error && /re-dispatch/.test(f.content));
  assert.ok(relayErr, '再叫失败广播了一条');
  assert.deepEqual(relayErr.mentions, [], '广播条：带空叫谁栏');

  // 成员那一头：真 HomeInbox 收到带空栏的错误行 ⇒ 一个都不叫（正文里的 @ 不算数）
  const observed = [];
  const inbox = new HomeInbox({
    getWindows: () => [{ id: 'w-b', workspaceIdentity: { id: 'mouse-b', aliases: ['local-bad'] },
      homeIdentity: { id: 'mouse-b', aliases: [] } }],
    observe: record => observed.push(record), baselineMessage: () => {}, say: () => {},
  });
  [remoteErr, mentionErr].forEach((row, i) => inbox.group({ type: 'message',
    sender: row.sender, room: 'group-dev', content: row.content, mentions: row.extraMeta.mentions,
    messageId: 50 + i }));
  inbox.group({ type: 'message', sender: relayErr.sender, room: 'group-dev',
    content: relayErr.content, mentions: relayErr.mentions });
  assert.equal(observed.length, 3, '三行都进了成员 inbox');
  for (const record of observed) assert.deepEqual(record.targets, [], '错误行照栏：谁也不叫');
  dispatcher.detach();
});

// C-009（修订 8）：家自己写进群的每一行都带「叫了谁」栏，没例外——派单失败的系统行
//（reason 里可能有 @名字，#10057）和空工作区提示（正文无 @，补上为了没例外）也写空。
test('C-009：派单失败的系统行和空工作区提示也带空叫谁栏，成员真 HomeInbox 叫 0 个', async () => {
  const groupPosts = [];
  // 生产发布口的走法：router 开不出副窗 ⇒ 调家给的 reportOrderFailure（reason 原文进行）
  const windowRoute = createDispatchWindowRoute({ manager: null,
    identity: buildIdentity([], [{ id: 'ws', displayName: 'ws' }]), config: { workspaces: [] },
    getRouter: () => ({ routeWorkspace: async (ws, orderId, deliver, reportFailure) => {
      await reportFailure({ orderId, workspace: ws, thread: '线', reason: '@local-bad lookup failed' });
      return { queued: true };
    } }),
    say: () => {}, hub: { post: m => groupPosts.push(m) } });
  await windowRoute.routeWorkspace('ws', '干活', 'human', { orderRef: { id: 'WO-1' } }, async () => '');
  const failureRow = groupPosts[0];
  assert.ok(failureRow.content.includes('@local-bad'), 'reason 原文进行（不然这格白搭）');
  assert.deepEqual(failureRow.extraMeta, { mentions: [] }, '派单失败的系统行：带空叫谁栏');

  // :257 空工作区提示同格顺带
  const { dispatcher, posted } = harness();
  dispatcher.dispatchMentions('@Empty please start', 'human');
  const notice = posted.find(m => m.role === 'system');
  assert.deepEqual(notice.extraMeta, { mentions: [] }, '空工作区提示：带空叫谁栏');
  dispatcher.detach();

  // 成员那一头：真 HomeInbox 收到这两行 ⇒ 一个都不叫
  const observed = [];
  const inbox = new HomeInbox({
    getWindows: () => [{ id: 'w-b', workspaceIdentity: { id: 'mouse-b', aliases: ['local-bad'] },
      homeIdentity: { id: 'mouse-b', aliases: [] } }],
    observe: record => observed.push(record), baselineMessage: () => {}, say: () => {},
  });
  [failureRow, notice].forEach((row, i) => inbox.group({ type: 'message',
    sender: row.sender, room: 'group-dev', content: row.content, mentions: row.extraMeta.mentions,
    messageId: 60 + i }));
  assert.equal(observed.length, 2, '两行都进了成员 inbox');
  for (const record of observed) assert.deepEqual(record.targets, [], '照栏：谁也不叫');
});

test('nested names: the longest mention wins across agents and workspace notices', () => {
  const crew = [
    { id: 'empty', transport: 'remote' },
    { id: 'empty-second', displayName: 'Empty Room', transport: 'remote' },
  ].map(normalizeAgent);
  const { dispatcher, posted } = harness({
    agents: crew,
    workspaces: [{ id: 'ws', displayName: 'Empty Room 二号', workDir: '/tmp/ws' }],
  });
  // "@Empty Room 二号" addresses the workspace — neither agent is woken, notice posted.
  assert.deepEqual(dispatcher.dispatchMentions('@Empty Room 二号 please start', 'human'), []);
  assert.deepEqual(posted, [{
    role: 'system',
    content: 'The Empty Room 二号 workspace does not have any windows yet.',
    sender: 'system',
    extraMeta: { mentions: [] },
  }]);
  // "@Empty Room" addresses only the long-named agent; the workspace name is longer
  // but does not match, and no notice is posted for it.
  posted.length = 0;
  assert.deepEqual(dispatcher.dispatchMentions('@Empty Room see this', 'human'), ['empty-second']);
  assert.equal(posted.length, 0);
  // "@empty" addresses only the short-named agent.
  assert.deepEqual(dispatcher.dispatchMentions('@empty see this', 'human'), ['empty']);
  // The long-named agent posting its own address wakes nobody — the sender is
  // excluded after resolution, which would otherwise leave "@empty" in the text.
  assert.deepEqual(dispatcher.dispatchMentions('@Empty Room see this', 'empty-second'), []);
});

test('an agent id that differs from its display name still counts in the universe', () => {
  // Regression for the rev1 blocker: building the universe from
  // `displayName || id` dropped the id, so "@room-two" fell through to the
  // shorter workspace name "room" and posted a bogus empty-workspace notice.
  const crew = [
    { id: 'room-two', displayName: 'Agent', transport: 'remote' },
  ].map(normalizeAgent);
  const { dispatcher, posted } = harness({
    agents: crew,
    workspaces: [{ id: 'ws', displayName: 'room', workDir: '/tmp/ws' }],
  });
  assert.deepEqual(dispatcher.dispatchMentions('@room-two check', 'human'), ['room-two']);
  assert.equal(posted.length, 0, 'the short workspace name must not claim this mention');
});

test('order-bearing messages route through the side router when one is wired', async () => {
  const crew = [
    { id: 'main-w', displayName: 'M', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp' },
    { id: 'side-w', displayName: 'S', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp',
      side: { parent: 'main-w', branch: 'b', parentThread: 't', collected: false } },
  ].map(normalizeAgent);
  const routes = [];
  const router = {
    routeOrder: async (parentId, orderId, enqueue, context) => {
      routes.push({ parentId, orderId, context });
      return { id: 'side-w' };
    },
    routeSide: async () => ({ id: 'side-w' }),
  };
  const h = harness({ agents: crew });
  h.dispatcher.setSideRouter(router);
  const reply = await h.dispatcher.dispatchTo('main-w', '派单', 'system', { orderRef: { id: 'APP-1' } });
  assert.equal(routes.length, 1);
  assert.equal(routes[0].parentId, 'main-w');
  assert.equal(routes[0].orderId, 'APP-1');
  assert.equal(routes[0].context.content, '派单');
  assert.equal(routes[0].context.sender, 'system');
  assert.equal(typeof routes[0].context.reportFailure, 'function');
  assert.equal(h.sent[0].id, 'side-w', 'delivered to the resolved side window');
  assert.equal(h.posted[0].sender, 'side-w', 'the reply posts under the side id (282 semantics)');
});

test('an idle window receives one ordinary turn instead of a duplicate immediate interjection', async () => {
  let sends = 0;
  let interjections = 0;
  const runtime = {
    currentJob: null,
    currentTurnIsAppGroup: () => true,
    send: async (_text, opts) => {
      sends++;
      runtime.currentJob = { opts };
      opts.onStart?.();
      return { text: '收到' };
    },
    interject: () => { interjections++; return Promise.resolve({ delivered: true }); },
  };
  const h = harness({
    agents: APP_GROUP_CREW,
    runtimeFactory: () => runtime,
    homeGroupSettings: { get: () => null },
  });
  await h.dispatcher.dispatchTo('local-one', '立刻停手', 'system', {
    sender: 'system', immediateInterjection: true,
  });
  assert.equal(sends, 1);
  assert.equal(interjections, 0);
  h.dispatcher.detach();
});

test('Pi and Claude windows receive the same workflow next-step text at runtime.send', async () => {
  const agents = [
    { id: 'pi-notice', displayName: 'Pi窗', transport: 'local', runner: 'pi', workDir: '/tmp/pi-notice',
      pi: { command: ['pi'], provider: 'test', model: 'test', extensions: [] } },
    { id: 'claude-notice', displayName: 'Claude窗', transport: 'local', runner: 'claude', workDir: '/tmp/claude-notice' },
  ].map(normalizeAgent);
  const h = harness({ agents });
  const text = [];
  const notify = createDispatcherNotify({
    identity: h.identity,
    workspace: {
      get: id => h.manager.get(id),
    },
    wakeOwner: (_recipient, content) => text.push(content),
    say: () => {},
  });
  notify.afterTransition({
    order: {
      id: 'ORD-1', title: '通知下一步', status: 'submitted', assignee: 'worker',
      delivery_flow: JSON.stringify(require('./delivery-flow-stub.cjs').stubFlow({
        review: 'claude-notice', merge: 'claude-notice', after_merge: 'none',
      })),
      timeline: JSON.stringify([
        { from: 'draft', status: 'assigned', actor: 'pi-notice' },
        { from: 'in_progress', status: 'submitted', actor: 'worker' },
      ]),
    },
    actor: 'worker',
  });
  assert.equal(text.length, 1);

  bus.emit('group:dispatch_mentions', {
    content: text[0], sender: 'system', to: ['pi-notice', 'claude-notice'],
    caller: 'order:dispatcher-notify',
  });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.sent.map(item => item.id).sort(), ['claude-notice', 'pi-notice']);
  assert.equal(h.sent[0].text, h.sent[1].text);
  assert.match(h.sent[0].text, /下一步.*order_show.*order_comment/);
  h.dispatcher.detach();
});

test('the dispatch-mentions event carries immediate interjection into the busy turn', async () => {
  const interjections = [];
  const runtime = {
    currentTurnIsAppGroup: () => true,
    send: () => new Promise(() => {}),
    interject: (message, opts) => {
      interjections.push(message);
      opts.onInterjectionStatus('delivered');
      return Promise.resolve({ delivered: true });
    },
  };
  const h = harness({
    agents: APP_GROUP_CREW,
    runtimeFactory: () => runtime,
    homeGroupSettings: { get: () => ({ senders: [], fallbackMinutes: 10 }) },
  });
  bus.emit('group:dispatch_mentions', {
    content: '@local-one 立刻停手', sender: 'system', to: ['local-one'], immediateInterjection: true,
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(interjections.length, 1);
  assert.match(interjections[0], /立刻停手/);
  h.dispatcher.detach();
});

test('immediate interjection survives every recursive side-window route', async () => {
  const crew = [
    { id: 'main-w', displayName: 'M', transport: 'local', runner: 'pi', workDir: '/tmp/main',
      pi: { command: ['pi'], provider: 'test', model: 'test', extensions: [] } },
    { id: 'side-w', displayName: 'S', transport: 'local', runner: 'pi', workDir: '/tmp/side',
      side: { parent: 'main-w', branch: 'b', parentThread: 't', collected: true },
      pi: { command: ['pi'], provider: 'test', model: 'test', extensions: [] } },
  ].map(normalizeAgent);

  for (const route of ['order', 'collected-recipient', 'mouse-target']) {
    const interjected = [];
    const runtime = id => ({
      currentTurnIsAppGroup: () => true,
      send: () => new Promise(() => {}),
      interject: (message, opts) => {
        interjected.push({ id, message });
        opts.onInterjectionStatus('delivered');
        return Promise.resolve({ delivered: true });
      },
    });
    const scenarioCrew = route === 'order'
      ? crew.map(agent => agent.id === 'side-w'
        ? { ...agent, side: { ...agent.side, collected: false } } : agent)
      : crew;
    const h = harness({
      agents: scenarioCrew, runtimeFactory: runtime,
      homeGroupSettings: { get: () => ({ senders: [], fallbackMinutes: 10 }) },
    });
    h.dispatcher.setSideRouter({
      routeOrder: async (_parent, _order, enqueue) => {
        await enqueue('side-w');
        return { queued: true };
      },
      routeSide: async (_parent, _side, enqueue) => {
        await enqueue('main-w');
        return { queued: true };
      },
    });
    const options = route === 'order'
      ? { orderRef: { id: 'APP-1' }, sender: 'system', immediateInterjection: true }
      : { sender: 'system', immediateInterjection: true, ...(route === 'mouse-target' ? { mouseTarget: true } : {}) };
    h.dispatcher.dispatchTo(route === 'order' ? 'main-w' : 'side-w', '立刻停手', 'system', options).catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(interjected.length, 1, route);
    assert.equal(interjected[0].id, route === 'order' ? 'side-w' : 'main-w', route);
    h.dispatcher.detach();
  }
});

test('route parking and lookup failures fall back correctly', async () => {
  const crew = [
    { id: 'main-w', displayName: 'M', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp' },
  ].map(normalizeAgent);
  const router = { routeOrder: async () => ({ queued: true }), routeSide: async () => ({ id: 'x' }) };
  const h = harness({ agents: crew });
  h.dispatcher.setSideRouter(router);
  const reply = await h.dispatcher.dispatchTo('main-w', '派单', 'system', { orderRef: { id: 'APP-1' } });
  assert.equal(reply, '', 'a parked message does not double-deliver to the main window');
  assert.equal(h.sent.length, 0);
  const router2 = { routeOrder: async () => { throw new Error('lookup blew'); }, routeSide: async () => ({ id: 'x' }) };
  h.dispatcher.setSideRouter(router2);
  await assert.doesNotReject(h.dispatcher.dispatchTo('main-w', '派单', 'system', { orderRef: { id: 'APP-2' } }));
  assert.equal(h.sent.at(-1)?.id, 'main-w', 'a failed lookup still delivers to the main window, not nowhere');
});

test('@ a collected side window resumes before delivering', async () => {
  const crew = [
    { id: 'main-w', displayName: 'M', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp' },
    { id: 'side-w', displayName: 'S', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp',
      side: { parent: 'main-w', branch: 'b', parentThread: 't', collected: true } },
  ].map(normalizeAgent);
  const resumed = [];
  const router = {
    routeOrder: async () => ({ id: 'side-w' }),
    routeSide: async (parentId, sideId) => { resumed.push(sideId); return { id: sideId }; },
  };
  const h = harness({ agents: crew });
  h.dispatcher.setSideRouter(router);
  await h.dispatcher.dispatchTo('side-w', '有人 @ 你', 'system', {});
  assert.deepEqual(resumed, ['side-w']);
  assert.equal(h.sent[0].id, 'side-w');
});

test('a workspace order re-entered through the router carries the resume opening in that turn', async () => {
  const crew = [
    { id: 'main-w', displayName: 'M', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp', workspace: 'ws' },
    { id: 'side-o', displayName: 'S', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp', workspace: 'ws' },
  ].map(normalizeAgent);
  const h = harness({ agents: crew, workspaces: [{ id: 'ws', windows: ['main-w', 'side-o'] }] });
  h.dispatcher.setSideRouter({
    routeWorkspace: async () => ({ id: 'side-o', opening: '你回来了。' }),
  });
  // 派单落在工作区上（不是某一扇窗）：这条走 routeWorkspace，重入那一跳要带着开场。
  await h.dispatcher.dispatchTo('ws', '挂线的单来了', 'system', { orderRef: { id: 'ORD-9' } });
  assert.equal(h.sent.length, 1, '接回那一轮和派单这一条是同一轮');
  assert.equal(h.sent[0].id, 'side-o');
  assert.match(h.sent[0].text, /你回来了。/, '派单这一条带着接回开场');
  assert.match(h.sent[0].text, /挂线的单来了/);
});

test('C-002: a failed resume lands on the main window, never on the collected side', async () => {
  const crew = [
    { id: 'main-w', displayName: 'M', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp' },
    { id: 'side-w', displayName: 'S', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp',
      side: { parent: 'main-w', branch: 'b', parentThread: 't', collected: true } },
  ].map(normalizeAgent);
  // Lookup says the resume failed and the message belongs to the main window —
  // the dispatcher must honor the returned destination, not the original side.
  const router = {
    routeOrder: async () => ({ id: 'main-w' }),
    routeSide: async () => ({ id: 'main-w' }),
  };
  const h = harness({ agents: crew });
  h.dispatcher.setSideRouter(router);
  await h.dispatcher.dispatchTo('side-w', '有人 @ 你', 'system', {});
  assert.equal(h.sent.at(-1)?.id, 'main-w', 'the message went to the main window');
  assert.ok(!h.sent.some((m) => m.id === 'side-w'), 'the collected side was not sent anything');

  // Same rule when the lookup throws instead of returning a destination.
  const router2 = {
    routeOrder: async () => ({ id: 'main-w' }),
    routeSide: async () => { throw new Error('boom'); },
    fallbackForSide: () => 'main-w',
  };
  h.dispatcher.setSideRouter(router2);
  h.sent.length = 0;
  await h.dispatcher.dispatchTo('side-w', '又一条', 'system', {});
  assert.equal(h.sent.at(-1)?.id, 'main-w', 'a throwing lookup also lands on the main window');
  assert.ok(!h.sent.some((m) => m.id === 'side-w'));
});

test('a stale side parent is never used when the router says there is no current main', async () => {
  const crew = [
    { id: 'old-main', displayName: 'Old', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp' },
    { id: 'side-w', displayName: 'S', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp',
      side: { parent: 'old-main', branch: 'b', parentThread: 't', collected: true } },
  ].map(normalizeAgent);
  const h = harness({ agents: crew });
  h.dispatcher.setSideRouter({
    routeOrder: async () => ({ id: null }),
    routeSide: async () => { throw new Error('boom'); },
    fallbackForSide: () => null,
  });
  const reply = await h.dispatcher.dispatchTo('side-w', '有人 @ 你', 'system', {});
  assert.equal(reply, '');
  assert.equal(h.sent.length, 0);
});

test('a parentless side uses the router current-main fallback when resume throws', async () => {
  const crew = [
    { id: 'main-w', displayName: 'M', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp' },
    { id: 'side-w', displayName: 'S', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp',
      side: { branch: 'b', parentThread: 't', collected: true } },
  ].map(normalizeAgent);
  const router = {
    routeOrder: async () => ({ id: 'main-w' }),
    routeSide: async () => { throw new Error('boom'); },
    fallbackForSide: () => 'main-w',
  };
  const h = harness({ agents: crew });
  h.dispatcher.setSideRouter(router);
  await h.dispatcher.dispatchTo('side-w', '有人 @ 你', 'system', {});
  assert.equal(h.sent.at(-1)?.id, 'main-w');
  assert.ok(!h.sent.some((item) => item.id === 'side-w'));
});

test('a parentless side with no current main keeps the generic undelivered result', async () => {
  const crew = [
    { id: 'side-w', displayName: 'S', workspace: 'ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: '/tmp',
      side: { branch: 'b', parentThread: 't', collected: true } },
  ].map(normalizeAgent);
  const reports = [];
  const router = {
    routeOrder: async () => ({ id: null }),
    routeSide: async () => ({ id: null, failure: {
      type: 'fail', step: 'resume', code: 'thread_archived', destination: 't',
    } }),
    fallbackForSide: () => null,
    reportFailure: (...args) => { reports.push(args); },
  };
  const h = harness({ agents: crew });
  h.dispatcher.setSideRouter(router);
  const reply = await h.dispatcher.dispatchTo('side-w', '有人 @ 你', 'system', {});
  assert.equal(reply, '');
  assert.equal(h.sent.length, 0);
  assert.equal(reports.length, 1);
  assert.equal(reports[0][0].record.message.content, '有人 @ 你');
  assert.equal(reports[0][2], '消息送不进去');
});

test('C-002: a full workspace parks the @ instead of delivering it', async () => {
  const crew = [
    { id: 'main-w', displayName: 'M', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp' },
    { id: 'side-w', displayName: 'S', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp',
      side: { parent: 'main-w', branch: 'b', parentThread: 't', collected: true } },
  ].map(normalizeAgent);
  const router = { routeOrder: async () => ({ queued: true }), routeSide: async () => ({ queued: true }) };
  const h = harness({ agents: crew });
  h.dispatcher.setSideRouter(router);
  const reply = await h.dispatcher.dispatchTo('side-w', '有人 @ 你', 'system', {});
  assert.equal(reply, '', 'a parked @ does not double-deliver');
  assert.equal(h.sent.length, 0, 'nothing was delivered to either window');
});

test('C-002: onAccepted carries the turn it just queued, so whoever sent the line can watch that turn', async () => {
  const queue = [];
  let turn;
  const pending = new Promise((resolve, reject) => { turn = { resolve, reject }; });
  const h = harness({ runtimeFactory: () => ({ queue, currentJob: null, send: async () => pending }) });
  h.manager.sendBackgroundMessage = (id) => { queue.push({ id }); return pending; };
  const seen = [];
  const result = h.dispatcher.deliverDirect('local-one', '她回的那一句', {
    showReply: false, caller: 'thread-asks', source: 'dm', onAccepted: (info) => seen.push(info),
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(seen.length, 1, '进了队报一次');
  assert.equal(seen[0].id, 'local-one');
  assert.equal(seen[0].pending, pending, '带的就是刚进队那一轮，不是另一份');
  assert.equal(typeof result.then, 'function', 'deliverDirect 照旧把那一轮交回调用处');
  turn.resolve({ text: 'reply' });
  await result;
});

test('failure reports wait for a collected main side to accept the turn before saying transferred', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-report-acceptance-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspaces = [
    { id: 'front', displayName: 'Front', workDir: dir },
    { id: 'main-ws', displayName: 'Main', workDir: dir },
  ];
  const crew = [
    { id: 'worker', displayName: '前窗', workspace: 'front', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: dir },
    { id: 'main-side', displayName: '主副窗', workspace: 'main-ws', transport: 'local', runner: 'exec',
      exec: { command: '/bin/true' }, workDir: dir,
      side: { parent: null, branch: '分支', parentThread: '主线', collected: true } },
  ].map(normalizeAgent);
  const sends = [];
  let rejectTurn = null;
  const runtimes = new Map();
  const h = harness({
    agents: crew, workspaces,
    runtimeFactory: id => {
      if (!runtimes.has(id)) runtimes.set(id, {
        queue: [], currentJob: null, humanReviewHeld: () => false,
        send(text, opts) {
          sends.push({ id, text, opts });
          const job = { message: text, opts };
          this.queue.push(job);
          return new Promise((_resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('turn failed before acceptance was observed')), 100);
            rejectTurn = (error) => { clearTimeout(timer); reject(error); };
          });
        },
      });
      return runtimes.get(id);
    },
  });
  t.after(() => h.dispatcher.detach());
  h.manager.list = () => crew;
  h.manager.status = () => ({ worker: {}, 'main-side': {} });
  h.manager.sendBackgroundMessage = (id, message, options) => sendBackgroundMessage(
    h.manager, id, message, options,
  );
  const mainAgent = { resolve: () => ({
    workspace: 'main-ws', window: 'main-side', problem: null, agent: crew[1],
  }) };
  const pushes = [];
  const userReports = new UserReports({
    dataDir: dir, manager: h.manager, mainAgent,
    phonePush: { notify: async (...args) => { pushes.push(args); return { targets: 1 }; } },
    randomUUID: (() => { let n = 0; return () => `dispatch-${++n}`; })(),
  });
  let openResult = { ok: false, status: 409, error: 'archived', code: 'thread_archived' };
  const sideRouter = createSideDispatch({
    openings: { open: async () => openResult, fallbackWindow: () => null },
    rosterStore: { roster: crew, workspaces }, homeBridge: null, threads: {}, queue: {},
  });
  h.dispatcher.setSideRouter(sideRouter);
  const report = createHomeFailureReporter({
    manager: h.manager, mainAgent, dispatcher: h.dispatcher, userReports,
  });

  await report('worker', '接回失败', { caller: 'resume-failed', eventName: '洗脸失败' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends.length, 0);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0][3].includes('已转接'), false);
  assert.match(pushes[0][3], /递话没送进去/);

  openResult = { queued: true };
  await report('worker', '接回排队', { caller: 'resume-queued', eventName: '洗脸失败' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends.length, 0);
  assert.equal(pushes.length, 2);
  assert.equal(pushes[1][3].includes('已转接'), false);
  assert.match(pushes[1][3], /主 agent 的副窗在排队/);

  openResult = { ok: true, id: 'main-side' };
  await report('worker', '已交入后失败', { caller: 'late-failure', eventName: '洗脸失败' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends.length, 1);
  assert.equal(pushes.length, 3);
  assert.match(pushes[2][3], /已转接至主副窗处理/);
  const transferred = userReports.list().find(item => item.kind === 'report' && item.phase === 'transferred');
  assert.ok(transferred);
  rejectTurn(new Error('turn failed later'));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pushes.length, 4);
  assert.equal(pushes[3][3].includes('已转接'), false);
  const direct = userReports.list().find(item => item.kind === 'report'
    && item.phase === 'direct' && item.reportId === transferred.reportId);
  assert.ok(direct, JSON.stringify(userReports.list()));
});

test('a busy true AgentRuntime reports transferred as soon as this message enters its queue', async t => {
  const h = realRuntimeReportRig(t, { mode: 'busy' });
  const finished = settlesWithin(h.report('worker', 'busy failure', {
    caller: 'busy-report', eventName: '洗脸失败',
  }));
  assert.equal(await finished, true, 'the report must not wait for the busy turn to finish');
  assert.equal(h.runtime.queue.length, 1);
  assert.equal(h.pushes.length, 1);
  assert.match(h.pushes[0][3], /已转接至主窗处理/);
});

for (const [mode, reason] of [['hold', '被网安风险停住'], ['login', '需要重新登录']]) {
  test(`a true AgentRuntime ${mode} pushes direct immediately while the message stays queued`, async t => {
    const h = realRuntimeReportRig(t, { mode });
    const finished = settlesWithin(h.report('worker', `${mode} failure`, {
      caller: `${mode}-report`, eventName: '洗脸失败',
    }));
    assert.equal(await finished, true, 'an unavailable main window must not wait for a start signal');
    assert.equal(h.runtime.queue.length, 1);
    assert.equal(h.pushes.length, 1);
    assert.match(h.pushes[0][3], new RegExp(reason));
    assert.equal(h.pushes[0][3].includes('已转接'), false);
  });
}

test('a true AgentRuntime start failure still pushes one direct report', async t => {
  const h = realRuntimeReportRig(t, { mode: 'start-failure' });
  h.runtime.start();
  assert.equal(h.spawned.length, 1);
  h.runtime.stop();
  await new Promise(resolve => setImmediate(resolve));

  const prompt = path.join(h.dir, 'SYSTEM.md');
  fs.symlinkSync('missing-persona.md', prompt);
  await assert.rejects(h.runtime.send('fail before report'), error => error.message.includes(prompt));
  assert.equal(h.runtime.status().state, 'error');
  assert.equal(h.runtime.queue.length, 0);

  await h.report('worker', 'report after start failure', {
    caller: 'start-failure-report', eventName: '洗脸失败',
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.pushes.length, 1);
  assert.match(h.pushes[0][3], /主 agent 的进程停着/);
  assert.equal(h.pushes[0][3].includes('已转接'), false);
  const reports = h.userReports.list().filter(item => item.kind === 'report');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].phase, 'direct');
});

test('a stale wake-up never reaches a local agent, and posts nothing', async () => {
  const { dispatcher, posted, manager } = harness();
  const deliveries = [];
  manager.on('delivery', event => deliveries.push(event));
  const reply = await dispatcher.dispatchTo('local-one', 'stale work', 'system', {
    freshness: () => ({ skip: true, reason: 'order already closed' }),
  });
  assert.equal(reply, '');
  assert.equal(posted.length, 0, 'a dropped turn must not post "returned nothing" — that reads as an outage');
  assert.deepEqual(deliveries, []);
});

test('a stale wake-up never reaches a REMOTE agent either', async () => {
  // Remote is a push transport with no local queue to filter on the way out, so the check
  // has to be made here. Missing it leaves exactly one transport still delivering
  // instructions everyone else already knows are dead.
  const { dispatcher, manager, posted } = harness();
  let delivered = 0;
  manager.remotes.set('far-one', { online: true, sendFn: async () => { delivered++; return { text: 'x' }; } });

  const reply = await dispatcher.dispatchTo('far-one', 'stale work', 'system', {
    freshness: () => ({ skip: true, reason: 'order already closed' }),
  });
  assert.equal(reply, '');
  assert.equal(delivered, 0, 'the remote worker must not receive a dead instruction');
  assert.equal(posted.length, 0);
});

test('a remote wake-up is re-checked after waiting for a reconnect', async () => {
  // The reconnect wait is the window that actually produces stale wake-ups: up to a
  // minute passes offline, which is plenty of time for the order to move on.
  const { dispatcher, manager } = harness();
  let delivered = 0;
  manager.remotes.set('far-one', { online: false, sendFn: null });
  manager.waitForRemote = async () => {
    manager.remotes.set('far-one', { online: true, sendFn: async () => { delivered++; return { text: 'x' }; } });
    return true;
  };

  let stale = false;
  const p = dispatcher.dispatchTo('far-one', 'work', 'system', { freshness: () => ({ skip: stale, reason: 'moved on while offline' }) });
  stale = true;                       // the order moves while the worker is away
  assert.equal(await p, '');
  assert.equal(delivered, 0);
});

test('a fresh remote wake-up is delivered', async () => {
  const { dispatcher, manager } = harness();
  let delivered = 0;
  manager.remotes.set('far-one', { online: true, sendFn: async () => { delivered++; return { text: 'on it' }; } });
  const reply = await dispatcher.dispatchTo('far-one', 'work', 'system', { freshness: () => ({ skip: false }) });
  assert.equal(reply, 'on it');
  assert.equal(delivered, 1);
});

test('direct room delivery waits for a remote without publishing into the default group', async () => {
  const { dispatcher, manager, posted, broadcasts } = harness();
  const events = [];
  manager.remotes.set('far-one', { online: false, sendFn: null });
  manager.waitForRemote = async () => {
    manager.remotes.set('far-one', {
      online: true, sendFn: async () => {
        events.push('send');
        return { text: 'meeting reply' };
      },
    });
    return true;
  };
  const result = await dispatcher.deliverTo('far-one', 'meeting prompt', {
    source: 'meeting:room-1',
    freshness: () => { events.push('fresh'); return { skip: false }; },
    onStart: () => events.push('start'),
  });
  assert.equal(result.text, 'meeting reply');
  assert.deepEqual(events, ['fresh', 'fresh', 'start', 'send']);
  assert.deepEqual(posted, []);
  assert.deepEqual(broadcasts, []);
});

test('direct room delivery passes the start boundary to a local runtime', async () => {
  const { dispatcher, sent } = harness();
  let started = 0;
  await dispatcher.deliverTo('local-one', 'meeting prompt', {
    source: 'meeting:room-1', freshness: null, onStart: () => { started++; },
  });
  assert.equal(started, 1);
  assert.equal(typeof sent[0].opts.onStart, 'function');
});

test('a freshness check that throws still delivers, on every transport', async () => {
  const { dispatcher, manager, sent } = harness();
  let remoteDelivered = 0;
  manager.remotes.set('far-one', { online: true, sendFn: async () => { remoteDelivered++; return { text: 'ok' }; } });
  const boom = () => { throw new Error('database is locked'); };

  await dispatcher.dispatchTo('local-one', 'work', 'system', { freshness: boom });
  await dispatcher.dispatchTo('far-one', 'work', 'system', { freshness: boom });

  assert.equal(sent.length, 1, 'local delivered anyway');
  assert.equal(remoteDelivered, 1, 'remote delivered anyway');
});

test('a terminal agent is not pushed to — it pulls from the group', async () => {
  const { dispatcher, sent, posted } = harness();
  const reply = await dispatcher.dispatchTo('window-one', 'work', 'human');
  assert.equal(reply, '');
  assert.equal(sent.length, 0);
  assert.equal(posted.length, 0);
});

test('mentions wake everyone named, and never the sender', async () => {
  const { dispatcher, sent } = harness();
  const woken = dispatcher.dispatchMentions('@local-one and @far-one, see this', 'local-one');
  assert.deepEqual(woken, ['far-one'], 'the sender is not woken by their own words');
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 0);
});

test('a reply that mentions someone wakes them, and the chain stops there', async () => {
  // The invariant is not "reDispatch was passed along" — it is that the woken agent's own
  // reply does not wake a third party. Assert the outcome, not the argument.
  const { dispatcher, sent, manager, setReply, posted } = harness();
  let remoteWoken = 0;
  manager.remotes.set('far-one', { online: true, sendFn: async () => { remoteWoken++; return { text: 'x' }; } });
  setReply('on it — @far-one you are next');          // the woken agent mentions someone else

  dispatcher.fireReplyDispatches('done — @local-one your turn', 'far-one');
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(sent.length, 1, 'exactly one agent was woken');
  assert.equal(sent[0].id, 'local-one');
  assert.equal(remoteWoken, 0, 'the second hop must not fire');
  assert.deepEqual(posted[0].extraMeta, { noDispatch: true, mentions: [] },
    '被回话叫醒的那轮，它的回话带「不再叫人」的记号，叫谁栏是空');
});

test('a first-hop reply DOES wake whoever it mentions', async () => {
  // The companion assertion: proves the previous test is measuring the one-hop rule and
  // not simply a dispatcher that never chains at all.
  const { dispatcher, manager, setReply } = harness();
  let remoteWoken = 0;
  manager.remotes.set('far-one', { online: true, sendFn: async () => { remoteWoken++; return { text: 'x' }; } });
  setReply('on it — @far-one you are next');

  await dispatcher.dispatchTo('local-one', 'please start', 'human');   // reDispatch defaults true
  await new Promise((r) => setImmediate(r));
  assert.equal(remoteWoken, 1);
});

test('attachment paths are delivered but cannot introduce extra mention targets', async () => {
  const h = harness();
  try {
    const mentions = h.dispatcher.dispatchMentions('@local-one review', 'human', { deliveryContent: '@local-one review\nThe user attached a file: /uploads/@far-one.txt' });
    assert.deepEqual(mentions, ['local-one']); await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.sent.length, 1); assert.match(h.sent[0].text, /\/uploads\/@far-one.txt/);
    assert.equal(h.broadcasts.some(event => event.sender === 'far-one'), false);
  } finally { h.dispatcher.detach(); }
});

// ── explicit `to` delivery ──────────────────────────────────────

test('a reply with no pick posts exactly the message it always did', async () => {
  const { dispatcher, posted } = harness();
  await dispatcher.dispatchTo('local-one', 'first', 'human');
  assert.deepEqual(posted[0].extraMeta, { mentions: [] },
    'no pick -> no to；壳子家的行一定带叫谁栏，没叫到人就是空栏');
});

test('the token on opts carries the pick into the posted reply', async () => {
  const h = harness();
  const baseRuntime = h.manager.runtime;
  h.manager.runtime = (id) => {
    const rt = baseRuntime(id);
    return {
      send: async (text, opts) => {
        h.dispatcher.selectRecipients(opts.groupTurn, ['local-one', 'far-one']);   // the tool call, mid-turn
        return rt.send(text, opts);
      },
    };
  };
  const reply = await h.dispatcher.dispatchTo('local-one', 'picked reply', 'human');
  assert.deepEqual(h.posted[0].extraMeta.to.sort(), ['far-one', 'local-one'].sort());
  assert.equal(reply, 'reply from local-one');
  // reDispatch fired with the pick: far-one should be woken, local-one was the sender.
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
});

test('an explicit to wakes only the listed local/remote windows, one hop only', async () => {
  const { dispatcher, sent, manager, posted } = harness();
  let remoteWoken = 0;
  manager.remotes.set('far-one', { online: true, sendFn: async () => { remoteWoken++; return { text: 'x' }; } });
  dispatcher.fireReplyDispatches('done — @window-one @Empty you too', 'local-one', ['window-one', 'far-one']);
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  assert.equal(remoteWoken, 1, 'the remote window in `to` was woken');
  assert.equal(sent.length, 0, 'the terminal pick is queued by its sidecar, not pushed');
  assert.equal(posted.filter(m => /does not have any windows/.test(m.content || '')).length, 0,
    'an explicit to skips the workspace-name notice entirely');
  const remoteReply = posted.find(m => m.sender === 'far-one');
  assert.deepEqual(remoteReply?.extraMeta, { noDispatch: true, mentions: [] },
    '远端窗口被回话叫醒的那轮，写进群里的回话也带记号，叫谁栏是空');
});

test('dispatchMentions honors to and dispatches each by window, never by mouse name', async () => {
  const crew = [
    { id: 'main-w', displayName: 'M', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp',
      workspace: 'ws' },
    { id: 'side-w', displayName: 'S', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp',
      workspace: 'ws', side: { parent: 'main-w', branch: 'b', parentThread: 't', collected: true } },
  ].map(normalizeAgent);
  const routes = [];
  const router = {
    routeOrder: async (parentId, orderId) => { routes.push({ routeOrder: [parentId, orderId] }); return { id: 'x' }; },
    routeSide: async (parentId, sideId) => { routes.push({ routeSide: sideId }); return { id: sideId }; },
  };
  const h = harness({ agents: crew, workspaces: [{ id: 'ws', displayName: 'WS', workDir: '/tmp' }] });
  h.dispatcher.setSideRouter(router);

  // `to` names a side while orderRef points at another thread's order: the pick wins.
  const targets = h.dispatcher.dispatchMentions('有人点了名', 'system', { to: ['side-w'], orderRef: { id: 'OTHER-9' } });
  assert.deepEqual(targets, ['side-w']);
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  assert.deepEqual(routes, [{ routeSide: 'side-w' }], 'a collected side recipient is resumed, not re-routed by order');

  // `to` names the main window with an orderRef: today's order routing still applies.
  routes.length = 0;
  h.dispatcher.dispatchMentions('又一条', 'system', { to: ['main-w'], orderRef: { id: 'APP-1' } });
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  assert.deepEqual(routes, [{ routeOrder: ['main-w', 'APP-1'] }], 'a main-window recipient keeps order routing');
});

test('an order addressed to a no-main workspace routes by workspace id', async () => {
  const crew = [{
    id: 'side-w', displayName: 'S', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: '/tmp', workspace: 'ws',
    side: { branch: 'b', parentThread: 't', collected: false },
  }].map(normalizeAgent);
  const routes = [];
  const h = harness({ agents: crew, workspaces: [{ id: 'ws', displayName: 'WS', workDir: '/tmp' }] });
  h.dispatcher.setSideRouter({
    routeWorkspace: async (workspaceId, orderId) => {
      routes.push({ routeWorkspace: [workspaceId, orderId] });
      return { id: 'side-w' };
    },
    routeOrder: async () => ({ id: null }),
    routeSide: async () => ({ id: null }),
  });

  const targets = h.dispatcher.dispatchMentions('新单', 'system', {
    to: ['ws'], orderRef: { id: 'APP-2' },
  });
  assert.deepEqual(targets, ['ws']);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(routes, [{ routeWorkspace: ['ws', 'APP-2'] }]);
});

test('a workspace order routing failure posts one system message and falls back nowhere', async () => {
  const crew = [{
    id: 'other-side', displayName: 'Other', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: '/tmp', workspace: 'ws',
    side: { branch: 'other', parentThread: '别线', collected: false },
  }].map(normalizeAgent);
  const h = harness({ agents: crew, workspaces: [{ id: 'ws', displayName: 'WS', workDir: '/tmp' }] });
  h.dispatcher.setSideRouter({
    routeWorkspace: async (workspaceId, orderId, _deliver, report) => {
      await report({ workspace: workspaceId, orderId, thread: '主线', reason: '这个工作区还没有可沿用配置的窗口' });
      return { id: null };
    },
    routeOrder: async () => ({ id: null }),
    routeSide: async () => ({ id: null }),
  });

  h.dispatcher.dispatchMentions('新单', 'system', { to: ['ws'], orderRef: { id: 'APP-3' } });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const failures = h.posted.filter(message => message.role === 'system' && message.error === true);
  assert.equal(failures.length, 1);
  assert.match(failures[0].content, /APP-3.*WS.*主线.*没有可沿用配置/);
  assert.equal(h.sent.length, 0);
});

test('dispatchMentions with to skips the mention-derived mouse routing entirely', async () => {
  // The mutation this pins: if the explicit path ever computed mouseTarget from the
  // text again, naming a workspace in `to`'s text would pull the whole mouse.
  const crew = [
    { id: 'main-w', displayName: 'M', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp',
      workspace: 'ws' },
    { id: 'side-w', displayName: 'S', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp',
      workspace: 'ws', side: { parent: 'main-w', branch: 'b', parentThread: 't', collected: false } },
  ].map(normalizeAgent);
  const h = harness({ agents: crew, workspaces: [{ id: 'ws', displayName: 'WS', workDir: '/tmp' }] });
  h.dispatcher.setSideRouter({ routeOrder: async () => ({ id: 'x' }), routeSide: async () => ({ id: 'x' }) });
  const targets = h.dispatcher.dispatchMentions('@WS 看一下', 'system', { to: ['main-w'] });
  assert.deepEqual(targets, ['main-w'], 'the text @s nobody extra when to is set');
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  assert.equal(h.sent.at(-1).id, 'main-w');
});

test('a stale turn forgets its pick and posts nothing', async () => {
  const { dispatcher, posted } = harness();
  const reply = await dispatcher.dispatchTo('local-one', 'stale', 'system', {
    freshness: () => ({ skip: true, reason: 'gone' }),
  });
  assert.equal(reply, '');
  assert.equal(posted.length, 0);
});

test("a duplicate-held turn (skipped:'duplicate') posts nothing, wakes nobody, drops its pick", async () => {
  const h = harness();
  const baseRuntime = h.manager.runtime;
  h.manager.runtime = (id) => {
    const rt = baseRuntime(id);
    return {
      send: async (text, opts) => {
        h.dispatcher.selectRecipients(opts.groupTurn, ['local-one', 'far-one']);
        return { text: '', skipped: 'duplicate' };   // the real held-duplicate resolve shape
      },
    };
  };
  let remoteWoken = 0;
  h.manager.remotes.set('far-one', { online: true, sendFn: async () => { remoteWoken++; return { text: 'x' }; } });
  const reply = await h.dispatcher.dispatchTo('local-one', 'dup', 'system');
  assert.equal(reply, '');
  assert.equal(h.posted.length, 0, 'no fake "(returned nothing)" report');
  assert.equal(remoteWoken, 0, 'nobody was woken');

  h.manager.runtime = baseRuntime;
  await h.dispatcher.dispatchTo('local-one', 'next', 'human');
  assert.deepEqual(h.posted[0].extraMeta, { mentions: [] }, 'the dead pick did not leak into the next turn');
});

test('picking only yourself delivers to nobody — the text @s are display only', async () => {
  const h = harness();
  h.setReply('@far-one you too');                 // the reply text @s someone — display only now
  const baseRuntime = h.manager.runtime;
  h.manager.runtime = (id) => {
    const rt = baseRuntime(id);
    return {
      send: async (text, opts) => {
        h.dispatcher.selectRecipients(opts.groupTurn, ['local-one']);   // picked only itself
        return rt.send(text, opts);
      },
    };
  };
  let remoteWoken = 0;
  h.manager.remotes.set('far-one', { online: true, sendFn: async () => { remoteWoken++; return { text: 'x' }; } });
  const reply = await h.dispatcher.dispatchTo('local-one', 'work for me', 'human');
  assert.equal(reply, '@far-one you too');
  assert.deepEqual(h.posted[0].extraMeta.to, ['local-one'], 'the pick (self included) is stored');
  assert.equal(remoteWoken, 0, 'an @ in the reply woke nobody once the pick decided — self-only is not a fallback');
  assert.equal(h.sent.filter((s) => s.id !== 'local-one').length, 0,
    "nobody else got pushed; local-one's own send is the turn itself");
});

test('an interrupted (partial) turn drops its pick and posts like a pick-less turn', async () => {
  const h = harness();
  const baseRuntime = h.manager.runtime;
  h.manager.runtime = (id) => {
    const rt = baseRuntime(id);
    return {
      send: async (text, opts) => {
        h.dispatcher.selectRecipients(opts.groupTurn, ['far-one']);
        // the real resolve shape on process-lost / restart mid-turn
        return { text: 'unfinished text', partial: true, localSessionId: opts.localSessionId || 's1' };
      },
    };
  };
  let remoteWoken = 0;
  h.manager.remotes.set('far-one', { online: true, sendFn: async () => { remoteWoken++; return { text: 'x' }; } });
  const reply = await h.dispatcher.dispatchTo('local-one', 'one', 'human');
  assert.equal(reply, 'unfinished text');
  assert.deepEqual(h.posted[0].extraMeta, { mentions: [] }, 'a partial turn posts with no to key — only the always-on mentions field');
  assert.equal(remoteWoken, 0, 'the pick died with the interrupted turn (clear, not take)');

  // the next turn starts clean — nothing leaked
  h.manager.runtime = baseRuntime;
  const reply2 = await h.dispatcher.dispatchTo('local-one', 'two', 'human');
  assert.deepEqual(h.posted[1].extraMeta, { mentions: [] }, 'the next turn did not inherit the dead pick');
});

test('被回话叫醒的那轮被按停：半截写进群照样带「不再叫人」', async () => {
  const h = harness();
  h.manager.runtime = () => ({
    send: async () => ({ text: '半截话', partial: true, localSessionId: 's1' }),
  });
  // reDispatch:false 正是 fireReplyDispatches 叫醒下一跳时递的那一份
  const reply = await h.dispatcher.dispatchTo('local-one', '@local-one 看看', '别鼠',
    { reDispatch: false, sender: 'far-one' });
  assert.equal(reply, '半截话');
  assert.deepEqual(h.posted[0].extraMeta, { noDispatch: true, mentions: [] },
    '半截照写进群，记号不丢、叫谁栏是空——成员那头见了才不会多叫一跳');
});

test('a queued second turn cannot inherit or clobber the first pick', async () => {
  const h = harness();
  const baseRuntime = h.manager.runtime;
  const tokens = [];
  h.manager.runtime = (id) => {
    const rt = baseRuntime(id);
    return {
      send: async (text, opts) => {
        tokens.push(opts.groupTurn);
        if (tokens.length === 1) h.dispatcher.selectRecipients(opts.groupTurn, ['far-one']);
        return rt.send(text, opts);
      },
    };
  };
  await h.dispatcher.dispatchTo('local-one', 'one', 'human');
  await h.dispatcher.dispatchTo('local-one', 'two', 'human');
  assert.notEqual(tokens[0], tokens[1], 'each turn mints its own token');
  assert.deepEqual(h.posted[0].extraMeta.to, ['far-one']);
  assert.deepEqual(h.posted[1].extraMeta, { mentions: [] }, 'the second turn started clean（只带壳子家一定写的空叫谁栏）');
});

test('same window: the next turn can start before the previous reply posts, and neither pick leaks', async () => {
  // The real runtime resolves the turn, then _drainQueue() starts the next
  // send synchronously — before the outer await in dispatchLocal resumes
  // (agent-runtime.js:1831-1834 → _finishTurnState → _drainQueue). So window A
  // picks x, its send resolves, window A's NEXT turn starts and picks y, and
  // only then does A's reply post. The pick must ride its own token.
  const h = harness();
  const queue = [];
  const seen = [];
  h.manager.runtime = () => ({
    send: (text, opts) => new Promise((resolve) => {
      queue.push({ text, opts, resolve });
      if (queue.length === 1) pump();
    }),
  });
  function pump() {
    const job = queue[0];
    if (!job) return;
    seen.push(job.opts.groupTurn);
    const pick = job.text.includes('first') ? 'far-one' : 'window-one';
    h.dispatcher.selectRecipients(job.opts.groupTurn, [pick]);
    job.resolve({ text: job.text.includes('first') ? 'reply:first' : 'reply:second' });
    queue.shift();
    pump();                                   // the synchronous drain — B's send starts inside A's resolve frame
  }
  const first = h.dispatcher.dispatchTo('local-one', 'first', 'human');
  const second = h.dispatcher.dispatchTo('local-one', 'second', 'human');
  const [r1, r2] = await Promise.all([first, second]);
  assert.notEqual(seen[0], seen[1], 'each turn minted its own token');
  assert.equal(r1, 'reply:first');
  assert.equal(r2, 'reply:second');
  assert.deepEqual(h.posted[0].extraMeta.to, ['far-one'],
    "A's reply posts A's pick — even though B's turn already ran its own select");
  assert.deepEqual(h.posted[1].extraMeta.to, ['window-one'],
    "B's reply posts B's pick — neither cleared nor inherited the other's");
});

test('interleaved turns post independently: a pick rides its own token, replies can finish out of order', async () => {
  const crew = [
    { id: 'local-one', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp' },
    { id: 'local-two', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp' },
  ].map(normalizeAgent);
  const h = harness({ agents: crew });
  const baseRuntime = h.manager.runtime;
  const tokens = new Set();
  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  h.manager.runtime = (id) => {
    const rt = baseRuntime(id);
    return {
      send: async (text, opts) => {
        tokens.add(opts.groupTurn);
        if (id === 'local-one' && !releaseFirst.done) {
          // window A's turn picks, then its reply is held back past posting —
          // window B's whole turn runs in the gap (the real runtime serializes
          // only per window; across windows turns overlap).
          h.dispatcher.selectRecipients(opts.groupTurn, ['local-two']);
          releaseFirst.done = true;
          await gate;
        }
        return rt.send(text, opts);
      },
    };
  };
  const first = h.dispatcher.dispatchTo('local-one', 'one', 'human');
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  const second = h.dispatcher.dispatchTo('local-two', 'two', 'human');
  await second;
  assert.equal(tokens.size, 2, 'two live turns each minted a token (A held, B finished)');
  assert.equal(h.posted.length, 1, "B's reply posted while A's pick was still pending");
  assert.deepEqual(h.posted[0].extraMeta, { mentions: [] }, "B's reply carried no pick — A's did not leak（只带空叫谁栏）");
  releaseFirst();
  await first;
  // A 的回话再叫醒 local-two 的那轮跑完
  for (let i = 0; i < 100 && h.posted.length < 3; i++) await new Promise((r) => setImmediate(r));
  assert.equal(tokens.size, 3, "A's pick then woke local-two — a third, fresh turn");
  const aReply = h.posted.find((m) => m.content === 'reply from local-one');
  assert.deepEqual(aReply.extraMeta.to, ['local-two'], "A's pick rode A's reply, posted after B's");
  assert.equal(aReply.extraMeta.noDispatch, undefined, 'A 被人叫醒的那轮，回话不带「不再叫人」');
  const aPickWake = h.sent.filter((s) => s.id === 'local-two');
  assert.ok(aPickWake.length >= 1, 'the picked window was woken by the late-posted reply');
  const bReplies = h.posted.filter((p) => p.content === 'reply from local-two');
  assert.equal(bReplies.length, 2);
  assert.deepEqual(bReplies[0].extraMeta, { mentions: [] }, 'B 被人叫醒的那轮，回话不带选窗也不带记号，只带空叫谁栏');
  assert.deepEqual(bReplies[1].extraMeta, { noDispatch: true, mentions: [] },
    'B 被回话叫醒的那轮，回话带「不再叫人」、叫谁栏是空——一跳为止');
});

// ── 经桥登记的窗口：后台话交给「外面的线」存下，⛔ 往本机窗口推 ──────────────

function bridgedCrew() {
  return [
    { id: 'main-w', displayName: 'M', transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: '/tmp' },
    { id: 'member-side', displayName: 'B · 线', transport: 'terminal', terminal: { adapter: 'none' },
      side: { parent: 'main-w', parentThread: 't', collected: true } },
  ].map(normalizeAgent);
}

const ASK_OPTIONS = { showReply: false, caller: 'thread-asks', source: 'dm', ask: { id: 7, thread: '线甲' } };

test('a bridged window is stored in the background queue before the collected-side resume', async () => {
  const h = harness({ agents: bridgedCrew() });
  // 家里登记来的窗口：bridged + 它在家里的地址（bridged-roster 的 cfgFor 那几栏）
  h.manager.registry.set('member-side', { ...h.manager.get('member-side'), bridged: true,
    workspace: null, workspaceIdentity: { id: 'hua' }, homeIdentity: { id: 'huahua-s1a2b3c4d' } });
  const queued = [];
  let resumed = 0;
  h.dispatcher.setBackgroundDm((id, text, options) => { queued.push({ id, text, options }); return { queued: true }; });
  h.dispatcher.setSideRouter({
    routeOrder: async () => ({ id: 'member-side' }),
    routeSide: async () => { resumed++; return { id: 'member-side' }; },
  });
  const result = await h.dispatcher.deliverDirect('member-side', '她回的那一句', ASK_OPTIONS);
  assert.deepEqual(result, { queued: true }, '交给后接口子的那个收下');
  assert.deepEqual(queued, [{ id: 'member-side', text: '她回的那一句', options: ASK_OPTIONS }],
    '待拍板号、线名跟着一起递（存的那一下要用）');
  assert.equal(resumed, 0, '收起的接回由成员那台自己做，这里 ⛔ 先接回');
  assert.equal(h.sent.length, 0, '本机窗口一个字节也没收到');
});

test('a bridged window with no queue bound throws instead of falling through to a local push', async () => {
  const h = harness({ agents: bridgedCrew() });
  h.manager.registry.set('member-side', { ...h.manager.get('member-side'), bridged: true, workspace: null });
  h.dispatcher.setSideRouter({ routeOrder: async () => ({ id: 'member-side' }),
    routeSide: async () => ({ id: 'member-side' }) });
  await assert.rejects(h.dispatcher.deliverDirect('member-side', '那一句', ASK_OPTIONS),
    /bridged window "member-side" has no background queue/);
  assert.equal(h.sent.length, 0);
});

test('a local window and a hand-written pull window keep exactly what they got before', async () => {
  const h = harness();
  const queued = [];
  h.manager.sendBackgroundMessage = (id, message, options) => sendBackgroundMessage(h.manager, id, message, options);
  h.dispatcher.setBackgroundDm((id, text, options) => { queued.push({ id, text, options }); return { ok: true }; });
  // 本机窗口：照旧走本机后台话，选项里只带本机认识的那几栏
  await h.dispatcher.deliverDirect('local-one', '本机那句', ASK_OPTIONS);
  assert.deepEqual(queued, [], '本机窗口不经过后接口子');
  assert.equal(h.sent.at(-1).id, 'local-one');
  const { onStart, ...opts } = h.sent.at(-1).opts;
  assert.equal(typeof onStart, 'function', '这一轮开始时落「收到后台消息」那一行');
  assert.deepEqual(opts, { source: 'background', showReply: false, caller: 'thread-asks' },
    'runtime 收到的其余选项和今天一字不差（ask 那一栏不外泄）');
  // 手写的拉取窗口（transport terminal、不是经桥登记）：照旧递不到，⛔ 给它存
  await assert.rejects(h.dispatcher.deliverDirect('window-one', '拉取窗那句', ASK_OPTIONS),
    /agent is not a local window/);
  assert.deepEqual(queued, [], '手写拉取窗口一条都不存（它的拉取程序会当私聊递）');
});

test('an App-group mention on a collected side carries the resume opening into that same turn (C-001、R2-5)', async () => {
  const workspaces = [{ id: 'ws', displayName: '现场', workDir: '/tmp/app-group-side' }];
  const crew = [
    { id: 'main-w', displayName: '主窗', workspace: 'ws', transport: 'local', runner: 'pi',
      workDir: '/tmp/app-group-side', pi: { command: ['pi'], provider: 't', model: 't', extensions: [] } },
    { id: 'side-w', displayName: '梅鼠 · 主线程甲', workspace: 'ws', transport: 'local', runner: 'pi',
      workDir: '/tmp/app-group-side', pi: { command: ['pi'], provider: 't', model: 't', extensions: [] },
      side: { parent: 'main-w', parentThread: '主线程甲', branch: '梅鼠 · 主线程甲', collected: true } },
  ].map(normalizeAgent);
  const h = harness({ agents: crew, workspaces });
  h.manager.sendBackgroundMessage = (id, message, options) => sendBackgroundMessage(h.manager, id, message, options);
  const opened = [];
  h.dispatcher.setSideRouter(createSideDispatch({
    openings: {
      fallbackWindow: () => 'main-w',
      async open(entry) { opened.push(entry); return { ok: true, status: 200, id: 'side-w', opening: '你回来了（开场）' }; },
    },
    rosterStore: { roster: crew, workspaces },
    homeBridge: null, threads: { async orderRow() { return { thread: '主线程甲' }; } }, queue: {},
    reportMain: async () => {},
  }));
  await h.dispatcher.dispatchTo('side-w', '群里的那句', 'system', { sender: 'system', caller: 'group' });
  assert.equal(opened.length, 1, '在群里叫到收着的副窗，先接回');
  assert.ok(opened[0].message, '这条群消息自己带着走接回（不是不带话的重开）');
  assert.equal(h.sent.length, 1, '只起一轮：开场不另发一条');
  assert.match(h.sent[0].text, /你回来了（开场）/);
  assert.match(h.sent[0].text, /群里的那句/);
});
