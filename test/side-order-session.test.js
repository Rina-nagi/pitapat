'use strict';

// The full contract chain, real modules end to end: an order message routes
// through side-dispatch → side-queue → real createSideWindows.open → real
// AgentManager.sendBackgroundMessage → real AgentRuntime (fake process only)
// → real SessionLedger → the session_*.json file. The only stand-ins are the
// child process (an EventEmitter speaking the Claude wire protocol) and the
// roster/threads DB — every naming step between is production code.

const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFakeProcess: fakeProcess } = require('./fixtures/pi-fixture');
const { open } = require('../src/db');
const { ensure } = require('../src/lib/schema-metadata');
const { createThread } = require('../src/lib/thread-create');
const { createRosterStore } = require('../src/lib/roster-store');
const { createSideWindows } = require('../src/lib/side-window');
const { createSideQueue } = require('../src/lib/side-queue');
const { createSideDispatch } = require('../src/lib/side-dispatch');
const { createWindowOpening } = require('../src/lib/window-opening');
const { AgentManager } = require('../src/lib/agent-manager');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { createDispatcher } = require('../src/lib/dispatch');
const { buildIdentity } = require('../src/lib/identity');
const { WorkspaceRules } = require('../src/lib/workspace');
const { normalizeAgent } = require('../src/config');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');

const flush = () => new Promise((r) => setImmediate(r));

function rig(t, { roster, workspaces, orders }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-order-session-'));
  cleanupDirs.push(dir);
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }, null, 2));

  const store = open(path.join(dir, 't.db'));
  t.after(() => store.close());
  ensure(store.db);
  store.db.prepare('INSERT INTO projects (id,name,prefix) VALUES (?,?,?)').run('proj-a', 'P', 'APP');
  store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('主线程甲','ws','building','','',NULL,'proj-a','main','','')`).run();
  store.db.prepare(`INSERT INTO threads (name, owner, status, goal, next, prev, project, kind, parent, holder)
    VALUES ('甲 · 主线程甲','ws','building','','',NULL,'proj-a','branch','主线程甲','')`).run();
  for (const o of orders) {
    store.order.create.run({ id: o.id, project_id: 'proj-a', title: 't', description: '',
      status: 'in_progress', assignee: 'w-main', repo: null, created_by: 't', timeline: '[]' });
    store.db.prepare('UPDATE work_orders SET thread = ? WHERE id = ?').run(o.thread, o.id);
  }

  const procs = [];
  const spawn = () => { const p = fakeProcess(); procs.push(p); return p; };
  const parent = normalizeAgent(roster[0]);
  const manager = new AgentManager([parent], { dataDir: dir, spawn });
  t.after(() => manager.destroyAll());

  const identity = { replace() {} };
  const workspace = { refresh() {} };
  const config = { workspaces: workspaces.slice() };
  const rosterStore = createRosterStore({
    manager, identity, workspace, config, roster, agentsFile,
  });

  const project = { id: 'proj-a', archived_at: null };
  const projects = {
    find: (id) => id === 'proj-a' ? project : null,
    records: () => [project],
  };
  const sides = createSideWindows({ manager, rosterStore, store, homeBridge: null,
    logbook: null, createThread: (input) => createThread({ store, config: projects, input }) });
  const openings = createWindowOpening({
    manager, rosterStore, sides, homeBridge: null, validateConfig: () => null,
  });
  const queue = createSideQueue({ sides, openings, threads: sides.threads, rosterStore });
  openings.setQueue(queue);
  const dispatch = createSideDispatch({ openings, rosterStore, homeBridge: null,
    threads: sides.threads, queue, say: () => {} });
  return { dir, store, manager, sides, openings, queue, dispatch, procs, rosterStore, agentsFile };
}

const PARENT = {
  id: 'w-main', displayName: '甲', workspace: 'ws', transport: 'local', runner: 'claude',
  permissions: 'never', localMcp: false, kimiCu: false,
  contextLimit: 100_000, idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
  claude: { binary: 'claude' },
  homeIdentity: { id: 'mouse-a', aliases: ['甲'] },
};

const sessionFile = (dir, id) => JSON.parse(
  fs.readFileSync(path.join(dir, `session_${id}.json`), 'utf8'));

test('order message → side dispatch → open → first turn: the session is named by the order and stays named after CLI registration and a restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-'));
  cleanupDirs.push(dir);
  const r = rig(t, {
    roster: [{ ...PARENT, workDir: dir }],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: dir, sideLimit: 3 }],
    orders: [{ id: 'ORD-1', thread: '主线程甲' }, { id: 'ORD-2', thread: '主线程甲' }],
  });

  // 派一张单的消息 → 分进副窗 → 新开 → 第一轮开始：开窗轮在前，单子消息跟在后面递。
  // routeOrder 是 dispatch.js 里订单消息分窗的真入口（divert 是家桥收件的、要 homeBridge）；
  // 落地后把单子消息按 HomeDelivery._deliver 的方式递进去（sendBackgroundMessage + orderRefs）。
  const sideId = (await r.dispatch.routeOrder('w-main', 'ORD-1', () => {})).id;
  assert.ok(sideId && sideId !== 'w-main', 'the order opened a side window');
  const sideRt = r.manager.runtime(sideId);
  const p1 = sideRt.proc;
  assert.ok(p1, 'the opening message spawned the runner');

  // 第一轮开始：onStart 起名 → Claude init 携 session_id 登记（B1 的反例）
  p1.say({ type: 'system', subtype: 'init', session_id: 'cli-side-1' });
  p1.say({ type: 'result', result: 'opened' });
  await flush();
  const entry = sideRt.sessions.find((s) => s.localSessionId === sideRt.localSessionId);
  assert.equal(entry.title, '主线程甲',
    'the session takes its thread name — the order id never becomes the title');
  assert.deepEqual(entry.orderIds, ['ORD-1']);
  assert.deepEqual(
    sessionFile(r.dir, sideId).sessions.map((s) => ({ title: s.title, orderIds: s.orderIds })),
    [{ title: '主线程甲', orderIds: ['ORD-1'] }],
    'the order id is on disk, not just in memory');

  const ord1 = r.manager.sendBackgroundMessage(sideId, '【派单 ORD-1】',
    { showReply: true, caller: 'group:bridge', orderRefs: ['ORD-1'] });
  p1.say({ type: 'result', result: 'order seen' });
  await ord1;
  await sideRt._sessionLedger.flush();

  // 后台重建：新 runtime 读同一个数据目录，名字还在
  const sideCfg = r.manager.get(sideId);
  const reloaded = new AgentRuntime(sideCfg, { dataDir: r.dir, spawn: () => fakeProcess() });
  t.after(() => reloaded.destroy());
  const reloadedEntry = reloaded.sessions.find((s) => s.localSessionId === sideRt.localSessionId);
  assert.equal(reloadedEntry.title, '主线程甲');
  assert.deepEqual(reloadedEntry.orderIds, ['ORD-1']);

  // 同一个会话再碰到另一张单 → 'A / B'
  const second = r.manager.sendBackgroundMessage(sideId, '【派单 ORD-2】',
    { showReply: true, orderRefs: ['ORD-2'] });
  p1.say({ type: 'result', result: 'second order' });
  await second;
  await sideRt._sessionLedger.flush();
  assert.deepEqual(sessionFile(r.dir, sideId).sessions.at(-1).orderIds, ['ORD-1', 'ORD-2']);

  // 收了以后为同一张单接回成新会话 → 'A · 2'
  const handoffDir = washDirectories(sideCfg.workDir, sideId).handoff;
  fs.mkdirSync(handoffDir, { recursive: true });
  const handoffFile = path.join(handoffDir, 'h.md');
  fs.writeFileSync(handoffFile, 'handoff body');
  fs.utimesSync(handoffFile, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
  const raw = r.rosterStore.roster.find((a) => a.id === sideId);
  raw.side.collected = true;
  raw.side.resume = 'fresh';
  r.manager.get(sideId).side.collected = true;
  r.manager.get(sideId).side.resume = 'fresh';
  const resumed = await r.sides.resume({ id: sideId, orderRefs: ['ORD-1'] });
  assert.equal(resumed.mode, 'fresh');
  await flush();
  const p2 = r.procs.at(-1);
  p2.say({ type: 'system', subtype: 'init', session_id: 'cli-side-2' });
  p2.say({ type: 'result', result: 'resumed' });
  await flush();
  assert.deepEqual(
    sessionFile(r.dir, sideId).sessions.map((s) => s.orderIds),
    [['ORD-1', 'ORD-2'], ['ORD-1']],
    'the fresh resume records the same order on the new session');

  // 没挂单的副窗：会话名＝主线名（她填的那个主题），落在会话文件里
  const manual = await r.openings.open({
    workspaceId: 'ws', parentId: 'w-main', topic: '另一条线', project: 'proj-a',
  });
  assert.equal(manual.status, 201);
  await flush();
  const p3 = r.procs.at(-1);
  p3.say({ type: 'system', subtype: 'init', session_id: 'cli-manual' });
  p3.say({ type: 'result', result: 'hi' });
  await flush();
  assert.equal(
    sessionFile(r.dir, manual.id).sessions.at(-1).title, '另一条线',
    'a side opened without an order carries its thread name');

  // 同一扇副窗后来进了单：单号盖过线名
  const later = r.manager.sendBackgroundMessage(manual.id, '【派单 ORD-1】',
    { showReply: true, orderRefs: ['ORD-1'] });
  p3.say({ type: 'result', result: 'order after the thread name' });
  await later;
  await r.manager.runtime(manual.id)._sessionLedger.flush();
  const manualEntry = sessionFile(r.dir, manual.id).sessions.at(-1);
  assert.equal(manualEntry.title, '另一条线',
    'an order that arrives later leaves the human title alone');
  assert.deepEqual(manualEntry.orderIds, ['ORD-1']);
});

test('a long thread name names the side session whole, on disk and after the runtime is rebuilt (B1)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-'));
  cleanupDirs.push(dir);
  const r = rig(t, {
    roster: [{ ...PARENT, workDir: dir }],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: dir, sideLimit: 3 }],
    orders: [],
  });

  // 45 个字：过列表列宽的那个数。线名是她填的主题、要人一眼认出来的名字，不裁。
  const topic = '长线名'.repeat(15);
  assert.equal(Array.from(topic).length, 45);
  const opened = await r.openings.open({
    workspaceId: 'ws', parentId: 'w-main', topic, project: 'proj-a',
  });
  assert.equal(opened.status, 201);
  await flush();
  const p = r.procs.at(-1);
  p.say({ type: 'system', subtype: 'init', session_id: 'cli-long' });
  p.say({ type: 'result', result: 'hi' });
  await flush();
  assert.equal(
    sessionFile(r.dir, opened.id).sessions.at(-1).title, topic,
    'the whole thread name reaches the session file');

  const live = r.manager.runtime(opened.id);
  const reloaded = new AgentRuntime(r.manager.get(opened.id), {
    dataDir: r.dir, spawn: () => fakeProcess(),
  });
  t.after(() => reloaded.destroy());
  assert.equal(
    reloaded.sessions.find((s) => s.localSessionId === live.localSessionId).title, topic,
    'a restart reads the whole name back');
});

test('the generic dispatchTo path names a side session by the order it delivers (327)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-'));
  cleanupDirs.push(dir);
  const r = rig(t, {
    roster: [{ ...PARENT, workDir: dir }],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: dir, sideLimit: 3 }],
    orders: [{ id: 'ORD-1', thread: '主线程甲' }, { id: 'ORD-2', thread: '主线程甲' }],
  });

  // 派一张单的消息 → dispatch.js → routeOrder → 分进副窗 → 新开 → 第一轮开始
  // 真 dispatch.js，真 side-dispatch 作 router（接线照 app.js：setSideRouter 在路由装配时调）
  const ws = [{ id: 'ws', displayName: 'W', workDir: dir, sideLimit: 3 }];
  const hub = { post: (m) => m.sender, broadcast: () => {} };
  const dispatcher = createDispatcher({
    manager: r.manager, identity: buildIdentity(r.manager.list()), hub,
    workspace: new WorkspaceRules(r.manager.list()),
    config: { remoteBridge: { reconnectWaitMs: 10 }, workspaces: ws },
  });
  dispatcher.setSideRouter(r.dispatch);
  const delivery = dispatcher.dispatchTo('w-main', '【派单 ORD-1】', 'system', { orderRef: { id: 'ORD-1', record: true } });
  let sideId = null;
  for (let i = 0; i < 50 && !sideId; i++) {
    await flush();
    sideId = r.rosterStore.roster.find((a) => a.side)?.id || null;
  }
  assert.ok(sideId, 'the order opened a side window');
  const sideRt = r.manager.runtime(sideId);
  const p1 = sideRt.proc;
  assert.ok(p1);
  // 开窗轮（sendFirst）与单子消息（dispatchTo）两轮：先给开窗轮收尾
  p1.say({ type: 'system', subtype: 'init', session_id: 'cli-g1' });
  p1.say({ type: 'result', result: 'opened' });
  p1.say({ type: 'result', result: 'order reply' });
  await delivery;
  const file1 = sessionFile(r.dir, sideId);
  assert.deepEqual(
    file1.sessions.map((s) => ({ s_title: s.title, orderIds: s.orderIds })),
    [{ s_title: '主线程甲', orderIds: ['ORD-1'] }],
    'the order delivered through dispatch.js is recorded and on disk');

  // 同一副窗再来一张单：开窗轮早没了，唯一起名口是 dispatchLocal 的 onStart
  const delivery2 = dispatcher.dispatchTo('w-main', '【派单 ORD-2】', 'system', { orderRef: { id: 'ORD-2', record: true } });
  for (let i = 0; i < 30 && sideRt.queue.length === 0 && !sideRt.currentJob; i++) await flush();
  p1.say({ type: 'result', result: 'second order' });
  await delivery2;
  await sideRt._sessionLedger.flush();
  assert.deepEqual(sessionFile(r.dir, sideId).sessions.at(-1).orderIds, ['ORD-1', 'ORD-2'],
    'a second order on the same side session stacks in orderIds');

  // 主窗收到单子消息照旧不起名
  const parentRt = r.manager.runtime('w-main');
  const mainSend = dispatcher.dispatchTo('w-main', '【派单 ORD-9】', 'system', { orderRef: { id: 'ORD-9' } });
  // ORD-9 不在工单库里 → routeOrder 查表落空回主窗（主窗收单的真入口），异步链
  // 走完后 proc 才长出来
  let pMain = null;
  for (let i = 0; i < 50 && !pMain; i++) { await flush(); pMain = parentRt.proc; }
  assert.ok(pMain, 'the fallback spawned the main window process');
  pMain.say({ type: 'system', subtype: 'init', session_id: 'cli-main' });
  pMain.say({ type: 'result', result: 'main reply' });
  await mainSend;
  assert.equal(
    sessionFile(r.dir, 'w-main').sessions.at(-1).title, null,
    'the main window never takes an order name');
});

test('a queued order that fails to open lands on the main window once, without a second lookup (327)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-'));
  cleanupDirs.push(dir);
  const r = rig(t, {
    roster: [{ ...PARENT, workDir: dir }],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: dir, sideLimit: 0 }],
    orders: [{ id: 'ORD-1', thread: '主线程甲' }],
  });
  const ws = [{ id: 'ws', displayName: 'W', workDir: dir, sideLimit: 0 }];
  const dispatcher = createDispatcher({
    manager: r.manager, identity: buildIdentity(r.manager.list()),
    hub: { post: (m) => m.sender, broadcast: () => {} },
    workspace: new WorkspaceRules(r.manager.list()),
    config: { remoteBridge: { reconnectWaitMs: 10 }, workspaces: ws },
  });
  let lookups = 0;
  const counted = {
    ...r.dispatch,
    routeOrder: (...args) => { lookups++; return r.dispatch.routeOrder(...args); },
  };
  dispatcher.setSideRouter(counted);

  // 工作区满 → 单子排队；排队恢复时开窗失败 → 整组退回主窗
  const delivery = dispatcher.dispatchTo('w-main', '【派单 ORD-1】', 'system', { orderRef: { id: 'ORD-1' } });
  await delivery;
  assert.equal(lookups, 1);
  assert.equal(r.queue.queued().length, 1, 'the order is parked while the workspace is full');

  const original = r.sides.open;
  r.sides.open = async () => ({ ok: false, status: 500, error: 'fixture open failure' });
  try {
    await r.queue.drain('ws');
  } finally {
    r.sides.open = original;
  }
  assert.equal(lookups, 1,
    'the fallback must not run the whole lookup again — the order id only names');
  const parentRt = r.manager.runtime('w-main');
  let pMain = null;
  for (let i = 0; i < 50 && !pMain; i++) { await flush(); pMain = parentRt.proc; }
  assert.ok(pMain, 'the message fell back onto the main window');
  pMain.say({ type: 'system', subtype: 'init', session_id: 'cli-main' });
  pMain.say({ type: 'result', result: 'main took it' });
  await flush();
  assert.equal(
    sessionFile(r.dir, 'w-main').sessions.at(-1).title, null,
    'the main window session stays unnamed even for a retried order');
});

test('a queued side-resume that fails lands on the main window once, without re-routing (327)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-'));
  cleanupDirs.push(dir);
  const r = rig(t, {
    roster: [{ ...PARENT, workDir: dir }],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: dir, sideLimit: 3 }],
    orders: [{ id: 'ORD-1', thread: '主线程甲' }],
  });
  const ws = [{ id: 'ws', displayName: 'W', workDir: dir, sideLimit: 3 }];
  const dispatcher = createDispatcher({
    manager: r.manager, identity: buildIdentity(r.manager.list()),
    hub: { post: (m) => m.sender, broadcast: () => {} },
    workspace: new WorkspaceRules(r.manager.list()),
    config: { remoteBridge: { reconnectWaitMs: 10 }, workspaces: ws },
  });
  const lookups = { order: 0, side: 0 };
  const counted = {
    ...r.dispatch,
    routeOrder: (...args) => { lookups.order++; return r.dispatch.routeOrder(...args); },
    routeSide: (...args) => { lookups.side++; return r.dispatch.routeSide(...args); },
  };
  dispatcher.setSideRouter(counted);

  // 先开一个副窗收起来：@ 收起的副窗 → routeSide → 工作区满了排队 → 接回失败 → 退回主窗
  const opened = await r.openings.open({
    workspaceId: 'ws', parentId: 'w-main', topic: '主线程甲', orderRefs: ['ORD-1'],
  });
  const sideId = opened.id;
  const p1 = r.manager.runtime(sideId).proc;
  p1.say({ type: 'system', subtype: 'init', session_id: 'cli-s1' });
  p1.say({ type: 'result', result: 'opened' });
  await flush();
  const sideRt = r.manager.runtime(sideId);
  const collect = r.sides.collect(sideId);
  for (let i = 0; i < 50 && !sideRt.currentJob; i++) await flush();
  p1.say({ type: 'result', result: 'collected' });
  await collect;
  r.sides.setLimit('ws', 0);

  // 消息带着单号：守「带单号又不该重新分窗」——回调换回 orderRef 会重查表（红）
  const delivery = dispatcher.dispatchTo(sideId, '活来了', 'system', { orderRef: { id: 'ORD-2' } });
  await delivery;
  assert.equal(lookups.side, 1);
  assert.equal(r.queue.queued().length, 1, 'the wake attempt is parked while the workspace is full');

  const original = r.sides.prepare;
  r.sides.prepare = async () => ({ ok: false, status: 500, error: 'fixture resume failure' });
  try {
    await r.queue.drain('ws');
  } finally {
    r.sides.prepare = original;
  }
  assert.deepEqual(lookups, { order: 0, side: 1 },
    'the fallback must deliver to the parent without re-entering either router');
  const parentRt = r.manager.runtime('w-main');
  let pMain = null;
  for (let i = 0; i < 50 && !pMain; i++) { await flush(); pMain = parentRt.proc; }
  assert.ok(pMain, 'the message fell back onto the main window');
  pMain.say({ type: 'system', subtype: 'init', session_id: 'cli-main' });
  pMain.say({ type: 'result', result: 'main took it' });
  await flush();
  const delivered = pMain.written.filter((w) => w.includes('活来了'));
  assert.equal(delivered.length, 1, 'the parent received the message exactly once');
});

test('an order message parked behind a full workspace still names the side session on drain (327)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-'));
  cleanupDirs.push(dir);
  const r = rig(t, {
    roster: [{ ...PARENT, workDir: dir }],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: dir, sideLimit: 3 }],
    orders: [{ id: 'ORD-1', thread: '主线程甲' }],
  });
  const ws = [{ id: 'ws', displayName: 'W', workDir: dir, sideLimit: 3 }];
  const dispatcher = createDispatcher({
    manager: r.manager, identity: buildIdentity(r.manager.list()),
    hub: { post: (m) => m.sender, broadcast: () => {} },
    workspace: new WorkspaceRules(r.manager.list()),
    config: { remoteBridge: { reconnectWaitMs: 10 }, workspaces: ws },
  });
  dispatcher.setSideRouter(r.dispatch);

  // 副窗为 ORD-1 开过、收起来；@ 它一张新单 → routeSide → 工作区满 → 排队 → 接回成功
  const opened = await r.openings.open({
    workspaceId: 'ws', parentId: 'w-main', topic: '主线程甲', orderRefs: ['ORD-1'],
  });
  const sideId = opened.id;
  const sideRt = r.manager.runtime(sideId);
  const p1 = sideRt.proc;
  p1.say({ type: 'system', subtype: 'init', session_id: 'cli-s1' });
  p1.say({ type: 'result', result: 'opened' });
  const collect = r.sides.collect(sideId);
  for (let i = 0; i < 50 && !sideRt.currentJob; i++) await flush();
  p1.say({ type: 'result', result: 'collected' });
  await collect;
  r.sides.setLimit('ws', 0);

  // 单号随排队记录过开窗检查，并随实际递送进副窗。
  // 接回准备不能先把新单记进旧会话，让 CLI 登记后的递送被算成第二回。
  const delivery = dispatcher.dispatchTo(sideId, '【派单 ORD-2】', 'system', { orderRef: { id: 'ORD-2' } });
  await delivery;
  assert.equal(r.queue.queued().length, 1);

  r.sides.setLimit('ws', 3);
  await r.queue.drain('ws');
  for (let i = 0; i < 50; i++) {
    await flush();
    if (r.procs.length > 1) break;
  }
  const p2 = r.procs.at(-1);
  p2.say({ type: 'system', subtype: 'init', session_id: 'cli-s2' });
  for (let i = 0; i < 50 && p2.written.length < 3; i++) await flush();
  p2.say({ type: 'result', result: 'resumed' });
  p2.say({ type: 'result', result: 'saw the order' });
  await flush();
  const sessions = sessionFile(r.dir, sideId).sessions;
  assert.equal(sessions.at(-1).title, null);
  assert.deepEqual(sessions.at(-1).orderIds, ['ORD-2'],
    'the queued order records on the session it actually produced');
});

test('routeOrder queued resume names only the eventual CLI session (C-009)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-'));
  cleanupDirs.push(dir);
  const r = rig(t, {
    roster: [{ ...PARENT, workDir: dir }],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: dir, sideLimit: 3 }],
    orders: [{ id: 'ORD-1', thread: '主线程甲' }, { id: 'ORD-2', thread: '主线程甲' }],
  });
  const dispatcher = createDispatcher({
    manager: r.manager, identity: buildIdentity(r.manager.list()),
    hub: { post: (m) => m.sender, broadcast: () => {} },
    workspace: new WorkspaceRules(r.manager.list()),
    config: { remoteBridge: { reconnectWaitMs: 10 }, workspaces: r.rosterStore.workspaces },
  });
  dispatcher.setSideRouter(r.dispatch);
  const opened = await r.openings.open({
    workspaceId: 'ws', parentId: 'w-main', topic: '主线程甲', orderRefs: ['ORD-1'],
  });
  const sideId = opened.id;
  const sideRt = r.manager.runtime(sideId);
  const p1 = sideRt.proc;
  p1.say({ type: 'system', subtype: 'init', session_id: 'cli-s1' });
  p1.say({ type: 'result', result: 'opened' });
  const collect = r.sides.collect(sideId);
  for (let i = 0; i < 50 && !sideRt.currentJob; i++) await flush();
  p1.say({ type: 'result', result: 'collected' });
  await collect;
  r.sides.setLimit('ws', 0);

  await dispatcher.dispatchTo('w-main', '【派单 ORD-2】', 'system', { orderRef: { id: 'ORD-2' } });
  assert.equal(r.queue.queued().length, 1);
  r.sides.setLimit('ws', 3);
  await r.queue.drain('ws');
  for (let i = 0; i < 50; i++) {
    await flush();
    if (r.procs.length > 1) break;
  }
  const p2 = r.procs.at(-1);
  p2.say({ type: 'system', subtype: 'init', session_id: 'cli-s2' });
  assert.deepEqual(sessionFile(r.dir, sideId).sessions.map(entry => entry.orderIds), [['ORD-1'], ['ORD-2']],
    'resume refs record on the registered session before the queued order starts');
  for (let i = 0; i < 50 && p2.written.length < 3; i++) await flush();
  p2.say({ type: 'result', result: 'resumed' });
  p2.say({ type: 'result', result: 'saw the order' });
  await flush();
  const sessions = sessionFile(r.dir, sideId).sessions;
  assert.deepEqual(sessions.map(entry => entry.title), ['主线程甲', null]);
  assert.deepEqual(sessions.map(entry => entry.orderIds), [['ORD-1'], ['ORD-2']]);
});

test('a second order parked mid-drain still names the session it arrived with (327)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-'));
  cleanupDirs.push(dir);
  const r = rig(t, {
    roster: [{ ...PARENT, workDir: dir }],
    workspaces: [{ id: 'ws', displayName: 'W', workDir: dir, sideLimit: 3 }],
    orders: [{ id: 'ORD-1', thread: '主线程甲' }, { id: 'ORD-2', thread: '主线程甲' }],
  });
  const ws = [{ id: 'ws', displayName: 'W', workDir: dir, sideLimit: 3 }];
  const dispatcher = createDispatcher({
    manager: r.manager, identity: buildIdentity(r.manager.list()),
    hub: { post: (m) => m.sender, broadcast: () => {} },
    workspace: new WorkspaceRules(r.manager.list()),
    config: { remoteBridge: { reconnectWaitMs: 10 }, workspaces: ws },
  });
  dispatcher.setSideRouter(r.dispatch);

  // ORD-1 先停车；起 drain 后开窗卡在 await 上，ORD-2 此时插进同一行
  // （真实里就是「正在恢复」）。排队行的单号快照只抓到了 ORD-1，
  // 第二张的名字只能跟着它自己的递送进副窗（B2②）。
  r.sides.setLimit('ws', 0);
  const first = dispatcher.dispatchTo('w-main', '【派单 ORD-1】', 'system', { orderRef: { id: 'ORD-1', record: true } });
  await first;
  assert.equal(r.queue.queued().length, 1);

  let releaseOpen;
  const gate = new Promise((resolve) => { releaseOpen = resolve; });
  const original = r.sides.open;
  r.sides.open = async (opts) => { await gate; return original(opts); };
  try {
    r.sides.setLimit('ws', 3);
    const draining = r.queue.drain('ws');
    const second = dispatcher.dispatchTo('w-main', '【派单 ORD-2】', 'system', { orderRef: { id: 'ORD-2', record: true } });
    await second;
    releaseOpen();
    await draining;
  } finally {
    r.sides.open = original;
  }

  let sideId = null;
  for (let i = 0; i < 50 && !sideId; i++) {
    await flush();
    sideId = r.rosterStore.roster.find((a) => a.side)?.id || null;
  }
  assert.ok(sideId);
  const sideRt = r.manager.runtime(sideId);
  const p1 = sideRt.proc;
  p1.say({ type: 'system', subtype: 'init', session_id: 'cli-m1' });
  for (let i = 0; i < 50 && p1.written.length < 3; i++) await flush();
  p1.say({ type: 'result', result: 'opened' });
  p1.say({ type: 'result', result: 'second seen' });
  p1.say({ type: 'result', result: 'third seen' });
  for (let i = 0; i < 50 && sideRt.currentJob; i++) await flush();
  await sideRt._sessionLedger.flush();
  const last = sessionFile(r.dir, sideId).sessions.at(-1);
  assert.equal(last.title, '主线程甲',
    'the late-queued second order does not stamp its id as the title');
  assert.deepEqual(last.orderIds, ['ORD-1', 'ORD-2']);
});
