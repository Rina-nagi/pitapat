'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const express = require('express');
const { createBackendStuckReport } = require('../src/lib/backend-stuck-report');
const { UserReports } = require('../src/lib/user-reports');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const { createBackendStuckRouter } = require('../src/routes/backend-stuck');
const { createAgentsRouter } = require('./routes-helpers.cjs');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { buildIdentity } = require('../src/lib/identity');
const { open } = require('../src/db');

const REPORT = {
  id: 'backend-stuck-test-1',
  lastHealthyAt: '2026-10-28T00:00:00.000Z',
  killedAt: '2026-10-28T00:01:00.000Z',
  stuckSeconds: 60,
  crashCount: 2,
};

function managerFixture({ locked = [], locals = ['first', 'second'], withIdentity = true } = {}) {
  const sent = [];
  const configs = locals.map(id => ({
    id, transport: 'local', workspace: `${id}-workspace`,
    displayName: id === 'second' ? '@第二窗' : `窗口-${id}`,
    ...(withIdentity ? { workspaceIdentity: { id: `identity-${id}` } } : {}),
  }));
  const statuses = Object.fromEntries(configs.map(cfg => [cfg.id, {
    washLocked: locked.some(item => item.id === cfg.id),
    washFailure: locked.find(item => item.id === cfg.id)?.failure || null,
  }]));
  return {
    sent, configs,
    manager: {
      list: () => configs,
      status: () => statuses,
      get: id => configs.find(cfg => cfg.id === id),
      runtime: () => null,
      sendBackgroundMessage: async (id, message, opts = {}) => {
        sent.push({ id, message });
        opts.onStart?.();
      },
    },
  };
}

async function flush() {
  await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

test('locked windows choose the first locked sender, include every stage, sanitize @, and dedupe ids', async () => {
  const state = managerFixture({
    locals: ['second', 'first'],
    locked: [
      { id: 'second', failure: { stage: 'fallback_failed' } },
      { id: 'first', failure: { stage: 'retrying' } },
    ],
  });
  const logs = [];
  const reporter = createBackendStuckReport({
    manager: state.manager,
    mainAgent: { resolve: () => ({ window: { id: 'main' } }) },
    logbook: { append: entry => logs.push(entry) },
  });

  assert.deepEqual(reporter.accept(REPORT), { accepted: true, duplicate: false });
  assert.deepEqual(reporter.accept(REPORT), { accepted: true, duplicate: true });
  await flush();

  assert.equal(state.sent.length, 1);
  assert.deepEqual(state.sent[0].id, { id: 'main' });
  assert.match(state.sent[0].message, /^【壳子报的，不是 ＠第二窗 自己说的】/);
  assert.match(state.sent[0].message, /后台连着 60 秒没有回健康检查/);
  assert.match(state.sent[0].message, /窗口-first（retrying）/);
  assert.match(state.sent[0].message, /＠第二窗（fallback_failed）/);
  assert.doesNotMatch(state.sent[0].message, /@第二窗/);
  assert.equal(logs.some(entry => entry.text.includes('已发起交给主 agent 窗口')), true);
});

test('merged incidents use the backend computer local clock for the first stuck kill', async (t) => {
  const previousTimezone = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  t.after(() => {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  });
  const state = managerFixture();
  const reporter = createBackendStuckReport({
    manager: state.manager,
    mainAgent: { resolve: () => ({ window: { id: 'main' } }) },
  });
  reporter.accept({
    ...REPORT,
    id: 'backend-stuck-merged',
    firstKilledAt: '2026-10-27T23:42:00.000Z',
    times: 2,
  });
  await flush();
  assert.match(state.sent[0].message, /连着卡死 2 次才报出去，最早一次在 07:42/);
});

test('no lock uses the first local window, while no local window logs and sends nothing', async () => {
  const withLocal = managerFixture();
  const reporter = createBackendStuckReport({
    manager: withLocal.manager,
    mainAgent: { resolve: () => ({ window: { id: 'main' } }) },
  });
  reporter.accept(REPORT);
  await flush();
  assert.deepEqual(withLocal.sent[0].id, { id: 'main' });
  assert.match(withLocal.sent[0].message, /^【壳子报的，不是 窗口-first 自己说的】/);
  assert.match(withLocal.sent[0].message, /现在锁着 0 个窗口/);

  const withoutLocal = managerFixture({ locals: [] });
  const logs = [];
  const noSender = createBackendStuckReport({
    manager: withoutLocal.manager,
    mainAgent: { resolve: () => ({ window: { id: 'main' } }) },
    logbook: { append: entry => logs.push(entry) },
  });
  noSender.accept({ ...REPORT, id: 'backend-stuck-test-2' });
  await flush();
  assert.equal(withoutLocal.sent.length, 0);
  assert.equal(logs.some(entry => entry.text.includes('没有本机窗口')), true);
});

test('a healthy main window borrowed as backend sender still receives the shared report', async t => {
  const state = managerFixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-backend-user-report-'));
  cleanupDirs.push(dir);
  const main = state.configs[0];
  const mainAgent = { resolve: () => ({
    workspace: main.workspace, window: main.id, problem: null, agent: main,
  }) };
  const pushes = [];
  const userReports = new UserReports({
    dataDir: dir, manager: state.manager, mainAgent,
    phonePush: { notify: async (...args) => { pushes.push(args); return { targets: 1 }; } },
  });
  const reporter = createBackendStuckReport({
    manager: state.manager, mainAgent, userReports,
  });
  reporter.accept(REPORT);
  await flush();
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0].id, main.id);
  assert.match(state.sent[0].message, /编号 report-/);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0][3], '后台卡死已重起，已转接至窗口-first处理');
});

test('generic backend reports use the shared user-report owner even without a main window', async () => {
  const state = managerFixture();
  const begun = [];
  const reporter = createBackendStuckReport({
    manager: state.manager,
    mainAgent: { resolve: () => ({ window: null, problem: 'missing' }) },
    userReports: {
      beginFailure(input) { begun.push(input); return { id: 'report-one', deliverWindow: null, message: input.message }; },
    },
  });
  reporter.accept(REPORT);
  await flush();
  assert.equal(begun.length, 1);
  assert.equal(begun[0].eventName, '后台卡死已重起');
  assert.equal(begun[0].windowId, null);
  assert.equal(begun[0].windowName, 'App 后台');
});

test('a configured main window receives the report without waiting for a disconnected bridge', async () => {
  const state = managerFixture();
  let timerCount = 0;
  const reporter = createBackendStuckReport({
    manager: state.manager,
    mainAgent: { resolve: () => ({ window: { id: 'main' } }) },
    homeBridge: { config: { mainAgentMention: 'fake-main' }, status: () => ({ connected: false }) },
    setTimer: () => { timerCount += 1; return { unref() {} }; },
  });
  reporter.accept(REPORT);
  await flush();
  assert.equal(state.sent.length, 1);
  assert.equal(timerCount, 0);
});

test('without a main window the report waits on an unref timer and sends after the bridge recovers', async () => {
  const state = managerFixture();
  const group = [];
  const logs = [];
  const timers = [];
  let connected = false;
  let clock = 0;
  const reporter = createBackendStuckReport({
    manager: state.manager,
    mainAgent: { resolve: () => ({ window: null }) },
    homeBridge: {
      config: { mainAgentMention: 'fake-main' },
      status: () => ({ connected }),
      reportGroup: async (sender, message, reliable) => group.push({ sender, message, reliable }),
    },
    logbook: { append: entry => logs.push(entry) },
    now: () => clock,
    setTimer: callback => {
      const timer = { callback, unrefCalled: false, unref() { this.unrefCalled = true; } };
      timers.push(timer);
      return timer;
    },
  });

  reporter.accept(REPORT);
  await flush();
  assert.equal(group.length, 0);
  assert.equal(timers[0].unrefCalled, true);
  connected = true;
  clock = 1000;
  timers[0].callback();
  await flush();
  assert.equal(group.length, 1);
  assert.equal(group[0].sender, 'identity-first');
  assert.match(group[0].message, /主 agent 请处理/);
  assert.equal(logs.some(entry => entry.text.includes('已发起交给家桥')), true);
});

test('a bridge report without a sender home identity logs not sent and calls no sender', async () => {
  const state = managerFixture({ withIdentity: false });
  const logs = [];
  const reporter = createBackendStuckReport({
    manager: state.manager,
    mainAgent: { resolve: () => ({ window: null }) },
    homeBridge: {
      config: { mainAgentMention: 'fake-main' },
      status: () => ({ connected: true }),
      reportGroup: async () => assert.fail('must not send without a sender identity'),
    },
    logbook: { append: entry => logs.push(entry) },
  });
  reporter.accept(REPORT);
  await flush();
  assert.equal(logs.some(entry => entry.text.includes('未发：发送窗口没有家里身份')), true);
});

test('bridge wait expires after ten minutes without sending', async () => {
  const state = managerFixture();
  const logs = [];
  const timers = [];
  let clock = 0;
  const reporter = createBackendStuckReport({
    manager: state.manager,
    mainAgent: { resolve: () => ({ window: null }) },
    homeBridge: {
      config: { mainAgentMention: 'fake-main' },
      status: () => ({ connected: false }),
      reportGroup: async () => assert.fail('must not send'),
    },
    logbook: { append: entry => logs.push(entry) },
    now: () => clock,
    setTimer: callback => {
      const timer = { callback, unref() {} };
      timers.push(timer);
      return timer;
    },
  });
  reporter.accept(REPORT);
  await flush();
  clock = 10 * 60 * 1000;
  timers[0].callback();
  await flush();
  assert.equal(logs.some(entry => entry.text.includes('十分钟没有连上')), true);
});

test('the real token middleware accepts only the app token on the backend-stuck route', async (t) => {
  const accepted = [];
  const scopedTokens = new ScopedTokenRegistry({ randomBytes: size => Buffer.alloc(size, 1) });
  const scoped = scopedTokens.create('worker');
  const phoneKeys = {
    authenticate: token => token === 'phone-token' ? { id: 'phone-a', name: 'Fixture Phone' } : null,
    trackConnection() {},
  };
  const requireToken = createRequireToken({ loadToken: () => 'app-token', scopedTokens, phoneKeys });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (!requireToken(req, res, 'backend-stuck')) return;
    next();
  });
  app.use(createBackendStuckRouter({ reporter: { accept: report => {
    accepted.push(report);
    return { accepted: true, duplicate: false };
  } } }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/agents/backend-stuck`;

  const scopedResponse = await fetch(url, {
    method: 'POST', headers: { Authorization: `Bearer ${scoped}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(REPORT),
  });
  assert.equal(scopedResponse.status, 403);

  const phoneResponse = await fetch(url, {
    method: 'POST', headers: { Authorization: 'Bearer phone-token', 'Content-Type': 'application/json' },
    body: JSON.stringify(REPORT),
  });
  assert.equal(phoneResponse.status, 403);
  assert.deepEqual(accepted, []);

  for (const body of [
    { ...REPORT, stuckSeconds: 59 },
    { ...REPORT, times: 0 },
    { ...REPORT, firstKilledAt: 'not-a-time' },
  ]) {
    const invalid = await fetch(url, {
      method: 'POST', headers: { Authorization: 'Bearer app-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(invalid.status, 400);
  }

  const appResponse = await fetch(url, {
    method: 'POST', headers: { Authorization: 'Bearer app-token', 'Content-Type': 'application/json' },
    body: JSON.stringify(REPORT),
  });
  assert.equal(appResponse.status, 202);
  assert.deepEqual(accepted, [{
    ...REPORT,
    firstKilledAt: REPORT.killedAt,
    times: 1,
  }]);
});

test('the production agents router connects handoff rows and keeps backend-stuck behind the real token gate', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-backend-stuck-route-'));
  cleanupDirs.push(dir);
  const workspaces = [{ id: 'ws', name: 'WS', homeIdentity: { id: 'mouse-a', aliases: [] } }];
  const raw = [{
    id: 'window-a', displayName: '窗口 A', workspace: 'ws', transport: 'local', runner: 'pi',
    workDir: dir, permissions: 'never', localMcp: false, kimiCu: false,
    pi: { provider: 'provider-a', model: 'model-a', sessionDir: dir, extensions: [], args: [] },
  }];
  const cfg = normalizeAgent(raw[0], workspaces);
  const manager = new AgentManager([cfg], {
    dataDir: dir,
    spawn: () => assert.fail('reporting must not start the selected window'),
  });
  t.after(() => manager.destroyAll());
  const store = open(path.join(dir, 'test.db'));
  t.after(() => store.close());
  const identity = buildIdentity([cfg], () => workspaces);
  const scopedTokens = new ScopedTokenRegistry({ randomBytes: size => Buffer.alloc(size, 2) });
  const scoped = scopedTokens.create('window-a');
  const phoneKeys = {
    authenticate: token => token === 'phone-token' ? { id: 'phone-a', name: 'Fixture Phone' } : null,
    trackConnection() {},
  };
  const gate = createRequireToken({ loadToken: () => 'app-token', scopedTokens, phoneKeys });
  const requireToken = (req, res, next) => {
    if (gate(req, res, new URL(req.originalUrl || req.url, 'http://localhost').pathname)) next();
  };
  const group = [];
  const router = createAgentsRouter({
    manager, identity, workspace: 'ws', store, requireToken,
    config: { workspaces, dbPath: path.join(dir, 'test.db'), tokenFile: path.join(dir, 'auth.json') },
    roster: raw, agentsFile: path.join(dir, 'agents.json'), meetings: null,
    telegram: { on() {}, setOrderRouter() {} }, phonePush: null, lifetick: null,
    serverStartedAt: new Date().toISOString(), conversationArchive: { record() {} }, pi: null,
    homeBridge: {
      config: { mainAgentMention: 'fake-main' },
      threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('mousecrew'),
      status: () => ({ connected: true }),
      requestData: async () => ({ threads: [{
        name: 'Handoff route thread', owner: 'worker', status: 'building', goal: 'prove route wiring',
      }], nextCursor: null }),
      reportGroup: async (sender, message) => group.push({ sender, message }),
    },
    logbook: null, mainAgent: { resolve: () => ({ window: null }) },
    projects: null, dispatcher: null,
  });
  const handoffRows = await manager._handoffThreadRows();
  assert.deepEqual(handoffRows.map(row => [row.name, row.status, row.goal]), [
    ['Handoff route thread', 'building', 'prove route wiring'],
  ]);
  const app = express();
  app.use(express.json());
  app.use(router);
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/agents/backend-stuck`;
  const post = token => fetch(url, {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(REPORT),
  });

  assert.equal((await post(null)).status, 401);
  assert.equal((await post('phone-token')).status, 403);
  assert.equal((await post(scoped)).status, 403);
  assert.equal(group.length, 0);
  assert.equal((await post('app-token')).status, 202);
  await flush();
  assert.equal(group.length, 1);
  assert.equal(group[0].sender, 'mouse-a');
});
