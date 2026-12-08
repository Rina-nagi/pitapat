'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createSideWindows } = require('../src/lib/side-window');
const HomeInbox = require('../src/lib/HomeInbox');
const HomeDelivery = require('../src/lib/HomeDelivery');
const HomeDmSent = require('../src/lib/HomeDmSent');
const { normalizeAgent, validateAgents } = require('../src/config');
const { createSideDispatch } = require('../src/lib/side-dispatch');
const { createWindowOpening } = require('../src/lib/window-opening');
const { createSideQueue } = require('../src/lib/side-queue');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 300; i++) { if (check()) return; await sleep(10); }
  assert.fail('threaded home delivery did not settle');
}

function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'home-topic-target-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const state = { collected: false, busy: false, queued: false, resumeFail: false, thread: 'topic',
    withMain: true, holding: true, ...options };
  const workspaces = [{ id: 'seat', displayName: 'Fixture Mouse', workDir: directory,
    homeIdentity: { id: 'fixture-mouse', aliases: ['Fixture Mouse'] } }];
  const raw = [
    ...(state.withMain ? [{ id: 'main', homeIdentity: { id: 'fixture-mouse', aliases: [] } }] : []),
    { id: 'side', homeIdentity: { id: 'fixture-mouse-s12345678', aliases: state.sideAliases || [] },
      side: { ...(state.withMain ? { parent: 'main' } : {}),
        parentThread: state.holding ? 'topic' : 'another-topic',
        branch: state.holding ? 'topic-branch' : 'another-branch', collected: state.collected } },
  ].map(window => ({ ...window, workspace: 'seat', workDir: directory,
    transport: 'local', runner: 'exec', exec: { command: '/bin/true' } }));
  assert.deepEqual(validateAgents(raw, workspaces).errors, []);
  const windows = raw.map(window => normalizeAgent(window, workspaces));
  const store = { roster: windows, workspaces };
  const sends = [], reports = [], logs = [], newWindows = [], resumed = [], lookups = [];
  const manager = Object.assign(new EventEmitter(), {
    list: () => store.roster,
    get: id => store.roster.find(window => window.id === id) || null,
    runtime: () => null,
    add: () => true,
    status: () => Object.fromEntries(store.roster.map(window => [window.id, {
      state: window.side?.collected ? 'stopped' : window.side && state.busy ? 'busy' : 'idle', queueLength: 0,
    }])),
    sendBackgroundMessage(id, message, options) {
      sends.push({ id, message, orderRefs: options.orderRefs, collected: manager.get(id).side?.collected });
      options.onStart();
      return Promise.resolve({});
    },
  });
  const threads = {
    ...(state.homeOrder ? { homeBridge: {} } : {}),
    async orderRow(id) {
      lookups.push(id);
      if (state.lookupFailure) throw Object.assign(new Error('private-fixture-error'), { code: 'network' });
      if (state.lookupHang && id === 'APP-1') return new Promise(() => {});
      return { thread: state.thread, ...(state.status ? { status: state.status } : {}) };
    },
    async getThread(name) { return { name, kind: 'main', status: 'building', project: 'fixture' }; },
    async branchFor(_mouse, name) {
      return { name: store.roster.find(window => window.side?.parentThread === name)?.side.branch || `${name}-branch` };
    },
  };
  const sides = { threads,
    async resume({ id }) {
      resumed.push(id);
      if (state.queued) return { ok: false, status: 409, code: 'side_limit' };
      if (state.resumeFail) return { ok: false, status: 409, code: 'thread_archived' };
      manager.get(id).side.collected = false;
      return { ok: true, id };
    },
    async prepare({ id }) {
      resumed.push(id);
      if (state.queued) return { ok: false, status: 409, code: 'side_limit' };
      if (state.resumeFail) return { ok: false, status: 409, code: 'thread_archived' };
      manager.get(id).side.collected = false;
      return { ok: true, id, opening: `开场给 ${id}` };
    },
    async open(args) { newWindows.push(args); throw new Error('unexpected new side'); },
  };
  const openings = createWindowOpening({ manager, rosterStore: store, sides,
    homeBridge: {}, validateConfig: () => null });
  let dispatch;
  const queue = createSideQueue({ sides, openings, rosterStore: store,
    failMessage: (message, failure) => dispatch.failMessage(message, failure) });
  openings.setQueue(queue);
  dispatch = createSideDispatch({ openings, rosterStore: store, homeBridge: {}, threads, queue,
    say: text => logs.push(text), reportGroup: async (...args) => reports.push(args),
    ...(state.clock || {}) });
  const say = (_level, text) => logs.push(text);
  const dmSent = new HomeDmSent(directory, say);
  const delivery = new HomeDelivery({ manager, directory, dmSent,
    connected: () => true, get: async () => ({ status: 'in_progress', thread: state.thread }),
    post: async () => ({}), download: async () => Buffer.from(''), say });
  delivery.sideRouter = dispatch;
  delivery.start();
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: manager.list, orderPrefixes: ['APP'],
    observe: record => delivery.receive(record), baselineMessage: () => {} });
  const group = (body, extra = {}) => inbox.group({ type: 'message', sender: 'fixture-human',
    room: 'group-dev', content: `@fixture-mouse ${body}`, ...extra });
  const dm = () => inbox.dm({ type: 'dm', sender: 'fixture-human', target: 'fixture-mouse',
    dmId: 'reply-fixture', content: 'reply body fixture' });
  async function deliver(expected) {
    await until(() => {
      delivery.tick();
      return sends.length === expected;
    });
  }
  return { directory, state, store, windows, manager, sends, reports, logs, newWindows, resumed,
    lookups, threads, queue, delivery, dmSent, group, dm, deliver, say };
}

const groupCases = [
  { name: 'no order', body: 'ordinary question', expected: 'main' },
  { name: 'two distinct orders', body: 'APP-1 APP-2', expected: 'main' },
  { name: 'threadless order', body: 'APP-1', thread: null, expected: 'main' },
  { name: 'no holding side', body: 'APP-1', holding: false, expected: 'main' },
  { name: 'awake holding side', body: 'APP-1', expected: 'side' },
  { name: 'collected holding side', body: 'APP-1', collected: true, expected: 'side' },
  { name: 'lookup failure is plain fallback', body: 'APP-1', lookupFailure: true, expected: 'main' },
  { name: 'resume failure uses established report', body: 'APP-1', collected: true, resumeFail: true, expected: 'main', report: 1 },
  { name: 'no main and no holding side keeps old selection', body: 'APP-1', withMain: false, holding: false, collected: true, expected: 'side' },
  { name: 'order still in review keeps the holding side', body: 'APP-1', status: 'auditing', expected: 'side' },
  { name: 'merged order waiting for restart stays with main', body: 'APP-1', status: 'pending_restart', expected: 'main' },
  { name: 'closed or cancelled order stays with main', body: 'APP-1', status: 'closed', collected: true, expected: 'main' },
  { name: 'local accepted order is still held by its side', body: 'APP-1', status: 'accepted', collected: true, expected: 'side' },
  { name: 'home accepted order still stays with main', body: 'APP-1', status: 'accepted', homeOrder: true, expected: 'main' },
  { name: 'holding side sending by its address is not sent back to itself', body: 'APP-1',
    sender: 'fixture-mouse-s12345678', expected: 'main' },
  { name: 'holding side sending by its display name is not sent back to itself', body: 'APP-1',
    sideAliases: ['Fixture Mouse · topic'], sender: 'Fixture Mouse · topic', expected: 'main' },
];
for (const row of groupCases) {
  test(`group thread target: ${row.name}`, async t => {
    const h = fixture(t, row);
    h.group(row.body, row.sender ? { sender: row.sender } : {});
    await h.deliver(1);
    assert.deepEqual(h.sends.map(send => send.id), [row.expected]);
    assert.equal(h.reports.length, row.report || 0);
    assert.equal(h.newWindows.length, 0);
    if (row.expected === 'side') assert.equal(h.sends[0].collected, false);
    if (row.lookupFailure) {
      assert.deepEqual(h.lookups, ['APP-1']);
      assert.equal(h.logs.filter(line => line.includes('正文单号查线失败')).length, 1);
      assert.equal(h.logs.some(line => line.includes('分窗重试')), false);
    }
  });
}

test('a threaded group leaves orderRef.id empty, keeps the live snapshot and does not name the side', async t => {
  const h = fixture(t);
  h.group('APP-1 APP-1 question');
  await h.deliver(1);
  assert.equal(h.sends[0].id, 'side');
  assert.deepEqual(h.sends[0].orderRefs, []);
  assert.match(h.sends[0].message, /APP-1｜in_progress/);
  assert.equal(h.newWindows.length, 0);
});

test('a busy holding side keeps the threaded group pending until its existing turn finishes', async t => {
  const h = fixture(t, { busy: true });
  h.group('APP-1');
  await until(() => h.delivery.queue.pending('side').length === 1);
  h.delivery.tick();
  assert.deepEqual(h.sends, []);
  assert.equal(h.delivery.hasPending('side'), true);
  h.state.busy = false;
  await h.deliver(1);
  assert.deepEqual(h.sends.map(send => send.id), ['side']);
  assert.equal(h.reports.length, 0);
  assert.equal(h.newWindows.length, 0);
});

test('a threaded group arriving during the real collect note keeps the side awake at the final idle gate', async t => {
  const h = fixture(t);
  const stopped = [], collectLines = [], phases = [];
  const rt = { state: 'idle', proc: {}, currentJob: null, backgroundTaskCount: () => 0,
    status: () => ({}), stop: () => stopped.push('side') };
  h.manager.runtime = id => id === 'side' ? rt : null;
  h.manager.on('side:collect', event => phases.push(event.phase));
  const collector = createSideWindows({ manager: h.manager, rosterStore: h.store,
    homeBridge: { delivery: h.delivery, requestData: async () => ({ orders: [] }) },
    logbook: { append: entry => collectLines.push(entry.text) }, collectTimeoutMs: 5000 });
  const send = h.manager.sendBackgroundMessage.bind(h.manager);
  let finishNote;
  h.manager.sendBackgroundMessage = (id, message, options) => {
    if (options.caller !== 'side-window') return send(id, message, options);
    rt.state = 'busy';
    h.state.busy = true;
    return new Promise(resolve => { finishNote = resolve; });
  };
  const collecting = collector.collect('side');
  await until(() => finishNote);
  h.group('APP-1');
  await until(() => h.delivery.queue.pending('side').length === 1);
  assert.equal(h.delivery.hasPending('side'), true);
  assert.deepEqual(h.sends, []);
  rt.state = 'idle';
  h.state.busy = false;
  finishNote({ text: 'note saved fixture' });
  await collecting;
  assert.deepEqual(stopped, []);
  assert.equal(h.manager.get('side').side.collected, false);
  assert.equal(collectLines.filter(line => line.includes('消息排着要递给它') && line.includes('这次不收')).length, 1);
  assert.deepEqual(phases, ['start', 'end']);
  await h.deliver(1);
  assert.deepEqual(h.sends.map(send => send.id), ['side']);
  assert.equal(h.reports.length, 0);
  assert.equal(h.newWindows.length, 0);
});

for (const kind of ['group', 'dm']) {
  test(`a collected ${kind} target waits in the real side queue then receives once`, async t => {
    const h = fixture(t, { collected: true, queued: true });
    if (kind === 'dm') h.dmSent.record('fixture-mouse', 'side');
    kind === 'group' ? h.group('APP-1') : h.dm();
    await until(() => h.queue.queued()[0]?.count === 1);
    assert.deepEqual(h.sends, []);
    assert.equal(h.newWindows.length, 0);
    h.state.queued = false;
    await h.queue.drain('seat');
    await h.deliver(1);
    assert.deepEqual(h.sends.map(send => send.id), ['side']);
    assert.equal(h.queue.queued().length, 0);
    assert.equal(h.reports.length, 0);
  });
}

const dmCases = [
  { name: 'no record', expected: 'main' },
  { name: 'last send from main', record: 'main', expected: 'main' },
  { name: 'last send from awake side', record: 'side', expected: 'side' },
  { name: 'last send from collected side', record: 'side', collected: true, expected: 'side' },
  { name: 'missing sender window', record: 'deleted', expected: 'main' },
  { name: 'older than twelve hours', record: 'side', age: 12 * 60 * 60 * 1000 + 1, expected: 'main' },
  { name: 'exactly twelve hours', record: 'side', age: 12 * 60 * 60 * 1000, expected: 'side' },
  { name: 'record reloaded after bridge rebuild', record: 'side', rebuild: true, expected: 'side' },
  { name: 'broken record file', broken: true, expected: 'main' },
  { name: 'collected side resume failure', record: 'side', collected: true, resumeFail: true, expected: 'main', report: 1 },
];
for (const row of dmCases) {
  test(`DM thread target: ${row.name}`, async t => {
    const h = fixture(t, row);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    if (row.record) h.dmSent.record('fixture-mouse', row.record);
    if (row.age) now += row.age;
    if (row.broken) fs.writeFileSync(path.join(h.directory, 'home-dm-sent.json'), '{bad-fixture');
    if (row.rebuild || row.broken) h.delivery.dmSent = new HomeDmSent(h.directory, h.say);
    h.dm();
    await h.deliver(1);
    assert.deepEqual(h.sends.map(send => send.id), [row.expected]);
    assert.equal(h.reports.length, row.report || 0);
    assert.equal(h.newWindows.length, 0);
    if (row.expected === 'side') assert.equal(h.sends[0].collected, false);
    if (row.broken) assert.equal(h.logs.filter(line => line.includes('记录不可读')).length, 1);
  });
}

test('a DM addressed by its record waits behind the busy side, not in the main', async t => {
  const h = fixture(t, { busy: true });
  h.dmSent.record('fixture-mouse', 'side');
  h.dm();
  h.delivery.tick();
  assert.equal(h.delivery.hasPending('side'), true);
  assert.equal(h.delivery.hasPending('main'), false);
  assert.deepEqual(h.sends, []);
  h.state.busy = false;
  await h.deliver(1);
  assert.deepEqual(h.sends.map(send => send.id), ['side']);
});

test('a hung group order lookup releases at five seconds without retry and does not hold the next message', async t => {
  const timers = new Map();
  const clock = { setTimer(fn, ms) { const id = {}; timers.set(id, { fn, ms }); return id; },
    clearTimer(id) { timers.delete(id); } };
  const h = fixture(t, { lookupHang: true, clock });
  h.group('APP-1');
  h.group('APP-2');
  await until(() => [...timers.values()].some(timer => timer.ms === 5000));
  [...timers.values()].find(timer => timer.ms === 5000).fn();
  await h.deliver(2);
  assert.deepEqual(h.lookups, ['APP-1', 'APP-2']);
  assert.deepEqual(h.sends.map(send => send.id).sort(), ['main', 'side']);
  assert.equal(h.reports.length, 0);
  assert.equal(h.newWindows.length, 0);
  assert.equal(h.logs.filter(line => line.includes('正文单号查线失败')).length, 1);
  assert.equal(h.logs.some(line => line.includes('分窗重试')), false);
  assert.equal(timers.size, 0);
});

test('a mouse mentioning its own threaded order still does not echo back to either window', async t => {
  const h = fixture(t);
  h.group('APP-1', { sender: 'fixture-mouse' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.lookups, []);
  assert.deepEqual(h.delivery.queue.state.pending, []);
  assert.deepEqual(h.sends, []);
});
