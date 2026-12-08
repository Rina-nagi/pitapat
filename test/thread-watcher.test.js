'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFakeProcess: fakeProcess } = require('./fixtures/pi-fixture');
const express = require('express');
const { open } = require('../src/db');
const { normalizeAgent } = require('../src/config');
const { AgentManager } = require('../src/lib/agent-manager');
const { createDispatcher } = require('../src/lib/dispatch');
const { buildIdentity } = require('../src/lib/identity');
const { createRosterStore } = require('../src/lib/roster-store');
const { createSideDispatch } = require('../src/lib/side-dispatch');
const { createSideQueue } = require('../src/lib/side-queue');
const { LogBook } = require('../src/lib/logbook');
const { createSideThreads } = require('../src/lib/side-threads');
const { createSideWindows } = require('../src/lib/side-window');
const { createThreadWatchStore } = require('../src/lib/thread-watch-store');
const { createWindowOpening } = require('../src/lib/window-opening');
const { createThreadWatcher } = require('../src/lib/thread-watcher');
const { createThreadWatchesRouter } = require('../src/routes/thread-watches');
const { WorkspaceRules } = require('../src/lib/workspace');
const { homeThreadName } = require('./home-thread-url.cjs');

async function waitFor(read, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function harness(t, { withWindow = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-watcher-'));
  const store = open(path.join(dir, 'watch.db'));
  const book = new LogBook(dir, { mirror: false });
  let nowMs = Date.parse('2026-11-01T00:00:00Z');
  const now = () => new Date(nowMs);
  const watches = createThreadWatchStore({ store, now });
  const procs = new Map();
  const workspaces = [{
    id: 'seat', displayName: 'Mouse', workDir: dir,
    homeIdentity: { id: 'mouse', name: '鼠', aliases: ['小鼠'] },
  }];
  const agent = normalizeAgent({
    id: 'main', workspace: 'seat', transport: 'local', runner: 'pi', workDir: dir,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'kimi-coding', model: 'watch-model', sessionDir: path.join(dir, 'sessions'), extensions: [], args: [] },
  }, workspaces);
  const manager = new AgentManager(withWindow ? [agent] : [], {
    dataDir: dir,
    logbook: book,
    kimiQuota: { get: () => Promise.resolve(null) },
    spawn: (_command, args) => {
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        const proc = fakeProcess();
        process.nextTick(() => {
          proc.say({ status: 'ready', provider: 'kimi-coding', authType: 'api_key' });
          proc.emit('close', 0, null);
        });
        return proc;
      }
      const proc = fakeProcess();
      const sessionDir = args[args.indexOf('--session-dir') + 1];
      const id = path.basename(sessionDir) === 'sessions' ? 'main' : path.basename(sessionDir).replace(/-sessions$/, '');
      procs.set(id, proc);
      return proc;
    },
  });
  t.after(async () => {
    await manager.destroyAll();
    try { book.close(); } catch {}
    try { store.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function addThread(name, { status = 'building', archived = false, next = '继续查' } = {}) {
    store.thread.create.run(name, 'mouse', status, 'public', 'main', '', next, null, '', '', null, '');
    if (archived) store.thread.archive.run(name);
  }

  function addWatch(thread, { owner = 'mouse', fireAt = '2026-10-31T23:59:00Z' } = {}) {
    return watches.create({ thread, owner, waiting_for: `等 ${thread}`, fire_at: fireAt });
  }

  function ready(id = 'main') {
    const proc = procs.get(id);
    if (!proc) throw new Error('fake pi has not started');
    proc.say({ type: 'response', command: 'get_state', success: true,
      data: { sessionId: 'watch-session', isStreaming: false } });
    return proc;
  }

  async function finish(text = 'ok', id = 'main') {
    const proc = procs.get(id);
    proc.say({ type: 'message_end', message: {
      role: 'assistant', stopReason: 'stop', provider: 'kimi-coding', model: 'watch-model',
      content: [{ type: 'text', text }], usage: { input: 1, output: 1, cost: { total: 0 } },
    } });
    proc.say({ type: 'agent_settled' });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  }

  const dispatcher = createDispatcher({
    manager, identity: buildIdentity(manager.list(), workspaces), workspace: new WorkspaceRules(manager.list()),
    hub: { post() {}, broadcast() {} }, config: { workspaces },
  });
  t.after(() => dispatcher.detach());
  return {
    agent, addThread, addWatch, book, dir, dispatcher, finish, manager, now, procs, ready, store, watches,
    advance: (ms) => { nowMs += ms; },
  };
}

function watcherFor(h, options = {}) {
  return createThreadWatcher({
    watches: options.watches || h.watches,
    threads: options.threads || createSideThreads({ store: h.store }),
    manager: options.manager || h.manager,
    dispatcher: options.dispatcher || h.dispatcher,
    homeBridge: options.homeBridge || null,
    now: options.now || h.now,
    say: options.say || (() => {}),
    clock: options.clock || { setInterval: () => ({ unref() {} }), clearInterval: () => {} },
  });
}

test('a due watch stays firing until the real runtime starts it, then becomes done exactly once', async (t) => {
  const h = harness(t);
  h.addThread('分支预写日志', { next: '读交接证据' });
  const watch = h.addWatch('分支预写日志');
  const lines = [];
  const watcher = watcherFor(h, { say: (level, text) => lines.push({ level, text }) });
  t.after(() => watcher.stop());
  watcher.start();

  await waitFor(() => h.watches.get(watch.id)?.state === 'firing', 'firing state');
  assert.equal(h.watches.get(watch.id).pending_text,
    '【App 的提醒，不是她说的话】盯梢到了：线「分支预写日志」。等的是：等 分支预写日志。下一步：读交接证据。');
  assert.equal(h.watches.get(watch.id).ended_at, null, 'calling send is not the delivery boundary');
  h.advance(11 * 60_000);
  await watcher.tick();
  assert.equal(h.watches.get(watch.id).state, 'firing', 'a queued reminder never expires after ten minutes');
  await waitFor(() => h.procs.get('main'), 'fake pi process');
  const proc = h.ready();
  await waitFor(() => h.watches.get(watch.id)?.state === 'done', 'onStart completion');
  await h.finish();

  const expected = '【App 的提醒，不是她说的话】盯梢到了：线「分支预写日志」。等的是：等 分支预写日志。下一步：读交接证据。';
  assert.equal(proc.written.join('').includes(expected), true);
  for (let i = 0; i < 3; i += 1) await watcher.tick();
  assert.equal(proc.written.join('').split(expected).length - 1, 1, 'later beats do not ring a done row again');
  assert.equal(lines.some((line) => line.text.includes('盯梢到点')), true);
  assert.equal(lines.some((line) => line.text.includes('盯梢递出了')), true);
});

test('an overdue active reminder still becomes firing instead of expiring in the scan', async (t) => {
  const h = harness(t, { withWindow: false });
  h.addThread('很早到点');
  const watch = h.addWatch('很早到点', { fireAt: '2026-10-31T23:40:00Z' });
  const watcher = watcherFor(h);
  t.after(() => watcher.stop());
  watcher.start();
  await waitFor(() => h.watches.get(watch.id)?.state === 'firing', 'overdue firing state');
  assert.equal(h.watches.get(watch.id).ended_why, null);
});

test('a slow queued reminder does not block later rows and closes before its prompt starts', async (t) => {
  const h = harness(t);
  h.addThread('先排队后结题');
  h.addThread('同拍第二条');
  const first = h.addWatch('先排队后结题');
  const second = h.addWatch('同拍第二条');
  const watcher = watcherFor(h);
  t.after(() => watcher.stop());
  watcher.start();

  await waitFor(() => h.watches.get(first.id)?.state === 'firing'
    && h.watches.get(second.id)?.state === 'firing', 'both due rows firing');
  const proc = await waitFor(() => h.procs.get('main'), 'slow fake pi process');
  h.store.db.prepare('UPDATE threads SET status = ? WHERE name = ?').run('done', first.thread);
  await watcher.tick();
  assert.deepEqual({ state: h.watches.get(first.id).state, why: h.watches.get(first.id).ended_why }, {
    state: 'stopped', why: 'thread_done',
  });
  assert.equal(h.watches.get(second.id).state, 'firing');

  h.ready();
  await waitFor(() => h.manager.status().main?.state === 'idle', 'stale first job skipped');
  await watcher.tick();
  await waitFor(() => proc.written.join('').includes('同拍第二条'), 'second reminder prompt');
  assert.equal(proc.written.join('').includes('先排队后结题'), false);
  assert.equal(h.watches.get(second.id).state, 'done');
  await h.finish();
});

test('send and onStart failures keep the pending row retryable', async (t) => {
  const h = harness(t);
  h.addThread('发送失败');
  const sendFailure = h.addWatch('发送失败');
  const lines = [];
  const failedSend = watcherFor(h, {
    dispatcher: { deliverDirect: async () => { throw Object.assign(new Error('send failed'), { code: 'send_failed' }); } },
    say: (_level, text) => lines.push(text),
  });
  t.after(() => failedSend.stop());
  failedSend.start();
  await waitFor(() => lines.some((line) => line.includes('send_failed')), 'send failure log');
  assert.equal(h.watches.get(sendFailure.id).state, 'firing');

  failedSend.stop();
  h.watches.unwatch(sendFailure.thread, sendFailure.owner);
  const complete = h.watches.complete;
  h.addThread('开始未完成');
  const incompleteStart = h.addWatch('开始未完成');
  h.watches.complete = (id, text) => id === incompleteStart.id ? null : complete(id, text);
  const incomplete = watcherFor(h, {
    dispatcher: { deliverDirect: async (_id, _text, options) => { options.onStart(); } },
    say: (_level, text) => lines.push(text),
  });
  t.after(() => incomplete.stop());
  incomplete.start();
  await waitFor(() => lines.some((line) => line.includes('thread_watch_not_firing')), 'incomplete onStart log');
  assert.equal(h.watches.get(incompleteStart.id).state, 'firing');
  incomplete.stop();
  h.watches.unwatch(incompleteStart.thread, incompleteStart.owner);

  h.addThread('开始写库失败');
  const writeFailure = h.addWatch('开始写库失败');
  h.watches.complete = (id, text) => {
    if (id === writeFailure.id) throw Object.assign(new Error('complete write failed'), { code: 'SQLITE_IOERR' });
    return complete(id, text);
  };
  const failedStart = watcherFor(h, { say: (_level, text) => lines.push(text) });
  t.after(() => failedStart.stop());
  failedStart.start();
  const proc = await waitFor(() => h.procs.get('main'), 'real runtime process');
  h.ready();
  await waitFor(() => lines.some((line) => line.includes('SQLITE_IOERR')), 'real onStart write failure log');
  assert.equal(h.watches.get(writeFailure.id).state, 'firing');
  assert.equal(proc.written.join('').includes('盯梢到了：线「开始写库失败」'), false,
    'a failed onStart does not begin the model turn');
});

function sideHarness(t, { withWindow = true, collected = true } = {}) {
  const h = harness(t, { withWindow });
  h.addThread('收起副窗提醒');
  h.store.thread.create.run('Mouse · 收起副窗提醒', 'seat', 'building', 'public', 'branch', '', '',
    null, '', '收起副窗提醒', null, '');
  const workspaces = [{
    id: 'seat', displayName: 'Mouse', workDir: h.dir, sideLimit: 1,
    homeIdentity: { id: 'mouse', name: '鼠', aliases: ['小鼠'] },
  }];
  const raw = [{
    id: 'side', displayName: 'Mouse · 收起副窗提醒', workspace: 'seat', transport: 'local',
    runner: 'pi', workDir: h.dir, idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'kimi-coding', model: 'watch-model', sessionDir: path.join(h.dir, 'side-sessions'), extensions: [], args: [] },
    side: { parent: withWindow ? 'main' : null, branch: 'Mouse · 收起副窗提醒', parentThread: '收起副窗提醒', collected, resume: 'session' },
  }];
  const agent = normalizeAgent(raw[0], workspaces);
  assert.equal(h.manager.add(agent), true);
  const agentsFile = path.join(h.dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: raw }, null, 2));
  if (withWindow) raw.unshift(h.agent);
  const identity = buildIdentity(h.manager.list(), workspaces);
  const workspace = new WorkspaceRules(h.manager.list());
  const config = { workspaces };
  const rosterStore = createRosterStore({
    manager: h.manager, identity, workspace, config, roster: raw, agentsFile,
  });
  const lines = [];
  const sides = createSideWindows({ manager: h.manager, rosterStore, store: h.store,
    homeBridge: null, logbook: { append: ({ text }) => lines.push(text) } });
  const openings = createWindowOpening({
    manager: h.manager, rosterStore, sides, homeBridge: null, validateConfig: () => null,
  });
  const queue = createSideQueue({ sides, openings, threads: sides.threads, rosterStore,
    say: (text) => lines.push(text),
    failMessage: (message, failure) => sideDispatch.failMessage(message, failure) });
  openings.setQueue(queue);
  const sideDispatch = createSideDispatch({
    openings, rosterStore, homeBridge: null, threads: sides.threads, queue,
    say: (text) => lines.push(text),
  });
  const dispatcher = createDispatcher({
    manager: h.manager, identity, workspace, hub: { post() {}, broadcast() {} },
    config: { remoteBridge: { reconnectWaitMs: 10 }, workspaces },
  });
  dispatcher.setSideRouter(sideDispatch);
  t.after(() => dispatcher.detach());
  const sent = [];
  h.manager.on('delivery', (event) => { if (event.delivery === 'watch') sent.push(event.agent); });
  const watcher = (options = {}) => {
    const instance = watcherFor(h, { dispatcher, say: (_level, text) => lines.push(text), ...options });
    t.after(() => instance.stop());
    return instance;
  };
  const occupy = () => {
    const entry = { ...raw.find((row) => row.id === 'side'), id: 'occupant', displayName: 'Mouse · other',
      side: { branch: 'Mouse · other', parentThread: 'other', collected: false },
      pi: { ...agent.pi, sessionDir: path.join(h.dir, 'occupant-sessions') } };
    rosterStore.commitRoster([...rosterStore.roster, entry], rosterStore.workspaces,
      (agents) => assert.equal(h.manager.add(agents.find((row) => row.id === 'occupant')), true));
  };
  const releaseSeat = () => {
    rosterStore.commitRoster(rosterStore.roster.filter((row) => row.id !== 'occupant'), rosterStore.workspaces,
      () => h.manager.remove('occupant'));
  };
  const prime = async (id = 'side') => {
    const pending = h.manager.sendBackgroundMessage(id, '已有的一轮', { showReply: true });
    await waitFor(() => h.procs.get(id), `${id} fake pi`);
    h.ready(id);
    await h.finish('已有一轮完成', id);
    await pending;
  };
  return { ...h, dispatcher, lines, openings, queue, rosterStore, sent, sides, watcher, prime, occupy, releaseSeat };
}

test('a collected side with no main follows the real resume path before delivery', async (t) => {
  const h = sideHarness(t, { withWindow: false });
  const { lines } = h;
  const watch = h.addWatch('收起副窗提醒');
  const watcher = h.watcher();
  assert.equal(h.manager.get('side').side.collected, true);
  assert.equal(h.manager.status().side.state, 'unspawned');
  watcher.start();

  await waitFor(() => h.manager.get('side').side.collected === false, 'collected marker cleared');
  assert.equal(lines.some((line) => line.includes('接回副窗 Mouse · 收起副窗提醒')), true);
  const proc = await waitFor(() => h.procs.get('side'), 'resumed side process');
  h.ready('side');
  await waitFor(() => proc.written.join('').includes('你回来了'), 'resume briefing');
  await h.finish('接回完成', 'side');
  await waitFor(() => h.watches.get(watch.id).state === 'done', 'watch starts after resume briefing');
  await waitFor(() => proc.written.join('').includes('【App 的提醒，不是她说的话】'), 'watch prompt');
  await h.finish('提醒完成', 'side');
  assert.equal(h.manager.get('side').side.collected, false);
  assert.equal(proc.written.join('').split('【App 的提醒，不是她说的话】').length - 1, 1);
});

test('workspace fallback delivers a generic watch when no workspace identity exists', async (t) => {
  const h = harness(t, { withWindow: false });
  h.addThread('通用版窗口');
  const watch = h.addWatch('通用版窗口', { owner: 'seat' });
  const agent = { id: 'main', workspace: 'seat', transport: 'local' };
  const manager = {
    list: () => [agent], get: (id) => id === agent.id ? agent : null,
    status: () => ({ main: { state: 'idle', queueLength: 0, washLocked: false } }),
  };
  const sent = [];
  const dispatcher = { deliverDirect: async (id, text, options) => {
    sent.push({ id, text });
    options.onStart();
  } };
  const watcher = watcherFor(h, { manager, dispatcher });
  t.after(() => watcher.stop());
  watcher.start();

  await waitFor(() => h.watches.get(watch.id)?.state === 'done', 'workspace fallback completion');
  assert.deepEqual(sent.map((entry) => entry.id), ['main']);
  assert.equal(sent[0].text.includes('盯梢到了：线「通用版窗口」'), true);
});

test('home window selection ignores a workspace id colliding with the owner', async (t) => {
  const h = harness(t, { withWindow: false });
  h.addThread('身份撞名提醒');
  const watch = h.addWatch('身份撞名提醒', { owner: 'mouse-a' });
  const wrong = {
    id: 'wrong', workspace: 'mouse-a', transport: 'local',
    workspaceIdentity: { id: 'mouse-b', name: '乙', aliases: [] },
  };
  const right = {
    id: 'right', workspace: 'seat-a', transport: 'local',
    workspaceIdentity: { id: 'mouse-a', name: '甲', aliases: [] },
  };
  const windows = [wrong, right];
  const manager = {
    list: () => windows,
    get: (id) => windows.find((window) => window.id === id) || null,
    status: () => ({
      wrong: { state: 'idle', queueLength: 0, washLocked: false },
      right: { state: 'idle', queueLength: 0, washLocked: false },
    }),
  };
  const sent = [];
  const dispatcher = { deliverDirect: async (id, _text, options) => { sent.push(id); options.onStart(); } };
  const homeBridge = { delivery: { hasPending: () => false } };
  const watcher = watcherFor(h, {
    manager, dispatcher, homeBridge, threads: createSideThreads({ store: h.store }),
  });
  t.after(() => watcher.stop());
  watcher.start();
  await waitFor(() => h.watches.get(watch.id)?.state === 'done', 'home identity delivery');
  assert.deepEqual(sent, ['right']);
});

test('a generic window without a workspace receives its own watch with the exact delivery contract', async (t) => {
  const h = harness(t, { withWindow: false });
  h.addThread('无工作区窗口', { next: '' });
  const watch = h.addWatch('无工作区窗口', { owner: 'orphan' });
  const agent = { id: 'orphan', workspace: null, transport: 'local' };
  const manager = {
    list: () => [agent], get: (id) => id === agent.id ? agent : null,
    status: () => ({ orphan: { state: 'idle', queueLength: 0, washLocked: false } }),
  };
  let delivery = null;
  let interval = null;
  const dispatcher = { deliverDirect: async (id, text, options) => {
    delivery = { id, text, options };
    options.onStart();
  } };
  const watcher = watcherFor(h, {
    manager, dispatcher,
    clock: { setInterval: (_fn, ms) => { interval = ms; return { unref() {} }; }, clearInterval() {} },
  });
  t.after(() => watcher.stop());
  watcher.start();
  await waitFor(() => h.watches.get(watch.id)?.state === 'done', 'window-id fallback delivery');
  assert.equal(interval, 60_000);
  assert.equal(delivery.id, 'orphan');
  assert.equal(delivery.options.showReply, true);
  assert.equal(delivery.text,
    '【App 的提醒，不是她说的话】盯梢到了：线「无工作区窗口」。等的是：等 无工作区窗口。下一步：（还没写）。');
});

test('delivery waits at every busy gate and an offline window can receive on a later beat', async (t) => {
  const h = harness(t, { withWindow: false });
  h.addThread('忙门提醒');
  const watch = h.addWatch('忙门提醒');
  const agent = normalizeAgent({
    id: 'main', workspace: 'seat', transport: 'local', runner: 'exec',
    exec: { command: '/bin/true' }, workDir: '/tmp',
  });
  agent.workspaceIdentity = { id: 'mouse', name: 'Mouse', aliases: [] };
  let online = false;
  let status = { state: 'starting', queueLength: 0, washLocked: false };
  let homePending = false;
  const manager = {
    list: () => online ? [agent] : [],
    status: () => online ? { main: status } : {},
  };
  let sends = 0;
  const dispatcher = { deliverDirect: async (_id, _text, options) => { sends += 1; options.onStart(); } };
  const homeBridge = { delivery: { hasPending: () => homePending } };
  const watcher = watcherFor(h, { manager, dispatcher, homeBridge });
  t.after(() => watcher.stop());
  watcher.start();
  await waitFor(() => h.watches.get(watch.id)?.state === 'firing', 'offline firing row');
  assert.equal(sends, 0);

  online = true;
  await watcher.tick();
  assert.equal(sends, 0, 'a starting window stays closed');
  status = { state: 'idle', queueLength: 1, washLocked: false };
  await watcher.tick();
  assert.equal(sends, 0, 'a queued window stays closed');
  status = { state: 'idle', queueLength: 0, washLocked: true };
  await watcher.tick();
  assert.equal(sends, 0, 'a wash-locked window stays closed');
  status = { state: 'idle', queueLength: 0, washLocked: false };
  homePending = true;
  await watcher.tick();
  assert.equal(sends, 0, 'a window with home delivery pending stays closed');

  homePending = false;
  await watcher.tick();
  assert.equal(sends, 1);
  assert.equal(h.watches.get(watch.id).state, 'done');
});

test('done, archived, missing, stopped, and expired lifecycle cells keep their exact state', async (t) => {
  const h = harness(t, { withWindow: false });
  h.addThread('已完成', { status: 'done' });
  h.addThread('已归档', { archived: true });
  const doneThread = h.addWatch('已完成');
  const doneFiring = h.addWatch('已完成-排队');
  h.addThread('已完成-排队', { status: 'done' });
  h.watches.fire(doneFiring.id, 'queued before done');
  const archivedThread = h.addWatch('已归档');
  h.watches.fire(archivedThread.id, 'queued before archive');
  const missingThread = h.addWatch('已经删掉');
  const missingFiring = h.addWatch('已经删掉-排队');
  h.watches.fire(missingFiring.id, 'queued before delete');

  h.addThread('已经响过');
  const doneWatch = h.addWatch('已经响过', { owner: 'terminal-done' });
  h.watches.fire(doneWatch.id, 'pending');
  h.watches.complete(doneWatch.id, 'pending');
  h.addThread('已经撤掉');
  const stoppedWatch = h.addWatch('已经撤掉', { owner: 'terminal-stopped' });
  h.watches.unwatch(stoppedWatch.thread, stoppedWatch.owner);
  const before = [doneWatch, stoppedWatch].map((row) => h.watches.get(row.id));

  const read = [];
  const realThreads = createSideThreads({ store: h.store });
  const watcher = watcherFor(h, { threads: { getThread: (name) => { read.push(name); return realThreads.getThread(name); } } });
  t.after(() => watcher.stop());
  watcher.start();
  await waitFor(() => h.watches.get(missingThread.id)?.state === 'stopped', 'closed thread scan');

  assert.equal(h.watches.get(doneThread.id).ended_why, 'thread_done');
  assert.equal(h.watches.get(doneFiring.id).ended_why, 'thread_done');
  assert.deepEqual({ state: h.watches.get(archivedThread.id).state, why: h.watches.get(archivedThread.id).ended_why,
    pending: h.watches.get(archivedThread.id).pending_text }, {
    state: 'stopped', why: 'thread_archived', pending: null,
  });
  assert.equal(h.watches.get(missingThread.id).ended_why, 'thread_gone');
  assert.equal(h.watches.get(missingFiring.id).ended_why, 'thread_gone');
  h.store.thread.unarchive.run('已归档');
  await watcher.tick();
  assert.deepEqual({ state: h.watches.get(archivedThread.id).state, why: h.watches.get(archivedThread.id).ended_why }, {
    state: 'stopped', why: 'thread_archived',
  }, 'an active watch stopped by archive never revives when the thread is restored');
  assert.deepEqual([doneWatch, stoppedWatch].map((row) => h.watches.get(row.id)), before);
  assert.equal(read.includes('已经响过') || read.includes('已经撤掉'), false,
    'terminal watch rows are not read or delivered');
});

test('home lifecycle outcomes preserve both active and firing rows except terminal threads', async (t) => {
  const h = harness(t, { withWindow: false });
  const outcomes = {
    gone: Object.assign(new Error('missing'), { statusCode: 404 }),
    server: Object.assign(new Error('server'), { statusCode: 500 }),
    unauthorized: Object.assign(new Error('unauthorized'), { statusCode: 401 }),
    timeout: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
  };
  const homeBridge = {
    threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    requestData: async (_method, route) => {
      const name = homeThreadName(route);
      const outcome = name.replace(/-(active|firing)$/, '');
      if (outcomes[outcome]) throw outcomes[outcome];
      if (outcome === 'invalid') return {};
      if (outcome === 'home-done') return { thread: name, owner: 'mouse', status: '完成', next: '' };
      return { thread: name, owner: 'mouse', status: '施工中', next: '等家里恢复' };
    },
  };
  const ids = {};
  for (const outcome of ['gone', 'server', 'unauthorized', 'timeout', 'invalid', 'home-done']) {
    for (const state of ['active', 'firing']) {
      const name = `${outcome}-${state}`;
      ids[name] = h.addWatch(name, { owner: `mouse-${outcome}` }).id;
      if (state === 'firing') h.watches.fire(ids[name], `pending ${name}`);
    }
  }
  ids['open-home'] = h.addWatch('open-home', { owner: 'mouse-2' }).id;
  const watcher = watcherFor(h, { homeBridge, threads: createSideThreads({ store: h.store, homeBridge }) });
  t.after(() => watcher.stop());
  watcher.start();
  await waitFor(() => h.watches.get(ids['gone-active'])?.state === 'stopped'
    && h.watches.get(ids['gone-firing'])?.state === 'stopped'
    && h.watches.get(ids['open-home'])?.state === 'firing', 'home scan');

  for (const outcome of ['gone', 'home-done']) {
    const why = outcome === 'gone' ? 'thread_gone' : 'thread_done';
    for (const state of ['active', 'firing']) assert.equal(h.watches.get(ids[`${outcome}-${state}`]).ended_why, why);
  }
  for (const outcome of ['server', 'unauthorized', 'timeout', 'invalid']) {
    assert.deepEqual({
      active: h.watches.get(ids[`${outcome}-active`]).state,
      firing: h.watches.get(ids[`${outcome}-firing`]).state,
    }, { active: 'active', firing: 'firing' }, outcome);
  }
});

test('an unreadable home row cannot deliver a firing reminder through an otherwise eligible window', async (t) => {
  const h = harness(t);
  const watch = h.addWatch('家里坏行');
  h.watches.fire(watch.id, 'pending unreadable home row');
  let sends = 0;
  const homeBridge = {
    threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    requestData: async () => ({}),
    delivery: { hasPending: () => false },
  };
  const lines = [];
  const watcher = watcherFor(h, {
    homeBridge,
    threads: createSideThreads({ store: h.store, homeBridge }),
    dispatcher: { deliverDirect: async (_id, _text, options) => { sends += 1; options.onStart(); } },
    say: (_level, text) => lines.push(text),
  });
  t.after(() => watcher.stop());
  watcher.start();
  await waitFor(() => lines.some((line) => line.includes('盯梢读不到线'))
    || h.watches.get(watch.id).state !== 'firing', 'unreadable home row processed');
  assert.equal(h.manager.status().main.state, 'unspawned', 'the owner window is present and eligible');
  assert.equal(h.watches.get(watch.id).state, 'firing');
  assert.equal(sends, 0);
});

test('a rejected generic read, including 404, keeps a firing reminder pending and undelivered', async (t) => {
  const h = harness(t);
  const watch = h.addWatch('通用读取失败');
  h.watches.fire(watch.id, 'pending generic failure');
  let sends = 0;
  const lines = [];
  const watcher = watcherFor(h, {
    threads: { getThread: async () => { throw Object.assign(new Error('upstream 404'), { statusCode: 404 }); } },
    dispatcher: { deliverDirect: async () => { sends += 1; } },
    say: (_level, text) => lines.push(text),
  });
  t.after(() => watcher.stop());
  watcher.start();
  await waitFor(() => lines.some((line) => line.includes('upstream 404')), 'generic read failure log');
  assert.equal(h.watches.get(watch.id).state, 'firing');
  assert.equal(sends, 0);
});

test('a work-row query failure is logged and does not escape the watcher beat', async (t) => {
  const h = harness(t, { withWindow: false });
  h.watches.workRows = () => { throw Object.assign(new Error('work table locked'), { code: 'SQLITE_BUSY' }); };
  const lines = [];
  const watcher = watcherFor(h, { say: (_level, text) => lines.push(text) });
  t.after(() => watcher.stop());
  watcher.start();
  await waitFor(() => lines.some((line) => line.includes('盯梢这一拍失败（SQLITE_BUSY）')), 'beat failure log');
  await new Promise((resolve) => setImmediate(resolve));
  const before = lines.length;
  await assert.doesNotReject(() => watcher.tick());
  assert.equal(lines.length, before + 1, 'a later beat still runs after the table read failure');
});

test('stop and overlapping beats cannot write after a held thread read returns', async (t) => {
  const h = harness(t);
  const watch = h.addWatch('慢线');
  let release;
  let reads = 0;
  const held = new Promise((resolve) => { release = resolve; });
  let interval;
  const watcher = watcherFor(h, {
    threads: { getThread: () => { reads += 1; return held; } },
    clock: { setInterval: (fn) => { interval = fn; return { unref() {} }; }, clearInterval: () => {} },
  });
  watcher.start();
  await waitFor(() => reads === 1, 'held read');
  interval();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1, 'a second beat is skipped while the first is unfinished');
  watcher.stop();
  release({ name: '慢线', owner: 'mouse', status: 'building', next: 'later' });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.watches.get(watch.id).state, 'active');
  assert.equal(h.procs.size, 0);
});

test('HTTP DELETE during a held read prevents the real AgentManager fake pi from receiving a prompt', async (t) => {
  const h = harness(t);
  h.addThread('HTTP 撤销竞态');
  const watch = h.addWatch('HTTP 撤销竞态');
  let enteredRead = false;
  let releaseResolve;
  const release = new Promise((resolve) => { releaseResolve = resolve; });
  const watcher = watcherFor(h, { threads: { getThread: async () => {
    enteredRead = true;
    await release;
    return { name: watch.thread, owner: watch.owner, status: 'building', next: '不该收到' };
  } } });
  t.after(() => watcher.stop());

  const app = express();
  app.use(express.json());
  const requireToken = (req, _res, next) => {
    req.mousecrewAuth = { kind: 'scoped', agent: 'main' };
    req.mousecrewAgent = 'main';
    next();
  };
  app.use(createThreadWatchesRouter({
    watches: h.watches, threads: createSideThreads({ store: h.store }), manager: h.manager,
    requireToken, now: h.now,
  }));
  const server = http.createServer(app);
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    if (server.listening) server.close(resolve);
    else resolve();
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  watcher.start();
  await waitFor(() => enteredRead, 'held read');
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/thread-watches/${encodeURIComponent(watch.thread)}`, {
    method: 'DELETE', headers: { Authorization: 'Bearer test' },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).state, 'stopped');
  releaseResolve();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.watches.get(watch.id).state, 'stopped');
  assert.equal(h.manager.status().main.state, 'unspawned');
  assert.equal(h.manager.status().main.queueLength, 0);
  assert.equal(h.procs.size, 0, 'the fake pi process never starts and receives no reminder');
});

test('HTTP DELETE during a held firing read does not resume a collected side or call delivery', async (t) => {
  const h = harness(t, { withWindow: false });
  h.addThread('HTTP 撤销竞态');
  const watch = h.addWatch('HTTP 撤销竞态');
  h.watches.fire(watch.id, '不该收到');
  const workspaces = [{
    id: 'seat', displayName: 'Mouse', workDir: h.dir,
    homeIdentity: { id: 'mouse', name: '鼠', aliases: ['小鼠'] },
  }];
  const side = normalizeAgent({
    id: 'side', displayName: 'Mouse · HTTP 撤销竞态', workspace: 'seat', transport: 'local',
    runner: 'pi', workDir: h.dir, idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'kimi-coding', model: 'watch-model', sessionDir: path.join(h.dir, 'side-sessions'), extensions: [], args: [] },
    side: { branch: 'Mouse · HTTP 撤销竞态', parentThread: 'HTTP 撤销竞态', collected: true, resume: 'session' },
  }, workspaces);
  assert.equal(h.manager.add(side), true);
  let enteredRead = false;
  let releaseResolve;
  const release = new Promise((resolve) => { releaseResolve = resolve; });
  let deliveryCalls = 0;
  const dispatcher = { deliverDirect: async () => {
    deliveryCalls += 1;
    h.manager.get('side').side.collected = false;
  } };
  const watcher = watcherFor(h, {
    dispatcher,
    threads: { getThread: async () => {
      enteredRead = true;
      await release;
      return { name: watch.thread, owner: watch.owner, status: 'building', next: '不该收到' };
    } },
  });
  t.after(() => watcher.stop());

  const app = express();
  app.use(express.json());
  const requireToken = (req, _res, next) => {
    req.mousecrewAuth = { kind: 'scoped', agent: 'side' };
    req.mousecrewAgent = 'side';
    next();
  };
  app.use(createThreadWatchesRouter({
    watches: h.watches, threads: createSideThreads({ store: h.store }), manager: h.manager,
    requireToken, now: h.now,
  }));
  const server = http.createServer(app);
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    if (server.listening) server.close(resolve);
    else resolve();
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  watcher.start();
  await waitFor(() => enteredRead, 'held firing read');
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/thread-watches/${encodeURIComponent(watch.thread)}`, {
    method: 'DELETE', headers: { Authorization: 'Bearer test' },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).state, 'stopped');
  releaseResolve();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.watches.get(watch.id).state, 'stopped');
  assert.equal(deliveryCalls, 0);
  assert.equal(h.manager.get('side').side.collected, true);
});

test('unwatching while an unspawned runtime is starting makes freshness drop the queued reminder', async (t) => {
  const h = harness(t);
  h.addThread('启动中撤掉');
  const watch = h.addWatch('启动中撤掉');
  let onStartAttempts = 0;
  const complete = h.watches.complete;
  h.watches.complete = (...args) => {
    onStartAttempts += 1;
    return complete(...args);
  };
  const watcher = watcherFor(h);
  t.after(() => watcher.stop());
  watcher.start();
  const proc = await waitFor(() => h.procs.get('main'), 'starting fake pi');
  await waitFor(() => h.watches.get(watch.id)?.state === 'firing', 'queued firing state');
  h.watches.unwatch(watch.thread, watch.owner);
  h.ready();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.watches.get(watch.id).state, 'stopped');
  assert.equal(onStartAttempts, 0, 'freshness rejects the queued reminder before onStart');
  assert.equal(proc.written.join('').includes('【App 的提醒，不是她说的话】'), false);
});

test('a terminal thread logs the stopped watch with its name and reason', async (t) => {
  const h = harness(t, { withWindow: false });
  h.addThread('结题日志线', { status: 'done' });
  const watch = h.addWatch('结题日志线');
  const lines = [];
  const watcher = watcherFor(h, { say: (level, text) => lines.push({ level, text }) });
  t.after(() => watcher.stop());
  watcher.start();

  await waitFor(() => h.watches.get(watch.id)?.state === 'stopped', 'terminal watch stopped');
  assert.deepEqual(lines, [{ level: 'info', text: '盯梢停了：线「结题日志线」（thread_done）' }]);
});

test('an eligible firing row cannot start a second delivery while the first remains in flight', async (t) => {
  const h = harness(t);
  h.addThread('同一行在途');
  const watch = h.addWatch('同一行在途');
  let calls = 0;
  let enteredResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  let releaseResolve;
  const release = new Promise((resolve) => { releaseResolve = resolve; });
  let finishedResolve;
  const finished = new Promise((resolve) => { finishedResolve = resolve; });
  const dispatcher = { deliverDirect: async () => {
    calls += 1;
    enteredResolve();
    await release;
    finishedResolve();
    return { skipped: true };
  } };
  const watcher = watcherFor(h, { dispatcher });
  t.after(() => { watcher.stop(); releaseResolve(); });
  watcher.start();

  await entered;
  assert.equal(h.watches.get(watch.id).state, 'firing');
  await new Promise((resolve) => setImmediate(resolve));
  await watcher.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1, 'a later beat cannot overlap delivery for the same row');
  releaseResolve();
  await finished;
  assert.equal(h.watches.get(watch.id).state, 'firing');
});

test('stopping after delivery is queued makes freshness skip it and leaves the row firing', async (t) => {
  const h = harness(t);
  h.addThread('退出前已排队');
  const watch = h.addWatch('退出前已排队');
  let enteredResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  let releaseResolve;
  const release = new Promise((resolve) => { releaseResolve = resolve; });
  let finishedResolve;
  const finished = new Promise((resolve) => { finishedResolve = resolve; });
  let starts = 0;
  const dispatcher = { deliverDirect: async (_id, _text, options) => {
    enteredResolve();
    await release;
    const stale = options.freshness();
    if (stale) {
      finishedResolve();
      return { skipped: true };
    }
    starts += 1;
    options.onStart();
    finishedResolve();
    return { skipped: false };
  } };
  const watcher = watcherFor(h, { dispatcher });
  t.after(() => { watcher.stop(); releaseResolve(); });
  watcher.start();

  await entered;
  assert.equal(h.watches.get(watch.id).state, 'firing');
  watcher.stop();
  releaseResolve();
  await finished;
  assert.equal(starts, 0, 'a queued reminder cannot start after the watcher stops');
  assert.equal(h.watches.get(watch.id).state, 'firing');
});

for (const thread of ['Mouse · 收起副窗提醒', '收起副窗提醒']) {
  test(`an idle holding side wins over the main for ${thread}`, async (t) => {
    const h = sideHarness(t, { collected: false });
    await h.prime();
    const watch = h.addWatch(thread);
    const watcher = h.watcher();
    watcher.start();
    await waitFor(() => h.watches.get(watch.id).state === 'done', 'holding side starts watch');
    assert.deepEqual(h.sent, ['side']);
    assert.equal(h.procs.has('main'), false);
    assert.equal(h.manager.status().main.state, 'unspawned');
    const logs = h.lines.filter((line) => line.includes('盯梢递出了'));
    assert.equal(logs.length, 1);
    assert.match(logs[0], /窗口「Mouse · 收起副窗提醒」（side）/);
    await h.finish('提醒完成', 'side');
  });
}

test('without a main or holding side the original selection still delivers to an unrelated awake side once', async (t) => {
  const h = sideHarness(t, { withWindow: false, collected: false });
  await h.prime();
  h.addThread('不持线的盯梢');
  const watch = h.addWatch('不持线的盯梢');
  const watcher = h.watcher();
  watcher.start();
  await waitFor(() => h.watches.get(watch.id).state === 'done', 'original no-main side fallback');
  assert.deepEqual(h.sent, ['side']);
  await h.finish('提醒完成', 'side');
  for (let i = 0; i < 3; i += 1) await watcher.tick();
  assert.deepEqual(h.sent, ['side']);
  assert.equal(h.watches.get(watch.id).state, 'done');
});

for (const gate of ['running', 'queued', 'home-pending']) {
  test(`a holding side at the ${gate} busy gate waits instead of sending to the main`, async (t) => {
    const h = sideHarness(t, { collected: false });
    await h.prime();
    let homePending = gate === 'home-pending';
    const pending = [];
    if (gate !== 'home-pending') pending.push(h.manager.sendBackgroundMessage('side', '正在干活', { showReply: true }));
    if (gate === 'queued') pending.push(h.manager.sendBackgroundMessage('side', '还有一条', { showReply: true }));
    const watch = h.addWatch('Mouse · 收起副窗提醒');
    const watcher = h.watcher({ homeBridge: { delivery: { hasPending: () => homePending } } });
    watcher.start();
    await waitFor(() => h.watches.get(watch.id).state === 'firing', 'busy watch pending');
    await new Promise((resolve) => setImmediate(resolve));
    await watcher.tick();
    assert.deepEqual(h.sent, []);
    assert.equal(h.procs.has('main'), false);
    homePending = false;
    for (const job of pending) { await h.finish('先前一轮结束', 'side'); await job; }
    await watcher.tick();
    await waitFor(() => h.watches.get(watch.id).state === 'done', 'idle side later receives');
    assert.deepEqual(h.sent, ['side']);
    await h.finish('提醒完成', 'side');
  });
}

test('a collecting side waits, then the truly stopped side resumes through the original path', async (t) => {
  const h = sideHarness(t, { collected: false });
  await h.prime();
  const oldProc = h.procs.get('side');
  const collecting = h.sides.collect('side');
  await waitFor(() => h.manager.status().side.state === 'busy', 'real collect note running');
  const watch = h.addWatch('Mouse · 收起副窗提醒');
  const watcher = h.watcher();
  watcher.start();
  await waitFor(() => h.watches.get(watch.id).state === 'firing', 'collecting watch pending');
  assert.deepEqual(h.sent, []);
  await h.finish('记好了下一步', 'side');
  await collecting;
  assert.equal(h.manager.get('side').side.collected, true);
  assert.equal(h.manager.status().side.state, 'stopped');
  assert.equal(h.manager.status().side.queueLength, 0);
  await watcher.tick();
  await waitFor(() => h.procs.get('side') !== oldProc, 'stopped side process resumed');
  h.ready('side');
  await h.finish('接回完成', 'side');
  await waitFor(() => h.watches.get(watch.id).state === 'done', 'resumed side watch');
  assert.deepEqual(h.sent, ['side']);
  assert.equal(h.procs.has('main'), false);
  await h.finish('提醒完成', 'side');
});

test('a collected holding side resumes despite an existing main', async (t) => {
  const h = sideHarness(t);
  const watch = h.addWatch('Mouse · 收起副窗提醒');
  const watcher = h.watcher();
  watcher.start();
  await waitFor(() => h.procs.get('side'), 'collected holding side process');
  assert.equal(h.manager.get('side').side.collected, false);
  assert.equal(h.watches.get(watch.id).state, 'firing');
  h.ready('side');
  await h.finish('接回完成', 'side');
  await waitFor(() => h.watches.get(watch.id).state === 'done', 'collected side watch');
  assert.deepEqual(h.sent, ['side']);
  assert.equal(h.procs.has('main'), false);
  await h.finish('提醒完成', 'side');
});

async function queuedWatch(t, options = {}) {
  const h = sideHarness(t, options);
  h.occupy();
  const watch = h.addWatch('Mouse · 收起副窗提醒');
  const watcher = h.watcher();
  watcher.start();
  await waitFor(() => h.queue.queued()[0]?.count === 1, 'real side queue receives watch');
  await new Promise((resolve) => setImmediate(resolve));
  return { h, watch, watcher };
}

test('three later beats do not duplicate a queued watch and a free seat delivers once', async (t) => {
  const { h, watch, watcher } = await queuedWatch(t);
  for (let i = 0; i < 3; i += 1) {
    await watcher.tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.queue.queued()[0].count, 1, 'one transferred message, not one per beat');
    assert.equal(h.watches.get(watch.id).state, 'firing');
  }
  h.releaseSeat();
  await h.queue.drain('seat');
  await waitFor(() => h.procs.get('side'), 'queued side process');
  h.ready('side');
  await h.finish('接回完成', 'side');
  await waitFor(() => h.watches.get(watch.id).state === 'done', 'queued watch starts');
  assert.deepEqual(h.sent, ['side']);
  await h.finish('提醒完成', 'side');
  await watcher.tick();
  assert.equal(h.queue.queued().length, 0);
  assert.deepEqual(h.sent, ['side']);
});

for (const withWindow of [false, true]) {
  test(`a queued resume failure ${withWindow ? 'with' : 'without'} a main returns ownership or completes exactly once`, async (t) => {
    const { h, watch, watcher } = await queuedWatch(t, { withWindow });
    h.store.thread.archive.run('收起副窗提醒');
    h.releaseSeat();
    await h.queue.drain('seat');
    assert.equal(h.queue.queued().length, 0);
    assert.equal(h.watches.get(watch.id).state, 'firing');
    assert.deepEqual(h.sent, []);
    assert.equal(h.manager.get('side').side.collected, true);
    if (withWindow) {
      await waitFor(() => h.procs.get('main'), 'fallback main process');
      h.ready();
      await waitFor(() => h.watches.get(watch.id).state === 'done', 'queued failure starts in main');
      assert.deepEqual(h.sent, ['main']);
      assert.equal(h.procs.has('side'), false);
      await h.finish();
    } else {
      await watcher.tick();
      await waitFor(() => h.lines.some((line) => line.includes('盯梢递话失败')), 'next beat really retries failed resume');
      assert.equal(h.watches.get(watch.id).state, 'firing');
      assert.equal(h.queue.queued().length, 0);
      h.store.thread.unarchive.run('收起副窗提醒');
      await watcher.tick();
      await waitFor(() => h.procs.get('side'), 'retry recovers after obstacle is removed');
      h.ready('side');
      await h.finish('接回完成', 'side');
      await waitFor(() => h.watches.get(watch.id).state === 'done', 'recovered queued failure completes');
      assert.deepEqual(h.sent, ['side']);
      await h.finish('提醒完成', 'side');
    }
    for (let i = 0; i < 3; i += 1) await watcher.tick();
    assert.deepEqual(h.sent, [withWindow ? 'main' : 'side']);
    assert.equal(h.watches.get(watch.id).state, 'done');
    assert.equal(h.queue.queued().length, 0);
  });
}

test('a real queue failure receipt arriving before the queued result does not relock the watch', async (t) => {
  const h = sideHarness(t, { withWindow: false });
  h.occupy();
  const events = [];
  const deliver = h.dispatcher.deliverDirect.bind(h.dispatcher);
  let calls = 0;
  h.dispatcher.deliverDirect = async (id, text, options) => {
    calls += 1;
    const result = await deliver(id, text, { ...options, reportFailure: (...args) => {
      events.push('failure-receipt');
      options.reportFailure(...args);
    } });
    if (calls === 1) {
      assert.equal(result.skipped, 'queued');
      assert.equal(h.queue.queued()[0].count, 1);
      h.store.thread.archive.run('收起副窗提醒');
      h.releaseSeat();
      await h.queue.drain('seat');
      assert.deepEqual(events, ['failure-receipt']);
      assert.equal(h.queue.queued().length, 0);
      events.push('queued-result');
    }
    return result;
  };
  const watch = h.addWatch('Mouse · 收起副窗提醒');
  const watcher = h.watcher();
  watcher.start();
  await waitFor(() => events.includes('queued-result'), 'failure receipt precedes queued result');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['failure-receipt', 'queued-result']);
  assert.equal(h.watches.get(watch.id).state, 'firing');
  assert.deepEqual(h.sent, []);
  h.store.thread.unarchive.run('收起副窗提醒');
  await watcher.tick();
  await waitFor(() => calls === 2, 'next beat retries despite the late queued result');
  await waitFor(() => h.procs.get('side'), 'retry resumes side');
  h.ready('side');
  await h.finish('接回完成', 'side');
  await waitFor(() => h.watches.get(watch.id).state === 'done', 'retry starts exactly once');
  assert.deepEqual(h.sent, ['side']);
  await h.finish('提醒完成', 'side');
});

test('recreating the watcher and side queue retries a persisted firing watch once', async (t) => {
  const { h, watch, watcher } = await queuedWatch(t);
  watcher.stop();
  const queue = createSideQueue({ sides: h.sides, openings: h.openings, threads: h.sides.threads,
    rosterStore: h.rosterStore, failMessage: (message, failure) => sideDispatch.failMessage(message, failure) });
  const sideDispatch = createSideDispatch({ openings: h.openings, rosterStore: h.rosterStore,
    homeBridge: null, threads: h.sides.threads, queue });
  h.dispatcher.setSideRouter(sideDispatch);
  h.openings.setQueue(queue);
  const reopened = createThreadWatchStore({ store: h.store, now: h.now });
  assert.equal(reopened.get(watch.id).state, 'firing');
  const restarted = watcherFor(h, { watches: reopened, dispatcher: h.dispatcher });
  t.after(() => restarted.stop());
  restarted.start();
  await waitFor(() => queue.queued()[0]?.count === 1, 'recreated queue receives firing watch');
  await new Promise((resolve) => setImmediate(resolve));
  await restarted.tick();
  assert.equal(queue.queued()[0].count, 1);
  h.releaseSeat();
  await queue.drain('seat');
  await waitFor(() => h.procs.get('side'), 'recovered queued side');
  h.ready('side');
  await h.finish('接回完成', 'side');
  await waitFor(() => reopened.get(watch.id).state === 'done', 'persisted watch completes');
  assert.deepEqual(h.sent, ['side']);
  await h.finish('提醒完成', 'side');
});

test('resume failure follows the real main fallback and logs the actual destination', async (t) => {
  const h = sideHarness(t);
  await h.prime('main');
  h.store.thread.archive.run('收起副窗提醒');
  const watch = h.addWatch('Mouse · 收起副窗提醒');
  const watcher = h.watcher();
  watcher.start();
  await waitFor(() => h.watches.get(watch.id).state === 'done', 'failed resume falls back');
  assert.deepEqual(h.sent, ['main']);
  assert.equal(h.manager.get('side').side.collected, true);
  assert.equal(h.lines.some((line) => line.includes('分窗失败') && line.includes('原话现在进主窗')), true);
  const logs = h.lines.filter((line) => line.includes('盯梢递出了'));
  assert.equal(logs.length, 1);
  assert.match(logs[0], /（main）/);
  assert.equal(logs[0].includes('（side）'), false);
  await h.finish();
});

test('resume failure without a main keeps firing and retries on the next beat', async (t) => {
  const h = sideHarness(t, { withWindow: false });
  h.store.thread.archive.run('收起副窗提醒');
  const watch = h.addWatch('Mouse · 收起副窗提醒');
  const watcher = h.watcher();
  watcher.start();
  await waitFor(() => h.lines.some((line) => line.includes('盯梢递话失败')), 'failed resume retained');
  await watcher.tick();
  await waitFor(() => h.lines.filter((line) => line.includes('盯梢递话失败')).length === 2, 'next beat retries');
  assert.equal(h.watches.get(watch.id).state, 'firing');
  assert.deepEqual(h.sent, []);
  h.store.thread.unarchive.run('收起副窗提醒');
  await watcher.tick();
  await waitFor(() => h.procs.get('side'), 'later resume recovers');
  h.ready('side');
  await h.finish('接回完成', 'side');
  await waitFor(() => h.watches.get(watch.id).state === 'done', 'retry completes');
  assert.deepEqual(h.sent, ['side']);
  await h.finish('提醒完成', 'side');
});

test('another message resuming the side shares the existing route without opening twice', async (t) => {
  const h = sideHarness(t);
  const branchFor = h.sides.threads.branchFor;
  let release;
  let entered = false;
  const held = new Promise((resolve) => { release = resolve; });
  h.sides.threads.branchFor = async (...args) => { entered = true; await held; return branchFor(...args); };
  const other = h.dispatcher.deliverDirect('side', '另一条消息', { showReply: true });
  await waitFor(() => entered, 'other message holds real branch lookup');
  const watch = h.addWatch('Mouse · 收起副窗提醒');
  const watcher = h.watcher();
  watcher.start();
  await waitFor(() => h.watches.get(watch.id).state === 'firing', 'watch joins resume');
  assert.equal(h.manager.get('side').side.collected, true);
  release();
  await waitFor(() => h.procs.get('side'), 'shared resumed process');
  h.ready('side');
  await h.finish('接回完成', 'side');
  await h.finish('另一条完成', 'side');
  await other;
  await waitFor(() => h.watches.get(watch.id).state === 'done', 'watch after other message');
  assert.deepEqual(h.sent, ['side']);
  assert.equal(h.lines.filter((line) => line.startsWith('接回副窗')).length, 1);
  assert.equal(h.procs.has('main'), false);
  await h.finish('提醒完成', 'side');
});

for (const reason of ['done', 'archived', 'deleted', 'unwatch']) {
  test(`a queued side watch becoming ${reason} never begins its reminder`, async (t) => {
    const { h, watch, watcher } = await queuedWatch(t);
    if (reason === 'done') h.store.db.prepare('UPDATE threads SET status = ? WHERE name = ?').run('done', watch.thread);
    if (reason === 'archived') h.store.thread.archive.run(watch.thread);
    if (reason === 'deleted') h.store.db.prepare('DELETE FROM threads WHERE name = ?').run(watch.thread);
    if (reason === 'unwatch') h.watches.unwatch(watch.thread, watch.owner);
    await watcher.tick();
    assert.equal(h.watches.get(watch.id).state, 'stopped');
    h.releaseSeat();
    await h.queue.drain('seat');
    await waitFor(() => h.procs.get('side'), 'resume briefing starts');
    h.ready('side');
    await h.finish('接回完成', 'side');
    await waitFor(() => h.manager.status().side.state === 'idle', 'stale queued watch dropped');
    assert.deepEqual(h.sent, []);
    assert.equal(h.procs.get('side').written.join('').includes('【App 的提醒，不是她说的话】'), false);
    assert.equal(h.watches.get(watch.id).state, 'stopped');
  });
}

test('a different workspace holding the same thread cannot take the owner reminder', async (t) => {
  const h = harness(t);
  h.addThread('同名线');
  const foreign = normalizeAgent({ ...h.agent, id: 'foreign', workspace: 'other',
    side: { branch: '同名线', parentThread: '同名线', collected: false } }, [{
    id: 'other', workDir: h.dir, homeIdentity: { id: 'other-mouse', name: '另鼠', aliases: [] },
  }]);
  assert.equal(h.manager.add(foreign), true);
  const sent = [];
  h.manager.on('delivery', (event) => { if (event.delivery === 'watch') sent.push(event.agent); });
  const watch = h.addWatch('同名线');
  const watcher = watcherFor(h);
  t.after(() => watcher.stop());
  watcher.start();
  await waitFor(() => h.procs.get('main'), 'owner main process');
  h.ready();
  await waitFor(() => h.watches.get(watch.id).state === 'done', 'owner main fallback');
  assert.deepEqual(sent, ['main']);
  await h.finish();
});

test('an active watch stopped by archive never revives when the thread is restored', async (t) => {
  const h = harness(t, { withWindow: false });
  h.addThread('active 归档线');
  const watch = h.addWatch('active 归档线', { fireAt: '2026-11-02T00:00:00Z' });
  h.store.thread.archive.run(watch.thread);
  assert.equal(h.watches.get(watch.id).state, 'active');
  const watcher = watcherFor(h);
  t.after(() => watcher.stop());
  watcher.start();

  await waitFor(() => h.watches.get(watch.id)?.state === 'stopped', 'active archived watch stopped', 500);
  assert.deepEqual({ state: h.watches.get(watch.id).state, why: h.watches.get(watch.id).ended_why }, {
    state: 'stopped', why: 'thread_archived',
  });
  h.store.thread.unarchive.run(watch.thread);
  await watcher.tick();
  assert.deepEqual({ state: h.watches.get(watch.id).state, why: h.watches.get(watch.id).ended_why }, {
    state: 'stopped', why: 'thread_archived',
  });
});
