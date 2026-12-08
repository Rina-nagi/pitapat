'use strict';

// The shell gives up twice on its own (watchdog's follow-up turn got killed
// again; the restarted handshake never answered) and used to only log a line.
// These tests pin the new behavior: each give-up reports once to the main
// agent through the shared createHomeFailureReporter.

const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createFakeProcess: fakeProcess } = require('./fixtures/pi-fixture');
const createGaveUpReport = require('../src/lib/gave-up-report');
const { createHomeFailureReporter } = require('../src/lib/wash-failure');
const { createAgentsRouter } = require('./routes-helpers.cjs');
const { AgentManager } = require('../src/lib/agent-manager');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { normalizeAgent } = require('../src/config');
const { buildIdentity } = require('../src/lib/identity');
const { createMainAgent } = require('../src/lib/main-agent');
const { open } = require('../src/db');
const { LogBook } = require('../src/lib/logbook');

function managerStub() {
  const manager = new EventEmitter();
  const sent = [];
  manager.get = id => sent.map ? { id, workspace: 'ws', workspaceIdentity: { id: 'mouse-a' },
    displayName: `Mouse ${id}` }[0] : null;
  manager.sendBackgroundMessage = async (agent, message, options) => {
    sent.push({ agent, message, options });
    return { text: '' };
  };
  return { manager, sent };
}

function captureReport() {
  const calls = [];
  return { calls, report: (agent, message, options) => calls.push({ agent, message, options }) };
}

test('watchdog gave-up event reports once with the stuck-window details', () => {
  const { manager } = managerStub();
  const { calls, report } = captureReport();
  createGaveUpReport({ manager, report, nameFor: id => `Mouse ${id}` });

  manager.emit('gave-up', { agent: 'mouse', kind: 'watchdog', minutes: 10, tool: false });
  assert.equal(calls.length, 1);
  assert.match(calls[0].message, /Mouse mouse/);
  assert.match(calls[0].message, /10 分钟没等到模型回话/);
  assert.match(calls[0].message, /补的那句「接着做」又被掐了/);
  assert.match(calls[0].message, /停着等人/);
  assert.deepEqual(calls[0].options, {
    skipOwn: 'workspace', caller: 'gave-up-report', eventName: '卡住了救不回来',
  });

  manager.emit('gave-up', { agent: 'mouse', kind: 'watchdog', minutes: 12, tool: true });
  assert.equal(calls.length, 2);
  assert.match(calls[1].message, /最后那条命令 12 分钟没输出/);
});

test('handshake gave-up event reports the restart exhaustion', () => {
  const { manager } = managerStub();
  const { calls, report } = captureReport();
  createGaveUpReport({ manager, report, nameFor: id => id });

  manager.emit('gave-up', { agent: 'pi-mouse', kind: 'handshake', waited: '60 秒' });
  assert.equal(calls.length, 1);
  assert.match(calls[0].message, /等了 60 秒/);
  assert.match(calls[0].message, /重起一次还是没回/);
  assert.match(calls[0].message, /「出错」/);
  assert.match(calls[0].message, /排着的话还在队列里/);
  assert.equal(calls[0].options.eventName, '起不来救不回来');
});

test('start gave-up event uses the shared outlet with a human next step', () => {
  const { manager } = managerStub();
  const { calls, report } = captureReport();
  createGaveUpReport({ manager, report, nameFor: id => id });

  manager.emit('gave-up', {
    agent: 'pi-mouse', kind: 'start', attempts: 3, reason: '找不到命令〈broken-brain〉',
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0].message, /连着 3 次起不来/);
  assert.match(calls[0].message, /找不到命令〈broken-brain〉/);
  assert.match(calls[0].message, /换模型或点「叫醒」/);
  assert.equal(calls[0].options.eventName, '起不来、停下了');
});

test('a window name with @ is flattened to full-width before reporting', () => {
  const { manager } = managerStub();
  const { calls, report } = captureReport();
  createGaveUpReport({ manager, report, nameFor: () => '梅尔 @ 小明' });
  manager.emit('gave-up', { agent: 'm', kind: 'watchdog', minutes: 5, tool: false });
  assert.match(calls[0].message, /梅尔 ＠ 小明/);
  assert.ok(!calls[0].message.includes('@'));
});

test('report() still fires through the real createHomeFailureReporter paths', async t => {
  // Path A: a configured main window gets a direct background delivery.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-gu-'));
  cleanupDirs.push(dir);
  const deliveries = [];
  const groupPosts = [];
  const manager = new EventEmitter();
  manager.get = id => ({ id, workspace: 'ws', workspaceIdentity: { id: 'mouse-a' } });
  manager.sendBackgroundMessage = async (agent, message, options) => {
    deliveries.push({ agent, message, options });
    return { text: '' };
  };
  const mainAgent = { resolve: () => ({ window: 'main-win', agent: { id: 'main-win', workspace: 'main-ws' } }) };
  const report = createHomeFailureReporter({ manager, mainAgent, homeBridge: null });
  createGaveUpReport({ manager, report, nameFor: id => id });
  manager.emit('gave-up', { agent: 'mouse', kind: 'watchdog', minutes: 10, tool: false });
  await new Promise(r => setImmediate(r));
  assert.equal(deliveries.length, 1, 'the main window received the report directly');
  assert.equal(deliveries[0].agent, 'main-win');
  assert.match(deliveries[0].message, /【壳子报的/);
  assert.equal(deliveries[0].options.caller, 'gave-up-report');
  assert.equal(groupPosts.length, 0, 'no group post when a main window is set');

  // Path B: no main window but a configured mention posts to the home group.
  const manager2 = new EventEmitter();
  manager2.get = manager.get;
  manager2.sendBackgroundMessage = async () => ({ text: '' });
  const homeBridge = { config: { mainAgentMention: 'planner' },
    reportGroup: async (sender, content) => { groupPosts.push({ sender, content }); } };
  const report2 = createHomeFailureReporter({
    manager: manager2, mainAgent: { resolve: () => ({ window: null, agent: null }) }, homeBridge });
  createGaveUpReport({ manager: manager2, report: report2, nameFor: id => id });
  manager2.emit('gave-up', { agent: 'mouse', kind: 'handshake', waited: '60 秒' });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(groupPosts.length, 1);
  assert.equal(groupPosts[0].sender, 'mouse-a', 'posted under the window workspace identity');
  assert.match(groupPosts[0].content, /^@planner /);
  assert.match(groupPosts[0].content, /等了 60 秒/);
});

// The 'only once per outage' marker lives on ReadyHandshake: stop() never
// clears it, ready() does.
test('a stuck side in the main-agent workspace is still not reported to the main window', async () => {
  const manager = new EventEmitter();
  const deliveries = [];
  manager.get = id => ({ id, workspace: 'main-seat', side: id === 'side' ? { parent: 'main-win' } : undefined,
    workspaceIdentity: { id: 'main-home' } });
  manager.sendBackgroundMessage = async (agent, message, options) => {
    deliveries.push({ agent, message, options });
    return { text: '' };
  };
  const mainAgent = { resolve: () => ({ workspace: 'main-seat', window: 'main-win', agent: manager.get('main-win') }) };
  const report = createHomeFailureReporter({ manager, mainAgent, homeBridge: null });
  createGaveUpReport({ manager, report, nameFor: id => id });
  manager.emit('gave-up', { agent: 'side', kind: 'watchdog', minutes: 10, tool: false });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(deliveries, []);
});

test('ReadyHandshake reports the second miss once per outage', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-gu-hs-'));
  cleanupDirs.push(dir);
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'pi', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: dir, extensions: [], args: [] },
  });
  const book = new LogBook(dir, { mirror: false });
  t.after(() => { try { book.close(); } catch {} });
  const procs = [];
  const rt = new AgentRuntime(cfg, {
    dataDir: dir, logbook: book,
    readyHandshake: { timeoutMs: 1_000 },
    spawn: (command, args) => {
      // pi's billing probe answers itself and stays out of the window procs.
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        const p = fakeProcess();
        process.nextTick(() => {
          p.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
          p.emit('close', 0, null);
        });
        return p;
      }
      const p = fakeProcess();
      procs.push(p);
      return p;
    },
  });
  t.after(() => { try { rt.destroy(); } catch {} });
  const events = [];
  rt.on('gave-up', e => events.push(e));

  const tick = () => new Promise(r => setImmediate(r));
  const piReady = (p, sessionId = 'pi-sess') => p.say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId, isStreaming: false },
  });

  // First boot never answers: restart once, error on the second miss, report once.
  rt.wake();
  await tick();
  t.mock.timers.tick(1_000);
  await tick();
  assert.equal(procs.length, 2, 'the first miss restarts the process');
  assert.equal(events.length, 0, 'the first miss is still being rescued, no give-up');
  t.mock.timers.tick(1_000);
  await tick();
  assert.equal(rt.status().state, 'error');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'handshake');
  assert.equal(events[0].waited, '1 秒');

  // A new message retries the dead window, hits the same two misses, and the
  // already-reported outage stays silent — stop() must not clear the marker.
  rt.send('another message', { source: 'dm', caller: 'dm' }).catch(() => {});
  await tick();
  t.mock.timers.tick(1_000);
  await tick();
  assert.equal(procs.length, 4, 'the retry restarts through the dead window');
  t.mock.timers.tick(1_000);
  await tick();
  assert.equal(rt.status().state, 'error');
  assert.equal(events.length, 1, 'no second report for the same outage');

  // It truly came up once: ready() clears the marker, so the next outage
  // reports again.
  rt.send('third try', { source: 'dm', caller: 'dm' }).catch(() => {});
  await tick();
  piReady(procs.at(-1));
  await tick();
  assert.notEqual(rt.status().state, 'error', 'a real handshake marks the window up');
  assert.equal(rt.status().state, 'busy', 'the queued turn is running on the recovered process');
  procs.at(-1).emit('close', 0);
  await tick();
  rt.send('fourth try', { source: 'dm', caller: 'dm' }).catch(() => {});
  await tick();
  t.mock.timers.tick(1_000);
  await tick();
  t.mock.timers.tick(1_000);
  await tick();
  assert.equal(rt.status().state, 'error');
  assert.equal(events.length, 2, 'a fresh outage after a real recovery reports again');
});

test('end-to-end: a pi window that never answers reports through the real router wiring', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-gu-e2e-'));
  cleanupDirs.push(dir);
  const workspaces = [{ id: 'ws', name: 'WS', homeIdentity: { id: 'mouse-a', aliases: [] } }];
  const raw = [{ id: 'pi-one', displayName: '皮皮', workspace: 'ws', transport: 'local',
    runner: 'pi', workDir: dir, permissions: 'never', localMcp: false, kimiCu: false,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: dir, extensions: [], args: [] } }];
  const cfg = normalizeAgent(raw[0], workspaces);
  const procs = [];
  const book = new LogBook(dir, { mirror: false });
  t.after(() => { try { book.close(); } catch {} });
  const manager = new AgentManager([cfg], {
    dataDir: dir, logbook: book,
    readyHandshake: { timeoutMs: 1_000 },
    spawn: (command, args) => {
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        const p = fakeProcess();
        process.nextTick(() => {
          p.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
          p.emit('close', 0, null);
        });
        return p;
      }
      const p = fakeProcess();
      procs.push(p);
      return p;
    },
  });
  t.after(() => manager.destroyAll());

  const groupPosts = [];
  const homeBridge = { config: { mainAgentMention: 'planner' },
    reportGroup: async (sender, content) => { groupPosts.push({ sender, content }); } };
  const store = open(path.join(dir, 'test.db'));
  t.after(() => store.close());
  const identity = buildIdentity([cfg], () => workspaces);
  const mainAgent = createMainAgent({ dataDir: dir, roster: () => manager.list(),
    workspaces: () => workspaces, manager });
  const router = createAgentsRouter({
    manager, identity, workspace: 'ws', store,
    requireToken: (req, res, next) => next(),
    config: { workspaces, dbPath: path.join(dir, 'test.db'), tokenFile: path.join(dir, 'auth.json') },
    roster: raw, agentsFile: path.join(dir, 'agents.json'),
    meetings: null, telegram: { on() {}, setOrderRouter() {} }, phonePush: null, lifetick: null,
    serverStartedAt: new Date().toISOString(), conversationArchive: { record() {} },
    pi: null, homeBridge, logbook: book, mainAgent, projects: null, dispatcher: null,
  });
  assert.ok(router, 'the real router wires the gave-up listener onto this manager');

  const tick = () => new Promise(r => setImmediate(r));
  const rt = manager.runtime('pi-one');
  rt.wake();
  await tick();
  t.mock.timers.tick(1_000);
  await tick();
  assert.equal(procs.length, 2);
  t.mock.timers.tick(1_000);
  await tick();
  assert.equal(rt.status().state, 'error');
  for (let i = 0; i < 5 && groupPosts.length === 0; i++) await tick();
  assert.equal(groupPosts.length, 1, 'the report reached the home group through router wiring');
  assert.equal(groupPosts[0].sender, 'mouse-a');
  assert.match(groupPosts[0].content, /^@planner /);
  assert.match(groupPosts[0].content, /皮皮/);
  assert.match(groupPosts[0].content, /等了 1 秒/);
});

test('retrying start failures share the report outlet without pretending the window stopped', () => {
  const { manager } = managerStub();
  const { calls, report } = captureReport();
  createGaveUpReport({ manager, report, nameFor: () => '工鼠' });
  manager.emit('start-retrying', { agent: 'mouse', kind: 'start-retrying', attempts: 3,
    reason: '进程在握手成功前退出（code 1）', stderr: ['Warning: extension', 'Error: Unknown provider "fixture-only"'] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message, '【壳子报的，不是 工鼠 自己说的】\n工鼠 的窗口连着 3 次起不来，壳子还在自己重起（最长每 30 秒一次），修好了它会自己起来。派给它的话没丢，还在待递里，起来了照常递。最后一次：进程在握手成功前退出（code 1）。下一步：照报错修它的模型配置，修不了请告诉人类。\nstderr：\nWarning: extension\nError: Unknown provider "fixture-only"');
  assert.deepEqual(calls[0].options, { skipOwn: 'workspace', caller: 'gave-up-report', eventName: '起不来、还在重起' });
  manager.emit('gave-up', { agent: 'mouse', kind: 'start', attempts: 3, reason: '原有原因' });
  assert.equal(calls[1].message, '【壳子报的，不是 工鼠 自己说的】\n工鼠 的窗口连着 3 次起不来，壳子已经停下不再自己重起。最后一次：原有原因。下一步：换模型或点「叫醒」；请告诉人类。\nstderr：\n没有输出');
});
