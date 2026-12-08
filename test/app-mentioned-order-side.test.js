'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const { normalizeAgent, validateAgents } = require('../src/config');
const { AgentManager } = require('../src/lib/agent-manager');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const { buildIdentity } = require('../src/lib/identity');
const { WorkspaceRules } = require('../src/lib/workspace');
const { createRosterStore } = require('../src/lib/roster-store');
const { createDispatcher } = require('../src/lib/dispatch');
const { createSideWindows } = require('../src/lib/side-window');
const { createWindowOpening } = require('../src/lib/window-opening');
const { createSideQueue } = require('../src/lib/side-queue');
const { createSideDispatch } = require('../src/lib/side-dispatch');
const { createThread } = require('../src/lib/thread-create');
const { mentionDetails } = require('../src/lib/group-recipients');
const homeTargets = require('../src/lib/homeTargets');

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(read) {
  const end = Date.now() + 4000;
  while (Date.now() < end) { if (read()) return; await tick(); }
  assert.fail('group delivery did not settle');
}

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-order-side-'));
  const store = open(path.join(dir, 'state.db'));
  store.db.prepare('INSERT INTO projects (id,name,prefix) VALUES (?,?,?)').run('project', 'Project', 'APP');
  const topic = (options.topic || 'Topic').trim();
  for (const [name, kind, parent] of [[topic, 'main', ''], [`Mouse · ${topic}`, 'branch', topic]]) {
    store.thread.create.run(name, 'seat', 'building', 'public', kind, '', '', null, 'project', parent, null, '');
  }
  store.order.create.run({ id: 'APP-1', project_id: 'project', title: 'Task', description: '',
    status: options.status || 'in_progress', assignee: 'seat', repo: null, created_by: 'human', timeline: '[]' });
  store.db.prepare('UPDATE work_orders SET thread=? WHERE id=?').run(options.threadless ? null : topic, 'APP-1');
  const workspaces = [{ id: 'seat', displayName: 'Mouse', workDir: dir,
    ...(options.sideLimit !== undefined ? { sideLimit: options.sideLimit } : {}),
    ...(options.homeIdentity ? { homeIdentity: { id: 'mouse', aliases: ['Mouse'] } } : {}) }];
  const window = (id, displayName, extra = {}) => ({ id, displayName, workspace: 'seat', workDir: dir,
    transport: 'local', runner: 'claude', permissions: 'never', localMcp: false, kimiCu: false,
    claude: { binary: 'claude' }, idleTimeoutMs: 60000, turnIdleMs: 60000, turnHardMs: 120000, ...extra });
  const raw = [window('main', options.mainName || 'Mouse main'), ...(options.noSide ? [] : [window('side', 'Mouse · Topic', {
    side: { parent: 'main', parentThread: topic, branch: `Mouse · ${topic}`,
      collected: options.collected === true, resume: 'session' },
  })])];
  const procs = [];
  const manager = new AgentManager(raw.map(row => normalizeAgent(row, workspaces)), {
    dataDir: dir, spawn() {
      const proc = createFakeProcess({ input: 'json' });
      procs.push(proc);
      proc.on('stdin-message', message => {
        if (message.type === 'user') queueMicrotask(() => proc.say({ type: 'result', result: 'ok' }));
      });
      process.nextTick(() => proc.say({ type: 'system', subtype: 'init', session_id: `fixture-${procs.length}` }));
      return proc;
    },
  });
  const identity = buildIdentity(manager.list(), workspaces);
  const workspace = new WorkspaceRules(manager.list(), workspaces);
  const config = { workspaces };
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: raw, workspaces }));
  const rosterStore = createRosterStore({ manager, identity, workspace, config, roster: raw, agentsFile });
  const logs = [], sends = [], posted = [];
  const sides = createSideWindows({ manager, rosterStore, store,
    logbook: { append: row => logs.push(row.text) },
    createThread: input => createThread({ store,
      config: { find: id => ({ id }), records: () => [{ id: 'project', name: 'Project', prefix: 'APP' }] }, input }) });
  const openings = createWindowOpening({ manager, rosterStore, sides, validateConfig: () => null });
  let sideDispatch;
  const queue = createSideQueue({ sides, openings, rosterStore,
    failMessage: (...args) => sideDispatch.failMessage(...args) });
  openings.setQueue(queue);
  sideDispatch = createSideDispatch({ openings, rosterStore, threads: sides.threads, queue,
    say: text => logs.push(text), ...(options.clock || {}) });
  const dispatcher = createDispatcher({ manager, identity, workspace, config,
    hub: { post: row => posted.push(row), broadcast() {} } });
  dispatcher.setSideRouter(sideDispatch);
  manager.on('delivery', row => sends.push(row.agent));
  t.after(async () => {
    dispatcher.detach();
    manager.destroyAll();
    await tick();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const calls = [];
  const orderRow = sides.threads.orderRow;
  t.mock.method(sides.threads, 'orderRow', async id => { calls.push(id); return orderRow(id); });
  const send = (text = '@Mouse APP-1', sender = 'human', opts = {}) => dispatcher.dispatchMentions(text, sender,
    { reDispatch: false, ...opts });
  return { dispatcher, manager, identity, rosterStore, sides, openings, queue, store, logs, sends, posted, calls, send, agentsFile, procs };
}

const cases = [
  { name: 'awake side', target: 'side' },
  { name: 'collected side really resumes', collected: true, target: 'side' },
  { name: 'zero order ids', text: '@Mouse ordinary question', target: 'main' },
  { name: 'attachment order id is not body text', text: '@Mouse ordinary question', target: 'main',
    opts: { deliveryContent: '@Mouse ordinary question\nThe user attached a file: /uploads/APP-1.txt' } },
  { name: 'attachment does not add a second body order', text: '@Mouse APP-1', target: 'side',
    opts: { deliveryContent: '@Mouse APP-1\nThe user attached a file: /uploads/APP-2.txt' } },
  { name: 'two distinct ids', text: '@Mouse APP-1 APP-2', target: 'main' },
  { name: 'same id repeated in lower case', text: '@Mouse app-1 APP-1', target: 'side' },
  { name: 'unknown project prefix', text: '@Mouse OTHER-1', target: 'main' },
  { name: 'threadless order', threadless: true, target: 'main' },
  { name: 'no existing side', noSide: true, target: 'main' },
  { name: 'landed pending restart', status: 'pending_restart', target: 'main' },
  { name: 'closed or withdrawn', status: 'closed', target: 'main' },
  { name: 'reviewing order', status: 'auditing', target: 'side' },
  { name: 'local accepted remains active', status: 'accepted', target: 'side' },
  { name: 'sender is the holding window id', sender: 'side', target: 'main' },
  { name: 'explicit to main', opts: { to: ['main'] }, target: 'main' },
  { name: 'window full name', text: '@Mouse main APP-1', target: 'main', mouseTarget: false },
  { name: 'mouse and main share the same name', mainName: 'Mouse', text: '@Mouse APP-1', target: 'side', mouseTarget: true },
];
for (const row of cases) test(`App group order mention: ${row.name}`, async t => {
  const h = fixture(t, row);
  h.send(row.text, row.sender, row.opts);
  await until(() => h.sends.length === 1);
  assert.deepEqual(h.sends, [row.target], 'message enters the expected side or main');
  assert.equal(h.manager.list().length, row.noSide ? 1 : 2, 'never creates a window');
  if (row.opts?.deliveryContent) {
    assert.ok(JSON.stringify(h.procs.flatMap(proc => proc.written))
      .includes(row.opts.deliveryContent.split('\n').at(-1)), 'delivery still includes the attachment');
  }
  if (row.mouseTarget !== undefined) {
    const details = mentionDetails({ identity: h.identity, manager: h.manager }, row.text, 'human');
    assert.deepEqual(details.meta, [{ id: 'main', mouseTarget: row.mouseTarget }]);
  }
  if (row.collected) {
    assert.ok(h.logs.some(line => line.startsWith('接回副窗')));
    assert.equal(h.manager.get('side').side.collected, false);
    assert.equal(JSON.parse(fs.readFileSync(h.agentsFile)).agents.find(row => row.id === 'side').side.collected, false);
    assert.equal(h.store.thread.get.get('Mouse · Topic').holder, 'Mouse · Topic');
  }
});

test('an archived side during resume lookup is not replaced with a new window', async t => {
  const h = fixture(t, { collected: true });
  let release, reading = false;
  const gate = new Promise(resolve => { release = resolve; });
  const getThread = h.sides.threads.getThread;
  t.mock.method(h.sides.threads, 'getThread', async (...args) => {
    const row = await getThread(...args);
    reading = true;
    await gate;
    return row;
  });
  h.send();
  await until(() => reading);
  h.rosterStore.commitRoster(h.rosterStore.roster.filter(row => row.id !== 'side'),
    h.rosterStore.workspaces, () => { assert.equal(h.manager.remove('side'), true); });
  release();
  await until(() => h.sends.length > 0);
  assert.deepEqual(h.sends, ['main'], 'the original message falls back to main');
  assert.deepEqual(h.manager.list().map(row => row.id), ['main'], 'never recreates the archived side');
  assert.deepEqual(JSON.parse(fs.readFileSync(h.agentsFile)).agents.map(row => row.id), ['main']);
});

test('an archived side while waiting for capacity is not replaced on queue drain', async t => {
  const h = fixture(t, { collected: true, sideLimit: 0 });
  h.send();
  await until(() => h.queue.queued().length === 1);
  h.rosterStore.commitRoster(h.rosterStore.roster.filter(row => row.id !== 'side'),
    h.rosterStore.workspaces.map(row => ({ ...row, sideLimit: 1 })),
    () => { assert.equal(h.manager.remove('side'), true); });
  await h.queue.drain('seat');
  await until(() => h.sends.length > 0);
  assert.deepEqual(h.sends, ['main']);
  assert.deepEqual(h.manager.list().map(row => row.id), ['main']);
  assert.deepEqual(JSON.parse(fs.readFileSync(h.agentsFile)).agents.map(row => row.id), ['main']);
});

for (const noticeFirst of [false, true]) test(`queued order notice keeps its opening permission separate from an App mention (notice first: ${noticeFirst})`, async t => {
  const h = fixture(t, { collected: true, sideLimit: 0 });
  const queued = [], watched = new WeakSet();
  const runtimeOf = h.manager.runtime.bind(h.manager);
  t.mock.method(h.manager, 'runtime', id => {
    const runtime = runtimeOf(id);
    if (!watched.has(runtime)) {
      watched.add(runtime);
      const send = runtime.send.bind(runtime);
      t.mock.method(runtime, 'send', (...args) => { queued.push({ id, text: args[0] }); return send(...args); });
    }
    return runtime;
  });
  const sendNotice = () => h.send('@Mouse NOTICE', 'human', { orderRef: { id: 'APP-1' } });
  if (noticeFirst) sendNotice(); else h.send('@Mouse APP-1 APP_MESSAGE');
  await until(() => h.queue.queued()[0]?.count === 1);
  if (noticeFirst) h.send('@Mouse APP-1 APP_MESSAGE'); else sendNotice();
  await until(() => h.queue.queued()[0]?.count === 2);
  h.rosterStore.commitRoster(h.rosterStore.roster.filter(row => row.id !== 'side'),
    h.rosterStore.workspaces.map(row => ({ ...row, sideLimit: 1 })),
    () => { assert.equal(h.manager.remove('side'), true); });
  await h.queue.drain('seat');
  await until(() => queued.some(row => row.text.includes('APP_MESSAGE')));
  assert.equal(queued.find(row => row.text.includes('APP_MESSAGE')).id, 'main', 'only the App mention falls back');
  await until(() => queued.some(row => row.text.includes('NOTICE')));
  const nextSide = h.manager.list().find(row => row.side);
  assert.ok(nextSide, 'the notice still opens its side by the existing order route');
  assert.notEqual(nextSide.id, 'side');
  assert.equal(queued.find(row => row.text.includes('NOTICE')).id, nextSide.id);
  assert.equal(JSON.parse(fs.readFileSync(h.agentsFile)).agents.length, 2);
});

for (const explicit of [false, true]) test(`a mouse lookup cannot be overtaken by a side selection (to: ${explicit})`, async t => {
  const h = fixture(t);
  let release, reading = false;
  const gate = new Promise(resolve => { release = resolve; });
  const orderRow = h.sides.threads.orderRow;
  t.mock.method(h.sides.threads, 'orderRow', async id => {
    reading = true;
    await gate;
    return orderRow(id);
  });
  const delivered = [];
  const runtime = h.manager.runtime('side');
  const send = runtime.send.bind(runtime);
  t.mock.method(runtime, 'send', (...args) => { delivered.push(args[0]); return send(...args); });
  h.send('@Mouse APP-1 FIRST');
  await until(() => reading);
  h.send('@Mouse · Topic SECOND', 'human', explicit ? { to: ['side'] } : {});
  await tick();
  release();
  await until(() => delivered.length === 2);
  assert.match(delivered[0], /FIRST/);
  assert.match(delivered[1], /SECOND/);
  assert.deepEqual(h.manager.list().map(row => row.id), ['main', 'side']);
});

for (const explicit of [false, true]) test(`a queued side selection resumes its target collected before dequeue (to: ${explicit})`, async t => {
  const h = fixture(t);
  let release, reading = false;
  const gate = new Promise(resolve => { release = resolve; });
  t.mock.method(h.sides.threads, 'orderRow', async () => {
    reading = true;
    await gate;
    return { status: 'in_progress', thread: null };
  });
  h.send('@Mouse APP-1 FIRST');
  await until(() => reading);
  h.send('@Mouse · Topic SECOND', 'human', explicit ? { to: ['side'] } : {});
  await tick();
  assert.deepEqual(h.sends, [], 'both messages wait behind the first lookup');
  const result = await h.sides.collect('side');
  assert.equal(result.ok, true, JSON.stringify(result));
  const readSide = () => JSON.parse(fs.readFileSync(h.agentsFile)).agents.find(row => row.id === 'side');
  assert.equal(readSide().side.collected, true, 'real collection is persisted before dequeue');
  let secondQueued = false;
  const runtime = h.manager.runtime('side');
  const send = runtime.send.bind(runtime);
  t.mock.method(runtime, 'send', (...args) => {
    if (args[0].includes('SECOND')) secondQueued = true;
    return send(...args);
  });
  release();
  await until(() => secondQueued);
  assert.equal(readSide().side.collected, false, 'the selected side goes through real resume before delivery');
  assert.equal(h.manager.get('side').side.collected, false);
  assert.ok(h.logs.some(line => line.startsWith('接回副窗')));
  assert.equal(h.store.thread.get.get('Mouse · Topic').holder, 'Mouse · Topic');
  assert.deepEqual(h.manager.list().map(row => row.id), ['main', 'side'], 'keeps the originally selected window');
});

test('home members consume the same window-versus-mouse metadata without reparsing', t => {
  const h = fixture(t);
  assert.equal(h.identity.displayNameOf('seat'), 'Mouse main', 'display lookup normalizes workspace to main');
  assert.equal(h.identity.displayNames.seat, 'Mouse', 'the raw workspace name stays mouse-level');
  for (const [content, expected] of [
    ['@Mouse main APP-1', { windowTargets: ['main'], mouseTargets: [] }],
    ['@Mouse APP-1', { windowTargets: [], mouseTargets: ['main'] }],
  ]) {
    const { meta } = mentionDetails({ identity: h.identity, manager: h.manager }, content, 'human');
    assert.deepEqual(homeTargets.resolve(h.manager.list(), {
      sender: 'human', content: '@different-name', mentions: meta,
    }, 'group'), expected);
  }
});

for (const picked of [false, true]) test(`reply mention follows mouse/window metadata (explicit to: ${picked})`, async t => {
  const h = fixture(t);
  h.dispatcher.fireReplyDispatches('@Mouse APP-1', 'other', picked ? ['main'] : null);
  await until(() => h.sends.length === 1);
  assert.deepEqual(h.sends, [picked ? 'main' : 'side']);
});

test('reply using the window full name keeps its window selection', async t => {
  const h = fixture(t);
  h.dispatcher.fireReplyDispatches('@Mouse main APP-1', 'other');
  await until(() => h.sends.length === 1);
  assert.deepEqual(h.sends, ['main']);
});

for (const field of ['orderRow', 'projectPrefixes']) test(`unreadable ${field} keeps current main`, async t => {
  const h = fixture(t);
  t.mock.method(h.sides.threads, field, async () => { throw new Error('unreadable'); });
  h.send();
  await until(() => h.sends.length === 1);
  assert.deepEqual(h.sends, ['main']);
  assert.ok(h.logs.some(line => line.includes('正文单号查线失败')));
});

test('two messages for the same order stay in arrival order while first lookup is slow', async t => {
  const h = fixture(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let lookups = 0;
  const orderRow = h.sides.threads.orderRow;
  t.mock.method(h.sides.threads, 'orderRow', async id => {
    if (++lookups === 1) await gate;
    return orderRow(id);
  });
  h.send('@Mouse APP-1 FIRST');
  h.send('@Mouse APP-1 SECOND');
  await until(() => lookups === 1);
  assert.deepEqual(h.sends, []);
  release();
  await until(() => h.sends.length === 2);
  assert.deepEqual(h.sends, ['side', 'side']);
  const messages = h.procs.flatMap(proc => proc.written.filter(row => row.type === 'user')
    .map(row => JSON.stringify(row.message)));
  assert.match(messages[0], /FIRST/);
  assert.match(messages[1], /SECOND/);
});

for (const field of ['orderRow', 'projectPrefixes']) test(`hung ${field} releases the workspace chain at total lookup deadline`, async t => {
  const timers = new Map();
  const h = fixture(t, { clock: { setTimer(fn, ms) { const id = {}; timers.set(id, { fn, ms }); return id; },
    clearTimer(id) { timers.delete(id); } } });
  let release;
  let calls = 0;
  const original = h.sides.threads[field];
  t.mock.method(h.sides.threads, field, async (...args) => {
    if (++calls === 1) return new Promise(resolve => { release = resolve; });
    return original(...args);
  });
  h.send('@Mouse APP-1 FIRST');
  h.send('@Mouse APP-1 SECOND');
  await until(() => release && timers.size > 0);
  const deadline = [...timers.values()][0];
  assert.equal(deadline.ms, 5000);
  deadline.fn();
  await until(() => h.sends.length === 2);
  assert.deepEqual(h.sends, ['main', 'side']);
  release(field === 'projectPrefixes' ? ['APP'] : { status: 'in_progress', thread: 'Topic' });
  await tick(); await tick();
  assert.deepEqual(h.sends, ['main', 'side'], 'late lookup never delivers or resumes again');
});

for (const topic of ['Reach @Mouse', 'Line\r\nBreak\0Here', `${'长'.repeat(58)}😀@尾 · `]) {
  test(`new side window name safely derives from ${JSON.stringify(topic)}`, async t => {
    const h = fixture(t, { topic, noSide: true, homeIdentity: true });
    h.store.db.prepare('DELETE FROM threads WHERE kind=?').run('branch');
    const result = await h.openings.open({ workspaceId: 'seat', topic });
    assert.equal(result.ok, true, JSON.stringify(result));
    const side = h.manager.get(result.id);
    assert.deepEqual(validateAgents(h.rosterStore.roster, h.rosterStore.workspaces).errors, []);
    assert.doesNotMatch(side.displayName, /[@\0\r\n]/);
    assert.doesNotMatch(side.displayName, /[ ·\-—]$/);
    assert.ok([...side.displayName].length <= 64);
    assert.doesNotMatch(side.displayName, /[\uD800-\uDBFF]$/);
    if (topic.startsWith('Reach')) assert.match(side.displayName, /＠Mouse/);
    assert.equal(h.store.thread.get.get(side.side.branch).name, side.displayName);
    assert.deepEqual(side.homeIdentity.aliases, [side.displayName]);
    const persisted = JSON.parse(fs.readFileSync(h.agentsFile)).agents.find(row => row.id === side.id);
    assert.deepEqual(persisted.homeIdentity.aliases, [side.displayName]);
  });
}
