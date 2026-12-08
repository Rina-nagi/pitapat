'use strict';

// test/side-collect-report.test.js — the collect report reaching the main
// window. The first suite fakes the side:collect 'end' event with a tiny rig;
// the last two tests drive a real createSideWindows.collect() end to end,
// one per build (local store, home bridge).

const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { createRosterStore } = require('../src/lib/roster-store');
const { createSideCollectReport, logKey } = require('../src/lib/side-collect-report');
const { createSideThreads } = require('../src/lib/side-threads');
const { createSideWindows, sideDisplayName } = require('../src/lib/side-window');
const { createThreadAsks } = require('../src/lib/thread-asks');
const { buildIdentity } = require('../src/lib/identity');
const { expandTilde } = require('../src/config');
const { buildWindowEntry } = require('../src/lib/window-entry');
const { createThread } = require('../src/lib/thread-create');
const { open } = require('../src/db');
const { ensure } = require('../src/lib/schema-metadata');
require('./clean-caller-env');

const PARENT_THREAD = '主线';
const THREAD_ORDERS = `/api/orders?brief=1&thread=${encodeURIComponent(PARENT_THREAD)}`;
const BRANCH = '阿福 · 主线';

function seed(db) {
  db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES (?,?,?,?,?,NULL,?,?,?,?)`).run(PARENT_THREAD, 'ws', 'building', '主', '', 'mousecrew', 'main', '', '');
  db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES (?,?,?,?,?,NULL,?,?,?,?)`).run(BRANCH, 'ws', 'building', '分', '', 'mousecrew', 'branch', PARENT_THREAD, '');
}

function seedOrder(db, { id, title, status, assignee = 'ws', thread = PARENT_THREAD, timeline = null }) {
  db.prepare(`INSERT INTO work_orders (id, title, status, assignee, thread, timeline)
    VALUES (?,?,?,?,?,?)`).run(id, title, status, assignee, thread, timeline);
}

function logLine(db, thread, what, who = 'ws', phase = 'building') {
  db.prepare('INSERT INTO thread_log (thread_name, who, what, phase) VALUES (?,?,?,?)').run(thread, who, what, phase);
}

function mergedTimeline(from = 'auditing') {
  return JSON.stringify([{ from, status: 'closed', actor: 'gate' }]);
}

function cancelledTimeline() {
  return JSON.stringify([{ from: 'assigned', status: 'closed', actor: 'planner', comment: '撤单：不做' }]);
}

function rig(t, { roster, workspaces, home = null, mainWindow = 'main-window',
  mainWorkspace = 'ws', mainProblem = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-report-'));
  cleanupDirs.push(dir);
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }, null, 2));

  const store = open(path.join(dir, 'test.db'));
  t.after(() => store.close());
  ensure(store.db);
  seed(store.db);

  const registry = new Map();
  const sent = [];
  const manager = Object.assign(new EventEmitter(), {
    get: (id) => registry.get(id) || null,
    list: () => [...registry.values()],
    add(cfg) { if (registry.has(cfg.id)) return false; registry.set(cfg.id, cfg); return true; },
    rename(id, cfg) {
      const old = registry.get(id);
      if (!old) return false;
      if (old._rt) cfg._rt = old._rt;
      registry.set(id, cfg);
      return true;
    },
    runtime: (id) => registry.get(id)?._rt || null,
    sendBackgroundMessage(id, message, opts) {
      sent.push({ id, message, opts });
      return Promise.resolve({ text: '' });
    },
    _sent: sent,
    _setRuntime(id, rt) {
      registry.get(id)._rt = { state: 'idle', proc: {}, currentJob: null,
        backgroundTaskCount: () => 0, _backgroundWakePending: false, _backgroundTurn: null,
        _claudeFollowupsPending: [], ...rt };
    },
  });
  for (const agent of roster || []) registry.set(agent.id, agent);

  const identity = buildIdentity([...registry.values()], workspaces || []);
  const workspace = { refresh() {} };
  const config = { workspaces: JSON.parse(JSON.stringify(workspaces || [])) };
  const rosterStore = createRosterStore({ manager, identity, workspace, config, roster, agentsFile });
  const patchRow = (id, mutate) => {
    const next = rosterStore.roster.map((agent) => (agent.id === id ? mutate({ ...agent }) : agent));
    rosterStore.commitRoster(next, rosterStore.workspaces, (agents) => {
      manager.rename(id, agents.find((agent) => agent.id === id));
    });
  };

  const logs = [];
  const say = (text) => logs.push(text);
  const logbook = { append: (e) => logs.push(e.text) };

  const homeRequests = [];
  const homeBridge = home ? {
    threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    async requestData(method, endpoint, body) {
      homeRequests.push({ method, endpoint, body });
      return home(method, endpoint, body);
    },
  } : null;

  const mainAgent = {
    resolve: () => ({
      workspace: mainWorkspace,
      window: mainProblem ? null : mainWindow,
      problem: mainProblem,
      agent: registry.get(mainWindow) || null,
    }),
  };

  return { store, manager, rosterStore, identity, homeBridge, sent, logs, say, logbook,
    mainAgent, agentsFile, dir, homeRequests, patchRow };
}

const PARENT = {
  id: 'main-window', displayName: '阿福', workspace: 'ws', transport: 'local',
  runner: 'pi', permissions: 'never', model: 'gpt-5', effort: 'high',
  contextLimit: 150_000, autoWash: { enabled: true, by: 'tokens', limit: 200_000 },
  idleTimeoutMs: 30_000, repos: ['app'],
  pi: { provider: 'anthropic', model: 'claude-x', env: {}, command: ['pi-custom'],
    extensions: ['ext-a'], args: ['--flag'],
    sessionDir: '/tmp/w/.mousecrew/sessions/main-window' },
  homeIdentity: { id: 'tester', aliases: ['阿福'] },
};

function sideEntry(overrides = {}) {
  return {
    id: 'side-1', displayName: '阿福 · 主线', workspace: 'ws', transport: 'local',
    runner: 'pi', permissions: 'never', model: 'gpt-5', effort: 'high',
    contextLimit: 150_000, idleTimeoutMs: 30_000, repos: ['app'],
    homeIdentity: { id: 'tester-sside1', aliases: ['阿福 · 主线'] },
    side: { parent: 'main-window', branch: BRANCH, parentThread: PARENT_THREAD, collected: true },
    ...overrides,
  };
}

async function flush() {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('merged orders and tagged lines reach the main window; cancelled close does not count', async (t) => {
  const r = rig(t, { roster: [PARENT, sideEntry()], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  seedOrder(r.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline() });
  seedOrder(r.store.db, { id: 'APP-2', title: '要重启的', status: 'pending_restart' });
  seedOrder(r.store.db, { id: 'APP-3', title: '撤掉的', status: 'closed', timeline: cancelledTimeline() });
  seedOrder(r.store.db, { id: 'APP-4', title: '别人的', status: 'closed', assignee: 'otherws', timeline: mergedTimeline() });
  seedOrder(r.store.db, { id: 'APP-5', title: '还在途的', status: 'in_progress', assignee: 'otherws' });
  logLine(r.store.db, BRANCH, '【意图改动】把 X 改成 Y');
  logLine(r.store.db, BRANCH, '【经验】跑测试要加 --secs');
  logLine(r.store.db, BRANCH, '普通的日志不带标注');

  createSideCollectReport({ manager: r.manager, threads: createSideThreads({ store: r.store }),
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();

  assert.equal(r.sent.length, 1);
  const msg = r.sent[0];
  assert.equal(msg.id, 'main-window');
  assert.equal(msg.opts.showReply, true);
  assert.equal(msg.opts.caller, 'side-collect-report');
  assert.ok(msg.message.startsWith('【壳子报的，不是 阿福 · 主线 自己说的】'));
  assert.ok(msg.message.includes(`分支「${BRANCH}」`));
  assert.ok(msg.message.includes(`主线「${PARENT_THREAD}」`));
  assert.ok(msg.message.includes('APP-1｜第一张'));
  assert.ok(msg.message.includes('APP-2｜要重启的'));
  assert.ok(!msg.message.includes('APP-3'), 'cancelled close is not a merge');
  assert.ok(msg.message.includes('APP-4｜别人的'),
    "the whole line's batch: a merged order assigned to another mouse is reported too");
  assert.ok(!msg.message.includes('APP-5'), 'an order still in flight is not a merge');
  const restartSection = msg.message.split('其中要她重开 App 才生效的：')[1].split('- 这条线还挂着的待拍板')[0];
  assert.ok(restartSection.includes('APP-2｜要重启的'), 'the restart section names the pending_restart order');
  assert.ok(!restartSection.includes('APP-1'), 'a plain closed order does not land in the restart section');
  assert.ok(msg.message.includes('- 这条线还挂着的待拍板：\n  ·（没有）'),
    'the asks section always appears, empty as （没有）');
  assert.ok(msg.message.includes('【意图改动】把 X 改成 Y'));
  assert.ok(msg.message.includes('【经验】跑测试要加 --secs'));
  assert.ok(!msg.message.includes('普通的日志'));
  // The two unused tags still get a section saying 没有.
  assert.ok(msg.message.includes('【bug 修复】\n    （没有）'));
  assert.ok(msg.message.includes('【规矩】\n    （没有）'));

  const row = r.rosterStore.roster.find((a) => a.id === 'side-1');
  // Terminal orders are remembered (closed or merged) regardless of
  // assignee; in-flight orders are not. Log lines are fingerprints only.
  assert.deepEqual(row.side.reported.orders.sort(), ['APP-1', 'APP-2', 'APP-3', 'APP-4']);
  assert.ok(!row.side.reported.orders.includes('APP-5'), 'in-flight stays unmarked so its later merge still lands');
  assert.equal(row.side.reported.logs.length, 2);
  assert.ok(row.side.reported.logs.every((key) => /^[0-9a-f]{16}$/.test(key)),
    'roster rows hold fingerprints, not raw lines');
});

for (const next of ['  更新日用树\n再派下一张（不要删这行）  ', '']) {
  test(`collect report carries its own branch next verbatim: ${next ? 'written' : 'empty'}`, async t => {
    const r = rig(t, { roster: [PARENT, sideEntry()], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
    seedOrder(r.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline() });
    r.store.db.prepare('UPDATE threads SET next=? WHERE name=?').run(next, BRANCH);
    r.store.db.prepare('UPDATE threads SET next=? WHERE name=?').run('这不是本副窗的下一步', PARENT_THREAD);
    createSideCollectReport({ manager: r.manager, threads: createSideThreads({ store: r.store }),
      mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });
    r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
    await flush();
    assert.equal(r.sent.length, 1);
    assert.ok(r.sent[0].message.includes(`- 分支线的「下一步」（原文）：\n${next || '（没写）'}`));
    assert.ok(!r.sent[0].message.includes('这不是本副窗的下一步'));
  });
}

test('collect report says unreadable when its own branch read fails', async t => {
  const r = rig(t, { roster: [PARENT, sideEntry()], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  seedOrder(r.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline() });
  const threads = createSideThreads({ store: r.store });
  const read = threads.getThreadWithDiscussion;
  threads.getThreadWithDiscussion = async name => {
    if (name === BRANCH) throw new Error('branch down');
    return read(name);
  };
  createSideCollectReport({ manager: r.manager, threads,
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  assert.equal(r.sent.length, 1);
  assert.ok(r.sent[0].message.includes('- 分支线的「下一步」（原文）：\n读不到'));
  assert.ok(r.sent[0].message.includes('APP-1｜第一张'));
});

test('nothing new after a resume means no report; new merge and new tag are listed only', async (t) => {
  const r = rig(t, { roster: [PARENT, sideEntry()], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  seedOrder(r.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline() });
  logLine(r.store.db, BRANCH, '【经验】第一条');

  createSideCollectReport({ manager: r.manager, threads: createSideThreads({ store: r.store }),
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  assert.equal(r.sent.length, 1);

  // Resumed (collected flips back to false), nothing new, collected again.
  r.patchRow('side-1', (a) => ({ ...a, side: { ...a.side, collected: false } }));
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  assert.equal(r.sent.length, 1, 'collected===false means the collect did not land');

  r.patchRow('side-1', (a) => ({ ...a, side: { ...a.side, collected: true } }));
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  assert.equal(r.sent.length, 1, 'nothing new → no report');

  // One new merged order + one new tagged line → only the new bits.
  seedOrder(r.store.db, { id: 'APP-9', title: '后来合的', status: 'closed', timeline: mergedTimeline() });
  logLine(r.store.db, BRANCH, '【规矩】新规矩一条');
  r.patchRow('side-1', (a) => ({ ...a, side: { ...a.side, collected: false } }));
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  r.patchRow('side-1', (a) => ({ ...a, side: { ...a.side, collected: true } }));
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();

  assert.equal(r.sent.length, 2);
  const msg = r.sent[1].message;
  assert.ok(msg.includes('APP-9｜后来合的'));
  assert.ok(!msg.includes('APP-1'), 'already-reported order stays out');
  assert.ok(msg.includes('【规矩】新规矩一条'));
  assert.ok(!msg.includes('【经验】第一条'), 'already-reported line stays out');
  assert.ok(msg.includes('- 其中要她重开 App 才生效的：\n  ·（没有）'),
    'the restart section always appears, empty as （没有）');
});

test('tags on the main thread and every branch report, each labelled with its line', async (t) => {
  const r = rig(t, { roster: [PARENT, sideEntry()], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  const OTHER_BRANCH = '别的鼠 · 主线';
  r.store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES (?,?,?,?,?,NULL,?,?,?,?)`).run(OTHER_BRANCH, 'otherws', 'building', '分', '', 'mousecrew', 'branch', PARENT_THREAD, '');
  logLine(r.store.db, PARENT_THREAD, '【bug 修复】主线上修的');
  logLine(r.store.db, OTHER_BRANCH, '【规矩】别鼠分支上写的');
  logLine(r.store.db, BRANCH, '【经验】本副窗这条');
  r.store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('不关这条线的别的线','x','building','','',NULL,'x','main','','')`).run();
  logLine(r.store.db, '不关这条线的别的线', '【经验】别线的不能进');
  seedOrder(r.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline(), assignee: 'otherws' });

  createSideCollectReport({ manager: r.manager, threads: createSideThreads({ store: r.store }),
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();

  assert.equal(r.sent.length, 1);
  const msg = r.sent[0].message;
  assert.ok(msg.includes(`·（${PARENT_THREAD}）【bug 修复】主线上修的`));
  assert.ok(msg.includes(`·（${OTHER_BRANCH}）【规矩】别鼠分支上写的`));
  assert.ok(msg.includes(`·（${BRANCH}）【经验】本副窗这条`));
  assert.ok(!msg.includes('别线的不能进'), 'threads outside this line are never read');
  assert.ok(msg.includes('APP-1｜第一张'), "another mouse's merged order on this line is the batch too");

  // A second collect with nothing new: none of the three lines re-report.
  r.patchRow('side-1', (a) => ({ ...a, side: { ...a.side, collected: false } }));
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  r.patchRow('side-1', (a) => ({ ...a, side: { ...a.side, collected: true } }));
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  assert.equal(r.sent.length, 1, 'every line on the thread was marked reported');
});

test('the own branch listed as archived contributes nothing — same rule as other branches', async (t) => {
  const homeData = {
    thread: {
      name: PARENT_THREAD, status: 'building', project: 'mousecrew',
      log: [{ who: 'tester', date: '2026-11-06', what: '【经验】主线上的' }],
      branches: [{ thread: BRANCH, status: 'archived', holder: 'x', progress: '' }],
      asks: [],
    },
    branch: {
      name: BRANCH, status: 'archived', kind: 'branch', parent: PARENT_THREAD,
      log: [{ who: 'tester', date: '2026-11-06', what: '【经验】归档分支的旧行' }],
      asks: [{ id: 3, thread: BRANCH, text: '归档分支上没收的', state: 'open' }],
    },
    orders: [{ id: 'APP-1', title: '合上的', status: 'closed', assignee: 'tester',
      timeline: [{ from: 'auditing', status: 'closed', actor: 'gate' }] }],
  };
  const r = sideRig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w', homeIdentity: { id: 'tester', aliases: ['阿福'] } }],
    home: (method, endpoint) => {
      if (endpoint.startsWith('/api/threads/')) {
        const name = decodeURIComponent(endpoint.slice('/api/threads/'.length).split('?')[0]);
        return name === BRANCH ? homeData.branch : homeData.thread;
      }
      if (endpoint === THREAD_ORDERS) {
        return homeData.orders.map(({ id, title, status, assignee }) => ({ id, title, status, assignee, thread: PARENT_THREAD }));
      }
      if (endpoint.startsWith('/api/orders/')) {
        const id = decodeURIComponent(endpoint.slice('/api/orders/'.length));
        return { data: homeData.orders.find((order) => order.id === id) };
      }
      throw new Error(`unexpected home request ${method} ${endpoint}`);
    },
  });
  createSideCollectReport({ manager: r.manager, threads: r.sides.threads,
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });

  const opened = await openSide(r);
  r.manager._setRuntime(opened.id, { status: () => ({ context: { tokens: 10_000 }, compactions: 0 }), stop() {} });
  await r.sides.collect(opened.id);
  await flush();

  const report = r.sent.find((m) => m.id === 'main-window' && m.opts.caller === 'side-collect-report');
  assert.ok(report, 'the main window received the report');
  assert.ok(report.message.includes('【经验】主线上的'));
  assert.ok(!report.message.includes('归档分支的旧行'),
    "an archived own branch is not read back in through the fallback");
  assert.ok(!report.message.includes('归档分支上没收的'),
    'its asks stay out with the branch');
});

test('a home reply without branches never enumerates the local store', async (t) => {
  const homeData = {
    thread: {
      name: PARENT_THREAD, kind: 'main', status: 'building', project: 'mousecrew',
      log: [{ who: 'tester', date: '2026-11-06', what: '【经验】主线上的' }],
      // Deliberately no `branches` field: an older home server shape.
      asks: [],
    },
    orders: [{ id: 'APP-1', title: '合上的', status: 'closed', assignee: 'tester',
      timeline: [{ from: 'auditing', status: 'closed', actor: 'gate' }] }],
  };
  const r = sideRig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w', homeIdentity: { id: 'tester', aliases: ['阿福'] } }],
    home: (method, endpoint) => {
      if (endpoint.startsWith('/api/threads/')) {
        const name = decodeURIComponent(endpoint.slice('/api/threads/'.length).split('?')[0]);
        if (name !== PARENT_THREAD) {
          return { name, kind: 'branch', status: 'building', parent: PARENT_THREAD, log: [], asks: [] };
        }
        return homeData.thread;
      }
      if (endpoint === THREAD_ORDERS) {
        return homeData.orders.map(({ id, title, status, assignee }) => ({ id, title, status, assignee, thread: PARENT_THREAD }));
      }
      if (endpoint.startsWith('/api/orders/')) {
        const id = decodeURIComponent(endpoint.slice('/api/orders/'.length));
        return { data: homeData.orders.find((order) => order.id === id) };
      }
      throw new Error(`unexpected home request ${method} ${endpoint}`);
    },
  });
  // The local store knows a second, unarchived branch the home reply never
  // mentioned. A home build must not enumerate the local store to find it —
  // branch enumeration over the local board is the generic build's path.
  const LOCAL_BRANCH = '本机枚举出的分支';
  r.store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES (?,?,?,?,?,NULL,?,?,?,?)`).run(LOCAL_BRANCH, 'ws', 'building', '分', '', 'mousecrew', 'branch', PARENT_THREAD, '');
  logLine(r.store.db, LOCAL_BRANCH, '【经验】本机枚举出的');
  createSideCollectReport({ manager: r.manager, threads: r.sides.threads,
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });

  const opened = await openSide(r);
  r.manager._setRuntime(opened.id, { status: () => ({ context: { tokens: 10_000 }, compactions: 0 }), stop() {} });
  await r.sides.collect(opened.id);
  await flush();

  const report = r.sent.find((m) => m.id === 'main-window' && m.opts.caller === 'side-collect-report');
  assert.ok(report, 'the main window received the report');
  assert.ok(!report.message.includes('本机枚举出的'),
    'a home build without a branches field does not enumerate the local store');
  assert.ok(!r.homeRequests.some((q) => decodeURIComponent(q.endpoint).includes(LOCAL_BRANCH)),
    'and no request is ever issued for a branch the home server did not list');
});

test('a home reply without asks never reads the local board — the field stays (没有)', async (t) => {
  const r = sideRig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w', homeIdentity: { id: 'tester', aliases: ['阿福'] } }],
    home: (method, endpoint) => {
      if (endpoint.startsWith('/api/threads/')) {
        // Deliberately no `asks` field on the reply: an older home server shape.
        return { name: PARENT_THREAD, status: 'building', project: 'mousecrew', log: [], branches: [] };
      }
      if (endpoint === THREAD_ORDERS) {
        return [{ id: 'APP-1', title: '合上的', status: 'closed', assignee: 'tester', thread: PARENT_THREAD }];
      }
      if (endpoint.startsWith('/api/orders/')) {
        return { data: { id: 'APP-1', title: '合上的', status: 'closed', assignee: 'tester',
          timeline: [{ from: 'auditing', status: 'closed', actor: 'gate' }] } };
      }
      throw new Error(`unexpected home request ${method} ${endpoint}`);
    },
  });
  createThreadAsks({ store: r.store });
  r.store.db.prepare(`INSERT INTO thread_asks (thread, text, asked_by, asked_at, asked_at_estimated, order_id, state)
    VALUES (?, '本机库里的没收件', 'tester', '2026-11-06T00:00:00+08:00', 0, NULL, 'open')`).run(PARENT_THREAD);
  createSideCollectReport({ manager: r.manager, threads: r.sides.threads,
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });

  const opened = await openSide(r);
  r.manager._setRuntime(opened.id, { status: () => ({ context: { tokens: 10_000 }, compactions: 0 }), stop() {} });
  await r.sides.collect(opened.id);
  await flush();

  const report = r.sent.find((m) => m.id === 'main-window' && m.opts.caller === 'side-collect-report');
  assert.ok(report, 'the main window received the report');
  const asksSection = report.message.split('- 这条线还挂着的待拍板：')[1].split('- 这一批线上新写的标注：')[0];
  assert.ok(asksSection.includes('（没有）'),
    'a home build whose reply lacks asks writes (没有), it does not fall back to the local board');
  assert.ok(!asksSection.includes('本机库里的没收件'),
    'the local board is only for the generic build');
});

test('a still-discussing main thread reads once and a generic ask board feeds the asks section', async (t) => {
  const r = rig(t, { roster: [PARENT, sideEntry({ side: {
    parent: 'main-window', branch: PARENT_THREAD, parentThread: PARENT_THREAD, collected: true } })],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  r.store.db.prepare(`UPDATE threads SET status = 'discussing', kind = 'main' WHERE name = ?`).run(PARENT_THREAD);
  // A discussing thread has no branches at all — the rig seeded one for the
  // other tests, so drop it (it carries no logs, the FK stays clean).
  r.store.db.prepare(`DELETE FROM threads WHERE name = ?`).run(BRANCH);
  // Stand the ask board up the way the production build does, then seed one
  // ask on the line and one on another thread.
  createThreadAsks({ store: r.store });
  const ins = r.store.db.prepare(`INSERT INTO thread_asks (thread, text, asked_by, asked_at, asked_at_estimated, order_id, state)
    VALUES (?,?,?,?,0,NULL,?)`);
  ins.run(PARENT_THREAD, '这条线要不要做下去', 'side-1', '2026-11-06T01:00:00+08:00', 'open');
  ins.run(PARENT_THREAD, '已经收掉的', 'side-1', '2026-11-06T00:00:00+08:00', 'closed');
  r.store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('不关这条线的别的线','x','building','','',NULL,'x','main','','')`).run();
  ins.run('不关这条线的别的线', '别线的问题', 'x', '2026-11-06T00:00:00+08:00', 'open');
  logLine(r.store.db, PARENT_THREAD, '【规矩】讨论中写下的');

  const threads = createSideThreads({ store: r.store });
  const realRead = threads.getThreadWithDiscussion.bind(threads);
  const reads = [];
  threads.getThreadWithDiscussion = async (name) => { reads.push(name); return realRead(name); };
  createSideCollectReport({ manager: r.manager, threads,
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();

  assert.equal(r.sent.length, 1);
  const msg = r.sent[0].message;
  assert.deepEqual(reads, [PARENT_THREAD], 'a discussing thread is its own branch — one read, not two');
  assert.ok(msg.includes(`·（${PARENT_THREAD}）【规矩】讨论中写下的`));
  assert.ok(msg.includes(`#1｜「${PARENT_THREAD}」这条线要不要做下去`));
  assert.ok(!msg.includes('已经收掉的'), 'closed asks stay out');
  assert.ok(!msg.includes('别线的问题'), "another thread's asks stay out");
});

test('asks alone never trigger a report; with a new merge they list', async (t) => {
  const r = rig(t, { roster: [PARENT, sideEntry()], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  createThreadAsks({ store: r.store });
  r.store.db.prepare(`INSERT INTO thread_asks (thread, text, asked_by, asked_at, asked_at_estimated, order_id, state)
    VALUES (?,?,?,?,0,NULL,?)`).run(BRANCH, '等拍板这件', 'side-1', '2026-11-06T01:00:00+08:00', 'replied');

  createSideCollectReport({ manager: r.manager, threads: createSideThreads({ store: r.store }),
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  assert.equal(r.sent.length, 0, 'an ask with no new order or tag does not wake the main window');

  // Now a merge lands: the ask rides along, listed as it stands (not deduped
  // against reported batches — it ages out by closing, not by being seen).
  seedOrder(r.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline() });
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  assert.equal(r.sent.length, 1);
  assert.ok(r.sent[0].message.includes(`#1｜「${BRANCH}」等拍板这件`));
});

test('a fresh reporter instance over the same roster does not re-report', async (t) => {
  const r = rig(t, { roster: [PARENT, sideEntry()], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  seedOrder(r.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline() });
  logLine(r.store.db, BRANCH, '【经验】第一条');

  createSideCollectReport({ manager: r.manager, threads: createSideThreads({ store: r.store }),
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  assert.equal(r.sent.length, 1);

  // Simulate an App restart: a fresh reporter object over the same roster
  // (the file still carries side.reported).
  r.patchRow('side-1', (a) => ({ ...a, side: { ...a.side, collected: false } }));
  createSideCollectReport({ manager: r.manager, threads: createSideThreads({ store: r.store }),
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });
  r.patchRow('side-1', (a) => ({ ...a, side: { ...a.side, collected: true } }));
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  assert.equal(r.sent.length, 1, 'a restart must not re-report the same batch');
});

test('other workspaces, a missing main agent, and a non-local main window never deliver', async (t) => {
  const foreign = rig(t, {
    roster: [PARENT, sideEntry({ id: 'side-2', workspace: 'ws2' })],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }, { id: 'ws2', displayName: 'W2', workDir: '/tmp/w2' }],
    mainWorkspace: 'ws',
  });
  createSideCollectReport({ manager: foreign.manager, threads: createSideThreads({ store: foreign.store }),
    mainAgent: foreign.mainAgent, rosterStore: foreign.rosterStore, identity: foreign.identity, say: foreign.say });
  // The foreign side's own merged order would be reported without the
  // workspace gate — this is the mutant the contract names.
  seedOrder(foreign.store.db, { id: 'APP-1', title: '第一张', status: 'closed', assignee: 'ws2', timeline: mergedTimeline() });
  foreign.manager.emit('side:collect', { agent: 'side-2', phase: 'end' });
  await flush();
  assert.equal(foreign.sent.length, 0);

  const noMain = rig(t, {
    roster: [sideEntry()], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
    mainProblem: 'missing',
  });
  createSideCollectReport({ manager: noMain.manager, threads: createSideThreads({ store: noMain.store }),
    mainAgent: noMain.mainAgent, rosterStore: noMain.rosterStore, identity: noMain.identity, say: noMain.say });
  seedOrder(noMain.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline() });
  noMain.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  assert.equal(noMain.sent.length, 0);
  assert.ok(noMain.logs.some((l) => l.includes('主 agent')));

  const remoteMain = rig(t, {
    roster: [{ ...PARENT, transport: 'relay' }, sideEntry()],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
  });
  createSideCollectReport({ manager: remoteMain.manager, threads: createSideThreads({ store: remoteMain.store }),
    mainAgent: remoteMain.mainAgent, rosterStore: remoteMain.rosterStore, identity: remoteMain.identity, say: remoteMain.say });
  seedOrder(remoteMain.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline() });
  remoteMain.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  assert.equal(remoteMain.sent.length, 0);
  assert.ok(remoteMain.logs.some((l) => l.includes('主窗不在本机')));
});

test('report failures land in the logbook and never reach the collect path', async (t) => {
  const r = rig(t, { roster: [PARENT, sideEntry()], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  const broken = createSideThreads({ store: r.store });
  broken.threadOrders = async () => { throw new Error('orders unreadable'); };
  createSideCollectReport({ manager: r.manager, threads: broken,
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });
  let otherListenerHeard = false;
  r.manager.on('side:collect', ({ phase }) => { if (phase === 'end') otherListenerHeard = true; });
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  assert.equal(otherListenerHeard, true);
  assert.equal(r.sent.length, 0);
  assert.ok(r.logs.some((l) => l.includes('orders unreadable')));

  const r2 = rig(t, { roster: [PARENT, sideEntry()], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  seedOrder(r2.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline() });
  r2.manager.sendBackgroundMessage = () => { throw new Error('delivery exploded'); };
  createSideCollectReport({ manager: r2.manager, threads: createSideThreads({ store: r2.store }),
    mainAgent: r2.mainAgent, rosterStore: r2.rosterStore, identity: r2.identity, say: r2.say });
  r2.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  assert.ok(r2.logs.some((l) => l.includes('delivery exploded')));
  const row = r2.rosterStore.roster.find((a) => a.id === 'side-1');
  assert.equal(row.side.reported, undefined, 'a failed delivery is not marked reported');
});

test('a resume between delivery and the reported write is not overwritten', async (t) => {
  const r = rig(t, { roster: [PARENT, sideEntry()], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  seedOrder(r.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline() });
  r.manager.sendBackgroundMessage = (id, message, opts) => {
    // The side gets resumed (and grows a new branch) while the report turn is
    // still running — the reported write must mutate THIS row, not the stale
    // pre-resume copy.
    r.patchRow('side-1', (a) => ({ ...a, side: { ...a.side, collected: false, branch: '阿福 · 别的分支' } }));
    r.sent.push({ id, message, opts });
    return new Promise(() => {}); // never settles: the main window's turn is long
  };
  createSideCollectReport({ manager: r.manager, threads: createSideThreads({ store: r.store }),
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();

  const row = r.rosterStore.roster.find((a) => a.id === 'side-1');
  assert.equal(row.side.collected, false, 'the resume survived the reported write');
  assert.equal(row.side.branch, '阿福 · 别的分支');
  assert.ok(row.side.reported.orders.includes('APP-1'),
    'reported lands even while the turn is still running');

  // The resumed side collects again mid-turn: already reported, no re-report.
  r.patchRow('side-1', (a) => ({ ...a, side: { ...a.side, collected: true } }));
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();
  assert.equal(r.sent.length, 1, 'no second report for the same batch');
});

// ── end-to-end through a real collect() ────────────────────────────

function openSide(rigged, { workspaceId = 'ws', parentId = 'main-window', parentThread = PARENT_THREAD, branch = BRANCH } = {}) {
  return rigged.sides.open({ entry: (() => {
    const space = rigged.rosterStore.workspaces.find((item) => item.id === workspaceId);
    const parent = rigged.rosterStore.roster.find((agent) => agent.id === parentId);
    const id = crypto.randomUUID();
    const displayName = sideDisplayName(parent.displayName || parent.id, parentThread);
    const next = buildWindowEntry({ workspace: space, body: { displayName }, id });
    for (const key of Object.keys(parent)) {
      if (['id', 'displayName', 'aliases', 'workspace', 'side', 'pi', 'homeIdentity'].includes(key)) continue;
      next[key] = parent[key];
    }
    next.side = { parent: parentId, branch, parentThread, collected: false, resume: 'session' };
    next.idleShutdown = false;
    if (parent.pi) next.pi = { ...parent.pi,
      sessionDir: path.join(expandTilde(next.workDir || space.workDir), '.mousecrew', 'sessions', id) };
    if (parent.homeIdentity) next.homeIdentity = { id: `${parent.homeIdentity.id}-s${id.replaceAll('-', '').slice(0, 8)}`, aliases: [displayName] };
    return next;
  })() });
}

function sideRig(t, opts = {}) {
  const r = rig(t, opts);
  const timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h) };
  const projectRegistry = { find: (id) => ({ id }), records: () => [] };
  const sides = createSideWindows({
    manager: r.manager, rosterStore: r.rosterStore, store: r.store, homeBridge: r.homeBridge,
    logbook: r.logbook, timers, collectTimeoutMs: 50,
    createThread: (input) => createThread({ store: r.store, config: projectRegistry, input }),
  });
  return { ...r, sides };
}

test('real collect, generic build: the report lands on the main window', async (t) => {
  const r = sideRig(t, { roster: [PARENT], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  createSideCollectReport({ manager: r.manager, threads: r.sides.threads,
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });
  seedOrder(r.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline() });
  logLine(r.store.db, BRANCH, '【规矩】收窗前要记下一步');
  // A line written while the thread was still discussing: the thread then
  // promoted, folding this row under phase='discussing' — it must still land.
  logLine(r.store.db, BRANCH, '【意图改动】讨论期定下来的', 'ws', 'discussing');

  const opened = await openSide(r);
  assert.equal(opened.status, 201);
  r.manager._setRuntime(opened.id, { status: () => ({ context: { tokens: 10_000 }, compactions: 0 }), stop() {} });

  const others = [];
  r.manager.on('side:collect', ({ phase }) => { if (phase === 'end') others.push('end'); });
  await r.sides.collect(opened.id);
  await flush();

  const raw = r.rosterStore.roster.find((a) => a.id === opened.id);
  assert.equal(raw.side.collected, true);
  assert.equal(others.length, 1, 'the collect still emits its end event once');
  const report = r.sent.find((m) => m.id === 'main-window' && m.opts.caller === 'side-collect-report');
  assert.ok(report, 'the main window received the report');
  assert.ok(report.message.includes('APP-1｜第一张'));
  assert.ok(report.message.includes('【规矩】收窗前要记下一步'));
  assert.ok(report.message.includes('【意图改动】讨论期定下来的'), 'discussion-phase lines read locally too');
});

test('real collect, home build: report reads orders and tags over the home bridge', async (t) => {
  const homeData = {
    thread: {
      name: PARENT_THREAD, status: 'building', project: 'mousecrew',
      log: [{ who: 'tester', date: '2026-11-06', what: '【规矩】写在主线上的' }],
      orders: [], plan: [],
      // The real server answers the main thread with its branches (name
      // under `thread`) and its unclosed asks.
      branches: [
        { thread: BRANCH, status: 'building', holder: 'x', progress: '' },
        { name: '旧分支 · 归档的', status: 'archived', holder: 'x', progress: '' },
      ],
      asks: [{ id: 7, thread: PARENT_THREAD, text: '线上这个要不要做？', state: 'open' }],
    },
    branch: {
      name: BRANCH, status: 'building', kind: 'branch', parent: PARENT_THREAD,
      log: [{ who: 'tester', date: '2026-11-06', what: '【经验】家里那条经验' }],
      discussion_log: [{ who: 'tester', date: '2026-11-05', what: '【经验】讨论期就写下的' }],
      asks: [{ id: 9, thread: BRANCH, text: '分支上那个先等等\n第二行不算标题', state: 'replied' }],
    },
    archivedBranch: {
      name: '旧分支 · 归档的', status: 'archived', kind: 'branch', parent: PARENT_THREAD,
      log: [{ who: 'tester', date: '2026-11-06', what: '【经验】归档分支的不该出现' }],
      asks: [{ id: 11, thread: '旧分支 · 归档的', text: '归档的不该列出', state: 'open' }],
    },
    orders: [
      { id: 'APP-1', title: '合上的', status: 'closed', assignee: 'tester',
        timeline: [{ from: 'auditing', status: 'closed', actor: 'gate' }] },
      { id: 'APP-2', title: '撤掉的', status: 'closed', assignee: 'tester',
        timeline: [{ from: 'assigned', status: 'closed', actor: 'planner', cancelled: true }] },
    ],
  };
  const r = sideRig(t, {
    roster: [PARENT],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w', homeIdentity: { id: 'tester', aliases: ['阿福'] } }],
    home: (method, endpoint) => {
      if (endpoint.startsWith('/api/threads/')) {
        const [namePart, query] = endpoint.slice('/api/threads/'.length).split('?');
        const name = decodeURIComponent(namePart);
        const row = name === BRANCH ? homeData.branch
          : name === homeData.archivedBranch.name ? homeData.archivedBranch : homeData.thread;
        if (method === 'patch') return { ok: true };
        // The real server folds discussion-period lines out of the row unless
        // the caller asks for them (依据 #6449 / C-002).
        if (query === 'discussion=1') return row;
        const { discussion_log: _folded, ...withoutDiscussion } = row;
        return withoutDiscussion;
      }
      if (endpoint === THREAD_ORDERS) {
        return homeData.orders.map(({ id, title, status, assignee }) => ({ id, title, status, assignee, thread: PARENT_THREAD }));
      }
      if (endpoint.startsWith('/api/orders/')) {
        const id = decodeURIComponent(endpoint.slice('/api/orders/'.length));
        return { data: homeData.orders.find((order) => order.id === id) };
      }
      throw new Error(`unexpected home request ${method} ${endpoint}`);
    },
  });
  createSideCollectReport({ manager: r.manager, threads: r.sides.threads,
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });

  const opened = await openSide(r);
  assert.equal(opened.status, 201);
  r.manager._setRuntime(opened.id, { status: () => ({ context: { tokens: 10_000 }, compactions: 0 }), stop() {} });
  await r.sides.collect(opened.id);
  await flush();

  const report = r.sent.find((m) => m.id === 'main-window' && m.opts.caller === 'side-collect-report');
  assert.ok(report, 'the main window received the report');
  assert.ok(report.message.includes('APP-1｜合上的'));
  assert.ok(!report.message.includes('APP-2'), 'cancelled close is not a merge');
  assert.ok(report.message.includes('【经验】家里那条经验'));
  assert.ok(report.message.includes('【经验】讨论期就写下的'), 'folded discussion lines still belong to the batch');
  // The whole line's batch now: the main thread's own tag reports too, each
  // line labelled with the thread it was written on.
  assert.ok(report.message.includes(`·（${PARENT_THREAD}）【规矩】写在主线上的`),
    'main-thread tags belong to the batch, labelled with their line');
  assert.ok(report.message.includes(`·（${BRANCH}）【经验】家里那条经验`));
  assert.ok(!report.message.includes('归档分支的不该出现'), 'archived branches stay out');
  // The asks section lists unclosed asks from the home replies — main and
  // branch both — as they stand now.
  const asksSection = report.message.split('- 这条线还挂着的待拍板：')[1].split('- 这一批线上新写的标注')[0];
  assert.ok(asksSection.includes(`#7｜「${PARENT_THREAD}」线上这个要不要做？`));
  assert.ok(asksSection.includes(`#9｜「${BRANCH}」分支上那个先等等`),
    'ask text lands one-lined');
  assert.ok(!asksSection.includes('#11'), 'asks on archived branches stay out');
  // From every GET — not just this thread's — find the discussion=1 reads:
  // exactly the main thread plus every unarchived branch, each once. A
  // foreign thread's folded lines would show up as an extra read here.
  const discussionReads = r.homeRequests.filter((req) => req.method === 'get'
    && req.endpoint.includes('?discussion=1'));
  assert.deepEqual(discussionReads, [
    { method: 'get', endpoint: `/api/threads/${encodeURIComponent(PARENT_THREAD)}?discussion=1`, body: undefined },
    { method: 'get', endpoint: `/api/threads/${encodeURIComponent(BRANCH)}?discussion=1`, body: undefined },
  ], 'the main thread and each unarchived branch read once — nothing foreign');
  assert.equal(logKey({ date: '2026-11-06', what: 'x' }) === logKey({ date: '2026-11-06', what: 'x' }), true);
});

test('two collects while the first report is still reading produce one report and a union mark', async (t) => {
  const r = rig(t, { roster: [PARENT, sideEntry()], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  seedOrder(r.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline() });
  seedOrder(r.store.db, { id: 'APP-2', title: '第二张', status: 'closed', timeline: mergedTimeline() });
  const threads = createSideThreads({ store: r.store });
  const realOrders = threads.threadOrders;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let gated = true;
  threads.threadOrders = async (name) => { const rows = await realOrders(name); if (gated) await gate; return rows; };
  createSideCollectReport({ manager: r.manager, threads,
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });

  // First collect: the report blocks inside its order read (a slow home fetch).
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush(3);
  // Resume and collect again before the first report has read — the second
  // end queues behind it instead of racing the same stale snapshot. The
  // resumed row carries a different prior batch (APP-0) that a snapshot
  // write-back would silently lose.
  r.patchRow('side-1', (a) => ({ ...a, side: { ...a.side, collected: false } }));
  r.patchRow('side-1', (a) => ({ ...a, side: { ...a.side, collected: true,
    reported: { orders: ['APP-0'], logs: ['f'.repeat(16)] } } }));
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  gated = false; release();
  await flush();

  assert.equal(r.sent.length, 1, 'one batch, one report — the second collect saw it already reported');
  const row = r.rosterStore.roster.find((a) => a.id === 'side-1');
  assert.deepEqual(row.side.reported.orders.sort(), ['APP-0', 'APP-1', 'APP-2'],
    'the written reported is the union, never an older snapshot written back');
  assert.deepEqual(row.side.reported.logs.sort(), ['f'.repeat(16)],
    'the prior log marks survive too');

  // Resume once more with nothing new: no send, and the prior mark is
  // still not overwritten.
  r.patchRow('side-1', (a) => ({ ...a, side: { ...a.side, collected: false } }));
  r.patchRow('side-1', (a) => ({ ...a, side: { ...a.side, collected: true } }));
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();

  assert.equal(r.sent.length, 1, 'nothing new → no report');
  const after = r.rosterStore.roster.find((a) => a.id === 'side-1');
  assert.deepEqual(after.side.reported.orders.sort(), ['APP-0', 'APP-1', 'APP-2'],
    'the older reported mark is still there');
});

test('a resolved "main window" that is itself a side window never receives the report', async (t) => {
  const r = rig(t, {
    roster: [sideEntry(), sideEntry({ id: 'side-2', collected: false })],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }],
    mainWindow: 'side-2',
  });
  createSideCollectReport({ manager: r.manager, threads: createSideThreads({ store: r.store }),
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });
  seedOrder(r.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline() });
  r.manager.emit('side:collect', { agent: 'side-1', phase: 'end' });
  await flush();

  assert.equal(r.sent.length, 0, 'the report never wakes a side window as if it were the main window');
  assert.ok(r.logs.some((l) => l.includes('挑出来的是副窗')));
  const row = r.rosterStore.roster.find((a) => a.id === 'side-1');
  assert.equal(row.side.reported, undefined, 'not delivered → not marked, a later real main window still gets it');
});

test('real collect: a report read failure still finishes the collect and logs one line', async (t) => {
  const r = sideRig(t, { roster: [PARENT], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  const threads = { ...r.sides.threads,
    threadOrders: async () => { throw new Error('orders unreadable'); } };
  createSideCollectReport({ manager: r.manager, threads,
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });

  const opened = await openSide(r);
  r.manager._setRuntime(opened.id, { status: () => ({ context: { tokens: 10_000 }, compactions: 0 }), stop() {} });
  const others = [];
  r.manager.on('side:collect', ({ phase }) => { if (phase === 'end') others.push('end'); });
  await r.sides.collect(opened.id);
  await flush();

  const row = r.rosterStore.roster.find((a) => a.id === opened.id);
  assert.equal(row.side.collected, true, 'the collect itself still lands');
  assert.equal(others.length, 1, 'other end listeners still hear it');
  assert.equal(r.sent.filter((m) => m.opts?.caller === 'side-collect-report').length, 0);
  assert.ok(r.logs.some((l) => l.includes('orders unreadable')));
  assert.equal(row.side.reported, undefined);
});

test('real collect: a delivery failure still finishes the collect and marks nothing reported', async (t) => {
  const r = sideRig(t, { roster: [PARENT], workspaces: [{ id: 'ws', displayName: 'W', workDir: '/tmp/w' }] });
  seedOrder(r.store.db, { id: 'APP-1', title: '第一张', status: 'closed', timeline: mergedTimeline() });
  createSideCollectReport({ manager: r.manager, threads: r.sides.threads,
    mainAgent: r.mainAgent, rosterStore: r.rosterStore, identity: r.identity, say: r.say });
  const realSend = r.manager.sendBackgroundMessage.bind(r.manager);
  r.manager.sendBackgroundMessage = (id, message, opts) => {
    if (opts?.caller === 'side-collect-report') throw new Error('delivery exploded');
    return realSend(id, message, opts);
  };

  const opened = await openSide(r);
  r.manager._setRuntime(opened.id, { status: () => ({ context: { tokens: 10_000 }, compactions: 0 }), stop() {} });
  const others = [];
  r.manager.on('side:collect', ({ phase }) => { if (phase === 'end') others.push('end'); });
  await r.sides.collect(opened.id);
  await flush();

  const row = r.rosterStore.roster.find((a) => a.id === opened.id);
  assert.equal(row.side.collected, true, 'the collect itself still lands');
  assert.equal(others.length, 1, 'other end listeners still hear it');
  assert.ok(r.logs.some((l) => l.includes('delivery exploded')));
  assert.equal(row.side.reported, undefined, 'a failed delivery is not marked reported');
});
