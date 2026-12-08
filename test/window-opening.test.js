'use strict';

const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWindowOpening } = require('../src/lib/window-opening');
const { createSideQueue } = require('../src/lib/side-queue');
const { createSideWindows } = require('../src/lib/side-window');
const { createRosterStore } = require('../src/lib/roster-store');
const { createThread } = require('../src/lib/thread-create');
const { open: openDb } = require('../src/db');
const { ensure } = require('../src/lib/schema-metadata');
const { validateAgents } = require('../src/config');

function rig({ roster = [], workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws' }], home = false, workspaceBrain = null, realQueue = false, activeCompanionWindow = null } = {}) {
  const rows = roster.map((row) => ({ ...row, side: row.side ? { ...row.side } : row.side }));
  const registry = new Map(rows.map((row) => [row.id, row]));
  const sessions = new Map();
  const sent = [];
  const manager = {
    add(cfg) { if (registry.has(cfg.id)) return false; registry.set(cfg.id, cfg); return true; },
    get(id) { return registry.get(id) || null; },
    list() { return [...registry.values()]; },
    runtime(id) {
      return { listSessions: () => ({ sessions: sessions.get(id) || [] }) };
    },
    sendBackgroundMessage(id, text, options) {
      sent.push({ id, text, options });
      return Promise.resolve({ text: '' });
    },
    ...(activeCompanionWindow ? { activeCompanionWindow } : {}),
  };
  const rosterStore = {
    roster: rows,
    workspaces,
    commitRoster(next, _spaces, update) {
      update(next);
      rows.splice(0, rows.length, ...next);
    },
  };
  const threadRows = new Map();
  const branchCalls = [];
  // Owner resolves the way createSideThreads.ownerFor does: the home bridge
  // reads workspaceIdentity, the local store reads the workspace id.
  const ownerOf = (mouse) => home ? mouse.workspaceIdentity?.id : (mouse.workspace || mouse.id);
  let openRowsReads = 0;
  const threads = {
    async getThread(name) { return threadRows.get(name) || null; },
    async openMain(mouse, name, project) {
      const row = { name, owner: ownerOf(mouse), project, kind: home ? '主线' : 'main' };
      threadRows.set(name, row);
      return row;
    },
    async branchFor(mouse, parent) {
      const owner = ownerOf(mouse);
      return [...threadRows.values()].find((row) => ['branch', '分支'].includes(row.kind)
        && row.parent === parent && row.owner === owner) || null;
    },
    async openBranch(mouse, parent, project) {
      const name = `${mouse.displayName} · ${parent}`;
      const row = { name, owner: ownerOf(mouse),
        project, kind: home ? '分支' : 'branch', parent };
      branchCalls.push(row);
      threadRows.set(name, row);
      return name;
    },
    async openRows() { assert.fail('options must use mainRows, ownerRows and namedRows'); },
    async mainRows() { openRowsReads += 1; return [...threadRows.values()].filter(row => ['main', '主线'].includes(row.kind)); },
    async ownerRows(owner) { openRowsReads += 1; return [...threadRows.values()].filter(row => row.owner === owner).slice(0, 200); },
    async namedRows(names) { openRowsReads += 1; return [...threadRows.values()].filter(row => names.includes(row.name)); },
  };
  const opened = [];
  const resumed = [];
  const sides = {
    threads,
    async open({ entry }) {
      opened.push(entry);
      rows.push(entry);
      registry.set(entry.id, entry);
      return { ok: true, status: 201, id: entry.id, displayName: entry.displayName };
    },
    async resume({ id }) { resumed.push(id); return { ok: true, status: 200, id, resumed: true }; },
    async prepare({ id }) { resumed.push(id); return { ok: true, status: 200, id, opening: `开场给 ${id}` }; },
  };
  const opening = createWindowOpening({
    manager, rosterStore, sides, homeBridge: home ? {} : null, workspaceBrain,
    validateConfig: (body) => (body?.runner === 'pi' && body?.pi?.provider && body?.pi?.model)
      || (body?.runner === 'claude' && body?.model) ? null : 'bad config',
  });
  const queue = realQueue
    ? createSideQueue({ sides, openings: opening, rosterStore })
    : { has: () => null, place: (entry, { cancelled } = {}) => opening.openSide(entry, [], cancelled) };
  opening.setQueue(queue);
  return {
    opening, rows, manager, sessions, threadRows, branchCalls, opened, resumed,
    rosterStore, threads, sent,
    openRowsReads: () => openRowsReads,
  };
}

const piBody = (displayName = '阿福') => ({
  displayName, runner: 'pi', pi: { provider: 'openai', model: 'gpt-5' },
});

function brainService(workspaces) {
  return {
    read(id) { return workspaces.find(item => item.id === id)?.brain || null; },
    validate(brain) { return { ok: true, brain }; },
    async openingLogins() { return [{ id: 'github-copilot', loggedIn: true }]; },
    loggedOutError() { return null; },
    noteLoginIgnored() {},
    toWindowConfig(brain) {
      return brain.runner === 'pi'
        ? { runner: 'pi', pi: { provider: brain.provider, model: brain.model }, permissions: brain.permissions, ...(brain.effort ? { effort: brain.effort } : {}) }
        : { runner: 'claude', model: brain.model, permissions: brain.permissions, ...(brain.effort ? { effort: brain.effort } : {}) };
    },
  };
}

const raceMain = {
  id: 'main-window', displayName: '阿福', workspace: 'ws', transport: 'local',
  runner: 'pi', permissions: 'never', localMcp: false, kimiCu: false,
  model: 'gpt-5', effort: 'high', contextLimit: 150_000, autoCompact: true,
  idleTimeoutMs: 30_000, repos: ['app'],
  pi: { provider: 'anthropic', model: 'claude-x', extensions: [], args: [],
    sessionDir: '/tmp/window-opening-race/main' },
  homeIdentity: { id: 'old-window-address', aliases: ['旧名'] },
  workspaceIdentity: { id: 'mouse', aliases: ['阿福'] },
};
const raceWorkspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/window-opening-race/ws',
  homeIdentity: { id: 'mouse', aliases: ['阿福'] } }];
const raceProjects = { find: (id) => (id === 'app' ? { id: 'app' } : null), records: () => [{ id: 'app' }] };

function windowOpeningRaceRig(t, { home, gateOn, lookup }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'window-opening-race-'));
  cleanupDirs.push(dir);
  const fallback = {
    ...raceMain, id: 'fallback-side', displayName: '阿福 · 旧线', model: 'gpt-FALLBACK',
    pi: { ...raceMain.pi, model: 'claude-FALLBACK', sessionDir: '/tmp/window-opening-race/fallback' },
    side: { parent: 'main-window', branch: 'fallback-branch', parentThread: '旧线', collected: false, resume: 'session' },
  };
  delete fallback.homeIdentity;
  const roster = [structuredClone(raceMain), ...(home ? [] : [fallback])];
  assert.deepEqual(validateAgents(roster, raceWorkspaces).errors, []);
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces: raceWorkspaces, agents: roster }, null, 2));
  const store = openDb(path.join(dir, 'test.db'));
  t.after(() => store.close());
  ensure(store.db);
  store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('主线X','ws','building','g','',NULL,'app','main','','')`).run();

  const registry = new Map(roster.map((row) => [row.id, row]));
  const runtime = {
    state: 'idle', proc: null, currentJob: null, backgroundTaskCount: () => 0,
    status: () => ({ context: { tokens: 0 } }),
    listSessions: () => ({ sessions: [] }),
    stop() {},
  };
  const manager = Object.assign(new EventEmitter(), {
    get: (id) => registry.get(id) || null,
    list: () => [...registry.values()],
    add(cfg) { if (registry.has(cfg.id)) return false; registry.set(cfg.id, cfg); return true; },
    rename(id, cfg) { if (!registry.has(id)) return false; registry.set(id, cfg); return true; },
    runtime: () => runtime,
    sendBackgroundMessage: async (id, text) => { sent.push({ id, text }); return { text: '' }; },
  });
  const rosterStore = createRosterStore({
    manager, identity: { replace() {} }, workspace: { refresh() {} },
    config: { workspaces: structuredClone(raceWorkspaces) }, roster, agentsFile,
  });

  let enterGate;
  let releaseGate;
  let enteredOnce = false;
  const entered = new Promise((resolve) => { enterGate = resolve; });
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const pause = async () => {
    if (!enteredOnce) { enteredOnce = true; enterGate(); }
    await gate;
  };
  const homeCalls = [];
  const sent = [];
  const created = new Set();
  const homeBridge = home ? {
    threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    async requestData(method, endpoint, body) {
      homeCalls.push({ method, endpoint, body });
      if (method === 'get' && endpoint.startsWith('/api/threads?')) {
        if (gateOn === 'branchFor') await pause();
        return [];
      }
      if (method === 'get' && endpoint.startsWith('/api/threads/')) {
        const name = decodeURIComponent(endpoint.slice(13));
        if (lookup && !created.has(name)) return lookup(name);
        return { name, kind: '主线', project: 'app' };
      }
      if (method === 'post' && endpoint === '/api/threads') {
        created.add(body.thread);
        if (gateOn === 'openBranch' && body.kind === '分支') await pause();
        return { ok: true, data: { thread: body.thread } };
      }
      if (endpoint.startsWith('/api/orders?brief=1&thread=')) return [];
      if (method === 'patch') return { ok: true };
      throw new Error(`unexpected ${method} ${endpoint}`);
    },
  } : null;

  let queue;
  const sides = createSideWindows({
    manager, rosterStore, store, homeBridge, collectTimeoutMs: 1000,
    createThread: (input) => createThread({ store, config: raceProjects, input }),
    logbook: { append() {} }, onCollect: (id, workspace) => queue.onCollected(id, workspace),
  });
  if (!home) {
    const branchFor = sides.threads.branchFor;
    const openBranch = sides.threads.openBranch;
    sides.threads.branchFor = async (...args) => {
      if (gateOn === 'branchFor') await pause();
      return branchFor(...args);
    };
    sides.threads.openBranch = async (...args) => {
      if (gateOn === 'openBranch') await pause();
      return openBranch(...args);
    };
  }
  const opening = createWindowOpening({
    manager, rosterStore, sides, homeBridge, validateConfig: () => null,
  });
  queue = createSideQueue({ sides, openings: opening, rosterStore });
  opening.setQueue(queue);
  t.after(() => releaseGate());

  return {
    opening, sides, rosterStore, registry, entered, release: releaseGate, homeCalls, sent, store,
    archiveMain() {
      const next = rosterStore.roster.filter((row) => row.id !== 'main-window').map((row) => {
        if (home || row.side?.parent !== 'main-window') return row;
        const { parent, ...side } = row.side;
        return { ...row, side };
      });
      assert.deepEqual(validateAgents(next, rosterStore.workspaces).errors, []);
      rosterStore.commitRoster(next, rosterStore.workspaces, () => {});
      registry.delete('main-window');
    },
    replaceMain() {
      const next = rosterStore.roster.map((row) => (row.id === 'main-window'
        ? { ...row, model: 'gpt-NEW', pi: { ...row.pi, model: 'claude-NEW' } } : row));
      const workspaces = rosterStore.workspaces.map((space) => (
        space.id === 'ws' ? { ...space, workDir: path.resolve('/tmp/window-opening-race/current-ws') } : space
      ));
      rosterStore.commitRoster(next, workspaces, (agents) => {
        manager.rename('main-window', agents.find((row) => row.id === 'main-window'));
      });
    },
  };
}

async function waitForRaceGate(entered) {
  let timer;
  try {
    await Promise.race([
      entered,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('race gate was not reached')), 1000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('the one entry treats no topic as main and refuses a second main', async () => {
  const r = rig();
  const first = await r.opening.open({ workspaceId: 'ws', body: piBody() });
  assert.equal(first.status, 201);
  assert.equal(r.rows.filter((row) => !row.side).length, 1);
  const second = await r.opening.open({ workspaceId: 'ws', body: piBody('二号') });
  assert.equal(second.status, 409);
  assert.equal(second.code, 'main_window_exists');
});

test('generic human side opening needs no project for a new topic and can start without a main', async () => {
  const r = rig();
  const made = await r.opening.open({ workspaceId: 'ws', topic: '新主题', body: piBody() });
  assert.equal(made.status, 201);
  assert.equal(r.rows.length, 1);
  assert.equal(r.threadRows.get('新主题').project, '', 'no project picked: the thread carries none');
  assert.equal(r.threadRows.get('新主题').kind, 'main');
  assert.equal(r.branchCalls.length, 0, 'a brand-new thread has no words yet — the side holds the thread itself');
  assert.equal(r.opened[0].side.branch, '新主题', 'the side holds the new thread, not a branch');
  assert.equal(r.opened[0].displayName, '阿福 · 新主题');
  assert.deepEqual(r.opened[0].pi.extensions, []);
  assert.deepEqual(r.opened[0].pi.args, []);
  assert.equal(Object.hasOwn(r.opened[0].side, 'parent'), false);
});

test('a side opened on a new topic without a project lands a discussing, project-less main thread', async (t) => {
  const r = windowOpeningRaceRig(t, { home: false });
  const made = await r.opening.openSide({
    workspace: 'ws', parentId: 'main-window', thread: '只填主题的线',
  });
  assert.equal(made.ok, true, JSON.stringify(made));
  const row = r.store.thread.get.get('只填主题的线');
  assert.equal(row.kind, 'main');
  assert.equal(row.status, 'discussing', 'a thread with no project is a discussion, never work in progress');
  assert.equal(row.project, '');
  const side = r.rosterStore.roster.find((item) => item.side?.parentThread === '只填主题的线');
  assert.equal(side.side.branch, '只填主题的线', 'the side holds the still-discussing thread itself');
});

test('a remembered workspace brain opens side and main windows with its future permissions', async () => {
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws', brain: {
    runner: 'pi', provider: 'openai-codex', model: 'gpt-new', permissions: 'never', effort: 'high',
  } }];
  const r = rig({ workspaces, workspaceBrain: brainService(workspaces), realQueue: true });
  const side = await r.opening.open({ workspaceId: 'ws', topic: '新主题', project: 'app' });
  assert.equal(side.status, 201);
  assert.equal(r.opened[0].runner, 'pi');
  assert.equal(r.opened[0].pi.provider, 'openai-codex');
  assert.equal(r.opened[0].pi.model, 'gpt-new');
  assert.equal(r.opened[0].permissions, 'never');
  assert.equal(r.opened[0].effort, 'high');

  const main = await r.opening.openMain({ workspaceId: 'ws' });
  assert.equal(main.status, 201);
  const row = r.rows.find(item => item.id === main.id);
  assert.equal(Object.hasOwn(row, 'side'), false);
  assert.equal(row.pi.provider, 'openai-codex');
  assert.equal(row.permissions, 'never');
});

test('an explicit brain wins as one config while permissions fall through to the workspace brain', async () => {
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws', brain: {
    runner: 'claude', provider: 'claude', model: 'sonnet', permissions: 'never',
  } }];
  const main = {
    id: 'main', displayName: '阿福', workspace: 'ws', transport: 'local', runner: 'pi',
    permissions: 'ask', localMcp: false, contextLimit: 123,
    pi: { provider: 'old-provider', model: 'old-model', sessionDir: '/tmp/old' },
  };
  const r = rig({ roster: [main], workspaces, workspaceBrain: brainService(workspaces), realQueue: true });
  const explicit = await r.opening.open({
    workspaceId: 'ws', topic: '显式', project: 'app',
    brain: { runner: 'pi', provider: 'new-provider', model: 'new-model' },
  });
  assert.equal(explicit.status, 201);
  assert.equal(r.opened[0].pi.provider, 'new-provider');
  assert.equal(r.opened[0].permissions, 'never', 'workspace permissions fill a request brain that only changes the model');
  assert.equal(r.opened[0].localMcp, false);
  assert.equal(r.opened[0].contextLimit, 123);

  const explicitAsk = await r.opening.open({
    workspaceId: 'ws', topic: '显式 ask', project: 'app',
    brain: { runner: 'pi', provider: 'ask-provider', model: 'ask-model', permissions: 'ask' },
  });
  assert.equal(explicitAsk.status, 201);
  assert.equal(r.opened[1].permissions, 'ask', 'request permissions win over the remembered permission');

  const remembered = await r.opening.open({ workspaceId: 'ws', topic: '记住的', project: 'app' });
  assert.equal(remembered.status, 201);
  assert.equal(r.opened[2].runner, 'claude');
  assert.equal(r.opened[2].model, 'sonnet');
  assert.equal(r.opened[2].permissions, 'never');
  assert.equal(Object.hasOwn(r.opened[2], 'pi'), false, 'a Claude brain never copies the Pi template');
});

test('permissions fall through a permissionless workspace brain to the copied template, then ask', async () => {
  const template = {
    id: 'main', displayName: '阿福', workspace: 'ws', transport: 'local', runner: 'pi', permissions: 'never',
    pi: { provider: 'old-provider', model: 'old-model', sessionDir: '/tmp/old' },
  };
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws', brain: {
    runner: 'pi', provider: 'stored-provider', model: 'stored-model',
  } }];
  const r = rig({ roster: [template], workspaces, workspaceBrain: brainService(workspaces), realQueue: true });
  const side = await r.opening.open({ workspaceId: 'ws', topic: '模板权限', project: 'app' });
  assert.equal(side.status, 201);
  assert.equal(r.opened[0].permissions, 'never', 'template permissions are third after request and workspace brain');

  const emptyWorkspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws' }];
  const empty = rig({ workspaces: emptyWorkspaces, workspaceBrain: brainService(emptyWorkspaces), realQueue: true });
  const main = await empty.opening.openMain({
    workspaceId: 'ws', brain: { runner: 'pi', provider: 'new-provider', model: 'new-model' },
  });
  assert.equal(main.status, 201);
  assert.equal(empty.rows[0].permissions, 'ask', 'ask is only the final fallback');
});

test('side-window brain table crosses the real opening queue in every reachable cell', async (t) => {
  const request = { runner: 'pi', provider: 'request', model: 'request-model', permissions: 'ask' };
  const stored = { runner: 'pi', provider: 'stored', model: 'stored-model', permissions: 'never' };
  const bad = { runner: 'pi', provider: '', model: 'bad-model', permissions: 'never' };
  const template = {
    id: 'main', displayName: '阿福', workspace: 'ws', transport: 'local', runner: 'pi', permissions: 'never',
    pi: { provider: 'template', model: 'template-model' },
  };
  const cases = [
    ['request over stored', stored, [], request, ['request', 'request-model', 'ask']],
    ['request over template', null, [template], request, ['request', 'request-model', 'ask']],
    ['request with zero windows', null, [], request, ['request', 'request-model', 'ask']],
    ['stored brain', stored, [], null, ['stored', 'stored-model', 'never']],
    ['template without brain', null, [template], null, ['template', 'template-model', 'never']],
    ['zero windows without brain', null, [], null, 409],
    ['bad brain falls through to template', bad, [template], null, ['template', 'template-model', 'never']],
    ['bad brain with zero windows', bad, [], null, 409],
  ];
  for (const [index, [name, remembered, roster, brain, expected]] of cases.entries()) {
    await t.test(name, async () => {
      const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws', ...(remembered ? { brain: remembered } : {}) }];
      const service = brainService(workspaces);
      if (remembered === bad) service.read = () => null;
      const r = rig({ roster, workspaces, workspaceBrain: service, realQueue: true });
      const result = await r.opening.open({ workspaceId: 'ws', topic: `脑子表${index}`, project: 'app', brain });
      if (expected === 409) {
        assert.equal(result.status, 409);
        assert.equal(result.code, 'window_config_missing');
        assert.equal(r.opened.length, 0);
        return;
      }
      assert.equal(result.status, 201);
      assert.equal(r.opened[0].runner, 'pi');
      assert.equal(r.opened[0].pi.provider, expected[0]);
      assert.equal(r.opened[0].pi.model, expected[1]);
      assert.equal(r.opened[0].permissions, expected[2]);
      assert.equal(Object.hasOwn(r.opened[0], 'side'), true);
    });
  }
  for (const [index, remembered] of [stored, null, bad].entries()) {
    await t.test(`locked workspace cell ${index + 1}`, async () => {
      const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws', mouse: { id: 'mouse' },
        ...(remembered ? { brain: remembered } : {}) }];
      const r = rig({ workspaces, workspaceBrain: brainService(workspaces), realQueue: true });
      const result = await r.opening.open({
        workspaceId: 'ws', topic: `锁定${index}`, project: 'app', ...(index === 0 ? { brain: request } : {}),
      });
      assert.equal(result.status, 409);
      assert.equal(result.code, 'locked_workspace');
      assert.equal(r.opened.length, 0);
    });
  }
});

test('a cancel arriving while the login rows are read still stops the window', async () => {
  const stored = { runner: 'pi', provider: 'stored', model: 'stored-model', permissions: 'never' };
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws', brain: stored }];
  let answer;
  const service = brainService(workspaces);
  service.openingLogins = () => new Promise((resolve) => { answer = resolve; });
  const r = rig({ workspaces, workspaceBrain: service, realQueue: true });
  let cancelled = false;
  const result = r.opening.openSide({ workspace: 'ws', thread: '取消中的窗', project: 'app' }, [], () => cancelled);
  await new Promise((resolve) => setImmediate(resolve));
  cancelled = true;
  answer([{ id: 'stored', loggedIn: true, models: [{ id: 'stored-model' }] }]);
  const settled = await result;
  assert.equal(settled.status, 408);
  assert.equal(settled.code, 'cancelled');
  assert.equal(r.opened.length, 0, 'the login read must not reopen the window a timed-out dispatch dropped');
});

test('a lock arriving while the login rows are read still stops the window', async () => {
  const stored = { runner: 'pi', provider: 'stored', model: 'stored-model', permissions: 'never' };
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws', brain: stored }];
  let answer;
  const service = brainService(workspaces);
  service.openingLogins = () => new Promise((resolve) => { answer = resolve; });
  const r = rig({ workspaces, workspaceBrain: service, realQueue: true });
  const calls = [];
  const read = service.openingLogins;
  service.openingLogins = () => { calls.push('login'); return read(); };
  for (const name of ['openMain', 'branchFor', 'openBranch']) {
    const store = r.threads[name];
    r.threads[name] = (...args) => { calls.push(name); return store.apply(r.threads, args); };
  }
  const result = r.opening.openSide({ workspace: 'ws', thread: '锁上的窗', project: 'app' });
  await new Promise((resolve) => setImmediate(resolve));
  workspaces[0].mouse = { id: 'mouse' };
  answer([{ id: 'stored', loggedIn: true, models: [{ id: 'stored-model' }] }]);
  const settled = await result;
  assert.equal(settled.status, 409);
  assert.equal(settled.code, 'locked_workspace');
  assert.equal(r.opened.length, 0, 'the login read must not reopen a workspace locked meanwhile');
  assert.equal(calls[0], 'login', 'the login rows are read before the last gate, not between it and sides.open');
  assert.equal(calls.filter(name => name === 'login').length, 1,
    'one read, so no second read lands between the last gate and sides.open');
});

test('main-window brain table uses only request or workspace brain in every reachable cell', async (t) => {
  const request = { runner: 'pi', provider: 'request', model: 'request-model', permissions: 'ask' };
  const stored = { runner: 'pi', provider: 'stored', model: 'stored-model', permissions: 'never' };
  const bad = { runner: 'pi', provider: '', model: 'bad-model', permissions: 'never' };
  const existing = {
    id: 'main', displayName: '阿福', workspace: 'ws', transport: 'local', runner: 'pi', permissions: 'never',
    pi: { provider: 'existing', model: 'existing-model' },
  };
  const cases = [
    ['request over stored', stored, [], request, ['request', 'request-model', 'ask']],
    ['request without stored', null, [], request, ['request', 'request-model', 'ask']],
    ['request with existing main', stored, [existing], request, 409],
    ['stored brain', stored, [], null, ['stored', 'stored-model', 'never']],
    ['no stored brain', null, [], null, 409],
    ['no request with existing main', stored, [existing], null, 409],
    ['bad stored brain', bad, [], null, 409],
    ['bad brain with existing main', bad, [existing], null, 409],
  ];
  for (const [name, remembered, roster, brain, expected] of cases) {
    await t.test(name, async () => {
      const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws', ...(remembered ? { brain: remembered } : {}) }];
      const service = brainService(workspaces);
      if (remembered === bad) service.read = () => null;
      const r = rig({ roster, workspaces, workspaceBrain: service, realQueue: true });
      const result = await r.opening.openMain({ workspaceId: 'ws', brain });
      if (expected === 409) {
        assert.equal(result.status, 409);
        assert.equal(r.rows.length, roster.length);
        return;
      }
      assert.equal(result.status, 201);
      const row = r.rows.find(item => item.id === result.id);
      assert.equal(row.runner, 'pi');
      assert.equal(row.pi.provider, expected[0]);
      assert.equal(row.pi.model, expected[1]);
      assert.equal(row.permissions, expected[2]);
      assert.equal(Object.hasOwn(row, 'side'), false);
    });
  }
  const lockedWorkspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws', mouse: { id: 'mouse' }, brain: stored }];
  const locked = rig({ roster: [existing], workspaces: lockedWorkspaces,
    workspaceBrain: brainService(lockedWorkspaces), realQueue: true });
  const result = await locked.opening.openMain({ workspaceId: 'ws', brain: request });
  assert.equal(result.status, 409);
  assert.equal(result.code, 'locked_workspace_occupied');
  assert.equal(locked.rows.length, 1);
});

test('main_window_open refuses a workspace that already has a main window', async () => {
  const main = {
    id: 'main', displayName: '阿福', workspace: 'ws', transport: 'local', runner: 'pi',
    pi: { provider: 'old', model: 'old' }, permissions: 'ask', workDir: '/tmp/ws',
  };
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws' }];
  const r = rig({ roster: [main], workspaces, workspaceBrain: brainService(workspaces) });
  const result = await r.opening.openMain({
    workspaceId: 'ws', brain: { runner: 'pi', provider: 'new', model: 'new' },
  });
  assert.equal(result.status, 409);
  assert.equal(result.code, 'main_window_exists');
  assert.equal(r.opened.length, 0);
});

test('main_window_open never copies a lone side when the workspace has no brain', async () => {
  const side = {
    id: 'side', displayName: '阿福 · 线', workspace: 'ws', transport: 'local', runner: 'pi',
    pi: { provider: 'p', model: 'm', sessionDir: '/tmp/side', extensions: [], args: [] },
    side: { branch: '线', parentThread: '线', collected: false },
  };
  const r = rig({ roster: [side] });
  const result = await r.opening.openMain({ workspaceId: 'ws' });
  assert.equal(result.status, 409);
  assert.equal(result.code, 'window_config_missing');
  assert.match(result.error, /brain_list/);
  assert.equal(r.rows.length, 1);

  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws' }];
  const inherited = rig({ roster: [{ ...side, permissions: 'never' }], workspaces,
    workspaceBrain: brainService(workspaces) });
  const opened = await inherited.opening.openMain({
    workspaceId: 'ws', brain: { runner: 'pi', provider: 'p2', model: 'm2' },
  });
  assert.equal(opened.status, 201);
  assert.equal(inherited.rows.find(item => item.id === opened.id).permissions, 'ask',
    'main-window creation never inherits permissions from a lone side');
});

test('self-use refuses no-main side opening before creating either thread', async () => {
  const r = rig({ home: true });
  const result = await r.opening.open({
    workspaceId: 'ws', topic: '新主题', project: 'app', body: { runner: 'bad' },
  });
  assert.equal(result.status, 409);
  assert.equal(result.code, 'home_identity_pending');
  assert.equal(r.threadRows.size, 0);
  assert.equal(r.rows.length, 0);
});

test('automatic generic opening without a main copies the most recently active window', async () => {
  const old = { id: 'old', displayName: '旧副窗', workspace: 'ws', transport: 'local', runner: 'pi',
    permissions: 'ask', localMcp: true, kimiCu: true, pi: { provider: 'old', model: 'old', sessionDir: '/tmp/old' },
    side: { branch: '旧支', parentThread: '旧线', collected: true } };
  const recent = { ...old, id: 'recent', displayName: '新副窗', pi: { ...old.pi, provider: 'new' },
    side: { branch: '新支', parentThread: '另一线', collected: true } };
  const r = rig({ roster: [old, recent] });
  r.sessions.set('old', [{ lastActiveAt: '2026-01-01T00:00:00.000Z' }]);
  r.sessions.set('recent', [{ lastActiveAt: '2026-01-02T00:00:00.000Z' }]);
  r.threadRows.set('要做的线', { name: '要做的线', project: 'app', kind: 'main' });
  const result = await r.opening.open({ workspaceId: 'ws', topic: '要做的线' });
  assert.equal(result.status, 201);
  assert.equal(r.opened[0].pi.provider, 'new');
  assert.equal(r.opened[0].permissions, 'ask', 'without a brain, the copied window still owns permissions');
  assert.equal(r.opened[0].displayName, '阿福 · 要做的线');
  assert.equal(Object.hasOwn(r.opened[0].side, 'parent'), false);
});

test('side opening keeps the local-config-source gate for human and automatic paths', async () => {
  const remoteBody = { ...piBody(), transport: 'terminal' };
  const human = rig();
  human.threadRows.set('主线', { name: '主线', kind: 'main', project: 'app' });
  const humanResult = await human.opening.open({
    workspaceId: 'ws', topic: '主线', body: remoteBody,
  });
  assert.equal(humanResult.status, 409);
  assert.equal(humanResult.code, 'parent_not_local');
  assert.equal(human.branchCalls.length, 0);

  const remoteMain = { id: 'remote', displayName: '远端鼠', workspace: 'ws',
    transport: 'terminal', runner: 'pi', pi: { provider: 'p', model: 'm', sessionDir: '/tmp/r' } };
  const explicit = rig({ roster: [remoteMain] });
  explicit.threadRows.set('主线', { name: '主线', kind: 'main', project: 'app' });
  const explicitResult = await explicit.opening.open({ workspaceId: 'ws', topic: '主线', body: piBody() });
  assert.equal(explicitResult.status, 409);
  assert.equal(explicitResult.code, 'parent_not_local');
  assert.equal(explicit.branchCalls.length, 0);

  const automatic = rig({ roster: [remoteMain] });
  automatic.threadRows.set('主线', { name: '主线', kind: 'main', project: 'app' });
  const automaticResult = await automatic.opening.open({ workspaceId: 'ws', topic: '主线' });
  assert.equal(automaticResult.status, 409);
  assert.equal(automaticResult.code, 'parent_not_local');
  assert.equal(automatic.branchCalls.length, 0);
});

test('a queued openSide refuses a remote request config before admission', async () => {
  // C-002 二：openSide（队列放行，人建/派单共用）照旧判「带来的配置在本机」。
  const r = rig();
  r.threadRows.set('主线', { name: '主线', kind: 'main', project: 'app' });
  const result = await r.opening.openSide({
    workspace: 'ws', thread: '主线', project: 'app',
    body: { ...piBody(), transport: 'terminal' },
  });
  assert.equal(result.status, 409);
  assert.equal(result.code, 'parent_not_local');
  assert.equal(r.branchCalls.length, 0, 'refused before thread admission');

  // 准入跨了线程存储，名册可能被换掉：放行后那一半也得照判一次。
  const r2 = rig();
  r2.threadRows.set('主线', { name: '主线', kind: 'main', project: 'app' });
  const openBranch = r2.threads.openBranch;
  r2.threads.openBranch = async (...args) => {
    const name = await openBranch(...args);
    const remoteRow = { id: 'remote-side', displayName: '远端副窗', workspace: 'ws',
      transport: 'terminal', runner: 'pi',
      pi: { provider: 'p', model: 'm', sessionDir: '/tmp/rs' },
      side: { branch: '旧支', parentThread: '旧线', collected: true } };
    r2.rosterStore.commitRoster([...r2.rosterStore.roster, remoteRow], r2.rosterStore.workspaces, () => {});
    r2.manager.add(remoteRow);
    return name;
  };
  const late = await r2.opening.openSide({ workspace: 'ws', thread: '主线', project: 'app' });
  assert.equal(late.status, 409);
  assert.equal(late.code, 'parent_not_local',
    'a template that turned remote during admission is refused after admission');
});

test('an existing side never bypasses archived-main or branch-occupancy admission', async () => {
  for (const collected of [false, true]) {
    const side = { id: `side-${collected}`, displayName: '阿福 · 主线', workspace: 'ws',
      transport: 'local', runner: 'pi', pi: { provider: 'p', model: 'm', sessionDir: '/tmp/s' },
      side: { branch: 'held-branch', parentThread: '主线', collected } };
    const archived = rig({ roster: [side] });
    archived.threadRows.set('主线', {
      name: '主线', kind: 'main', project: 'app', archived_at: '2026-01-01',
    });
    const refused = await archived.opening.open({ workspaceId: 'ws', topic: '主线' });
    assert.equal(refused.status, 409);
    assert.equal(refused.code, 'thread_archived');
    assert.deepEqual(archived.resumed, []);

    const occupied = rig({ roster: [side] });
    occupied.threadRows.set('主线', { name: '主线', kind: 'main', project: 'app' });
    occupied.threadRows.set('requested-branch', {
      name: 'requested-branch', kind: 'branch', parent: '主线', owner: 'ws', project: 'app',
    });
    const conflict = await occupied.opening.open({ workspaceId: 'ws', topic: '主线' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.code, 'thread_taken');
    assert.equal(conflict.existingId, side.id);
    assert.deepEqual(occupied.resumed, []);
  }
});

test('a side opening on a still-discussing thread holds the thread, in either vocabulary', async () => {
  for (const status of ['discussing', '讨论中', 'idea', '新想法']) {
    const r = rig();
    r.threadRows.set('灵感线', { name: '灵感线', kind: 'main', project: 'app', status });
    const made = await r.opening.open({ workspaceId: 'ws', topic: '灵感线', body: piBody() });
    assert.equal(made.status, 201, `${status}: ${JSON.stringify(made)}`);
    assert.equal(r.branchCalls.length, 0, `${status}: no branch is grown`);
    assert.equal(r.opened[0].side.branch, '灵感线', `${status}: the side holds the thread itself`);
  }
});

test('the home bridge answers discussing in Chinese and the side still holds the thread', async () => {
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws',
    homeIdentity: { id: 'mouse', aliases: ['阿福'] } }];
  for (const status of ['讨论中', '新想法']) {
    const r = rig({ home: true, workspaces });
    r.threadRows.set('灵感线', { name: '灵感线', kind: '主线', project: 'app', status });
    const made = await r.opening.open({ workspaceId: 'ws', topic: '灵感线', body: piBody() });
    assert.equal(made.status, 201, `${status}: ${JSON.stringify(made)}`);
    assert.equal(r.branchCalls.length, 0, `${status}: no branch is grown`);
    assert.equal(r.opened[0].side.branch, '灵感线', `${status}: the side holds the thread itself`);
  }
});

test('a side opening on a building thread still grows its branch', async () => {
  const r = rig();
  r.threadRows.set('施工的线', { name: '施工的线', kind: 'main', project: 'app', status: 'building' });
  const made = await r.opening.open({ workspaceId: 'ws', topic: '施工的线', body: piBody() });
  assert.equal(made.status, 201, JSON.stringify(made));
  assert.equal(r.branchCalls.length, 1);
  assert.equal(r.branchCalls[0].parent, '施工的线');
  assert.equal(r.opened[0].side.branch, r.branchCalls[0].name);
});

test('a side holding the thread is admitted back when the thread is now building', async () => {
  for (const collected of [false, true]) {
    const side = { id: `side-held-${collected}`, displayName: '阿福 · 灵感线', workspace: 'ws',
      transport: 'local', runner: 'pi', pi: { provider: 'p', model: 'm', sessionDir: '/tmp/s' },
      side: { branch: '灵感线', parentThread: '灵感线', collected } };
    const r = rig({ roster: [side] });
    r.threadRows.set('灵感线', { name: '灵感线', kind: 'main', project: 'app', status: 'building' });
    // A branch row already hangs under the promoted thread — stale, or another
    // opener's. The side that holds the thread still resumes; it never adopts a
    // row it does not own and admission never dies on thread_taken.
    r.threadRows.set('别人的分支', { name: '别人的分支', kind: 'branch', parent: '灵感线',
      owner: 'ws', project: 'app', status: 'building' });
    const made = await r.opening.open({ workspaceId: 'ws', topic: '灵感线', body: piBody() });
    assert.equal(made.status, 200, `collected=${collected}: the promoted thread resumes, not thread_taken: ${JSON.stringify(made)}`);
    assert.equal(made.id, `side-held-${collected}`);
    assert.deepEqual(r.resumed, collected ? [`side-held-${collected}`] : [],
      'admission hands the side to resume — the branch grows there');
    assert.equal(r.branchCalls.length, 0, 'admission itself never grows the branch');
  }
});

test('opening the same thread twice returns the existing side without changing its brain', async () => {
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws' }];
  const main = { id: 'main', displayName: '阿福', workspace: 'ws', transport: 'local', runner: 'pi',
    pi: { provider: 'main', model: 'main', sessionDir: '/tmp/main' } };
  const side = { id: 'side', displayName: '阿福 · 线', workspace: 'ws', transport: 'local', runner: 'pi',
    pi: { provider: 'old', model: 'old', sessionDir: '/tmp/side' },
    side: { parent: 'main', branch: '线', parentThread: '线', collected: false } };
  const r = rig({ roster: [main, side], workspaces, workspaceBrain: brainService(workspaces) });
  r.threadRows.set('线', { name: '线', kind: 'main', status: 'discussing', project: 'app' });
  const result = await r.opening.open({
    workspaceId: 'ws', topic: '线',
    brain: { runner: 'pi', provider: 'new', model: 'new' },
  });
  assert.equal(result.id, 'side');
  assert.equal(result.existing, true);
  assert.equal(r.rows.find(item => item.id === 'side').pi.provider, 'old');
  assert.equal(r.opened.length, 0);
});

test('a side still holding a discussing thread is reused or resumed as-is', async () => {
  for (const collected of [false, true]) {
    const side = { id: `side-held-${collected}`, displayName: '阿福 · 灵感线', workspace: 'ws',
      transport: 'local', runner: 'pi', pi: { provider: 'p', model: 'm', sessionDir: '/tmp/s' },
      side: { branch: '灵感线', parentThread: '灵感线', collected } };
    const r = rig({ roster: [side] });
    r.threadRows.set('灵感线', { name: '灵感线', kind: 'main', project: 'app', status: 'discussing' });
    const made = await r.opening.open({ workspaceId: 'ws', topic: '灵感线', body: piBody() });
    assert.equal(made.status, 200, `collected=${collected}: ${JSON.stringify(made)}`);
    assert.equal(made.id, side.id);
    assert.deepEqual(r.resumed, collected ? [side.id] : []);
    assert.equal(r.branchCalls.length, 0, 'a held thread never grows a branch here');
  }
});

test('a side holding a branch of a finished thread still resumes, human-opened', async () => {
  for (const collected of [false, true]) {
    const side = { id: `side-fin-${collected}`, displayName: '阿福 · 做完的线', workspace: 'ws',
      transport: 'local', runner: 'pi', pi: { provider: 'p', model: 'm', sessionDir: '/tmp/s' },
      side: { branch: 'held-branch', parentThread: '做完的线', collected } };
    const r = rig({ roster: [side] });
    r.threadRows.set('做完的线', { name: '做完的线', kind: 'main', project: 'app', status: 'done' });
    r.threadRows.set('held-branch', {
      name: 'held-branch', kind: 'branch', parent: '做完的线', owner: 'ws', project: 'app',
    });
    const made = await r.opening.open({ workspaceId: 'ws', topic: '做完的线', body: piBody() });
    assert.equal(made.status, 200, `collected=${collected}: ${JSON.stringify(made)}`);
    assert.equal(made.id, side.id,
      'finished refuses a NEW side only — the existing one still resumes');
    assert.deepEqual(r.resumed, collected ? [side.id] : []);
    assert.equal(r.branchCalls.length, 0);
  }
});

test('a private thread refuses a side window, human or dispatched', async () => {
  for (const space of ['private', '私有']) {
    const r = rig();
    r.threadRows.set('私线', { name: '私线', kind: '', project: '', status: 'idea', space });
    const made = await r.opening.open({ workspaceId: 'ws', topic: '私线', body: piBody() });
    assert.equal(made.status, 409, `${space}: ${JSON.stringify(made)}`);
    assert.equal(made.code, 'private_no_side');
    const dispatched = await r.opening.openSide(
      { workspace: 'ws', thread: '私线', body: piBody() }, ['ORD-9']);
    assert.equal(dispatched.status, 409, `${space}: ${JSON.stringify(dispatched)}`);
    assert.equal(dispatched.code, 'private_no_side');
    assert.equal(r.branchCalls.length, 0);
    assert.equal(r.opened.length, 0);
  }
});

test('a finished thread refuses a human open but still admits an order dispatch', async () => {
  const r = rig();
  r.threadRows.set('做完的线', { name: '做完的线', kind: 'main', project: 'app', status: 'done' });
  const human = await r.opening.open({ workspaceId: 'ws', topic: '做完的线', body: piBody() });
  assert.equal(human.status, 409, JSON.stringify(human));
  assert.equal(human.code, 'thread_finished');
  assert.equal(r.opened.length, 0);

  const dispatched = await r.opening.openSide(
    { workspace: 'ws', thread: '做完的线', body: piBody() }, ['ORD-9']);
  assert.equal(dispatched.status, 201, `orders must land somewhere: ${JSON.stringify(dispatched)}`);
  assert.equal(r.branchCalls[0].parent, '做完的线', 'the order path still grows a branch');
});

test('a discussing thread with an existing branch still uses that branch', async () => {
  const r = rig();
  r.threadRows.set('灵感线', { name: '灵感线', kind: 'main', project: 'app', status: 'discussing' });
  r.threadRows.set('老分支', { name: '老分支', kind: 'branch', parent: '灵感线',
    owner: 'ws', project: 'app', status: 'building' });
  const made = await r.opening.open({ workspaceId: 'ws', topic: '灵感线', body: piBody() });
  assert.equal(made.status, 201, JSON.stringify(made));
  assert.equal(r.opened[0].side.branch, '老分支', 'the mouse already had a branch — it is adopted');
  assert.equal(r.branchCalls.length, 0, 'no second branch is grown');
});

test('an existing side is reused only when the authoritative branch matches', async () => {
  for (const collected of [false, true]) {
    const side = { id: `side-${collected}`, displayName: '阿福 · 主线', workspace: 'ws',
      transport: 'local', runner: 'pi', pi: { provider: 'p', model: 'm', sessionDir: '/tmp/s' },
      side: { branch: 'held-branch', parentThread: '主线', collected } };
    const r = rig({ roster: [side] });
    r.threadRows.set('主线', { name: '主线', kind: 'main', project: 'app' });
    r.threadRows.set('held-branch', {
      name: 'held-branch', kind: 'branch', parent: '主线', owner: 'ws', project: 'app',
    });
    const result = await r.opening.open({ workspaceId: 'ws', topic: '主线' });
    assert.equal(result.status, 200);
    assert.equal(result.id, side.id);
    assert.deepEqual(r.resumed, collected ? [side.id] : []);
  }
});

test('a real collect replacing the roster row during branch lookup is resumed from the current row', async () => {
  const main = { id: 'main', workspace: 'ws', displayName: '阿福', transport: 'local', runner: 'claude',
    homeIdentity: { id: 'old-window-address' }, workspaceIdentity: { id: 'mouse', aliases: ['阿福'] } };
  const originalSide = { id: 'side', workspace: 'ws', displayName: '阿福 · 主线', transport: 'local',
    runner: 'claude', workDir: '/tmp/ws',
    side: { parent: 'main', branch: 'held-branch', parentThread: '主线', collected: false, resume: 'session' } };
  const registry = new Map([['main', main], ['side', originalSide]]);
  const rosterStore = {
    roster: [main, originalSide],
    workspaces: [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws',
      homeIdentity: { id: 'mouse', aliases: ['阿福'] } }],
    commitRoster(next, _spaces, update) {
      update(next);
      this.roster.splice(0, this.roster.length, ...next);
    },
  };
  const runtime = {
    state: 'idle', proc: null, currentJob: null, backgroundTaskCount: () => 0,
    status: () => ({ context: { tokens: 0 } }),
    stop() { this.state = 'stopped'; },
  };
  const sent = [];
  const manager = Object.assign(new EventEmitter(), {
    get: (id) => registry.get(id) || null,
    list: () => [...registry.values()],
    runtime: () => runtime,
    rename(id, cfg) { registry.set(id, cfg); return true; },
    sendBackgroundMessage: async (id, text) => { sent.push({ id, text }); return { text: '' }; },
  });
  let enterBranch;
  let releaseBranch;
  const branchStarted = new Promise((resolve) => { enterBranch = resolve; });
  const branchGate = new Promise((resolve) => { releaseBranch = resolve; });
  const homeBridge = {
    threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    async requestData(method, endpoint) {
      if (endpoint.startsWith('/api/threads?')) {
        enterBranch();
        await branchGate;
        return [{ name: 'held-branch', kind: '分支', parent: '主线', owner: 'mouse', project: 'app' }];
      }
      if (endpoint.startsWith('/api/threads/') && method === 'get') {
        return { name: decodeURIComponent(endpoint.slice(13)), kind: '主线', project: 'app' };
      }
      if (endpoint.startsWith('/api/orders?brief=1&thread=')) return [];
      if (method === 'patch') return { ok: true };
      throw new Error(`unexpected ${method} ${endpoint}`);
    },
  };
  let queue;
  const sides = createSideWindows({
    manager, rosterStore, store: null, homeBridge, collectTimeoutMs: 1000,
    onCollect: (id, workspace) => queue.onCollected(id, workspace),
  });
  let resumeCalls = 0;
  const resumeSide = sides.resume;
  sides.resume = (args) => { resumeCalls += 1; return resumeSide(args); };
  const opening = createWindowOpening({
    manager, rosterStore, sides, homeBridge, validateConfig: () => null,
  });
  queue = createSideQueue({ sides, openings: opening, rosterStore });
  opening.setQueue(queue);

  const pending = opening.open({ workspaceId: 'ws', topic: '主线' });
  await branchStarted;
  await sides.collect('side');
  const collected = rosterStore.roster.find((row) => row.id === 'side');
  assert.notStrictEqual(collected, originalSide);
  assert.equal(collected.side.collected, true);
  assert.equal(runtime.state, 'stopped');
  releaseBranch();

  const result = await pending;
  assert.equal(result.status, 200);
  assert.equal(result.id, 'side');
  // 收副窗那一下自己也往窗口里发一条，所以看最后一条：没带话的重开由它自己发开场。
  assert.equal(sent.at(-1).id, 'side', 'a reopen with no message still sends the greeting itself');
  assert.match(sent.at(-1).text, /你回来了/, 'the greeting carries the opening words');
  assert.equal(resumeCalls, 1);
  assert.equal(rosterStore.roster.find((row) => row.id === 'side').side.collected, false);
});

test('self-use side opening builds a new main thread when home answers 404 for the topic', async (t) => {
  const homeError = (status) => Object.assign(new Error(`http_${status}`), { code: `http_${status}`, statusCode: status });
  const missing = windowOpeningRaceRig(t, { home: true, lookup: () => { throw homeError(404); } });
  const made = await missing.opening.openSide({
    workspace: 'ws', parentId: 'main-window', thread: '新主题', project: 'app',
  });
  assert.equal(made.ok, true);
  assert.deepEqual(missing.homeCalls.filter((call) => call.method === 'post' && call.endpoint === '/api/threads')
    .map((call) => [call.body.thread, call.body.kind, call.body.project]), [['新主题', '主线', 'app']]);
  assert.equal(missing.rosterStore.roster.filter((row) => row.side?.parentThread === '新主题').length, 1);

  const bare = windowOpeningRaceRig(t, { home: true, lookup: () => { throw homeError(404); } });
  const opened = await bare.opening.openSide({
    workspace: 'ws', parentId: 'main-window', thread: '只填主题的线',
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.deepEqual(bare.homeCalls.filter((call) => call.method === 'post' && call.endpoint === '/api/threads')
    .map((call) => [call.body.thread, call.body.kind, call.body.project]), [['只填主题的线', '主线', '']],
    'self-use hands the project-less create to the home server instead of refusing first');
  assert.equal(bare.rosterStore.roster.filter((row) => row.side?.parentThread === '只填主题的线').length, 1);

  const broken = windowOpeningRaceRig(t, { home: true, lookup: () => { throw homeError(502); } });
  await assert.rejects(broken.opening.openSide({
    workspace: 'ws', parentId: 'main-window', thread: '新主题', project: 'app',
  }), (error) => error.code === 'http_502');
  assert.equal(broken.homeCalls.some((call) => call.method === 'post' && call.endpoint === '/api/threads'), false,
    'a home failure other than 404 must not create a thread');
  assert.equal(broken.rosterStore.roster.some((row) => row.side?.parentThread === '新主题'), false);
});

test('a real side opened and collected during openBranch is resumed from the current row', async (t) => {
  const r = windowOpeningRaceRig(t, { home: true, gateOn: 'openBranch' });
  let openCalls = 0;
  const open = r.sides.open;
  r.sides.open = (args) => { openCalls += 1; return open(args); };
  const pending = r.opening.openSide({
    workspace: 'ws', parentId: 'main-window', thread: '主线X', project: 'app',
  });
  await waitForRaceGate(r.entered);
  const competing = {
    ...structuredClone(raceMain), id: 'competing-side', displayName: '阿福 · 主线X',
    pi: { ...raceMain.pi, sessionDir: '/tmp/window-opening-race/competing' },
    homeIdentity: { id: 'mouse-competing', aliases: ['阿福 · 主线X'] },
    side: { parent: 'main-window', branch: '阿福 · 主线X', parentThread: '主线X', collected: false, resume: 'session' },
  };
  assert.equal((await r.sides.open({ entry: competing, orderRefs: [] })).status, 201);
  await r.sides.collect('competing-side');
  assert.equal(r.rosterStore.roster.find((row) => row.id === 'competing-side').side.collected, true);
  r.release();

  const result = await pending;
  assert.equal(result.status, 200);
  assert.equal(result.id, 'competing-side');
  assert.equal(r.sent.at(-1).id, 'competing-side',
    'a reopen with no message still sends the greeting itself');
  assert.match(r.sent.at(-1).text, /你回来了/, 'the greeting carries the opening words');
  assert.equal(openCalls, 1, 'the unified opener resumes directly instead of falling through to the low-level open guard');
  assert.equal(r.rosterStore.roster.filter((row) => row.side?.parentThread === '主线X').length, 1);
  assert.equal(r.rosterStore.roster.find((row) => row.id === 'competing-side').side.collected, false);
});

test('openSide re-applies the current no-main contract after both thread-store waits', async (t) => {
  for (const home of [false, true]) {
    for (const gateOn of ['branchFor', 'openBranch']) {
      await t.test(`${home ? 'self-use' : 'generic'} ${gateOn}`, async (st) => {
        const r = windowOpeningRaceRig(st, { home, gateOn });
        const pending = r.opening.openSide({
          workspace: 'ws', parentId: 'main-window', thread: '主线X', project: 'app',
        });
        await waitForRaceGate(r.entered);
        r.archiveMain();
        r.release();
        const result = await pending;
        const opened = r.rosterStore.roster.find((row) => row.side?.parentThread === '主线X');
        if (home) {
          assert.equal(result.status, 409);
          assert.equal(result.code, 'window_config_missing');
          assert.equal(opened, undefined);
        } else {
          assert.equal(result.status, 201);
          assert.equal(opened.model, 'gpt-FALLBACK');
          assert.equal(opened.pi.model, 'claude-FALLBACK');
          assert.equal(Object.hasOwn(opened.side, 'parent'), false);
        }
      });
    }
  }
});

test('openSide copies the current main and workspace after both thread-store waits', async (t) => {
  for (const home of [false, true]) {
    for (const gateOn of ['branchFor', 'openBranch']) {
      await t.test(`${home ? 'self-use' : 'generic'} ${gateOn}`, async (st) => {
        const r = windowOpeningRaceRig(st, { home, gateOn });
        const pending = r.opening.openSide({
          workspace: 'ws', parentId: 'main-window', thread: '主线X', project: 'app',
        });
        await waitForRaceGate(r.entered);
        r.replaceMain();
        r.release();
        const result = await pending;
        const opened = r.rosterStore.roster.find((row) => row.side?.parentThread === '主线X');
        assert.equal(result.status, 201);
        assert.equal(opened.side.parent, 'main-window');
        assert.equal(opened.model, 'gpt-NEW');
        assert.equal(opened.pi.model, 'claude-NEW');
        assert.equal(opened.pi.sessionDir.startsWith(`${path.resolve('/tmp/window-opening-race/current-ws')}${path.sep}`), true);
      });
    }
  }
});

test('fallbackWindow returns only a local main, never the latest side or a remote main', () => {
  const sideOnly = rig({ roster: [{ id: 'recent-side', workspace: 'ws', displayName: '阿福 · 别线',
    transport: 'local', side: { parent: 'gone-main', branch: '别线分支', parentThread: '别线', collected: false } }] });
  sideOnly.sessions.set('recent-side', [{ lastActiveAt: '2026-11-04T10:00:00.000Z' }]);
  assert.equal(sideOnly.opening.fallbackWindow('ws'), null);

  const remoteMain = rig({ roster: [{ id: 'remote-main', workspace: 'ws', displayName: '阿福',
    transport: 'terminal' }] });
  assert.equal(remoteMain.opening.fallbackWindow('ws'), null);
});

test('opening and options use the same main-window selector for a legacy two-window workspace', async () => {
  const first = { id: 'first', displayName: '先来的', workspace: 'ws', transport: 'local', runner: 'pi',
    pi: { provider: 'p', model: 'm', sessionDir: '/tmp/first' } };
  const identified = { ...first, id: 'identified', displayName: '有身份',
    homeIdentity: { id: 'mouse', aliases: [] }, pi: { ...first.pi, sessionDir: '/tmp/identified' } };
  const r = rig({ roster: [first, identified] });
  r.threadRows.set('主线', { name: '主线', kind: 'main', project: 'app' });
  const options = await r.opening.options();
  assert.equal(options[0].mainWindow, 'identified');
  const opened = await r.opening.open({ workspaceId: 'ws', topic: '主线' });
  assert.equal(opened.status, 201);
  assert.equal(r.opened[0].side.parent, 'identified');
  assert.equal(r.opened[0].displayName, '阿福 · 主线');
});

test('open options reads all mains and owner threads separately and reports choices per workspace', async () => {
  const main = { id: 'main', displayName: '阿福', workspace: 'ws', transport: 'local', runner: 'pi',
    permissions: 'ask', localMcp: true, kimiCu: true, pi: { provider: 'p', model: 'm', sessionDir: '/tmp/m' } };
  const r = rig({ roster: [main] });
  r.threadRows.set('主线', { name: '主线', project: 'app', kind: 'main', updated_at: '2026-01-01' });
  r.threadRows.set('分支', { name: '分支', project: 'recent', kind: 'branch', parent: '主线', owner: 'ws', updated_at: '2026-01-02' });
  const options = await r.opening.options();
  assert.equal(r.openRowsReads(), 2);
  assert.deepEqual(options, [{
    workspace: 'ws', mainWindow: 'main', threads: [{ name: '主线', project: 'app' }], recentProject: 'recent',
    canOpen: { main: { ok: false, status: 409, code: 'main_window_exists',
      error: '这个工作区已经有主窗了，要开就开个副窗、填一个主题' }, side: { ok: true } },
    sideWindows: [],
  }]);
});

test('open options report canOpen.main and canOpen.side per workspace gate', async () => {
  // 生和死的表 · 读开窗选项
  const localMain = (id) => ({ id, displayName: id, workspace: 'ws', transport: 'local', runner: 'pi',
    pi: { provider: 'p', model: 'm', sessionDir: `/tmp/${id}` } });
  const remoteMain = (id) => ({ ...localMain(id), transport: 'terminal' });

  const empty = rig();
  const o1 = (await empty.opening.options())[0];
  assert.deepEqual(o1.canOpen, { main: { ok: true }, side: { ok: true } });

  const one = rig({ roster: [localMain('m1')] });
  const o2 = (await one.opening.options())[0];
  assert.equal(o2.canOpen.main.code, 'main_window_exists');
  assert.equal(o2.canOpen.side.ok, true);

  const two = rig({ roster: [localMain('m1'), localMain('m2')] });
  const o3 = (await two.opening.options())[0];
  assert.equal(o3.canOpen.main.code, 'main_window_exists',
    '两个老普通窗口也算有主窗');
  assert.equal(o3.canOpen.side.ok, true, '两个老普通窗口都在本机时副窗照开');

  const lockedEmpty = rig({ workspaces: [{ id: 'ws', displayName: '锁', workDir: '/tmp/ws',
    mouse: { displayName: '锁鼠', runner: 'pi' } }] });
  const o4 = (await lockedEmpty.opening.options())[0];
  assert.deepEqual(o4.canOpen, { main: { ok: true }, side: { ok: false, status: 409,
    code: 'locked_workspace', error: '锁定工作区不开副窗' } });

  const lockedBusy = rig({ workspaces: [{ id: 'ws', displayName: '锁', workDir: '/tmp/ws',
    mouse: { displayName: '锁鼠', runner: 'pi' } }], roster: [localMain('m1')] });
  const o5 = (await lockedBusy.opening.options())[0];
  assert.equal(o5.canOpen.main.code, 'locked_workspace_occupied');
  assert.equal(o5.canOpen.side.code, 'locked_workspace');

  const pending = rig({ home: true });   // 自用版、还没有家里身份
  const o6 = (await pending.opening.options())[0];
  assert.equal(o6.canOpen.main.ok, true, '主窗不看家里身份');
  assert.equal(o6.canOpen.side.code, 'home_identity_pending');

  const remote = rig({ roster: [remoteMain('m1')] });
  const o7 = (await remote.opening.options())[0];
  assert.equal(o7.canOpen.main.code, 'main_window_exists',
    '主窗在别的设备也是有一个主窗');
  assert.equal(o7.canOpen.side.code, 'parent_not_local');
});

test('canOpen.side ignores a remote config source; creation still gates it per request', async () => {
  // C-001 一：无主窗、最近窗口是远端副窗时选项说能开；请求那一半留在建的那一刻。
  const remoteSide = { id: 'remote-side', displayName: '远端副窗', workspace: 'ws',
    transport: 'terminal', runner: 'pi', pi: { provider: 'p', model: 'm', sessionDir: '/tmp/rs' },
    side: { branch: '旧支', parentThread: '旧线', collected: true } };
  const r = rig({ roster: [remoteSide] });
  const option = (await r.opening.options())[0];
  assert.equal(option.canOpen.side.ok, true,
    'canOpen.side only checks the workspace: no remote main, so ok');
  const made = await r.opening.open({
    workspaceId: 'ws', topic: '新主题', project: 'app', body: piBody(),
  });
  assert.equal(made.status, 201, 'a local config body builds the side window');
  const refused = await r.opening.open({
    workspaceId: 'ws', topic: '别线', project: 'app',
    body: { ...piBody(), transport: 'terminal' },
  });
  assert.equal(refused.code, 'parent_not_local',
    'a remote config body is still refused at creation time');
});

test('open validates a remote config source before the queue ever sees the request', async () => {
  // C-005 三：「带来的配置在本机」在 open() 里先判，删了它队列就会收到这个请求。
  const r = rig();
  r.threadRows.set('主线', { name: '主线', kind: 'main', project: 'app' });
  const placed = [];
  r.opening.setQueue({ place: (entry) => { placed.push(entry); return { ok: true, status: 202 }; } });
  const refused = await r.opening.open({
    workspaceId: 'ws', topic: '主线', body: { ...piBody(), transport: 'terminal' },
  });
  assert.equal(refused.code, 'parent_not_local');
  assert.equal(placed.length, 0, 'the request never reaches the queue');
});

test('openSide re-checks the workspace gate after admission, not only before', async () => {
  // C-005 三：放行时名册变了（工作区变锁定），放行后那次 canOpenSide 要挡住。
  const r = rig();
  r.threadRows.set('主线', { name: '主线', kind: 'main', project: 'app' });
  const openBranch = r.threads.openBranch;
  r.threads.openBranch = async (...args) => {
    const name = await openBranch(...args);
    r.rosterStore.workspaces.splice(0, r.rosterStore.workspaces.length,
      { id: 'ws', displayName: '锁', workDir: '/tmp/ws', mouse: { displayName: '锁鼠', runner: 'pi' } });
    return name;
  };
  const result = await r.opening.openSide({ workspace: 'ws', thread: '主线', project: 'app' });
  assert.equal(result.status, 409);
  assert.equal(result.code, 'locked_workspace',
    'a workspace locked during admission is refused after admission');
});

test('a bad config answers before a remote main, matching the window route order', async () => {
  // C-005 一：带主题 + 坏配置 + 主窗在别的设备 ⇒ 400 invalid_mouse_config（base 的顺序）。
  const remoteMain = { id: 'remote', displayName: '远端鼠', workspace: 'ws',
    transport: 'terminal', runner: 'pi', pi: { provider: 'p', model: 'm', sessionDir: '/tmp/r' } };
  const r = rig({ roster: [remoteMain] });
  r.threadRows.set('主线', { name: '主线', kind: 'main', project: 'app' });
  const result = await r.opening.open({
    workspaceId: 'ws', topic: '主线', body: { runner: 'bad', transport: 'local' },
  });
  assert.equal(result.status, 400);
  assert.equal(result.code, 'invalid_mouse_config');
});

test('open with a topic refuses a locked workspace', async () => {
  // 生和死的表 · open() 带主题 × 锁定 ⇒ locked_workspace（建窗那侧守锁定这一格）
  const r = rig({ workspaces: [{ id: 'ws', displayName: '锁', workDir: '/tmp/ws',
    mouse: { displayName: '锁鼠', runner: 'pi' } }] });
  const result = await r.opening.open({ workspaceId: 'ws', topic: '主线', project: 'app', body: piBody() });
  assert.equal(result.status, 409);
  assert.equal(result.code, 'locked_workspace');
  assert.equal(r.threadRows.size, 0);
});

test('open options list only this workspace\'s awake side windows, by main thread', async () => {
  const side = (id, thread, collected, workspace = 'ws') => ({
    id, displayName: `阿福 · ${thread}`, workspace, transport: 'local', runner: 'pi',
    pi: { provider: 'p', model: 'm', sessionDir: `/tmp/${id}` },
    side: { branch: `${thread}-支`, parentThread: thread, collected, resume: 'session' },
  });
  const r = rig({
    workspaces: [
      { id: 'ws', displayName: '阿福', workDir: '/tmp/ws' },
      { id: 'other', displayName: '别鼠', workDir: '/tmp/other' },
    ],
    roster: [
      side('s-awake', '一线', false),
      side('s-held', '__proto__', false),           // 线名是外部输入，不能当对象键
      side('s-gone', '一线', true),
      side('s-other', '一线', false, 'other'),      // 别的工作区的不进来
    ],
  });
  const options = await r.opening.options();
  const ws = options.find((o) => o.workspace === 'ws');
  assert.deepEqual(ws.sideWindows, [
    { thread: '一线', id: 's-awake', collected: false },
    { thread: '__proto__', id: 's-held', collected: false },
  ]);
  const other = options.find((o) => o.workspace === 'other');
  assert.deepEqual(other.sideWindows, [{ thread: '一线', id: 's-other', collected: false }]);

  // 收起/接回不是名册更新以外的标记：行里的 collected 一变，下一次读就跟着少一行、多一行。
  const index = r.rosterStore.roster.findIndex((a) => a.id === 's-awake');
  r.rosterStore.commitRoster(r.rosterStore.roster.map((a, i) => i === index
    ? { ...a, side: { ...a.side, collected: true } } : a), r.rosterStore.workspaces, () => {});
  assert.deepEqual((await r.opening.options())[0].sideWindows.map((row) => row.id), ['s-held'],
    'a collected row drops out of the next read');
  r.rosterStore.commitRoster(r.rosterStore.roster.map((a, i) => i === index
    ? { ...a, side: { ...a.side, collected: false } } : a), r.rosterStore.workspaces, () => {});
  assert.deepEqual((await r.opening.options())[0].sideWindows.map((row) => row.id), ['s-awake', 's-held'],
    'and comes back after a resume');
});

test('an unreadable login list leaves the stored brain alone and logs no ignore line', async () => {
  const stored = { runner: 'pi', provider: 'stored', model: 'stored-model', permissions: 'never' };
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws', brain: stored }];
  const ignored = [];
  const service = brainService(workspaces);
  service.openingLogins = async () => null;
  service.loggedOutError = () => { throw new Error('an unreadable list must not judge a login'); };
  service.noteLoginIgnored = (id, brain) => ignored.push({ id, provider: brain.provider });
  const r = rig({ workspaces, workspaceBrain: service, realQueue: true });
  const main = await r.opening.openMain({ workspaceId: 'ws' });
  assert.equal(main.status, 201);
  const row = r.rows.find(item => item.id === main.id);
  assert.equal(row.pi.provider, 'stored');
  assert.equal(row.pi.model, 'stored-model');
  assert.deepEqual(ignored, [], 'unknown is not logged-out; nothing is set aside or noted');
});

test('a main window whose stored brain is cleared during the login read opens as if none was set', async () => {
  const stored = { runner: 'pi', provider: 'stored', model: 'stored-model', permissions: 'never' };
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws', brain: stored }];
  let answer;
  const service = brainService(workspaces);
  // The real service reads brain.runner here; a workspace whose brain was
  // cleared mid-read is exactly the null it must not be handed.
  service.loggedOutError = (brain) => {
    if (!brain) throw new TypeError("Cannot read properties of null (reading 'runner')");
    return null;
  };
  service.openingLogins = () => new Promise((resolve) => { answer = resolve; });
  const r = rig({ workspaces, workspaceBrain: service, realQueue: true });
  const result = r.opening.openMain({ workspaceId: 'ws' });
  await new Promise((resolve) => setImmediate(resolve));
  delete workspaces[0].brain;
  answer([{ id: 'stored', loggedIn: true, models: [{ id: 'stored-model' }] }]);
  const settled = await result;
  assert.equal(settled.status, 409, 'no brain left and no template to fall back on');
  assert.equal(settled.code, 'window_config_missing');
  assert.equal(r.opened.length, 0);
});

test('a side window whose stored brain is cleared during the login read falls back to its template', async () => {
  const stored = { runner: 'pi', provider: 'stored', model: 'stored-model', permissions: 'never' };
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws', brain: stored }];
  let answer;
  const service = brainService(workspaces);
  service.loggedOutError = (brain) => {
    if (!brain) throw new TypeError("Cannot read properties of null (reading 'runner')");
    return null;
  };
  service.openingLogins = () => new Promise((resolve) => { answer = resolve; });
  const r = rig({ roster: [raceMain], workspaces, workspaceBrain: service, realQueue: true });
  const result = r.opening.openSide({ workspace: 'ws', thread: '清掉脑子的窗', project: 'app', parentId: 'main-window' });
  await new Promise((resolve) => setImmediate(resolve));
  delete workspaces[0].brain;
  answer([{ id: 'stored', loggedIn: true, models: [{ id: 'stored-model' }] }]);
  const settled = await result;
  assert.equal(settled.status, 201);
  assert.equal(r.opened.length, 1);
  assert.equal(r.opened[0].pi.provider, 'anthropic', 'the template config, not the brain cleared mid-read');
  assert.equal(r.opened[0].pi.model, 'claude-x');
});

test('a main window whose workspace is locked during the login read reports the lock instead of opening', async () => {
  const stored = { runner: 'pi', provider: 'stored', model: 'stored-model', permissions: 'never' };
  const workspaces = [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws', brain: stored }];
  let answer;
  const service = brainService(workspaces);
  // The real service reads brain.runner here; a workspace whose brain was
  // cleared mid-read is exactly the null it must not be handed.
  service.loggedOutError = (brain) => {
    if (!brain) throw new TypeError("Cannot read properties of null (reading 'runner')");
    return null;
  };
  service.openingLogins = () => new Promise((resolve) => { answer = resolve; });
  const r = rig({ workspaces, workspaceBrain: service, realQueue: true });
  const result = r.opening.openMain({ workspaceId: 'ws' });
  await new Promise((resolve) => setImmediate(resolve));
  // Roster commits replace rows rather than mutate them, so the object read
  // before the await never learns about the lock.
  workspaces[0] = { ...workspaces[0], mouse: { id: 'mouse', displayName: '阿福' } };
  r.rows.push({ id: 'mouse', workspace: 'ws', displayName: '阿福', transport: 'local', runner: 'pi',
    pi: { provider: 'anthropic', model: 'claude-x', sessionDir: '/tmp/window-opening-race/mouse' } });
  answer([{ id: 'stored', loggedIn: true, models: [{ id: 'stored-model' }] }]);
  const settled = await result;
  assert.equal(settled.status, 409);
  assert.equal(settled.code, 'locked_workspace_occupied');
  assert.equal(r.opened.length, 0, 'the commit must read the lock that arrived during the login read');
});

test('a companion main window with a sibling answers the live one; a named main still wins', () => {
  const r = rig({
    roster: [
      { id: 'comp-a', workspace: 'companion', displayName: 'A', transport: 'local' },
      { id: 'comp-b', workspace: 'companion', displayName: 'B', transport: 'local' },
      { id: 'comp-side', workspace: 'companion', displayName: 'S', transport: 'local',
        side: { parent: 'comp-a', branch: 'b', parentThread: 't', collected: false } },
    ],
    workspaces: [{ id: 'companion', displayName: 'Companion', workDir: '/tmp/companion', companion: true }],
    activeCompanionWindow: windows => windows.find(window => window.id === 'comp-b') || null,
  });
  assert.equal(r.opening.fallbackWindow('companion'), 'comp-b');
  assert.equal(r.opening.fallbackWindow('companion', 'comp-a'), 'comp-a');
});
