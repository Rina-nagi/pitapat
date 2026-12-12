'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const WashFailure = require('../src/lib/wash-failure');

const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture({ mainWindow = 'main', homeBridge = null, side = null } = {}) {
  const manager = new EventEmitter();
  const cfg = { id: 'mouse', workspace: 'mouse-seat', displayName: '梅鼠', runner: 'pi', side,
    autoWash: { by: 'tokens', limit: 200_000 }, homeIdentity: { id: 'mouse-window' },
    workspaceIdentity: { id: 'mouse-home', aliases: [] } };
  let incident = null;
  const runtime = {
    status: () => ({ sessionId: 'session-a', state: 'busy', context: { tokens: 171_234 }, compactions: 0 }),
    markWashFailure(value) {
      if (incident) return false;
      incident = { ...value, stage: 'prewrite_failed' };
      return true;
    },
    armWashStop(mode) { runtime.armed = mode; return true; },
  };
  const reports = [];
  const logs = [];
  const wash = [];
  let schedules = 0;
  let resolves = 0;
  manager.get = id => (id === cfg.id ? cfg : id === 'main'
    ? { id: 'main', workspace: side ? 'mouse-seat' : 'main-seat' } : null);
  manager.runtime = id => (id === cfg.id ? runtime : null);
  manager.scheduleAutoWash = id => { assert.equal(id, cfg.id); schedules += 1; };
  manager.sendBackgroundMessage = async (id, message, options) => {
    reports.push({ id, message, options });
  };
  manager.on('log', event => logs.push(event));
  manager.on('wash', event => wash.push(event));
  const mainAgent = { resolve() {
    resolves += 1;
    const agent = mainWindow ? manager.get(mainWindow) : null;
    return { window: mainWindow, workspace: agent?.workspace || null, agent };
  } };
  const subject = new WashFailure({ manager, mainAgent, homeBridge,
    now: () => Date.parse('2026-10-23T00:00:00.000Z') });
  return { manager, cfg, runtime, reports, logs, wash, subject,
    incident: () => incident, schedules: () => schedules, resolves: () => resolves };
}

test('prewrite failure locks once, stops busy Pi, schedules fallback and sends all three reports', async () => {
  const state = fixture();
  const failure = { agent: 'mouse', sessionId: 'session-a', reason: 'prewrite_exited', detail: 'EXIT_7' };

  state.manager.emit('handoff-prewrite:failure', failure);
  state.manager.emit('handoff-prewrite:failure', failure);
  await flush();

  assert.deepEqual(state.incident(), {
    reason: 'prewrite_exited', detail: 'EXIT_7', at: '2026-10-23T00:00:00.000Z',
    current: 171_234, limit: 200_000, by: 'tokens', stage: 'prewrite_failed',
  });
  assert.equal(state.runtime.armed, 'step');
  assert.equal(state.schedules(), 1);
  assert.deepEqual(state.wash, [{ agent: 'mouse', type: 'wash', phase: 'prewrite_failed',
    auto: true, reason: 'prewrite_exited' }]);
  assert.equal(state.reports.length, 1, 'the repeated event neither reports nor schedules twice');
  assert.equal(state.reports[0].id, 'main');
  const { onStart, ...options } = state.reports[0].options;
  assert.deepEqual(options, { showReply: false, caller: 'wash-failure' });
  assert.equal(typeof onStart, 'function', 'the reporter hears when the main agent turn starts');
  assert.match(state.reports[0].message, /^【壳子报的，不是 梅鼠 自己说的】/);
  assert.match(state.reports[0].message, /171234 \/ 200000/);
  assert.match(state.reports[0].message, /prewrite_exited，EXIT_7/);

  state.manager.emit('wash-failure:outcome', {
    agent: 'mouse', phase: 'done', incident: state.incident(),
  });
  state.manager.emit('wash-failure:outcome', {
    agent: 'mouse', phase: 'failed', incident: state.incident(), reason: 'no_file',
  });
  await flush();
  assert.equal(state.reports.length, 3);
  assert.match(state.reports[1].message, /自己写交接、换窗成了/);
  assert.match(state.reports[2].message, /自己写交接也没成：分叉没有写出交接/);
  assert.equal(state.resolves(), 3, 'the live main-agent owner is resolved for every report');
});

test('home-only reporting uses the configured mention and window home sender', async () => {
  const posted = [];
  const homeBridge = { config: { mainAgentMention: 'main-agent' },
    async reportGroup(sender, content, reDispatch) { posted.push({ sender, content, reDispatch }); } };
  const state = fixture({ mainWindow: null, homeBridge });
  state.manager.emit('handoff-prewrite:failure', {
    agent: 'mouse', sessionId: 'session-a', reason: 'prewrite_failed', detail: null,
  });
  await flush();
  assert.equal(state.reports.length, 0);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].sender, 'mouse-home');
  assert.match(posted[0].content, /^@main-agent 【壳子报的/);
  assert.equal(posted[0].reDispatch, true);
});

test('the main window sends its own wash failure to the human in the group, not back to itself', async () => {
  const posted = [];
  const homeBridge = { config: { humanMention: 'fixture-human', mainAgentMention: 'main-agent' },
    async reportGroup(sender, content, reDispatch) { posted.push({ sender, content, reDispatch }); } };
  const state = fixture({ mainWindow: 'mouse', homeBridge });
  state.manager.emit('handoff-prewrite:failure', {
    agent: 'mouse', sessionId: 'session-a', reason: 'prewrite_failed', detail: null,
  });
  state.manager.emit('wash-failure:outcome', {
    agent: 'mouse', phase: 'done', incident: state.incident(),
  });
  state.manager.emit('wash-failure:outcome', {
    agent: 'mouse', phase: 'failed', incident: state.incident(), reason: 'no_file',
  });
  await flush();
  assert.equal(state.reports.length, 0);
  assert.equal(posted.length, 3);
  for (const post of posted) {
    assert.equal(post.sender, 'mouse-home');
    assert.match(post.content, /^@fixture-human 【壳子报的，不是 梅鼠 自己说的】/);
    assert.equal(post.content.includes('@main-agent'), false);
  }
  assert.match(posted[0].content, /后台分叉写交接没成/);
  assert.match(posted[1].content, /自己写交接、换窗成了/);
  assert.match(posted[2].content, /自己写交接也没成/);
});

test('a side in the main-agent workspace reports all three wash-failure messages to the main window', async () => {
  const posted = [];
  const homeBridge = { config: { humanMention: 'fixture-human' },
    async reportGroup(sender, content, reDispatch) { posted.push({ sender, content, reDispatch }); } };
  const state = fixture({ mainWindow: 'main', side: { parent: 'main' }, homeBridge });
  state.manager.emit('handoff-prewrite:failure', {
    agent: 'mouse', sessionId: 'session-a', reason: 'prewrite_failed', detail: null,
  });
  state.manager.emit('wash-failure:outcome', {
    agent: 'mouse', phase: 'done', incident: state.incident(),
  });
  state.manager.emit('wash-failure:outcome', {
    agent: 'mouse', phase: 'failed', incident: state.incident(), reason: 'no_file',
  });
  await flush();
  assert.deepEqual(state.reports.map(report => report.id), ['main', 'main', 'main']);
  assert.match(state.reports[0].message, /^【壳子报的，不是 梅鼠 自己说的】\n.*后台分叉写交接没成/);
  assert.match(state.reports[1].message, /自己写交接、换窗成了/);
  assert.match(state.reports[2].message, /自己写交接也没成/);
  assert.deepEqual(posted, [], 'the human is not mentioned while the main window can take it');
});

test('the shared failure reporter wakes the remote main agent and mentions the configured human name', async () => {
  const posted = [];
  const manager = { get: () => ({ id: 'source', workspace: 'seat', workspaceIdentity: { id: 'mouse-home' } }),
    emit() {} };
  const report = WashFailure.createHomeFailureReporter({ manager,
    mainAgent: { resolve: () => ({ window: null, agent: null }) },
    homeBridge: { config: { mainAgentMention: 'fixture-main', humanMention: 'fixture-human' },
      async reportGroup(sender, content, reDispatch) { posted.push({ sender, content, reDispatch }); } },
  });
  await report('source', 'delivery failed', { sender: 'mouse-home', mentionHuman: true });
  assert.deepEqual(posted, [{ sender: 'mouse-home',
    content: '@fixture-main @fixture-human delivery failed', reDispatch: true }]);
});

test('the shared reporter posts the human alert without waiting for the main-agent turn', async () => {
  const direct = [], posted = [];
  let releaseDirect;
  const blocked = new Promise(resolve => { releaseDirect = resolve; });
  const manager = {
    get: () => ({ id: 'source', workspace: 'seat', workspaceIdentity: { id: 'mouse-home' } }),
    sendBackgroundMessage(id, content, options) { direct.push({ id, content, options }); return blocked; },
    emit() {},
  };
  const report = WashFailure.createHomeFailureReporter({ manager,
    mainAgent: { resolve: () => ({ window: 'main', agent: { workspace: 'main-seat' } }) },
    homeBridge: { config: { humanMention: 'fixture-human' },
      reportGroup(sender, content, reDispatch) { posted.push({ sender, content, reDispatch }); return Promise.resolve(); } },
  });

  await report('source', 'delivery failed', { sender: 'mouse-home', mentionHuman: true });
  assert.equal(direct.length, 1, 'the main-agent turn was queued');
  assert.deepEqual(posted, [{ sender: 'mouse-home',
    content: '@fixture-human delivery failed', reDispatch: true }]);
  releaseDirect();
  await blocked;
});

test('missing humanMention still posts and warns at most once for the reporter lifetime', async () => {
  const posted = [], direct = [], logs = [];
  const manager = { get: () => ({ id: 'source', workspace: 'seat', workspaceIdentity: { id: 'mouse-home' } }),
    async sendBackgroundMessage(id, content, options) { direct.push({ id, content, options }); }, emit() {} };
  const report = WashFailure.createHomeFailureReporter({ manager,
    mainAgent: { resolve: () => ({ window: 'main', agent: { workspace: 'main-seat' } }) },
    homeBridge: { config: {},
      async reportGroup(sender, content, reDispatch) { posted.push({ sender, content, reDispatch }); } },
    log: (_agent, message) => logs.push(message),
  });
  await report('source', 'first failure', { sender: 'mouse-home', mentionHuman: true });
  await report('source', 'second failure', { sender: 'mouse-home', mentionHuman: true });
  assert.equal(direct.length, 2);
  assert.deepEqual(posted, [
    { sender: 'mouse-home', content: 'first failure', reDispatch: true },
    { sender: 'mouse-home', content: 'second failure', reDispatch: true },
  ]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /humanMention/);
});

test('a failed report logs once and is never retried', async () => {
  const state = fixture();
  let attempts = 0;
  state.manager.sendBackgroundMessage = async () => {
    attempts += 1;
    throw Object.assign(new Error('secret upstream body'), { code: 'disconnected' });
  };
  state.manager.emit('handoff-prewrite:failure', {
    agent: 'mouse', sessionId: 'session-a', reason: 'prewrite_failed', detail: null,
  });
  await flush();
  await flush();
  assert.equal(attempts, 1);
  assert.equal(state.logs.length, 1);
  assert.match(state.logs[0].message, /disconnected/);
  assert.equal(state.logs[0].message.includes('secret upstream body'), false);
});

test('a report with a once key reaches the main agent and the group only the first time until it expires', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-10T00:00:00Z') });
  const manager = new EventEmitter();
  manager.get = id => ({ id, workspace: `${id}-seat`, workspaceIdentity: { id: `${id}-home` } });
  const direct = [], posted = [], logs = [];
  manager.sendBackgroundMessage = async (id, message) => { direct.push(message); };
  manager.on('log', event => logs.push({ agent: event.agent, message: event.message }));
  const homeBridge = { config: { humanMention: 'human' }, reportGroup: async (_sender, content) => { posted.push(content); } };
  const report = WashFailure.createHomeFailureReporter({ manager, homeBridge,
    mainAgent: { resolve: () => ({ window: 'main', workspace: 'main-seat' }) } });
  const quiet = key => ({ key, until: Date.now() + 1000 });
  await report('a', 'first', { mentionHuman: true, once: quiet('same-thing') });
  await report('b', 'second', { mentionHuman: true, once: quiet('same-thing') });
  await report('c', 'other key', { mentionHuman: true, once: quiet('other') });
  await report('d', 'no key', { mentionHuman: true });
  await report('e', 'no key again', { mentionHuman: true });
  await flush();
  assert.deepEqual(direct, ['first', 'other key', 'no key', 'no key again']);
  assert.deepEqual(posted, ['@human first', '@human other key', '@human no key', '@human no key again']);
  assert.deepEqual(logs, [{ agent: 'b', message: 'same report already delivered, not again: same-thing' }]);
  t.mock.timers.tick(999);
  await report('f', 'still quiet', { once: quiet('same-thing') });
  t.mock.timers.tick(1);
  await report('g', 'after expiry', { once: quiet('same-thing') });
  await flush();
  assert.deepEqual(direct.slice(4), ['after expiry']);
});
