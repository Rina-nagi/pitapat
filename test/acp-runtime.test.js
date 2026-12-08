'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { makeRuntime, messages, cleanup } = require('./fixtures/runtime-contract-harness');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const stopWindowsProcess = require('../src/lib/stop-windows-process');
const acpHomeEnv = require('./fixtures/acp-home-env.cjs');
const { ACP_PROVIDERS } = require('../kit/acp-providers.mjs');
const { normalizeAgent } = require('../src/config');
const { ScopedTokenRegistry } = require('../src/lib/require-token');
const { createWorkspaceBrain } = require('../src/lib/workspace-brain');
const { createWindowOpening } = require('../src/lib/window-opening');
const { mouseConfigError } = require('../src/lib/window-entry');
const { sideEntry } = require('../src/lib/window-side-entry');
const createModelFailure = require('../src/lib/model-failure');
const { failureForRuntime } = createModelFailure;
const { createWindowsCommand } = require('./windows-fake-command');
const { requestShutdown } = require('../src/lib/shutdown-request');
const { holdersUnder, processesUnder } = require('./server-cli-fixture.cjs');

function permission(id = 'permission-one', server = null, tool = 'write') {
  return { jsonrpc: '2.0', method: 'session/request_permission', id, params: {
    toolCall: { toolCallId: id, title: tool, rawInput: { file: 'fixture.txt' } },
    options: [{ kind: 'allow_once', optionId: 'yes-once' }, { kind: 'allow_always', optionId: 'yes-always' },
      { kind: 'reject_once', optionId: 'no-once' }],
    ...(server ? { _meta: { mcpToolIdentity: { serverName: server, toolName: tool } } } : {}),
  } };
}
function rig(t, { phase = 'A', resume = false, deps = {}, config = {} } = {}) {
  t.mock.method(require('node:child_process'), 'execFile', (_command, _args, _options, callback) => {
    const { fakeProcess } = require('./fixtures/runtime-contract-harness');
    const child = fakeProcess();
    setImmediate(() => callback(null, JSON.stringify({ models: [] })));
    return child;
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-runtime-home-'));
  const r = makeRuntime({ runner: 'acp', config: { acp: { provider: 'kiro', env: acpHomeEnv(home) },
    homeIdentity: { id: 'fixture-home', aliases: [] }, ...config },
  deps: { acpQuotas: { kiro: { get: async () => null } }, ...deps } });
  for (const key of ['crewMcp', 'browserMcp']) {
    if (config[key]) r.cfg[key] = config[key];
  }
  const sent = [], flows = [], logs = [];
  r.rt.on('flow', value => flows.push(value));
  r.rt.on('log', value => logs.push(value));
  function send(text, opts) { const promise = r.rt.send(text, opts); promise.catch(() => {}); sent.push(promise); return promise; }
  function reply(method, result, error = null, proc = r.procs.at(-1)) {
    const request = messages(proc).findLast(value => value.method === method);
    assert.ok(request, method);
    proc.say({ jsonrpc: '2.0', id: request.id, ...(error ? { error } : { result }) });
  }
  t.after(async () => {
    const stopped = cleanup(r);
    for (const proc of r.procs) proc.emit('close', 0);
    await stopped;
    fs.rmSync(home, { recursive: true, force: true });
  });
  if (resume) {
    r.rt.adoptSession('old-session', 'fixture old', 'acp');
    const entry = r.rt.listSessions().sessions.find(value => value.sessionId === 'old-session');
    assert.equal(r.rt.switchSession(entry.localSessionId).ok, true);
  }
  if (phase !== 'A') r.rt.start();
  if (!['A', 'B'].includes(phase)) reply('initialize', { protocolVersion: 1 });
  if (!['A', 'B', 'C'].includes(phase)) reply(resume ? 'session/load' : 'session/new', { sessionId: 'new-session' });
  if (['E', 'F', 'G'].includes(phase)) send('first');
  if (phase === 'F') r.procs.at(-1).say(permission());
  if (phase === 'G') r.rt.abort();
  return { ...r, home, send, sent, reply, flows, logs,
    proc: () => r.procs.at(-1),
    files: () => fs.existsSync(path.join(home, '.kiro', 'agents')) ? fs.readdirSync(path.join(home, '.kiro', 'agents')) : [] };
}

for (const phase of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) test(`生死表 来了一句话 / ${phase}`, t => {
  const r = rig(t, { phase });
  const before = phase === 'A' ? 0 : messages(r.proc()).filter(value => value.method === 'session/prompt').length;
  r.send('next');
  assert.equal(r.procs.length, 1);
  assert.equal(r.files().length, 1);
  const requests = messages(r.proc()).filter(value => value.method === 'session/prompt');
  assert.equal(requests.length, before + (phase === 'D' ? 1 : 0));
  assert.equal(r.rt.queue.length, phase === 'D' ? 0 : 1);
  if (['E', 'F', 'G'].includes(phase)) {
    r.reply('session/prompt', { stopReason: phase === 'G' ? 'cancelled' : 'end_turn' });
    assert.equal(messages(r.proc()).filter(value => value.method === 'session/prompt').length, 2);
    assert.equal(r.rt.currentJob.message, 'next');
  }
});

for (const phase of ['B', 'C', 'D', 'E', 'F', 'G']) test(`生死表 initialize回包 / ${phase}`, t => {
  const r = rig(t, { phase });
  const before = messages(r.proc()).filter(value => ['session/new', 'session/load'].includes(value.method)).length;
  r.reply('initialize', {});
  assert.equal(messages(r.proc()).filter(value => ['session/new', 'session/load'].includes(value.method)).length, before + (phase === 'B' ? 1 : 0));
});

for (const phase of ['B', 'C', 'D', 'E', 'F', 'G']) {
  for (const safe of [true, false]) test(`生死表 权限请求${safe ? '自家放行' : '别的'} / ${phase}`, t => {
    const registry = new ScopedTokenRegistry();
    const r = rig(t, { phase, deps: { scopedTokens: registry }, config: {
      crewMcp: { url: 'http://127.0.0.1:1/crew' }, browserMcp: { url: 'http://127.0.0.1:1/browser' },
    } });
    r.proc().say(permission('another', safe ? 'mousecrew_crew' : null, safe ? 'order_create' : 'write'));
    if (['E', 'F'].includes(phase)) {
      assert.equal(r.rt.pendingApprovals.has('another'), !safe);
      if (safe) assert.equal(messages(r.proc()).at(-1).result.outcome.optionId, 'yes-once');
      else assert.equal(r.rt.pendingApprovals.size, phase === 'F' ? 2 : 1);
    } else {
      assert.equal(r.rt.pendingApprovals.has('another'), false);
      assert.deepEqual(messages(r.proc()).at(-1).result.outcome, { outcome: 'cancelled' });
    }
  });
}

for (const decision of ['allow', 'allow_session', 'deny']) test(`生死表 她点${decision} / F`, t => {
  const r = rig(t, { phase: 'F' });
  assert.equal(r.rt.answerApproval('permission-one', decision).ok, true);
  assert.equal(messages(r.proc()).at(-1).result.outcome.optionId, decision === 'deny' ? 'no-once' : 'yes-once');
  assert.equal(r.rt.pendingApprovals.size, 0);
  assert.equal(r.rt.state, 'busy');
  if (decision === 'allow_session') {
    r.proc().say(permission('second', null, 'write'));
    assert.equal(r.rt.pendingApprovals.size, 0);
    assert.equal(messages(r.proc()).at(-1).result.outcome.optionId, 'yes-once');
  }
});

for (const phase of ['D', 'E', 'F', 'G']) test(`生死表 她点停 / ${phase}`, t => {
  const r = rig(t, { phase });
  const before = messages(r.proc()).filter(value => value.method === 'session/cancel').length;
  r.rt.abort();
  assert.equal(messages(r.proc()).filter(value => value.method === 'session/cancel').length, before + (['E', 'F'].includes(phase) ? 1 : 0));
  if (phase === 'F') {
    assert.equal(r.rt.pendingApprovals.size, 0);
    assert.ok(messages(r.proc()).some(value => value.id === 'permission-one' && value.result?.outcome.outcome === 'cancelled'));
  }
});

for (const phase of ['E', 'F', 'G']) test(`生死表 session/prompt回包 / ${phase}`, async t => {
  const r = rig(t, { phase });
  r.reply('session/prompt', { stopReason: phase === 'G' ? 'cancelled' : 'end_turn' });
  const result = await r.sent[0];
  assert.equal(r.rt.state, 'idle');
  assert.equal(r.rt.pendingApprovals.size, 0);
  assert.equal(result.interrupted === true, phase === 'G');
  assert.ok(r.logs.some(log => log.kind === 'turn-end' && log.outcome === (phase === 'G' ? 'interrupted' : 'finished')));
});

for (const phase of ['C', 'D', 'E', 'F', 'G']) test(`生死表 session/update（字、思考、工具） / ${phase}`, t => {
  const r = rig(t, { phase });
  const deltas = [], thoughts = [], tools = [];
  r.rt.on('delta', value => deltas.push(value)); r.rt.on('thinking', value => thoughts.push(value));
  r.rt.on('tool', value => tools.push(value));
  for (const update of [
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'word' } },
    { sessionUpdate: 'tool_call', toolCallId: 't', title: 'write', rawInput: {} },
  ]) r.proc().say({ method: 'session/update', params: { sessionId: 'new-session', update } });
  if (['E', 'F', 'G'].includes(phase)) {
    assert.equal(deltas[0].text, 'word'); assert.ok(thoughts.length >= 2); assert.equal(tools[0].phase, 'start');
  } else {
    assert.equal(deltas.length, 0); assert.equal(thoughts.length, 0); assert.equal(tools.length, 0);
    if (phase === 'D') assert.ok(r.flows.some(flow => flow.kind === 'raw'));
    else assert.equal(r.flows.some(flow => flow.kind === 'raw'), false);
  }
});

for (const phase of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) test(`生死表 窗口停/归档/删/换走/正常退出的原stop边界 / ${phase}`, t => {
  const r = rig(t, { phase }); const proc = r.proc();
  r.rt.stop();
  if (proc) { assert.equal(r.files().length, 1); proc.emit('close', 0); }
  assert.equal(r.files().length, 0);
  assert.equal(r.rt.state, 'stopped');
});

for (const phase of ['B', 'C', 'D', 'E', 'F', 'G']) test(`生死表 进程自己退了/崩了 / ${phase}`, async t => {
  const r = rig(t, { phase });
  const original = r.rt.currentJob;
  r.proc().emit('close', 1, null);
  assert.equal(r.files().length, 0);
  assert.equal(r.rt.pendingApprovals.size, 0);
  if (['F', 'G'].includes(phase)) assert.ok(r.logs.some(log => log.kind === 'turn-end' && log.outcome === 'process-lost'));
  if (phase === 'E') {
    assert.equal(r.rt.queue[0], original);
    assert.ok(r.logs.some(log => log.kind === 'turn-end' && log.outcome === 'restarted'));
    r.rt.start();
    r.reply('initialize', { protocolVersion: 1 });
    r.reply('session/load', { sessionId: 'new-session' });
    assert.equal(r.rt.currentJob, original);
    const prompts = messages(r.proc()).filter(value => value.method === 'session/prompt');
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].params.prompt[0].text, 'first');
    r.proc().say({ method: 'session/update', params: { sessionId: 'new-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } } } });
    r.reply('session/prompt', { stopReason: 'end_turn' });
    assert.equal((await r.sent[0]).text, 'recovered');
  }
});

for (const resume of [false, true]) test(`门：-32000保留队列、不提前递话、不每来一句重起 / ${resume ? 'load' : 'new'}`, t => {
  const r = rig(t, { phase: 'C', resume });
  r.send('retained');
  r.reply(resume ? 'session/load' : 'session/new', null, { code: -32000, message: 'Authentication required' });
  assert.equal(r.rt.state, 'stopped'); assert.equal(r.rt.queue.length, 1);
  assert.equal(messages(r.proc()).some(value => value.method === 'session/prompt'), false);
  assert.equal(r.rt.currentJob, null); assert.equal(r.rt._readyHandshake.timer, null);
  r.send('second'); r.send('third');
  assert.equal(r.rt.queue.length, 3); assert.equal(r.procs.length, 1);
  assert.ok(r.flows.some(value => /Kiro 没登录/.test(value.text)));
  r.rt.stop(); r.proc().emit('close', 0); r.rt.start();
  assert.equal(r.procs.length, 2);
});

test('门：同步spawn抛错清本次文件；异步ENOENT走原起不来路径并清文件', t => {
  const r = rig(t, { deps: { spawn() { throw new Error('fixture sync spawn'); } } });
  assert.throws(() => r.rt.start(), /fixture sync spawn/);
  assert.equal(r.files().length, 0);
  const async = rig(t, { phase: 'B' });
  async.proc().emit('error', Object.assign(new Error('spawn kiro-cli ENOENT'), { code: 'ENOENT' }));
  assert.equal(async.files().length, 0);
  assert.ok(async.flows.some(value => /ENOENT/.test(value.text)));
});

test('load失败转new的会话号从账本权威读取口读回，重建runtime仍在', t => {
  const r = rig(t, { phase: 'C', resume: true });
  r.reply('session/load', null, { code: -1, message: 'vanished' });
  r.reply('session/new', { sessionId: 'replacement-session' });
  assert.equal(r.rt.listSessions().current, 'replacement-session');
  assert.ok(r.rt.listSessions().sessions.some(entry => entry.sessionId === 'replacement-session'));
  r.rt.stop();
  const readback = new AgentRuntime(r.cfg, { dataDir: r.dir });
  t.after(() => readback.destroy());
  assert.equal(readback.listSessions().current, 'replacement-session');
});

test('生产报告入口：max_tokens写Kiro人话/原话，换型号作废旧modelKey', async t => {
  const r = rig(t, { phase: 'E' });
  const reports = [];
  const manager = Object.assign(new EventEmitter(), { get: () => r.cfg, runtime: () => r.rt,
    instances: new Map([[r.cfg.id, r.rt]]) });
  r.rt.on('log', value => manager.emit('log', { ...value, agent: r.cfg.id }));
  const failure = createModelFailure({ manager, report: (_id, text) => reports.push(text) });
  t.after(() => failure.stop());
  r.reply('session/prompt', { stopReason: 'max_tokens' });
  await r.sent[0]; await new Promise(resolve => setImmediate(resolve));
  assert.match(reports[0], /Kiro \/ 默认模型/); assert.match(reports[0], /stopReason: max_tokens/);
  assert.equal(failureForRuntime(r.rt).message, 'stopReason: max_tokens');
  r.cfg.acp.model = 'changed'; manager.emit('roster:local', { agent: r.cfg.id });
  assert.equal(failureForRuntime(r.rt), null);
});

test('ACP选择不再有临时挡板，默认配置可读，手写父窗副窗保持ACP', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-selection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const brain = { runner: 'acp', provider: 'kiro', model: 'haiku-fixture' };
  const space = { id: 'ws', displayName: 'Fixture', workDir: root, brain };
  const rosterStore = { workspaces: [space], roster: [] };
  const service = createWorkspaceBrain({ rosterStore, validateConfig: mouseConfigError,
    login: { acpWindowStartup() { return { command: '/fake/kiro-cli' }; } } });
  assert.equal(service.validate(brain).ok, true);
  assert.deepEqual(service.read('ws'), brain);
  assert.deepEqual(service.toWindowConfig(brain), { runner: 'acp', acp: { provider: 'kiro', model: 'haiku-fixture', command: '/fake/kiro-cli' } });
  const template = { id: 'parent', runner: 'acp', workDir: root, acp: { provider: 'kiro', model: 'haiku-fixture' } };
  const child = sideEntry({ space, parent: template, mouse: { displayName: 'Fixture' }, template,
    body: null, parentThread: 'topic', branch: 'topic', brainSelected: false });
  assert.equal(child.runner, 'acp'); assert.deepEqual(child.acp, template.acp);
  assert.equal(mouseConfigError({ runner: 'acp', acp: template.acp }), null);
});

test('none的家群/群生产owner：忙时攒、空了递、满10分钟入原队列不并发prompt', async t => {
  const HomeDeliveryDecision = require('../src/lib/home-delivery-decision');
  const GroupInterjection = require('../src/lib/group-interjection');
  const r = rig(t, { phase: 'E' });
  const manager = Object.assign(new EventEmitter(), { get: () => r.cfg, runtime: () => r.rt });
  const decision = new HomeDeliveryDecision({ manager, groupSettings: { get: () => ({ senders: ['human'] }) },
    notice() {}, clearNotice() {} });
  const group = new GroupInterjection({ manager, settings: null, say() {} });
  t.after(() => group.destroy());
  const item = { windowId: r.cfg.id, target: 'fixture-home', sender: 'human', kind: 'group', queuedAt: new Date().toISOString() };
  assert.deepEqual(decision.decide(item, r.rt.status()), { ready: false, mode: null });
  item.queuedAt = new Date(Date.now() - 11 * 60_000).toISOString();
  assert.deepEqual(decision.decide(item, r.rt.status()), { ready: true, mode: 'background' });
  const pending = r.send('group-next', { source: 'group', caller: 'group:bridge' });
  const record = group.track({ windowId: r.cfg.id, sender: 'human', message: 'group-next', immediateInterjection: true });
  group.queued(record);
  assert.equal(record.finished, true);
  assert.equal(r.rt.queue.length, 1);
  assert.equal(messages(r.proc()).filter(value => value.method === 'session/prompt').length, 1);
  r.reply('session/prompt', { stopReason: 'end_turn' });
  assert.equal(r.rt.currentJob.message, 'group-next');
  r.reply('session/prompt', { stopReason: 'end_turn' }); await pending;
  assert.deepEqual(decision.decide({ ...item, queuedAt: new Date().toISOString() }, r.rt.status()), { ready: true, mode: 'background' });
});

test('生死表 initialize没回：缩小既有握手参数，两次后gave-up', t => {
  const timers = [];
  const r = rig(t, { phase: 'B', deps: { readyHandshake: { timeoutMs: 25,
    setTimeout(fn) { const timer = { fn, cleared: false }; timers.push(timer); return timer; },
    clearTimeout(timer) { timer.cleared = true; },
  } } });
  let gaveUp = 0; r.rt.on('gave-up', () => { gaveUp++; });
  timers.at(-1).fn();
  assert.equal(r.procs.length, 2);
  timers.at(-1).fn();
  assert.equal(r.rt.state, 'error'); assert.equal(gaveUp, 1);
  assert.equal(r.rt.queue.length, 0);
  assert.equal(r.flows.some(flow => flow.text === ACP_PROVIDERS.kiro.slowStartNotice), false);
});

test('ACP启动：initialize秒回、建会话90秒才回，期间不重起且就绪后才递话', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.mock.method(performance, 'now', () => Date.now());
  const r = rig(t, { phase: 'C' });
  const proc = r.proc();
  const pending = r.send('held until session is ready');
  t.mock.timers.tick(60_000);
  assert.equal(r.procs.length, 1);
  assert.equal(r.rt.state, 'starting');
  assert.equal(messages(proc).some(value => value.method === 'session/prompt'), false);
  t.mock.timers.tick(30_000);
  r.reply('session/new', { sessionId: 'slow-session' });
  assert.equal(r.procs.length, 1);
  assert.equal(r.rt.sessionId, 'slow-session');
  assert.equal(messages(proc).filter(value => value.method === 'session/prompt').length, 1);
  r.reply('session/prompt', { stopReason: 'end_turn' });
  await pending;
  assert.equal(r.rt.state, 'idle');
  assert.equal(r.rt._readyHandshake.timer, null);
});

test('ACP启动：initialize回后总启动满15分钟，停进程报错一次且不再重起', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.mock.method(performance, 'now', () => Date.now());
  const r = rig(t, { phase: 'C' });
  const failures = [];
  r.rt.on('gave-up', value => failures.push(value));
  t.mock.timers.tick(60_000);
  assert.equal(r.procs.length, 1);
  assert.equal(r.rt.state, 'starting');
  t.mock.timers.tick(14 * 60_000);
  assert.equal(r.procs.length, 1);
  assert.equal(r.rt.proc, null);
  assert.equal(r.rt.state, 'error');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].waited, '900 秒');
  assert.equal(r.rt._readyHandshake.timer, null);
});

for (const provider of ['kiro', 'antigravity']) test(`ACP启动：建会话过1分钟还没好，${provider}照描述出一行提示，只一次`, t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.mock.method(performance, 'now', () => Date.now());
  const r = rig(t, { phase: 'C', config: provider === 'kiro' ? {} : { acp: { provider } } });
  const notice = ACP_PROVIDERS[provider].slowStartNotice;
  assert.equal(notice, provider === 'kiro' ? '还在准备，第一次用可能要下载几分钟' : null);
  const notices = () => r.flows.filter(flow => flow.kind === 'process' && flow.text === notice);
  t.mock.timers.tick(59_999);
  assert.equal(notices().length, 0);
  t.mock.timers.tick(1);
  assert.equal(notices().length, notice ? 1 : 0);
  if (!notice) assert.equal(r.flows.length, 0);
  t.mock.timers.tick(30_000);
  r.reply('session/new', { sessionId: 'slow-session' });
  assert.equal(r.procs.length, 1);
  assert.equal(r.rt.sessionId, 'slow-session');
  assert.equal(notices().length, notice ? 1 : 0);
});

for (const phase of ['C', 'D']) test(`Kiro找不到窗口设定 / ${phase}：停住报错，排着的话不发给它退回的默认agent`, t => {
  const r = rig(t, { phase });
  const proc = r.proc();
  if (phase === 'C') r.send('queued before the fallback');
  proc.say({ jsonrpc: '2.0', method: '_kiro.dev/agent/not_found',
    params: { sessionId: 'fallback-session', requestedAgent: 'mousecrew-fixture', fallbackAgent: 'kiro_default' } });
  if (phase === 'C') proc.say({ jsonrpc: '2.0', id: messages(proc).findLast(value => value.method === 'session/new').id,
    result: { sessionId: 'fallback-session' } });
  if (phase === 'D') r.send('sent after the fallback');
  assert.equal(messages(proc).filter(value => value.method === 'session/prompt').length, 0);
  assert.equal(r.rt.queue.length, 1);
  assert.equal(r.rt.startupBlocked(), true);
  assert.equal(r.procs.length, 1);
  assert.ok(r.flows.some(flow => flow.kind === 'error' && /没找到这只窗口的设定.*停了再开/.test(flow.text)));
});

test('生死表 Kiro一直不回cancelled / G：只由原turnIdleMs掐', async t => {
  const r = rig(t, { phase: 'G', config: { turnIdleMs: 25 } });
  let keepAlive;
  try {
    await Promise.race([
      assert.rejects(r.sent[0], /no output/),
      new Promise((_, reject) => {
        keepAlive = setTimeout(() => reject(new Error('25ms turnIdleMs did not settle sent[0] within 5000ms')), 5000);
      }),
    ]);
  } finally {
    clearTimeout(keepAlive);
  }
  assert.ok(r.logs.some(row => row.kind === 'turn-end' && row.outcome === 'process-lost'));
});

for (const phase of ['B', 'C', 'D', 'E', 'F', 'G']) test(`生死表 重起进程 / ${phase}：老close不删新文件`, t => {
  const r = rig(t, { phase });
  const old = r.proc();
  assert.equal(r.rt.restart().ok, true);
  assert.equal(r.procs.length, 1);
  assert.equal(r.files().length, 1);
  old.emit('close', 0);
  assert.equal(r.procs.length, 2);
  assert.notEqual(r.proc(), old);
  assert.equal(r.files().length, 1);
  r.proc().emit('close', 0);
  assert.equal(r.files().length, 0);
});

for (const phase of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) test(`生死表 后台崩了 / ${phase}：模拟owner消失不跑close清理，下次同窗覆盖`, t => {
  const r = rig(t, { phase });
  const old = r.proc();
  if (!old) { assert.equal(r.files().length, 0); return; }
  old.removeAllListeners('close');
  old.emit('close', 0);
  assert.equal(r.files().length, 1);
  const before = fs.readFileSync(r.rt.runner.agent.file, 'utf8');
  const { prepareAgent } = require('../src/lib/runners/acp-kiro-agent');
  const next = prepareAgent(r.cfg, undefined, r.rt.runner.servers);
  assert.equal(fs.readFileSync(next.file, 'utf8'), before);
  assert.equal(r.files().length, 1);
  next.cleanup(); assert.equal(r.files().length, 0);
});

function brainRig(t, runner) {
  const { AgentManager } = require('../src/lib/agent-manager');
  const { createRosterStore } = require('../src/lib/roster-store');
  const { createMouseReplacement } = require('../src/lib/mouse-replacement');
  const { createBrainSwitch } = require('../src/lib/brain-switch');
  const { fakeProcess } = require('./fixtures/runtime-contract-harness');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-brain-switch-'));
  t.mock.method(require('node:child_process'), 'execFile', (_command, _args, _options, callback) => {
    const child = fakeProcess();
    setImmediate(() => callback(null, JSON.stringify({ models: [] })));
    return child;
  });
  const row = { id: 'switcher', runner, transport: 'local', workDir: root, permissions: 'never',
    claudeHome: path.join(root, 'claude'), localMcp: false, kimiCu: false,
    ...(runner === 'acp' ? { acp: { provider: 'kiro', env: acpHomeEnv(root) } } : {}) };
  const cfg = normalizeAgent(row), file = path.join(root, 'agents.json');
  const manager = new AgentManager([cfg], { dataDir: root, acpQuotas: { kiro: { get: async () => null } }, spawn: (_command, args) => {
    const proc = fakeProcess();
    const acp = args.includes('acp');
    if (!acp) process.nextTick(() => proc.say({ type: 'system', subtype: 'init', session_id: 'old-claude' }));
    proc.stdin.on('data', chunk => {
      for (const line of chunk.toString().trim().split('\n')) {
        const message = JSON.parse(line);
        if (acp && ['initialize', 'session/new', 'session/load'].includes(message.method)) {
          process.nextTick(() => proc.say({ jsonrpc: '2.0', id: message.id,
            result: message.method === 'session/new' ? { sessionId: 'new-acp' } : {} }));
          continue;
        }
        if (message.type !== 'user' && message.method !== 'session/prompt') continue;
        const text = acp ? message.params.prompt[0].text : message.message.content;
        const match = String(text).match(/存到[： ]+([^。\n]+\.md)/);
        if (match) {
          fs.mkdirSync(path.dirname(match[1]), { recursive: true });
          fs.writeFileSync(match[1], 'fixture handoff');
          const time = new Date(Date.now() + 1000);
          fs.utimesSync(match[1], time, time);
        }
        process.nextTick(() => proc.say(acp ? { jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } }
          : { type: 'result', result: 'fixture handoff', session_id: 'old-claude' }));
      }
    });
    return proc;
  } });
  const config = { workspaces: [] };
  const roster = createRosterStore({ manager, config, roster: [row], agentsFile: file,
    identity: { replace() {} }, workspace: { refresh() {} } });
  roster.writeRoster(roster.roster);
  const replacement = createMouseReplacement({ manager, config, rosterStore: roster, mouseConfigError });
  const service = createBrainSwitch({ manager, prepare: replacement.prepare, validate: replacement.validate,
    commit: replacement.commit, afterReplace() {} });
  manager.setBrainSwitch(service);
  const runtime = manager.runtime('switcher');
  runtime.adoptSession(`old-${runner}`, 'old content', runner);
  const entry = runtime.listSessions().sessions.find(value => value.sessionId === `old-${runner}`);
  assert.equal(runtime.switchSession(entry.localSessionId).ok, true);
  assert.equal(runtime.currentSessionHasContent(), true);
  t.after(async () => { await manager.destroyAll(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, manager, runtime, service, file };
}

test('K-4：ACP换窗叫原脑子写交接，新会话留开场交接', async t => {
  const r = brainRig(t, 'acp');
  const washSession = require('../src/lib/session-wash');
  const result = await washSession(r.manager, 'switcher', { onProgress() {} });
  assert.equal(result.status, 'done');
  assert.equal(r.runtime.listSessions().current, null);
  const opening = r.runtime.currentOpeningHandoffFile();
  assert.match(fs.readFileSync(opening, 'utf8'), /fixture handoff/);
  assert.equal(r.runtime.sessionMessages, 0);
});

test('K-4：从ACP换走生产E-1入口写交接，新Pi的forge含新交接', async t => {
  const r = brainRig(t, 'acp');
  const result = await r.service.switchManual('switcher', { runner: 'pi', pi: { provider: 'fixture', model: 'fixture' } });
  assert.equal(result.ok, true); assert.equal(result.carried, 'handoff');
  const next = r.manager.runtime('switcher');
  assert.ok(next.listSessions().current);
  const file = require('../src/lib/session-handoff').currentSessionFile(fs, next.cfg, next);
  assert.match(fs.readFileSync(file, 'utf8'), /fixture handoff/);
  assert.equal(JSON.parse(fs.readFileSync(r.file)).agents[0].runner, 'pi');
});

test('K-4：有内容Claude换到ACP保存开场交接，200且新名册读回ACP', async t => {
  const r = brainRig(t, 'claude');
  const result = await r.service.switchManual('switcher', { runner: 'acp', acp: { provider: 'kiro', env: acpHomeEnv(r.root) } }, { timeoutMs: 1500 });
  assert.equal(result.ok, true); assert.equal(result.status, 200); assert.equal(result.carried, 'handoff');
  assert.equal(r.manager.get('switcher').runner, 'acp');
  assert.equal(r.manager.runtime('switcher').listSessions().current, null);
  assert.match(fs.readFileSync(r.manager.runtime('switcher').currentOpeningHandoffFile(), 'utf8'), /fixture handoff/);
  assert.equal(JSON.parse(fs.readFileSync(r.file)).agents[0].runner, 'acp');
});

test('C009：独立后台无SSE正常SIGTERM，子close还没来时agent也已收为0', async t => {
  const net = require('node:net');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-server-exit-'));
  const home = path.join(root, 'home'), data = path.join(root, 'data'), work = path.join(root, 'work');
  for (const directory of [home, data, work]) fs.mkdirSync(directory, { mode: 0o700 });
  const wire = path.join(root, 'wire.jsonl'), ended = path.join(root, 'cli-exited');
  const fixture = path.join(__dirname, 'fixtures/fake-acp-agent.js');
  const source = `#!/usr/bin/env node\nif (process.argv[2] === 'acp') {\n  process.stdin.once('end', () => setTimeout(() => {}, 300));\n  process.once('exit', () => require('node:fs').writeFileSync(${JSON.stringify(ended)}, 'exited'));\n}\nrequire(${JSON.stringify(fixture)});\n`;
  let command;
  if (process.platform === 'win32') {
    command = createWindowsCommand(root, 'kiro-cli', source);
  } else {
    command = path.join(root, 'kiro-cli');
    fs.writeFileSync(command, source, { mode: 0o700 });
  }
  fs.writeFileSync(path.join(work, 'SYSTEM.md'), 'Only synthetic exit fixture.');
  let backend, base, token;
  async function stopBackend() {
    if (!backend || backend.exitCode !== null || backend.signalCode !== null) return;
    const closed = once(backend, 'close');
    if (process.platform === 'win32' && await requestShutdown({ baseUrl: base, token })) return closed;
    backend.kill('SIGTERM');
    return closed;
  }
  t.after(async () => {
    await stopBackend();
    if (fs.existsSync(wire) && process.platform !== 'win32') {
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(ended) && Date.now() < deadline) await delay(10);
      assert.equal(fs.existsSync(ended), true);
    }
    const quietBy = Date.now() + 5000;
    let quiet = 0;
    let blind = null;
    while (Date.now() < quietBy && quiet < 2) {
      const { holders, problem } = processesUnder(root);
      blind = problem;
      quiet = problem || holders.length ? 0 : quiet + 1;
      if (problem) break;
      if (quiet < 2) await delay(50);
    }
    if (blind) {
      assert.fail(`收尾删 ${path.basename(root)} 前查不出还有没有进程在写这个目录：${blind}；`
        + `根里剩 [${holdersUnder(root).names.join(',') || '空'}]`);
    }
    if (quiet < 2) {
      const listed = holdersUnder(root);
      assert.fail(`收尾删 ${path.basename(root)} 前还有进程在写这个目录 [${listed.holders.join(' / ')}]；`
        + `根里剩 [${listed.names.join(',') || '空'}]`);
    }
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (error) {
      const listed = holdersUnder(root);
      throw new Error(`收尾删 ${path.basename(root)} 时 ${error.code || error.message}；`
        + `命令行里还带着这个目录的进程 [${listed.holders.join(' / ') || '没有'}]；`
        + `根里剩 [${listed.names.join(',') || '空'}]`
        + (listed.problem ? `；列不出：${listed.problem}` : ''), { cause: error });
    }
  });
  const probe = net.createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  base = `http://127.0.0.1:${port}`, token = 'fixture-acp-server-exit-token';
  const configFile = path.join(data, 'config.json'), agentsFile = path.join(data, 'agents.json');
  for (const [file, value] of [
    [path.join(data, 'auth.json'), { token }],
    [configFile, { host: '127.0.0.1', port, dbPath: path.join(data, 'app.db'), archivePath: path.join(data, 'archive.jsonl'),
      tokenFile: path.join(data, 'auth.json'), projectsDir: path.join(home, 'projects'), mobileDir: path.join(data, 'mobile'),
      notify: { type: 'none' }, nudge: { enabled: false }, remoteBridge: { enabled: false },
      contextWatch: { enabled: false, handoffDir: path.join(data, 'handoff') } }],
    [agentsFile, { agents: [{ id: 'exit-window', displayName: 'Exit fixture', runner: 'acp', transport: 'local', workDir: work,
      acp: { provider: 'kiro', command, env: { ...acpHomeEnv(home), ACP_FIXTURE_LOG: wire } } }] }],
  ]) fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  const log = fs.openSync(path.join(root, 'backend.log'), 'wx', 0o600);
  backend = spawn(process.execPath, [path.join(__dirname, '../src/server.js')], { cwd: data, stdio: ['ignore', log, log],
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, 'claude'), MOUSECREW_CONFIG: configFile, MOUSECREW_AGENTS: agentsFile } });
  fs.closeSync(log);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const listeningDeadline = Date.now() + 10000;
  let listening = false;
  while (!listening && Date.now() < listeningDeadline) {
    assert.equal(backend.exitCode, null);
    try { listening = (await fetch(base + '/healthz', { signal: AbortSignal.timeout(500) })).ok; } catch {}
    if (!listening) await delay(20);
  }
  assert.equal(listening, true);
  const posted = await fetch(base + '/api/agent/exit-window/chat', { method: 'POST', headers, body: JSON.stringify({ message: 'exit-fixture' }) });
  assert.equal(posted.status, 200); await posted.json();
  let idle = false;
  const idleDeadline = Date.now() + 10000;
  while (!idle && Date.now() < idleDeadline) {
    const response = await fetch(base + '/api/agents/exit-window/status', { headers });
    const status = await response.json(); idle = status.state === 'idle' && status.processAlive;
    if (!idle) await delay(20);
  }
  assert.equal(idle, true);
  const directory = path.join(home, '.kiro', 'agents'); assert.equal(fs.readdirSync(directory).length, 1);
  await stopBackend();
  assert.equal(backend.exitCode, 0);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('真Runtime+真McpConfig+ACP runner，只有CLI与HOME假：聊/审批/停/load接回', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-child-'));
  const log = path.join(root, 'wire.jsonl');
  let command;
  if (process.platform === 'win32') {
    command = createWindowsCommand(root, 'kiro-cli', `require(${JSON.stringify(path.join(__dirname, 'fixtures/fake-acp-agent.js'))});\n`);
  } else {
    command = path.join(root, 'kiro-cli');
    fs.copyFileSync(path.join(__dirname, 'fixtures/fake-acp-agent.js'), command); fs.chmodSync(command, 0o700);
  }
  fs.writeFileSync(path.join(root, 'SYSTEM.md'), `FAKE-PERSONALITY-7\n${'现编人格。'.repeat(8000)}`);
  const cfg = normalizeAgent({ id: 'real-runtime-fake-cli', runner: 'acp', transport: 'local', workDir: root,
    acp: { provider: 'kiro', command, env: { ...acpHomeEnv(root), ACP_FIXTURE_LOG: log } },
    idleTimeoutMs: 60000, turnIdleMs: 60000, turnHardMs: 120000 });
  cfg.crewMcp = { url: 'http://127.0.0.1:1/crew' };
  const children = [], registry = new ScopedTokenRegistry();
  const rt = new AgentRuntime(cfg, { dataDir: root, scopedTokens: registry,
    acpQuotas: { kiro: { get: async () => null } }, spawn: (...args) => {
    const proc = spawn(...args); children.push(proc); return proc;
  } });
  t.after(async () => {
    const waits = children.filter(proc => proc.exitCode === null && proc.signalCode === null).map(proc => once(proc, 'close'));
    rt.destroy(); await Promise.all([...waits, ...children.map(proc => stopWindowsProcess.cleanupFor(proc))]);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const first = await rt.send('WORD-FOR-LOAD-7');
  assert.equal(first.text, 'WORD-FOR-LOAD-7');
  const session = rt.listSessions().current;
  assert.ok(session);
  const file = rt.runner.agent.file;
  assert.ok(JSON.parse(fs.readFileSync(file)).prompt.length > 40000);
  const card = once(rt, 'approval');
  const writing = rt.send('ask');
  const [approval] = await card;
  assert.match(approval.title, /fixture-written/);
  assert.equal(rt.answerApproval(approval.requestId, 'allow').ok, true);
  assert.equal((await writing).text, 'written');
  assert.equal(fs.readFileSync(path.join(root, 'fixture-written.txt'), 'utf8'), 'approved');
  const delta = once(rt, 'delta'); const holding = rt.send('hold'); await delta;
  assert.equal(rt.abort().ok, true); assert.equal((await holding).interrupted, true);
  const closed = once(children.at(-1), 'close'); rt.stop(); await closed;
  assert.equal(fs.existsSync(file), false);
  const read = await rt.send('remember');
  assert.equal(read.text, 'WORD-FOR-LOAD-7'); assert.equal(rt.listSessions().current, session);
  const wire = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const loaded = wire.find(row => row.direction === 'in' && row.value.method === 'session/load');
  assert.equal(loaded.value.params.sessionId, session);
  assert.equal(read.text.includes('OLD-REPLAY'), false);
  assert.equal(rt.contextTokens, null);
});
