'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createSideQueue } = require('../src/lib/side-queue');
const { createWindowOpening } = require('../src/lib/window-opening');
const { createWorkspaceBrain } = require('../src/lib/workspace-brain');
const { createSideWindowsRouter } = require('../src/routes/side-windows');

async function serve(t, router) {
  const app = express();
  app.use(express.json());
  app.use(router);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

const post = (base, route, body) => fetch(`${base}${route}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

test('raising the HTTP side limit drains the shared queue before returning', async (t) => {
  const state = { workspace: 'ws', limit: 0, awake: 0 };
  const opened = [];
  const sides = {
    list: () => [], workspaceStates: () => [{ ...state }],
    workspaceState: (id) => (id === 'ws' ? { ...state } : null),
    setLimit(id, limit) {
      if (id !== 'ws') return { ok: false, status: 404, error: 'unknown workspace' };
      state.limit = limit;
      return { ok: true, status: 200, ...state };
    },
    async resume() { throw new Error('not used'); },
  };
  const openings = { async openSide(entry) {
    opened.push(entry);
    state.awake += 1;
    return { ok: true, status: 201, id: 'side-opened' };
  } };
  const queue = createSideQueue({
    sides, openings,
    threads: { mainThread: async (name) => ({ name }) },
    rosterStore: { roster: [{ id: 'main', workspace: 'ws' }] },
  });
  queue.enqueueRequest({ parentId: 'main', thread: '主线', branch: '分支' });
  const base = await serve(t, createSideWindowsRouter({ sides, queue, openings }));
  const response = await fetch(`${base}/api/workspaces/ws/side-limit`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ limit: 1 }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { workspace: 'ws', limit: 1, awake: 1 });
  assert.equal(opened.length, 1);
  assert.equal(queue.queued().length, 0);
});

test('main-agent side-window route resolves the workspace then calls the one opening entry', async (t) => {
  let problem = 'missing';
  const calls = [];
  const mainAgent = {
    read: () => ({ workspace: problem ? null : 'ws', window: problem ? null : 'main', problem }),
    resolve: ({ allowEmpty }) => ({
      workspace: problem ? null : 'ws', window: problem ? null : 'main', problem,
      agent: problem ? null : { id: 'main', workspace: 'ws' }, allowEmpty,
    }),
    write: () => ({ ok: true, status: 200 }),
  };
  const sides = { list: () => [], workspaceStates: () => [] };
  const queue = { queued: () => [] };
  const openings = {
    generic: true,
    async open(args) { calls.push(args); return { ok: true, status: 202, queued: true }; },
    async options() { return []; },
  };
  const base = await serve(t, createSideWindowsRouter({ sides, queue, mainAgent, openings }));
  for (const value of ['missing', 'invalid', 'unknown_workspace', 'no_window', 'ambiguous']) {
    problem = value;
    const unresolved = await post(base, '/api/main-agent/side-window', { thread: '线' });
    assert.equal(unresolved.status, 409);
    assert.equal((await unresolved.json()).problem, value);
  }
  assert.deepEqual(calls, []);
  problem = null;
  const response = await post(base, '/api/main-agent/side-window', { thread: '线' });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    ok: true, queued: true, parent: 'main', workspace: 'ws', thread: '线',
  });
  assert.deepEqual(calls, [{ workspaceId: 'ws', parentId: 'main', topic: '线' }]);
});

test('both HTTP side-window routes preserve the opening result status and code', async (t) => {
  let result = { ok: false, status: 409, error: 'archived', code: 'thread_archived' };
  const calls = [];
  const mainAgent = {
    read: () => ({ workspace: 'ws', window: 'main', problem: null }),
    resolve: () => ({ workspace: 'ws', window: 'main', problem: null }),
  };
  const sides = { list: () => [], workspaceStates: () => [] };
  const queue = { queued: () => [] };
  const openings = {
    generic: false,
    async open(args) { calls.push(args); return result; },
    async options() { return []; },
  };
  const base = await serve(t, createSideWindowsRouter({ sides, queue, mainAgent, openings }));
  const archived = await post(base, '/api/main-agent/side-window', { thread: '线' });
  assert.equal(archived.status, 409);
  assert.equal((await archived.json()).code, 'thread_archived');
  result = { ok: true, status: 201, id: 'side-new' };
  const direct = await post(base, '/api/workspaces/ws/side-windows', {
    thread: '新线', project: 'app', runner: 'pi', pi: { provider: 'p', model: 'm' },
  });
  assert.equal(direct.status, 201);
  assert.equal((await direct.json()).id, 'side-new');
  assert.deepEqual(calls.at(-1), {
    workspaceId: 'ws', topic: '新线', project: 'app',
    body: { thread: '新线', project: 'app', runner: 'pi', pi: { provider: 'p', model: 'm' } },
  });
});

test('the HTTP side route uses real opener admission before awake reuse or collected resume', async (t) => {
  const main = { id: 'main', displayName: '阿福', workspace: 'ws', transport: 'local', runner: 'pi' };
  const side = { id: 'side', displayName: '阿福 · 线', workspace: 'ws', transport: 'local', runner: 'pi',
    side: { parent: 'main', branch: 'held-branch', parentThread: '线', collected: false } };
  const rosterStore = {
    roster: [main, side],
    workspaces: [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws' }],
  };
  let mainRow = { name: '线', kind: 'main', project: 'app', archived_at: '2026-01-01' };
  let branchRow = { name: 'held-branch' };
  const threads = {
    async getThread() { return mainRow; },
    async mainThread() { return mainRow; },
    async branchFor() { return branchRow; },
    async openBranch() { throw new Error('unexpected branch create'); },
  };
  const resumed = [];
  const sides = {
    threads,
    list: () => [],
    workspaceStates: () => [],
    async open() { throw new Error('unexpected side open'); },
    async resume({ id }) { resumed.push(id); return { ok: true, status: 200, id }; },
  };
  const manager = {
    get: (id) => rosterStore.roster.find((row) => row.id === id) || null,
    runtime: () => ({ listSessions: () => ({ sessions: [] }) }),
  };
  const openings = createWindowOpening({
    manager, rosterStore, sides, homeBridge: null, validateConfig: () => null,
  });
  const queue = createSideQueue({ sides, openings, threads, rosterStore });
  openings.setQueue(queue);
  const base = await serve(t, createSideWindowsRouter({ sides, queue, openings }));
  for (const collected of [false, true]) {
    side.side.collected = collected;
    const archived = await post(base, '/api/workspaces/ws/side-windows', {
      thread: '线', runner: 'pi', pi: { provider: 'p', model: 'm' },
    });
    assert.equal(archived.status, 409);
    assert.equal((await archived.json()).code, 'thread_archived');
    assert.deepEqual(resumed, []);
  }

  mainRow = { name: '线', kind: 'main', project: 'app' };
  branchRow = { name: 'requested-branch' };
  for (const collected of [false, true]) {
    side.side.collected = collected;
    const occupied = await post(base, '/api/workspaces/ws/side-windows', {
      thread: '线', runner: 'pi', pi: { provider: 'p', model: 'm' },
    });
    assert.equal(occupied.status, 409);
    assert.equal((await occupied.json()).code, 'thread_taken');
    assert.deepEqual(resumed, []);
  }
});

test('window-open-options is a separate read and returns the opener snapshot', async (t) => {
  let reads = 0;
  const sides = { list: () => [], workspaceStates: () => [] };
  const queue = { queued: () => [] };
  const openings = { async options() {
    reads += 1;
    return [{ workspace: 'ws', mainWindow: null, threads: [{ name: '线', project: 'app' }], recentProject: 'app' }];
  } };
  const base = await serve(t, createSideWindowsRouter({ sides, queue, openings }));
  const sideList = await fetch(`${base}/api/side-windows`);
  assert.equal(sideList.status, 200);
  assert.equal(reads, 0, 'the polling side list never reads threads');
  const options = await fetch(`${base}/api/window-open-options`);
  assert.equal(options.status, 200);
  assert.equal(reads, 1);
  assert.deepEqual((await options.json()).workspaces[0].recentProject, 'app');
});

test('board thread side-window route validates input and relays the opening result', async (t) => {
  const calls = [];
  let next = { ok: true, status: 201, id: 'side-1' };
  const sides = { list: () => [], workspaceStates: () => [] };
  const queue = { queued: () => [] };
  const openings = {
    async openBoardSide(args) { calls.push(args); return next; },
    async forwardToMain() { throw new Error('not used'); },
  };
  const base = await serve(t, createSideWindowsRouter({ sides, queue, openings }));

  const missingWorkspace = await post(base, '/api/board/thread/side-window', { thread: '线' });
  assert.equal(missingWorkspace.status, 400);
  const missingThread = await post(base, '/api/board/thread/side-window', { workspace: 'ws' });
  assert.equal(missingThread.status, 400);
  assert.equal(calls.length, 0);

  const opened = await post(base, '/api/board/thread/side-window', { workspace: ' ws ', thread: ' 灵感线 ' });
  assert.equal(opened.status, 201);
  assert.deepEqual(await opened.json(), { ok: true, status: 201, id: 'side-1' });
  assert.deepEqual(calls[0], { workspaceId: 'ws', thread: '灵感线' });

  next = { ok: true, status: 202, queued: true, workspace: 'ws', thread: '灵感线' };
  const queued = await post(base, '/api/board/thread/side-window', { workspace: 'ws', thread: '灵感线' });
  assert.equal(queued.status, 202);
  assert.equal((await queued.json()).queued, true);

  next = { ok: false, status: 404, error: '这条线不在了', code: 'thread_not_found' };
  const gone = await post(base, '/api/board/thread/side-window', { workspace: 'ws', thread: '没了' });
  assert.equal(gone.status, 404);
  assert.deepEqual(await gone.json(), next);

  next = { ok: false, status: 409, error: '锁定工作区不开副窗', code: 'locked_workspace' };
  const locked = await post(base, '/api/board/thread/side-window', { workspace: 'ws', thread: '灵感线' });
  assert.equal(locked.status, 409);
  assert.equal((await locked.json()).code, 'locked_workspace');
});

test('board thread forward chooses same-thread side, workspace main, then main agent', async (t) => {
  const calls = [];
  const deliveries = [];
  let rows = [];
  let prepared = { ok: true, status: 200, workspace: 'ws', thread: '灵感线',
    main: 'main-1', localMain: 'main-1', text: 'board message',
    mainAgentText: 'board message from workspace 前台' };
  let mainAgentWindow = 'agent-main';
  let deliveryMode = 'direct';
  const windows = new Map([
    ['side-1', { id: 'side-1', workspace: 'ws', side: { parentThread: '灵感线', collected: false } }],
    ['main-1', { id: 'main-1', workspace: 'ws' }],
    ['agent-main', { id: 'agent-main', workspace: 'control' }],
  ]);
  const sides = { list: () => rows, workspaceStates: () => [] };
  const queue = { queued: () => [] };
  const openings = {
    async open(args) {
      const id = `opened-${rows.length + 1}`;
      const row = { id, workspace: args.workspaceId, side: { parentThread: args.topic, collected: false } };
      rows.push(row);
      windows.set(id, row);
      return { ok: true, status: 201, id };
    },
    async openBoardSide(args) { return this.open({ workspaceId: args.workspaceId, topic: args.thread }); },
    async prepareForward(args) { calls.push(args); return prepared; },
  };
  const manager = { get: id => windows.get(id) || null };
  const dispatcher = { deliverDirect(id, text, options) {
    deliveries.push({ id, text, options });
    if (deliveryMode === 'queued') return Promise.resolve({ skipped: 'queued' });
    if (deliveryMode === 'fallback') options.onAccepted?.({ id: 'main-1' });
    return Promise.resolve();
  } };
  const mainAgent = { resolve: () => mainAgentWindow
    ? { window: mainAgentWindow, problem: null } : { window: null, problem: 'missing' } };
  const base = await serve(t, createSideWindowsRouter({
    sides, queue, openings, manager, dispatcher, mainAgent,
  }));

  assert.equal((await post(base, '/api/board/thread/forward', { thread: '线' })).status, 400);
  assert.equal((await post(base, '/api/board/thread/forward', { workspace: 'ws' })).status, 400);
  assert.equal(calls.length, 0);

  rows = [{ id: 'side-1', workspace: 'ws',
    side: { parentThread: '灵感线', collected: false } }];
  let response = await post(base, '/api/board/thread/forward', { workspace: ' ws ', thread: ' 灵感线 ' });
  assert.deepEqual(await response.json(), { ok: true, status: 200, target: 'main',
    workspace: 'ws', window: 'main-1', thread: '灵感线' });
  assert.deepEqual(deliveries.at(-1), { id: 'main-1', text: 'board message',
    options: { showReply: true, caller: 'board' } });

  prepared = { ...prepared, main: null, localMain: null };
  response = await post(base, '/api/board/thread/forward', { workspace: 'ws', thread: '灵感线' });
  assert.equal((await response.json()).target, 'side');
  assert.equal(deliveries.at(-1).id, 'side-1');

  rows[0].side.collected = true;
  windows.get('side-1').side.collected = true;
  response = await post(base, '/api/board/thread/forward', { workspace: 'ws', thread: '灵感线' });
  assert.equal((await response.json()).target, 'side');
  assert.equal(deliveries.at(-1).id, 'side-1', 'deliverDirect owns resume and queue routing');

  deliveryMode = 'queued';
  response = await post(base, '/api/board/thread/forward', { workspace: 'ws', thread: '灵感线' });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { ok: true, status: 202, queued: true, target: 'side',
    workspace: 'ws', window: 'side-1', thread: '灵感线' });

  deliveryMode = 'fallback';
  response = await post(base, '/api/board/thread/forward', { workspace: 'ws', thread: '灵感线' });
  assert.deepEqual(await response.json(), { ok: true, status: 200, target: 'main',
    workspace: 'ws', window: 'main-1', thread: '灵感线' });

  deliveryMode = 'direct';
  rows = [{ id: 'other-side', workspace: 'ws', side: { parentThread: '别线', collected: false } }];
  response = await post(base, '/api/board/thread/forward', { workspace: 'ws', thread: '灵感线' });
  assert.deepEqual(await response.json(), { ok: true, status: 200, target: 'main_agent',
    workspace: 'ws', window: 'agent-main', thread: '灵感线' });
  assert.deepEqual(deliveries.at(-1), { id: 'agent-main', text: 'board message from workspace 前台',
    options: { showReply: true, caller: 'board' } });
  assert.deepEqual(sides.list().map(row => row.id), ['other-side'],
    'main-agent forwarding does not open a side window');

  rows = [];
  response = await post(base, '/api/board/thread/forward', { workspace: 'ws', thread: '灵感线' });
  assert.deepEqual(await response.json(), { ok: true, status: 200, target: 'main_agent',
    workspace: 'ws', window: 'agent-main', thread: '灵感线' });
  assert.deepEqual(deliveries.at(-1), { id: 'agent-main', text: 'board message from workspace 前台',
    options: { showReply: true, caller: 'board' } });
  assert.deepEqual(sides.list(), [], 'zero-window forwarding does not open a side window');

  rows = [];
  mainAgentWindow = null;
  response = await post(base, '/api/board/thread/forward', { workspace: 'ws', thread: '灵感线' });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'main_agent_unavailable');

  assert.equal(rows.length, 0, 'forwarding never opens a new side window');
  prepared = { ok: false, status: 404, error: '这条线不在了', code: 'thread_not_found' };
  response = await post(base, '/api/board/thread/forward', { workspace: 'ws', thread: '没了' });
  assert.equal(response.status, 404);
});

test('the five main-agent tool routes use the real token gate and only trust the originating window', async (t) => {
  const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
  const SERVER = 'server-token';
  const scopedTokens = new ScopedTokenRegistry();
  const tokens = {
    main: scopedTokens.create('main-window'),
    side: scopedTokens.create('main-side'),
    other: scopedTokens.create('other-window'),
    revoked: scopedTokens.create('revoked-window'),
  };
  scopedTokens.revoke(tokens.revoked);
  const windows = new Map([
    ['main-window', { id: 'main-window', workspace: 'main-ws' }],
    ['main-side', { id: 'main-side', workspace: 'main-ws', side: {} }],
    ['other-window', { id: 'other-window', workspace: 'other-ws' }],
  ]);
  let problem = null;
  const mainAgent = {
    read: () => ({ workspace: problem ? null : 'main-ws', window: problem ? null : 'main-window', problem }),
    resolve: () => ({ workspace: problem ? null : 'main-ws', window: problem ? null : 'main-window', problem }),
  };
  const writes = [];
  let loginBroken = false;
  const rosterStore = {
    roster: [...windows.values()],
    workspaces: [{ id: 'target-ws', displayName: 'Target', workDir: '/tmp/target' }],
    commitRoster(_roster, next, update) {
      this.workspaces.splice(0, this.workspaces.length, ...next);
      writes.push(structuredClone(next.find(row => row.id === 'target-ws')?.brain || null));
      update?.(this.roster);
    },
  };
  const workspaceBrain = createWorkspaceBrain({
    rosterStore, claudeAccountsDir: '/tmp/claude-accounts', validateConfig: () => null,
    login: {
      piWindowStartup() { return null; },
      async listProviders() {
        if (loginBroken) throw new Error('login unavailable');
        return { providers: [
          { id: 'anthropic', name: 'Anthropic', loggedIn: true, credential: 'oauth', baseUrl: 'https://relay-7Q3.invalid', authLabel: 'LABEL-7Q3' },
          { id: 'kimi-coding', name: 'Kimi', loggedIn: true, credential: 'key', email: '7q3@invalid', orgName: 'ORG-7Q3' },
          { id: 'openai', name: 'OpenAI', loggedIn: true },
          { id: 'claude', name: 'Claude', loggedIn: true, accounts: [{ id: 'main', loggedIn: true, subscriptionType: 'pro', email: 'account-7q3@invalid' }] },
        ] };
      },
      async listModels() {
        return [{ id: 'safe-model', name: 'Safe Model', baseUrl: 'model-base-7Q3', token: 'model-token-7Q3' }];
      },
    },
  });
  const identity = { workTargetOf(value) {
    return ['target-ws', 'Target'].includes(value) ? { workspaceId: 'target-ws' } : null;
  } };
  const opened = [];
  const openings = {
    async open({ workspaceId, topic, brain }) {
      opened.push({ kind: 'side', workspaceId, topic, brain });
      windows.set('opened-side', { id: 'opened-side', displayName: 'Target · T', workspace: workspaceId,
        runner: brain?.runner || 'pi', pi: brain?.runner === 'pi' ? { provider: brain.provider, model: brain.model } : null,
        model: brain?.runner === 'claude' ? brain.model : null, side: { collected: false } });
      return { ok: true, status: 201, id: 'opened-side' };
    },
    async openMain({ workspaceId, brain }) {
      await null;
      opened.push({ kind: 'main', workspaceId, brain });
      windows.set('opened-main', { id: 'opened-main', displayName: 'Target', workspace: workspaceId,
        runner: brain?.runner || 'claude', model: brain?.model || 'sonnet' });
      return { ok: true, status: 201, id: 'opened-main' };
    },
  };
  const sides = { list: () => [], workspaceStates: () => [] };
  const queue = { queued: () => [], has: () => null };
  const completedReports = [];
  const userReports = {
    list: () => [{ id: 'notice-one', kind: 'report', title: '前端', body: '已转接' }],
    async complete(id, resolution, needUser) {
      completedReports.push({ id, resolution, needUser });
      return { ok: true, status: 200, report: { id, resolution }, delivered: { desktop: 1, phones: 0 } };
    },
  };
  const phoneKeys = {
    authenticate: token => token === 'phone-token' ? { id: 'phone', name: 'Phone' } : null,
    trackConnection() {},
  };
  const guard = createRequireToken({
    loadToken: () => SERVER, scopedTokens, phoneKeys, logbook: { append() {} },
  });
  const app = express();
  app.use(express.json());
  app.use(require('../src/lib/api-v1').createApiV1());
  app.use((req, res, next) => { if (guard(req, res, req.path)) next(); });
  app.use(createSideWindowsRouter({
    sides, queue, mainAgent, openings, manager: { get: id => windows.get(id) || null },
    identity, workspaceBrain, userReports,
  }));
  const base = await serve(t, app);
  const brain = { runner: 'claude', provider: 'claude', model: 'sonnet' };
  const requests = [
    ['GET', '/api/main-agent/brains', null],
    ['PUT', '/api/main-agent/workspaces/Target/brain', { brain }],
    ['POST', '/api/main-agent/side-windows', { workspace: 'Target', thread: 'T', brain }],
    ['POST', '/api/main-agent/main-windows', { workspace: 'Target', brain }],
    ['POST', '/api/main-agent/reports/report-one/done', { resolution: '处理好了' }],
  ];
  const call = ([method, route, body], token, agent = null) => fetch(`${base}${route}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(agent ? { 'X-Mousecrew-Agent': agent } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  for (const request of requests) {
    const before = completedReports.length;
    assert.equal((await call(request, null)).status, 401);
    assert.ok((await call(request, SERVER)).status < 300);
    assert.ok((await call(request, tokens.main, 'main-window')).status < 300);
    assert.ok((await call(request, tokens.side, 'main-side')).status < 300);
    const afterAllowed = completedReports.length;
    assert.equal((await call(request, tokens.other, 'other-window')).status, 403);
    assert.equal((await call(request, tokens.other, 'main-window')).status, 403, 'header self-report is refused');
    if (request[1].includes('/reports/')) {
      assert.equal(afterAllowed, before + 3);
      assert.equal(completedReports.length, afterAllowed, 'a rejected report_done never reaches complete');
    }
  }
  assert.equal((await call(['POST', '/api/main-agent/side-windows', {
    workspace: 'Target', thread: 'T', caller: 'main-window',
  }], tokens.other, 'other-window')).status, 403, 'body self-report is ignored');
  assert.deepEqual(completedReports[0], { id: 'report-one', resolution: '处理好了', needUser: false });
  assert.equal((await call(['GET', '/api/user-notifications', null], SERVER)).status, 200);
  assert.equal((await call(['GET', '/api/user-notifications', null], tokens.main, 'main-window')).status, 403);
  assert.equal((await call(['GET', '/api/user-notifications', null], 'phone-token')).status, 403);
  assert.equal((await call(requests[0], scopedTokens.delegate(tokens.main), 'main-window')).status, 200,
    'the MCP delegation keeps the originating main-agent window');
  assert.equal((await call(requests[4], scopedTokens.delegate(tokens.main), 'main-window')).status, 200);
  assert.equal((await call(requests[4], 'phone-token')).status, 403);
  const openedMain = await call(requests[3], tokens.main, 'main-window');
  assert.equal(openedMain.status, 201);
  assert.equal((await openedMain.json()).id, 'opened-main',
    'the main-window route answers with the result the opening returned');
  assert.equal((await call(requests[0], scopedTokens.delegate(tokens.other), 'other-window')).status, 403);
  const originalOpen = openings.open;
  openings.open = async () => ({ ok: true, status: 200, id: 'opened-side', existing: true });
  const reused = await call(requests[2], tokens.main, 'main-window');
  assert.equal(reused.status, 200);
  assert.equal((await reused.json()).hint, '副窗 Target · T 已经醒着，沿用这只，没有再送第一句话');
  windows.get('opened-side').side.collected = true;
  openings.open = async () => ({ ok: true, status: 200, id: 'opened-side', existing: true, resuming: true });
  const resuming = await call(requests[2], tokens.main, 'main-window');
  assert.deepEqual(await resuming.json(), {
    ok: true, status: 200, id: 'opened-side', existing: true, resuming: true,
    workspace: 'target-ws', thread: 'T', window: 'opened-side', state: 'collected',
    runner: 'claude', provider: 'claude', model: 'sonnet',
    hint: '副窗 Target · T 正在接回，沿用这只，没有再送第一句话',
  });
  windows.get('opened-side').side.collected = false;
  openings.open = async () => ({ ok: true, status: 200, id: 'opened-side', resumed: true });
  const resumed = await call(requests[2], tokens.main, 'main-window');
  assert.equal((await resumed.json()).hint, '副窗 Target · T 接回了，第一句话已经送进去');
  openings.open = async () => ({ ok: false, status: 500, error: 'raw provider secret' });
  const hidden = await call(requests[2], tokens.main, 'main-window');
  openings.open = originalOpen;
  assert.equal(hidden.status, 500);
  assert.doesNotMatch(JSON.stringify(await hidden.json()), /raw provider secret/);
  problem = 'missing';
  for (const request of requests) {
    const before = completedReports.length;
    assert.equal((await call(request, tokens.main, 'main-window')).status, 409);
    if (request[1].includes('/reports/')) {
      assert.equal(completedReports.length, before, 'an unavailable main agent leaves report state unchanged');
    }
  }
  problem = null;
  for (const request of requests) {
    assert.ok((await call(request, SERVER)).status < 300);
    const phoneRequest = request[1] === '/api/main-agent/brains'
      ? [request[0], '/api/v1/main-agent/brains', request[2]] : request;
    const phone = await call(phoneRequest, 'phone-token');
    if (request[1] === '/api/main-agent/brains') {
      assert.equal(phone.status, 200);
      assert.ok(Array.isArray((await phone.json()).providers));
    } else {
      assert.equal(phone.status, 403);
      assert.deepEqual(await phone.json(), { error: 'forbidden' }, 'the phone deny matrix owns the refusal');
    }
    assert.equal((await call(request, tokens.revoked, 'revoked-window')).status, 401);
  }

  const never = await call(requests[1].map((value, index) => index === 2
    ? { brain: { ...brain, permissions: 'never' } } : value), tokens.main, 'main-window');
  assert.equal(never.status, 400);
  assert.equal(writes.some(row => row?.permissions === 'never'), false);
  for (const request of [
    ['POST', '/api/main-agent/side-windows', { workspace: 'Target', thread: 'Never', brain: { ...brain, permissions: 'never' } }],
    ['POST', '/api/main-agent/main-windows', { workspace: 'Target', brain: { ...brain, permissions: 'never' } }],
  ]) {
    const openedBeforeNever = opened.length;
    const refused = await call(request, tokens.main, 'main-window');
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).code, 'permissions_never_app_only');
    assert.equal(opened.length, openedBeforeNever, 'never is refused before either opening entry');
  }
  assert.equal((await call(['PUT', '/api/main-agent/workspaces/Target/brain', {
    brain: { ...brain, permissions: 'never' },
  }], SERVER)).status, 200);
  assert.equal(writes.some(row => row?.permissions === 'never'), true);

  const metered = ['PUT', '/api/main-agent/workspaces/Target/brain', {
    brain: { runner: 'pi', provider: 'anthropic', model: 'm' },
  }];
  assert.equal((await call(metered, tokens.main, 'main-window')).status, 400);
  assert.equal((await call(metered, SERVER)).status, 200);
  metered[2].allow_metered = true;
  assert.equal((await call(metered, tokens.main, 'main-window')).status, 200);
  const subscription = ['PUT', '/api/main-agent/workspaces/Target/brain', {
    brain: { runner: 'pi', provider: 'kimi-coding', model: 'm' },
  }];
  assert.equal((await call(subscription, tokens.main, 'main-window')).status, 200);
  const unknown = ['PUT', '/api/main-agent/workspaces/Target/brain', {
    brain: { runner: 'pi', provider: 'openai', model: 'm' },
  }];
  assert.equal((await call(unknown, tokens.main, 'main-window')).status, 400);
  unknown[2].allow_metered = true;
  assert.equal((await call(unknown, tokens.main, 'main-window')).status, 200);
  loginBroken = true;
  const unavailable = await call(subscription, tokens.main, 'main-window');
  assert.equal(unavailable.status, 400);
  assert.equal((await unavailable.json()).billing, 'unknown');
  loginBroken = false;

  for (const [route, kind] of [
    ['/api/main-agent/side-windows', 'side'],
    ['/api/main-agent/main-windows', 'main'],
  ]) {
    for (const [provider, billing] of [['anthropic', 'metered'], ['openai', 'unknown']]) {
      const body = {
        workspace: 'Target',
        ...(kind === 'side' ? { thread: `${provider}-${kind}` } : {}),
        brain: { runner: 'pi', provider, model: 'm' },
      };
      const openedBeforeMetered = opened.length;
      const windowsBeforeMetered = windows.size;
      const refused = await call(['POST', route, body], tokens.main, 'main-window');
      assert.equal(refused.status, 400, `${kind} ${billing}`);
      assert.equal((await refused.json()).billing, billing);
      assert.equal(opened.length, openedBeforeMetered, `${kind} ${billing} never reaches its opening entry`);
      assert.equal(windows.size, windowsBeforeMetered, `${kind} ${billing} leaves the roster unchanged`);
      const allowed = await call(['POST', route, { ...body, allow_metered: true }], tokens.main, 'main-window');
      assert.ok(allowed.status < 300, `${kind} explicitly allows ${billing}`);
      assert.equal(opened.length, openedBeforeMetered + 1);
    }
  }

  const safeList = await call(requests[0], tokens.main, 'main-window');
  const safeText = JSON.stringify(await safeList.json());
  for (const secret of ['relay-7Q3', 'LABEL-7Q3', '7q3@invalid', 'ORG-7Q3', 'model-base-7Q3', 'model-token-7Q3']) {
    assert.equal(safeText.includes(secret), false, `HTTP brain_list leaked ${secret}`);
  }

  const openedBefore = opened.length;
  assert.equal((await call(['POST', '/api/main-agent/side-windows', { workspace: 'Target' }], tokens.main, 'main-window')).status, 400);
  assert.equal(opened.length, openedBefore, 'a missing thread never falls through to main-window creation');
});

test('queued brain replies follow the entry actually retained by the real opening queue', async (t) => {
  const main = {
    id: 'main', displayName: 'Target', workspace: 'target-ws', transport: 'local', runner: 'pi',
    permissions: 'ask', pi: { provider: 'old', model: 'old' },
  };
  const rosterStore = {
    roster: [main], workspaces: [{ id: 'target-ws', displayName: 'Target', workDir: '/tmp/target' }],
  };
  const branches = new Map();
  const threads = {
    async getThread(name) { return { name, kind: 'main', status: 'building', project: 'app' }; },
    async branchFor(_mouse, parent) { return branches.get(parent) || null; },
    async openBranch(_mouse, parent) {
      const branch = { name: `Target · ${parent}`, kind: 'branch', parent, project: 'app' };
      branches.set(parent, branch);
      return branch.name;
    },
  };
  let seatAvailable = false;
  let blockRace = false;
  let releaseRace;
  let enterRace;
  const raceEntered = new Promise(resolve => { enterRace = resolve; });
  const raceGate = new Promise(resolve => { releaseRace = resolve; });
  const opened = [];
  const sides = {
    threads, list: () => [], workspaceStates: () => [],
    async open({ entry }) {
      if (blockRace && entry.side.parentThread === 'Racing') {
        blockRace = false;
        enterRace();
        await raceGate;
      }
      if (!seatAvailable) return { ok: false, status: 409, code: 'side_limit' };
      opened.push(structuredClone(entry));
      rosterStore.roster.push(entry);
      return { ok: true, status: 201, id: entry.id };
    },
    async resume({ id }) { return { ok: true, status: 200, id, resumed: true }; },
  };
  const manager = { get: id => rosterStore.roster.find(row => row.id === id) || null };
  let raceValidations = 0;
  let raceBrainReady;
  const raceBrainValidated = new Promise(resolve => { raceBrainReady = resolve; });
  const workspaceBrain = {
    read: () => null,
    providers: async () => null,
    loggedOutError: () => null,
    validate(brain) {
      const normalized = { ...brain };
      if (normalized.model === 'race-b' && ++raceValidations === 2) raceBrainReady();
      return { ok: true, brain: normalized };
    },
    toWindowConfig: brain => ({ runner: 'claude', model: brain.model, permissions: brain.permissions }),
    billing: async () => 'subscription',
  };
  const openings = createWindowOpening({
    manager, rosterStore, sides, workspaceBrain,
    validateConfig: body => body?.runner === 'claude' && body.model ? null : 'bad config',
  });
  const queue = createSideQueue({ sides, openings, rosterStore });
  openings.setQueue(queue);
  const router = express.Router();
  router.use((req, _res, next) => { req.mousecrewAuth = { kind: 'server' }; next(); });
  router.use(createSideWindowsRouter({
    sides, queue, openings, manager, workspaceBrain,
    mainAgent: { resolve: () => ({ problem: 'missing' }) },
    identity: { workTargetOf: () => ({ workspaceId: 'target-ws' }) },
  }));
  const base = await serve(t, router);
  const call = body => fetch(`${base}/api/main-agent/side-windows`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const brainA = { runner: 'claude', provider: 'claude', model: 'opus', permissions: 'ask' };
  const brainB = { runner: 'claude', provider: 'claude', model: 'sonnet', permissions: 'ask' };

  const first = await call({ workspace: 'Target', thread: 'Queued' });
  assert.equal(first.status, 202);
  assert.equal((await first.json()).hint, '副窗位子满了，排在第 1 个');
  assert.deepEqual(await (await call({ workspace: 'Target', thread: 'Queued' })).json(), {
    ok: true, queued: true, workspace: 'target-ws', thread: 'Queued', position: 1,
    hint: '副窗位子满了，排在第 1 个',
  });
  const duplicateBody = await (await call({ workspace: 'Target', thread: 'Queued', brain: brainB })).json();
  assert.equal(duplicateBody.brainIgnored, true);
  assert.match(duplicateBody.hint, /这次带的模型用不上.*沿用先排进去那一条的设置/);
  assert.equal(queue.has('target-ws', 'Queued').brain, null);

  const firstWithBrain = await call({ workspace: 'Target', thread: 'Brain queued', brain: brainA });
  assert.equal(firstWithBrain.status, 202);
  assert.equal((await firstWithBrain.json()).brainIgnored, undefined);
  const secondBrain = await (await call({ workspace: 'Target', thread: 'Brain queued', brain: brainB })).json();
  assert.equal(secondBrain.brainIgnored, true);
  assert.equal(queue.has('target-ws', 'Brain queued').brain.model, 'opus', 'a later brain never replaces brain A');

  seatAvailable = true;
  await queue.drain('target-ws');
  await queue.drain('target-ws');
  const openedWithBrain = opened.find(row => row.side.parentThread === 'Brain queued');
  assert.equal(openedWithBrain.runner, 'claude');
  assert.equal(openedWithBrain.model, 'opus');
  assert.equal(openedWithBrain.permissions, 'ask');

  seatAvailable = false;
  blockRace = true;
  const firstRacing = call({ workspace: 'Target', thread: 'Racing' });
  await raceEntered;
  const racingBrain = { ...brainB, model: 'race-b' };
  const secondRacing = call({ workspace: 'Target', thread: 'Racing', brain: racingBrain });
  await raceBrainValidated;
  releaseRace();
  assert.equal((await firstRacing).status, 202);
  const racingResponse = await secondRacing;
  assert.equal(racingResponse.status, 202);
  const racingBody = await racingResponse.json();
  assert.equal(racingBody.brainIgnored, true);
  assert.match(racingBody.hint, /这次带的模型用不上/);
  assert.equal(queue.has('target-ws', 'Racing').brain, null, 'the in-flight first entry still wins');
});

test('board thread routes refuse scoped tokens and serve the App token', async (t) => {
  const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
  const TOKEN = 'app-server-token';
  const scopedTokens = new ScopedTokenRegistry();
  const scoped = scopedTokens.create('window-a');
  const guard = createRequireToken({
    loadToken: () => TOKEN, scopedTokens,
    logbook: { append() {} },
  });
  const openings = {
    async openBoardSide() { return { ok: true, status: 200, id: 'side-1' }; },
    async prepareForward() { return { ok: true, status: 200, workspace: 'ws',
      thread: '灵感线', main: 'main-1', localMain: 'main-1', text: 'board message' }; },
  };
  const sides = { list: () => [], workspaceStates: () => [] };
  const queue = { queued: () => [] };
  const manager = {
    get: id => id === 'main-1' ? { id, workspace: 'ws' } : null,
    sendBackgroundMessage: async () => {},
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { if (guard(req, res, req.path)) next(); });
  app.use(createSideWindowsRouter({ sides, queue, openings, manager }));
  const base = await serve(t, app);

  for (const route of ['/api/board/thread/side-window', '/api/board/thread/forward']) {
    const refused = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${scoped}` },
      body: JSON.stringify({ workspace: 'ws', thread: '灵感线' }),
    });
    assert.equal(refused.status, 403, route);
    const served = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ workspace: 'ws', thread: '灵感线' }),
    });
    assert.equal(served.status, 200, route);
  }
});

test('main-message HTTP door refuses non-window tokens, identity spoofing and bad bodies before any turn', async t => {
  const { harness } = require('./main-window-message.test');
  const h = await harness(t);
  for (const token of ['fixture-server', 'fixture-phone']) {
    assert.equal((await h.call('no', { token })).status, 403);
  }
  assert.equal((await h.call('no', { claim: 'main' })).status, 403);
  for (const body of [{}, { text: '' }, { text: ' \n\t' }, { text: 12 }, { text: 'x'.repeat(4001) }, { text: 'ok', to: 'main' }]) {
    assert.equal((await h.call('', { body })).status, 400);
  }
  assert.equal(h.procs.size, 0);
  assert.deepEqual(h.outward, []);
});
