'use strict';

// Tests for lib/side-dispatch.js — routing a home-delivered group message into
// a mouse's side window on the order's main thread (APP-290). Fakes: sides
// (open/resume), rosterStore (roster rows), homeBridge (requestData).
// Records/items never leave in-memory callbacks here — no HTTP, no threads.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSideDispatch } = require('../src/lib/side-dispatch');
const { createSideQueue } = require('../src/lib/side-queue');
const { createSideThreads } = require('../src/lib/side-threads');
const { createWindowOpening } = require('../src/lib/window-opening');
const { createDispatchWindowRoute } = require('../src/lib/dispatch-window-route');
const { buildIdentity } = require('../src/lib/identity');
const { createHomeFailureReporter } = require('../src/lib/wash-failure');
const { UserReports } = require('../src/lib/user-reports');
const { homePath, homeThreadName } = require('./home-thread-url.cjs');

function wire({ sides, threads, rosterStore, homeBridge, say, timeoutMs, clock, wrapQueue,
  reportMain, reportGroup, workspaceBrain }) {
  if (!rosterStore.workspaces) {
    rosterStore.workspaces = [...new Set(rosterStore.roster.map((row) => row.workspace))]
      .map((id) => {
        const rows = rosterStore.roster.filter((row) => row.workspace === id);
        const main = rows.find((row) => !row.side) || rows[0];
        const identity = main?.workspaceIdentity || main?.homeIdentity;
        return { id, displayName: main?.displayName || id, workDir: `/tmp/${id}`,
          ...(identity ? { homeIdentity: identity } : {}) };
      });
  }
  const manager = {
    get: (id) => rosterStore.roster.find((row) => row.id === id) || null,
    list: () => rosterStore.roster,
    runtime: () => null,
    add: () => true,
  };
  const openingThreads = {
    ...threads,
    async getThread(name) {
      if (threads.getThread) return threads.getThread(name);
      return threads.mainThread(name);
    },
    async branchFor(...args) {
      const row = await threads.branchFor(...args);
      return typeof row === 'string' ? { name: row } : row;
    },
  };
  const openingSides = {
    ...sides,
    threads: openingThreads,
    resume(args) { return sides.resume(args); },
    prepare(args) { return sides.prepare(args); },
    open({ entry, orderRefs }) {
      return sides.open({
        entry, orderRefs,
        workspaceId: entry.workspace,
        parentId: entry.side.parent || null,
        parentThread: entry.side.parentThread,
        branch: entry.side.branch,
      });
    },
  };
  const openings = createWindowOpening({
    manager, rosterStore, sides: openingSides, homeBridge,
    validateConfig: () => null, workspaceBrain,
  });
  let dispatch;
  const baseQueue = createSideQueue({ sides: openingSides, openings, threads: openingThreads, rosterStore, say,
    failMessage: (message, failure) => dispatch?.failMessage(message, failure) });
  const queue = wrapQueue ? wrapQueue(baseQueue) : baseQueue;
  openings.setQueue(queue);
  dispatch = createSideDispatch({
    openings, rosterStore, homeBridge, threads: openingThreads, queue, say, timeoutMs,
    reportMain, reportGroup,
    ...(clock ? { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      ...(clock.wait ? { wait: clock.wait } : {}) } : {}),
  });
  dispatch.divert = dispatch.divertMouse;
  return { dispatch, queue, baseQueue, openings };
}

function makeRig({ roster = [], workspaces, threads = [], orders = {}, sideOpenResults = {}, say, timeoutMs, clock,
  reportMain, reportGroup } = {}) {
  roster = roster.map((a) => ({ ...a, side: a.side ? { ...a.side } : a.side }));
  threads = threads.map((row) => ({ ...row }));
  for (const side of roster.filter((row) => row.side)) {
    const parent = roster.find((row) => row.id === side.side.parent);
    if (!threads.some((row) => (row.thread || row.name) === side.side.parentThread)) {
      threads.push({ thread: side.side.parentThread, name: side.side.parentThread,
        kind: '主线', project: 'project-a' });
    }
    if (!threads.some((row) => (row.thread || row.name) === side.side.branch)) {
      threads.push({ thread: side.side.branch, name: side.side.branch, kind: '分支',
        parent: side.side.parentThread, owner: parent?.homeIdentity?.id || side.workspace,
        project: 'project-a' });
    }
  }
  const opened = [];
  const resumed = [];
  const calls = [];
  const sides = {
    list: () => roster.filter((a) => a.side).map((a) => ({ id: a.id, side: a.side })),
    async open(args) {
      opened.push(args);
      const r = sideOpenResults.next ? sideOpenResults.next(args) : null;
      if (r) return r;
      const id = `side-${opened.length}`;
      roster.push({ id, displayName: `${args.parentId} · ${args.parentThread}`,
        workspace: 'ws', side: { parent: args.parentId, branch: args.branch,
          parentThread: args.parentThread, collected: false } });
      return { ok: true, status: 201, id };
    },
    async resume({ id }) {
      resumed.push(id);
      const row = roster.find((a) => a.id === id);
      if (row) row.side.collected = false;
      return { ok: true, status: 200, id, resumed: true, mode: 'session' };
    },
    async prepare({ id }) {
      resumed.push(id);
      const row = roster.find((a) => a.id === id);
      if (row) row.side.collected = false;
      return { ok: true, status: 200, id, opening: `开场给 ${id}` };
    },
  };
  const homeBridge = {
    threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    async requestData(method, endpoint, body) {
      calls.push({ method, endpoint, body });
      if (endpoint.startsWith('/api/orders/')) return orders[decodeURIComponent(endpoint.slice(12))] || { error: 'no' };
      if (endpoint.startsWith('/api/threads?')) {
        const url = new URL(endpoint, 'http://x');
        return { threads: threads.filter((r) => (!url.searchParams.get('parent') || r.parent === url.searchParams.get('parent'))
          && (!url.searchParams.get('kind') || r.kind === url.searchParams.get('kind'))
          && (!url.searchParams.get('owner') || r.owner === url.searchParams.get('owner')))
          .slice(0, Number(url.searchParams.get('limit') || 200)), nextCursor: null };
      }
      if (endpoint === '/api/threads' && method === 'post') {
        const row = { thread: body.thread, name: body.thread, owner: body.owner,
          kind: body.kind, parent: body.parent, project: body.project };
        threads.push(row);
        return { ok: true, data: row };
      }
      if (endpoint.startsWith('/api/threads/')) {
        const name = homeThreadName(endpoint);
        return threads.find((r) => (r.thread || r.name) === name) || { error: 'no' };
      }
      return {};
    },
  };
  const logs = [];
  const rosterStore = { roster, ...(workspaces ? { workspaces } : {}) };
  const sideThreads = createSideThreads({ store: null, homeBridge });
  const { dispatch } = wire({
    sides, threads: sideThreads, rosterStore, homeBridge,
    say: say || ((text) => logs.push(text)), timeoutMs: timeoutMs !== undefined ? timeoutMs : 200, clock,
    reportMain, reportGroup,
  });
  const delivered = [];
  const enqueue = (record) => (destId) => delivered.push({ record, destId });
  return { dispatch, sides, homeBridge, calls, delivered, logs, opened, resumed, roster, threads, enqueue };
}

const MAIN = { id: 'w-main', displayName: '梅鼠', workspace: 'ws',
  homeIdentity: { id: 'mouse-a', aliases: ['梅鼠'] },
  workspaceIdentity: { id: 'mouse-a', aliases: ['梅鼠'] } };
const MAIN2 = { id: 'w-main2', displayName: '青鼠', workspace: 'ws2',
  homeIdentity: { id: 'mouse-b', aliases: ['青鼠'] },
  workspaceIdentity: { id: 'mouse-b', aliases: ['青鼠'] } };
const GENERIC = { id: 'w-gen', displayName: '阿福', workspace: 'ws-generic' };
const SIDE_COLLECTED = { id: 'w-side', displayName: '梅鼠 · 主线程甲', workspace: 'ws',
  homeIdentity: { id: 'mouse-a-saaa', aliases: ['梅鼠 · 主线程甲'] },
  workspaceIdentity: { id: 'mouse-a', aliases: ['梅鼠'] },
  side: { parent: 'w-main', branch: '梅鼠 · 主线程甲', parentThread: '主线程甲', collected: true } };

const rec = (orderId, extra = {}) => ({ kind: 'group', room: 'board-room',
  message: { sender: 'server-bot', content: '@梅鼠 派单', orderRef: orderId ? { id: orderId } : null, ...extra } });

test('awake side gets the message; collected side is resumed first', async (t) => {
  const side = { ...SIDE_COLLECTED };
  const { dispatch, delivered, resumed } = makeRig({ roster: [MAIN, side] });
  // @ the side itself, collected → resume then deliver.
  const r = rec(null, { });
  assert.equal(dispatch.divert(r, side.id, () => (id) => delivered.push({ destId: id })), true);
  await flush();
  assert.deepEqual(resumed, ['w-side']);
  assert.equal(delivered.at(-1).destId, 'w-side');
});

test('awake side is delivered straight through without resume', async (t) => {
  const side = { ...SIDE_COLLECTED, side: { ...SIDE_COLLECTED.side, collected: false } };
  const { dispatch, delivered, resumed } = makeRig({ roster: [MAIN, side] });
  assert.equal(dispatch.divert(rec(null), side.id, () => (id) => delivered.push({ destId: id })), false,
    'awake side targets take the normal path');
});

test('order message: thread→branch→existing awake side', async (t) => {
  const side = { ...SIDE_COLLECTED, id: 'w-s1', side: { ...SIDE_COLLECTED.side, collected: false } };
  const { dispatch, delivered, calls, opened } = makeRig({
    roster: [MAIN, side],
    threads: [
      { thread: '主线程甲', name: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
  });
  assert.equal(dispatch.divert(rec('APP-1'), 'w-main', () => (id) => delivered.push({ destId: id })), true);
  await flush();
  assert.deepEqual(delivered.map((d) => d.destId), ['w-s1']);
  assert.equal(opened.length, 0, 'an awake side means no open');
});

test('order routing refuses an archived main before reusing or resuming its side', async () => {
  for (const collected of [false, true]) {
    const side = { ...SIDE_COLLECTED, side: { ...SIDE_COLLECTED.side, collected } };
    const rig = makeRig({
      roster: [MAIN, side],
      threads: [
        { thread: '主线程甲', name: '主线程甲', kind: '主线', project: 'project-a', archived_at: '2026-01-01' },
        { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支',
          parent: '主线程甲', owner: 'mouse-a', project: 'project-a' },
      ],
      orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    });
    rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ destId: id }));
    await flush();
    assert.deepEqual(rig.delivered.map((item) => item.destId), ['w-main']);
    assert.deepEqual(rig.resumed, []);
    assert.equal(rig.opened.length, 0);
  }
});

test('order routing preserves thread_taken when the authoritative branch differs', async () => {
  for (const collected of [false, true]) {
    const side = { ...SIDE_COLLECTED, side: {
      ...SIDE_COLLECTED.side, branch: 'held-branch', collected,
    } };
    const rig = makeRig({
      roster: [MAIN, side],
      threads: [
        { thread: '主线程甲', name: '主线程甲', kind: '主线', project: 'project-a' },
        { thread: 'requested-branch', name: 'requested-branch', kind: '分支',
          parent: '主线程甲', owner: 'mouse-a', project: 'project-a' },
      ],
      orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    });
    rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ destId: id }));
    await flush();
    assert.deepEqual(rig.delivered.map((item) => item.destId), ['w-main']);
    assert.deepEqual(rig.resumed, []);
    assert.equal(rig.opened.length, 0);
    assert.match(rig.logs[0], /thread_taken/);
  }
});

test('order message: no branch → branch created → side opened → delivered', async (t) => {
  const { dispatch, delivered, calls, opened, threads } = makeRig({
    roster: [MAIN],
    threads: [{ thread: '主线程甲', kind: '主线', project: 'project-a' }],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
  });
  dispatch.divert(rec('APP-1'), 'w-main', () => (id) => delivered.push({ destId: id }));
  await flush();
  const post = calls.find((c) => c.method === 'post' && c.endpoint === '/api/threads');
  assert.ok(post, 'a branch thread is created');
  assert.equal(post.body.kind, '分支');
  assert.equal(post.body.parent, '主线程甲');
  assert.equal(post.body.owner, 'mouse-a', 'branch owner is the main window’s home identity');
  assert.equal(post.body.project, 'project-a');
  assert.equal(post.body.thread, '梅鼠 · 主线程甲');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].parentThread, '主线程甲');
  assert.equal(delivered.at(-1).destId, 'side-1');
});

test('a no-main workspace routes an order to the matching side window', async () => {
  const side = { id: 'side-only', displayName: '阿福 · 主线', workspace: 'ws',
    workspaceIdentity: { id: 'mouse-a' },
    side: { parentThread: '主线', branch: '实现', collected: false } };
  const rig = makeRig({
    roster: [side],
    threads: [
      { thread: '主线', kind: '主线', project: 'project-a' },
      { thread: '实现', kind: '分支', parent: '主线', owner: 'mouse-a', project: 'project-a' },
    ],
    orders: { 'APP-2': { id: 'APP-2', thread: '主线' } },
  });

  const result = await rig.dispatch.routeWorkspace('ws', 'APP-2', rig.enqueue(rec('APP-2')));
  assert.deepEqual(result, { id: 'side-only' });
  assert.equal(rig.opened.length, 0);
});

test('a no-main workspace resumes the collected side already holding the order thread', async () => {
  const side = { id: 'side-only', displayName: '阿福 · 主线', workspace: 'ws',
    workspaceIdentity: { id: 'mouse-a' },
    side: { parentThread: '主线', branch: '实现', collected: true } };
  const rig = makeRig({
    roster: [side],
    threads: [
      { thread: '主线', kind: '主线', project: 'project-a' },
      { thread: '实现', kind: '分支', parent: '主线', owner: 'mouse-a', project: 'project-a' },
    ],
    orders: { 'APP-2C': { id: 'APP-2C', thread: '主线' } },
  });

  const result = await rig.dispatch.routeWorkspace('ws', 'APP-2C', rig.enqueue(rec('APP-2C')));
  assert.deepEqual(result, { id: 'side-only', opening: '开场给 side-only' });
  assert.deepEqual(rig.resumed, ['side-only']);
  assert.equal(rig.opened.length, 0);
});

test('a no-main workspace opens the order thread from another side window config', async () => {
  const side = { id: 'side-other', displayName: '阿福 · 别线', workspace: 'ws',
    workspaceIdentity: { id: 'mouse-a' },
    side: { parentThread: '别线', branch: '别线实现', collected: false } };
  const rig = makeRig({
    roster: [side],
    threads: [{ thread: '主线', kind: '主线', project: 'project-a' }],
    orders: { 'APP-2O': { id: 'APP-2O', thread: '主线' } },
  });

  const result = await rig.dispatch.routeWorkspace('ws', 'APP-2O', rig.enqueue(rec('APP-2O')));
  assert.deepEqual(result, { id: 'side-1' });
  assert.equal(rig.opened.length, 1);
  assert.equal(rig.opened[0].parentId, null);
  assert.equal(rig.opened[0].parentThread, '主线');
});

test('a no-main workspace order waits at capacity and drains to its thread without fallback', async () => {
  const side = { id: 'side-other', displayName: '阿福 · 别线', workspace: 'ws',
    workspaceIdentity: { id: 'mouse-a' },
    side: { parentThread: '别线', branch: '别线实现', collected: false } };
  const rig = makeRig({
    roster: [side],
    threads: [{ thread: '主线', kind: '主线', project: 'project-a' }],
    orders: { 'APP-2Q': { id: 'APP-2Q', thread: '主线' } },
  });
  rig.sides.open = async () => ({ ok: false, status: 409, code: 'side_limit', error: '满了' });

  const result = await rig.dispatch.routeWorkspace('ws', 'APP-2Q', rig.enqueue(rec('APP-2Q')));
  assert.deepEqual(result, { queued: true });
  assert.equal(rig.dispatch.queued().length, 1);
  assert.equal(rig.delivered.length, 0);

  rig.sides.open = async args => {
    rig.opened.push(args);
    const id = 'side-drained';
    rig.roster.push({ id, workspace: 'ws', side: { parent: null,
      branch: args.branch, parentThread: args.parentThread, collected: false } });
    return { ok: true, status: 201, id };
  };
  await rig.dispatch.onCollected('collected', 'ws');
  await flush();
  assert.deepEqual(rig.delivered.map(item => item.destId), ['side-drained']);
});

test('a no-main workspace reports an archived order thread and does not reuse another side', async () => {
  const side = { id: 'side-only', displayName: '阿福 · 主线', workspace: 'ws',
    workspaceIdentity: { id: 'mouse-a' },
    side: { parentThread: '主线', branch: '实现', collected: true } };
  const rig = makeRig({
    roster: [side],
    threads: [
      { thread: '主线', kind: '主线', project: 'project-a', archived_at: '2026-01-01' },
      { thread: '实现', kind: '分支', parent: '主线', owner: 'mouse-a', project: 'project-a' },
    ],
    orders: { 'APP-2A': { id: 'APP-2A', thread: '主线' } },
  });
  const reports = [];

  const result = await rig.dispatch.routeWorkspace(
    'ws', 'APP-2A', rig.enqueue(rec('APP-2A')), report => reports.push(report),
  );
  assert.deepEqual(result, { id: null });
  assert.equal(rig.resumed.length, 0);
  assert.equal(rig.opened.length, 0);
  assert.equal(rig.delivered.length, 0);
  assert.match(reports[0].reason, /归档|archived/);
});

test('a workspace with zero windows reports that no config can be copied and falls back nowhere', async () => {
  const rig = makeRig({
    roster: [],
    workspaces: [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws', homeIdentity: { id: 'mouse-a' } }],
    threads: [{ thread: '主线', kind: '主线', project: 'project-a' }],
    orders: { 'APP-3': { id: 'APP-3', thread: '主线' } },
  });
  const reports = [];

  const result = await rig.dispatch.routeWorkspace(
    'ws', 'APP-3', rig.enqueue(rec('APP-3')), report => reports.push(report),
  );
  assert.deepEqual(result, { id: null });
  assert.equal(rig.opened.length, 0);
  assert.equal(rig.delivered.length, 0);
  assert.equal(reports.length, 1);
  assert.deepEqual({ orderId: reports[0].orderId, workspace: reports[0].workspace, thread: reports[0].thread }, {
    orderId: 'APP-3', workspace: 'ws', thread: '主线',
  });
  assert.match(reports[0].reason, /没有可沿用配置的窗口/);
});

test('a workspace route opening failure never falls back to an unrelated side', async () => {
  const unrelated = { id: 'side-other', displayName: '阿福 · 别线', workspace: 'ws',
    workspaceIdentity: { id: 'mouse-a' },
    side: { parentThread: '别线', branch: '别线实现', collected: false } };
  const rig = makeRig({
    roster: [unrelated],
    threads: [{ thread: '主线', kind: '主线', project: 'project-a' }],
    orders: { 'APP-4': { id: 'APP-4', thread: '主线' } },
    sideOpenResults: { next: () => ({ ok: false, status: 409, code: 'window_config_missing' }) },
  });
  const reports = [];

  const result = await rig.dispatch.routeWorkspace(
    'ws', 'APP-4', rig.enqueue(rec('APP-4')), report => reports.push(report),
  );
  assert.deepEqual(result, { id: null });
  assert.equal(rig.opened.length, 1);
  assert.equal(rig.delivered.length, 0);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].thread, '主线');
  assert.equal(reports[0].workspace, 'ws');
});

test('a parentless collected side falls back to the current workspace main on resume failure', async () => {
  const main = { id: 'current-main', displayName: '阿福', workspace: 'ws', transport: 'local', runner: 'pi' };
  const side = { id: 'parentless', displayName: '阿福 · 主线', workspace: 'ws', transport: 'local', runner: 'pi',
    side: { branch: 'branch', parentThread: '主线', collected: true } };
  const rosterStore = {
    roster: [main, side],
    workspaces: [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws' }],
  };
  const threads = {
    async getThread() { return { name: '主线', kind: 'main', project: 'app' }; },
    async mainThread() { return { name: '主线', kind: 'main', project: 'app' }; },
    async branchFor() { return { name: 'branch' }; },
  };
  const sides = {
    async open() { throw new Error('unexpected open'); },
    async resume() { return { ok: false, status: 409, code: 'collect_in_flight' }; },
  };
  const logs = [];
  const { dispatch } = wire({ sides, threads, rosterStore, homeBridge: null, say: (text) => logs.push(text) });
  const result = await dispatch.routeSide(null, side.id, () => {});
  assert.deepEqual(result, { id: main.id });
  assert.match(logs[0], /进主窗/);
});

test('a parentless collected side with no main keeps the established undelivered result', async () => {
  const side = { id: 'parentless', displayName: '阿福 · 主线', workspace: 'ws', transport: 'local', runner: 'pi',
    side: { branch: 'branch', parentThread: '主线', collected: true } };
  const rosterStore = {
    roster: [side],
    workspaces: [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws' }],
  };
  const threads = {
    async getThread() { return { name: '主线', kind: 'main', project: 'app' }; },
    async mainThread() { return { name: '主线', kind: 'main', project: 'app' }; },
    async branchFor() { return { name: 'branch' }; },
  };
  const sides = {
    async open() { throw new Error('unexpected open'); },
    async resume() { return { ok: false, status: 409, code: 'collect_in_flight' }; },
  };
  const logs = [];
  const { dispatch } = wire({ sides, threads, rosterStore, homeBridge: null, say: (text) => logs.push(text) });
  const result = await dispatch.routeSide(null, side.id, () => {});
  assert.equal(result.id, null);
  assert.equal(result.failure.sourceId, side.id);
  assert.match(logs[0], /找不到窗口/);
});

test('a remote main is not a local fallback', async () => {
  const main = { id: 'remote-main', displayName: '阿福', workspace: 'ws', transport: 'remote' };
  const side = { id: 't5', displayName: '阿福 · T5', workspace: 'ws', transport: 'local', runner: 'pi',
    side: { parentThread: 'T5', branch: 'T5 branch', collected: true } };
  const rosterStore = { roster: [main, side],
    workspaces: [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws' }] };
  const threads = {
    async getThread() { return { name: 'T5', kind: 'main', project: 'app' }; },
    async mainThread() { return { name: 'T5', kind: 'main', project: 'app' }; },
    async branchFor() { return { name: 'T5 branch' }; },
  };
  const sides = {
    async open() { throw new Error('unexpected open'); },
    async resume() { return { ok: false, status: 409, code: 'thread_archived' }; },
  };
  const { dispatch } = wire({ sides, threads, rosterStore, homeBridge: null });
  const route = await dispatch.routeSide(null, side.id, () => {});
  assert.equal(route.id, null);
  assert.equal(dispatch.fallbackForSide(side.id), null);
});

test('the production fallback selector never chooses another awake side', async () => {
  const source = { id: 't5', displayName: '阿福 · T5', workspace: 'ws', transport: 'local', runner: 'pi',
    side: { parentThread: 'T5', branch: 'T5 branch', collected: true } };
  const unrelated = { id: 't2', displayName: '阿福 · T2', workspace: 'ws', transport: 'local', runner: 'pi',
    side: { parentThread: 'T2', branch: 'T2 branch', collected: false } };
  const rosterStore = { roster: [source, unrelated],
    workspaces: [{ id: 'ws', displayName: '阿福', workDir: '/tmp/ws' }] };
  const threads = {
    async getThread() { return { name: 'T5', kind: 'main', project: 'app' }; },
    async mainThread() { return { name: 'T5', kind: 'main', project: 'app' }; },
    async branchFor() { return { name: 'T5 branch' }; },
  };
  const sides = {
    async open() { throw new Error('unexpected open'); },
    async resume() { return { ok: false, status: 409, code: 'thread_archived' }; },
  };
  const reports = [];
  const { dispatch } = wire({ sides, threads, rosterStore, homeBridge: null,
    reportMain: async (...args) => { reports.push(args); } });
  const route = await dispatch.routeSide(null, source.id, () => {});
  assert.equal(route.id, null);
  assert.equal(route.failure.sourceId, source.id);
  await flush(2);
  assert.equal(reports.length, 0, 'routeSide itself never reports, so outlet delivery cannot loop');
});

test('the true generic route reports the lost first line through UserReports', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-route-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = { id: 't5', displayName: '前台 · T5', workspace: 'front', transport: 'local', runner: 'pi',
    side: { parentThread: 'T5', branch: 'T5 branch', collected: true } };
  const unrelated = { id: 't2', displayName: '前台 · T2', workspace: 'front', transport: 'local', runner: 'pi',
    side: { parentThread: 'T2', branch: 'T2 branch', collected: false } };
  const main = { id: 'main', displayName: '主 agent', workspace: 'control', transport: 'local', runner: 'pi' };
  const roster = [source, unrelated, main];
  const rosterStore = { roster, workspaces: [
    { id: 'front', displayName: '前台', workDir: dir },
    { id: 'control', displayName: '控制', workDir: dir },
    { id: 'empty', displayName: '空台', workDir: dir },
  ] };
  const manager = {
    get: id => roster.find(row => row.id === id) || null,
    list: () => roster,
    status: () => ({ main: {} }),
    runtime: () => ({ queue: [], currentJob: null, humanReviewHeld: () => false }),
    emit() {},
  };
  let orderMode = 'missing';
  const threads = {
    async getThread(name) {
      if (name === '归档线') return { name, kind: 'main', project: 'app', status: 'archived' };
      return { name: 'T5', kind: 'main', project: 'app' };
    },
    async mainThread() { return { name: 'T5', kind: 'main', project: 'app' }; },
    async branchFor() { return { name: 'T5 branch' }; },
    async orderRow() {
      if (orderMode === 'lookup-failed') throw Object.assign(new Error('lookup down'), { code: 'http_502' });
      return { thread: orderMode === 'archived' ? '归档线' : null };
    },
  };
  const sides = {
    async open() { throw new Error('unexpected open'); },
    async resume() { return { ok: false, status: 409, code: 'thread_archived' }; },
  };
  const mainAgent = { resolve: () => ({ window: main.id, workspace: main.workspace,
    problem: null, agent: main }) };
  const deliveredToMain = [];
  const pushes = [];
  const outletDispatcher = { deliverDirect(id, message, options) {
    deliveredToMain.push({ id, message, options });
    options.onAccepted?.({ id });
    return Promise.resolve();
  } };
  const userReports = new UserReports({
    dataDir: dir, manager, mainAgent,
    phonePush: { notify: async (...args) => { pushes.push(args); return { targets: 1 }; } },
    randomUUID: (() => { let n = 0; return () => `route-${++n}`; })(),
  });
  const outlet = createHomeFailureReporter({ manager, mainAgent, dispatcher: outletDispatcher, userReports });
  const { dispatch } = wire({ sides, threads, rosterStore, homeBridge: null,
    reportMain: (agent, sender, content, report = {}) => outlet(agent, content, {
      sender, mentionHuman: true, caller: 'side-routing-failure',
      eventName: report.eventName, userWindowId: report.userWindowId,
      userWindowName: report.userWindowName,
    }) });
  const groupPosts = [];
  const route = createDispatchWindowRoute({
    manager, identity: buildIdentity(roster, rosterStore.workspaces),
    config: { workspaces: rosterStore.workspaces }, getRouter: () => dispatch,
    say: () => {}, hub: { post: message => groupPosts.push(message) },
  });
  const direct = [];
  const result = await route.routeWindow(source.id, source,
    '原话-送丢-7Q3\n不该进报告', 'system', { sender: 'system' },
    async id => { direct.push(id); });
  await flush(4);
  assert.deepEqual(result, { queued: true });
  assert.deepEqual(direct, []);
  assert.equal(deliveredToMain.length, 1);
  assert.equal(deliveredToMain[0].id, main.id);
  assert.match(deliveredToMain[0].message, /原话第一行：原话-送丢-7Q3/);
  assert.doesNotMatch(deliveredToMain[0].message, /不该进报告/);
  assert.equal(pushes.length, 1);
  assert.match(pushes[0][3], /消息送不进去/);

  assert.deepEqual(await route.routeWorkspace('empty', '原话-无窗口-7Q3', 'system', {
    sender: 'system', orderRef: { id: 'APP-0' },
  }, async () => {}), { handled: true, result: '' });
  for (let i = 0; i < 20 && deliveredToMain.length < 2; i++) await flush(1);
  assert.equal(deliveredToMain.length, 2);
  assert.equal(groupPosts.length, 1);
  assert.match(groupPosts[0].content, /APP-0/);
  assert.match(deliveredToMain[1].message, /空台/);
  assert.match(deliveredToMain[1].message, /原话第一行：原话-无窗口-7Q3/);
  assert.equal(pushes.length, 2);
  assert.equal(pushes[1][1], '');
  assert.match(pushes[1][2], /空台 · APP-0/);
  assert.match(pushes[1][3], /派单没开出副窗/);

  assert.deepEqual(await route.routeWorkspace('empty', '原话-无窗口-第二条', 'system', {
    sender: 'system', orderRef: { id: 'APP-0' },
  }, async () => {}), { handled: true, result: '' });
  for (let i = 0; i < 20 && deliveredToMain.length < 3; i++) await flush(1);
  assert.equal(deliveredToMain.length, 3, 'the main agent receives every no-window failure');
  assert.match(deliveredToMain[2].message, /原话-无窗口-第二条/);
  assert.equal(pushes.length, 2, 'the same empty-window report pushes only its first occurrence');

  orderMode = 'archived';
  assert.deepEqual(await route.routeWorkspace('empty', '原话-挂线后归档-7Q3', 'system', {
    sender: 'system', orderRef: { id: 'APP-ARCHIVED' },
  }, async () => {}), { handled: true, result: '' });
  for (let i = 0; i < 20 && deliveredToMain.length < 4; i++) await flush(1);
  assert.equal(deliveredToMain.length, 4);
  assert.match(groupPosts.at(-1).content, /APP-ARCHIVED/);
  assert.match(deliveredToMain[3].message, /这条线已经归档/);
  assert.match(deliveredToMain[3].message, /原话第一行：原话-挂线后归档-7Q3/);

  orderMode = 'lookup-failed';
  await route.routeWindow(source.id, source, '原话-查单失败-7Q3', 'system', {
    sender: 'system', orderRef: { id: 'APP-LOOKUP' }, mouseTarget: true,
  }, async () => {});
  for (let i = 0; i < 20 && deliveredToMain.length < 5; i++) await flush(1);
  assert.equal(deliveredToMain.length, 5);
  assert.match(deliveredToMain[4].message, /order_lookup没走通（http_502）/);
  assert.match(deliveredToMain[4].message, /原话第一行：原话-查单失败-7Q3/);
});

test('the real opening queue reports every failed sender and clears both side and zero-window entries', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-route-queue-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = { id: 't5', displayName: '前台 · T5', workspace: 'front', transport: 'local', runner: 'pi',
    pi: { provider: 'p', model: 'm' },
    side: { parentThread: 'T5', branch: 'T5 branch', collected: true } };
  const unrelated = { id: 't2', displayName: '前台 · T2', workspace: 'front', transport: 'local', runner: 'pi',
    pi: { provider: 'p', model: 'm' },
    side: { parentThread: 'T2', branch: 'T2 branch', collected: false } };
  const main = { id: 'main', displayName: '主 agent', workspace: 'control', transport: 'local', runner: 'pi' };
  const roster = [source, unrelated, main];
  const workspaces = [
    { id: 'front', displayName: '前台', workDir: dir },
    { id: 'control', displayName: '控制', workDir: dir },
    { id: 'empty', displayName: '空台', workDir: dir },
  ];
  const rosterStore = { roster, workspaces };
  const manager = {
    get: id => roster.find(row => row.id === id) || null,
    list: () => roster,
    status: () => ({ main: {} }),
    runtime: () => ({ queue: [], currentJob: null, humanReviewHeld: () => false }),
    emit() {},
  };
  const threads = {
    async getThread(name) { return { name, kind: 'main', project: 'app' }; },
    async mainThread(name) { return { name, kind: 'main', project: 'app' }; },
    async branchFor(_mouse, name) { return name === 'T5' ? { name: 'T5 branch' } : null; },
    async openBranch(_mouse, name) { return `${name} branch`; },
    async orderRow(orderId) { return { thread: orderId === 'APP-Q' ? '排队线' : null }; },
  };
  let resumeCalls = 0;
  let openCalls = 0;
  const sides = {
    async resume() {
      resumeCalls += 1;
      return resumeCalls === 1
        ? { ok: false, status: 409, code: 'side_limit' }
        : { ok: false, status: 409, code: 'thread_archived' };
    },
    async prepare() {
      resumeCalls += 1;
      return resumeCalls === 1
        ? { ok: false, status: 409, code: 'side_limit' }
        : { ok: false, status: 409, code: 'thread_archived' };
    },
    async open({ entry }) {
      assert.equal(entry.workspace, 'empty');
      openCalls += 1;
      return openCalls === 1
        ? { ok: false, status: 409, code: 'side_limit' }
        : { ok: false, status: 409, code: 'thread_archived' };
    },
  };
  const mainAgent = { resolve: () => ({ window: main.id, workspace: main.workspace,
    problem: null, agent: main }) };
  const deliveredToMain = [];
  const originalDeliveries = [];
  const pushes = [];
  const userReports = new UserReports({
    dataDir: dir, manager, mainAgent,
    phonePush: { notify: async (...args) => { pushes.push(args); return { targets: 1 }; } },
    randomUUID: (() => { let n = 0; return () => `queued-${++n}`; })(),
  });
  const outlet = createHomeFailureReporter({ manager, mainAgent,
    dispatcher: { deliverDirect(id, message, options) {
      deliveredToMain.push({ id, message, options });
      options.onAccepted?.({ id });
      return Promise.resolve();
    } }, userReports });
  const workspaceBrain = {
    read: id => id === 'empty' ? { runner: 'pi', provider: 'p', model: 'm', permissions: 'never' } : null,
    async openingLogins() { return null; },
    loggedOutError: () => null,
    validate: brain => ({ ok: true, brain }),
    toWindowConfig: brain => ({ runner: 'pi', permissions: brain.permissions,
      pi: { provider: brain.provider, model: brain.model } }),
  };
  const { dispatch, baseQueue } = wire({ sides, threads, rosterStore, homeBridge: null, workspaceBrain,
    reportMain: (agent, sender, content, report = {}) => outlet(agent, content, {
      sender, mentionHuman: true, caller: 'side-routing-failure',
      eventName: report.eventName, userWindowId: report.userWindowId,
      userWindowName: report.userWindowName,
    }) });
  const groupPosts = [];
  const route = createDispatchWindowRoute({
    manager, identity: buildIdentity(roster, workspaces), config: { workspaces }, getRouter: () => dispatch,
    say: () => {}, hub: { post: message => groupPosts.push(message) },
  });

  assert.deepEqual(await route.routeWindow(source.id, source, '原话-满位后失败-7Q3', 'system',
    { sender: 'system' }, async (id, text) => { originalDeliveries.push({ id, text }); }), { queued: true });
  assert.deepEqual(baseQueue.queued().map(item => [item.workspace, item.thread, item.count]),
    [['front', 'T5', 1]]);
  await baseQueue.drain('front');
  await flush(4);
  assert.deepEqual(baseQueue.queued(), []);
  assert.equal(deliveredToMain.length, 1);
  assert.equal(deliveredToMain[0].id, main.id);
  assert.match(deliveredToMain[0].message, /原话第一行：原话-满位后失败-7Q3/);
  assert.deepEqual(originalDeliveries, [], 'T2 receives no queued original text');

  for (const line of ['原话-零窗口甲-7Q3', '原话-零窗口乙-7Q3']) {
    assert.deepEqual(await route.routeWorkspace('empty', line, 'system', {
      sender: 'system', orderRef: { id: 'APP-Q' },
    }, async () => {}), { handled: true, result: '' });
  }
  assert.deepEqual(baseQueue.queued().map(item => [item.parent, item.workspace, item.thread, item.count]),
    [[null, 'empty', '排队线', 2]]);
  await baseQueue.drain('empty');
  await flush(6);
  assert.deepEqual(baseQueue.queued(), []);
  assert.equal(deliveredToMain.length, 3, 'each zero-window sender reaches the main agent');
  assert.match(deliveredToMain[1].message, /原话-零窗口甲-7Q3/);
  assert.match(deliveredToMain[2].message, /原话-零窗口乙-7Q3/);
  assert.equal(groupPosts.length, 2, 'each order failure is recorded in the group');
  assert.equal(pushes.length, 2, 'T5 and the empty workspace each push only their first report');
});

test('a failed delivery to a collected main-agent side does not report back into the outlet', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-route-no-loop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = { id: 't5', displayName: '前台 · T5', workspace: 'front', transport: 'local', runner: 'pi',
    side: { parentThread: 'T5', branch: 'T5 branch', collected: true } };
  const unrelated = { id: 't2', displayName: '前台 · T2', workspace: 'front', transport: 'local', runner: 'pi',
    side: { parentThread: 'T2', branch: 'T2 branch', collected: false } };
  const mainSide = { id: 'main-side', displayName: '控制 · 主线', workspace: 'control',
    transport: 'local', runner: 'pi', side: { parentThread: '控制主线', branch: '控制分支', collected: true } };
  const roster = [source, unrelated, mainSide];
  const rosterStore = { roster, workspaces: [
    { id: 'front', displayName: '前台', workDir: dir },
    { id: 'control', displayName: '控制', workDir: dir },
  ] };
  const manager = {
    get: id => roster.find(row => row.id === id) || null,
    list: () => roster,
    status: () => ({ 'main-side': {} }),
    runtime: () => ({ queue: [], currentJob: null, humanReviewHeld: () => false }),
    emit() {},
  };
  const threads = {
    async getThread(name) { return { name, kind: 'main', project: 'app' }; },
    async mainThread(name) { return { name, kind: 'main', project: 'app' }; },
    async branchFor(_mouse, name) { return { name: `${name} branch` }; },
  };
  const sides = {
    async open() { throw new Error('unexpected open'); },
    async resume() { return { ok: false, status: 409, code: 'thread_archived' }; },
  };
  const mainAgent = { resolve: () => ({ window: mainSide.id, workspace: mainSide.workspace,
    problem: null, agent: mainSide }) };
  const pushes = [];
  let dispatch;
  let outletCalls = 0;
  const outletDispatcher = { async deliverDirect(id) {
    const routed = await dispatch.routeSide(null, id, () => {});
    if (!routed.id) throw new Error('main side could not be resumed');
  } };
  const userReports = new UserReports({
    dataDir: dir, manager, mainAgent,
    phonePush: { notify: async (...args) => { pushes.push(args); return { targets: 1 }; } },
    randomUUID: (() => { let n = 0; return () => `no-loop-${++n}`; })(),
  });
  const outlet = createHomeFailureReporter({ manager, mainAgent, dispatcher: outletDispatcher, userReports });
  ({ dispatch } = wire({ sides, threads, rosterStore, homeBridge: null,
    reportMain: (agent, sender, content, report = {}) => {
      outletCalls += 1;
      if (outletCalls > 1) return;
      return outlet(agent, content, { sender, caller: 'side-routing-failure',
        eventName: report.eventName, userWindowId: report.userWindowId,
        userWindowName: report.userWindowName });
    } }));
  const route = createDispatchWindowRoute({
    manager, identity: {}, config: { workspaces: rosterStore.workspaces }, getRouter: () => dispatch,
    say: () => {}, hub: { post() {} },
  });
  assert.deepEqual(await route.routeWindow(source.id, source,
    '原话-送丢-7Q3', 'system', { sender: 'system' }, async () => {}), { queued: true });
  for (let i = 0; i < 50 && pushes.length === 0; i++) await flush(1);
  assert.equal(outletCalls, 1);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0][3].includes('已转接'), false);
});

test('generic open and resume failures use only the current main, otherwise report the main agent', async () => {
  for (const operation of ['open', 'resume']) {
    for (const hasMain of [true, false]) {
      const main = { id: 'main', displayName: '阿福', workspace: 'ws' };
      const source = { id: 't5', displayName: '阿福 · T5', workspace: 'ws',
        side: { parent: 'stale-main', parentThread: 'T5', branch: 'T5 branch', collected: true } };
      const unrelated = { id: 't2', displayName: '阿福 · T2', workspace: 'ws',
        side: { parentThread: 'T2', branch: 'T2 branch', collected: false } };
      const roster = [source, unrelated, ...(hasMain ? [main] : [])];
      const reports = [];
      const delivered = [];
      const openings = {
        fallbackWindow: () => hasMain ? main.id : unrelated.id,
        async open() { return { ok: false, status: 500, code: 'spawn_failed', error: 'boom' }; },
      };
      const dispatch = createSideDispatch({
        openings,
        rosterStore: { roster, workspaces: [{ id: 'ws', displayName: '阿福' }] },
        homeBridge: null,
        threads: { async orderRow() { return { thread: 'T5' }; } },
        queue: {},
        reportMain: async (...args) => { reports.push(args); },
      });
      const reportRecord = { record: { kind: 'group', message: {
        sender: 'system', content: '原话-送丢-7Q3\n第二行不进报告',
        ...(operation === 'open' ? { orderRef: { id: 'APP-OPEN' } } : {}),
      } } };
      const reportFailure = failure => dispatch.reportFailure(
        reportRecord, failure, operation === 'open' ? '派单没开出副窗' : '消息送不进去',
      );
      if (operation === 'resume') {
        const route = await dispatch.routeSide('stale-main', source.id, id => delivered.push(id), {
          content: reportRecord.record.message.content, sender: 'system', reportFailure,
        });
        assert.equal(route.id, hasMain ? main.id : null, `${operation}/${hasMain}`);
        if (route.failure) reportFailure(route.failure);
      } else {
        const route = await dispatch.routeWorkspace('ws', 'APP-OPEN', id => delivered.push(id), () => {}, {
          content: reportRecord.record.message.content, sender: 'system', reportFailure,
        });
        assert.deepEqual(route, { id: null }, `${operation}/${hasMain}`);
      }
      await flush(2);
      assert.deepEqual(delivered, operation === 'open' && hasMain ? [main.id] : []);
      assert.ok(!delivered.includes(unrelated.id), `${operation}/${hasMain} never reaches T2`);
      assert.equal(reports.length, hasMain ? 0 : 1, `${operation}/${hasMain}`);
      if (!hasMain) {
        assert.equal(reports[0][3].eventName,
          operation === 'resume' ? '消息送不进去' : '派单没开出副窗');
        assert.match(reports[0][2], /原话第一行：原话-送丢-7Q3/);
        assert.doesNotMatch(reports[0][2], /第二行不进报告/);
        assert.match(reports[0][2], /下一步/);
        if (operation === 'open') {
          assert.equal(reports[0][0], null);
          assert.equal(reports[0][1], 'system');
          assert.equal(reports[0][3].userWindowId, null);
          assert.match(reports[0][3].userWindowName, /阿福 · T5/);
        }
      }
    }
  }
});

test('a queued resume failure never falls into another awake side and reports once', async () => {
  const source = { id: 't5', displayName: '阿福 · T5', workspace: 'ws',
    side: { parentThread: 'T5', branch: 'T5 branch', collected: true } };
  const unrelated = { id: 't2', displayName: '阿福 · T2', workspace: 'ws',
    side: { parentThread: 'T2', branch: 'T2 branch', collected: false } };
  const rosterStore = { roster: [source, unrelated],
    workspaces: [{ id: 'ws', displayName: '阿福' }] };
  const openings = {
    fallbackWindow: () => null,
    async open() { return { ok: false, status: 409, code: 'side_limit', error: 'full' }; },
    async openSide() { return { ok: false, status: 500, code: 'resume_failed', error: 'boom' }; },
  };
  const reports = [];
  let dispatch;
  const queue = createSideQueue({ sides: {}, openings, rosterStore,
    failMessage: (message, failure) => dispatch.failMessage(message, failure) });
  dispatch = createSideDispatch({
    openings, rosterStore, homeBridge: null, threads: {}, queue,
    reportMain: async (...args) => { reports.push(args); },
  });
  const delivered = [];
  const route = createDispatchWindowRoute({
    manager: {}, identity: {}, config: { workspaces: rosterStore.workspaces }, getRouter: () => dispatch,
    say: () => {}, hub: { post() {} },
  });
  assert.deepEqual(await route.routeWindow(source.id, source,
    '原话-排队-7Q3', 'system', { sender: 'system' }, async id => delivered.push(id)),
  { queued: true });
  await queue.drain('ws');
  await flush(2);
  assert.deepEqual(delivered, []);
  assert.equal(reports.length, 1);
  assert.equal(reports[0][3].eventName, '消息送不进去');
  assert.match(reports[0][2], /原话-排队-7Q3/);
});

test('a failed main-agent report is logged once without reopening the failed side', async () => {
  const source = { id: 't5', displayName: '阿福 · T5', workspace: 'ws',
    side: { parentThread: 'T5', branch: 'T5 branch', collected: true } };
  let opens = 0;
  let reports = 0;
  const logs = [];
  const dispatch = createSideDispatch({
    openings: {
      fallbackWindow: () => null,
      async open() { opens += 1; return { ok: false, status: 500, code: 'resume_failed' }; },
    },
    rosterStore: { roster: [source], workspaces: [{ id: 'ws', displayName: '阿福' }] },
    homeBridge: null, threads: {}, queue: {}, say: text => logs.push(text),
    reportMain: async () => { reports += 1; throw new Error('report failed'); },
  });
  const route = await dispatch.routeSide(null, source.id, () => {}, {
    content: '原话-送丢-7Q3', sender: 'system',
  });
  assert.equal(route.id, null);
  assert.equal(reports, 0, 'routeSide does not report by itself');
  dispatch.reportFailure({ record: { kind: 'group', message: {
    content: '原话-送丢-7Q3', sender: 'system',
  } } }, route.failure, '消息送不进去');
  await flush(2);
  assert.equal(opens, 1);
  assert.equal(reports, 1);
  assert.ok(logs.some(line => line.includes('叫醒主 agent失败')));
});

test('order with no thread goes to the front window', async (t) => {
  const { dispatch, delivered, opened, logs } = makeRig({
    roster: [MAIN], orders: { 'APP-9': { id: 'APP-9' } },
  });
  dispatch.divert(rec('APP-9'), 'w-main', () => (id) => delivered.push({ destId: id }));
  await flush();
  assert.deepEqual(delivered.map((d) => d.destId), ['w-main']);
  assert.equal(opened.length, 0);
  assert.equal(logs.length, 0, 'a threadless order is normal foregrounding, not a failure');
});

test('non-divertable messages take the normal path', async (t) => {
  const { dispatch, delivered } = makeRig({ roster: [MAIN, GENERIC] });
  // no orderRef
  assert.equal(dispatch.divert(rec(null), 'w-main', () => {}), false);
  // a dm record
  assert.equal(dispatch.divert({ kind: 'dm', message: { orderRef: { id: 'APP-1' } } }, 'w-main', () => {}), false);
  // target window without a home identity
  assert.equal(dispatch.divert(rec('APP-1'), 'w-gen', () => {}), false);
});

test('different windows in one workspace share the same asynchronous dispatch chain', async () => {
  let releaseFirst;
  let markFirstEntered;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const firstEntered = new Promise((resolve) => { markFirstEntered = resolve; });
  const rosterStore = { roster: [
    { id: 'legacy-a', workspace: 'ws', workspaceIdentity: { id: 'mouse-a' } },
    { id: 'legacy-b', workspace: 'ws', workspaceIdentity: { id: 'mouse-a' } },
  ], workspaces: [{ id: 'ws', homeIdentity: { id: 'mouse-a' } }] };
  const openings = {
    fallbackWindow: (_workspace, preferred) => preferred,
    async open({ parentId }) { return { ok: true, status: 200, id: parentId }; },
  };
  const threads = { async orderRow(orderId) {
    if (orderId === 'APP-FIRST') {
      markFirstEntered();
      await firstGate;
    }
    return { thread: `thread-${orderId}` };
  } };
  const dispatch = createSideDispatch({
    openings, rosterStore, homeBridge: {}, threads, queue: {}, timeoutMs: 1000,
  });
  const delivered = [];
  dispatch.divertMouse(rec('APP-FIRST'), 'legacy-a', () => (id) => delivered.push(id));
  await firstEntered;
  dispatch.divertMouse(rec('APP-LATER'), 'legacy-b', () => (id) => delivered.push(id));
  await flush(4);
  assert.deepEqual(delivered, []);
  releaseFirst();
  await flush();
  assert.deepEqual(delivered, ['legacy-a', 'legacy-b']);
});

const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

test('a pending main-agent report does not hold the workspace failure chain', async () => {
  const source = { id: 'source', displayName: 'Fixture · Source', workspace: 'ws',
    homeIdentity: { id: 'mouse-a-s1' }, workspaceIdentity: { id: 'mouse-a' },
    side: { parent: null, parentThread: 'archived', branch: 'archived-side', collected: true } };
  const other = { id: 'other', displayName: 'Fixture · Other', workspace: 'ws',
    homeIdentity: { id: 'mouse-a-s2' }, workspaceIdentity: { id: 'mouse-a' },
    side: { parent: null, parentThread: 'other', branch: 'other-side', collected: false } };
  let opens = 0, reports = 0;
  const never = new Promise(() => {});
  const dispatch = createSideDispatch({
    openings: { fallbackWindow: () => 'other', async open() {
      opens += 1;
      return { ok: false, status: 409, code: 'thread_archived', error: 'archived' };
    } },
    rosterStore: { roster: [source, other], workspaces: [{ id: 'ws', displayName: 'Fixture Mouse',
      homeIdentity: { id: 'mouse-a' } }] }, homeBridge: {}, threads: {}, queue: {},
    reportMain: () => { reports += 1; return never; },
  });
  dispatch.divertWindow(rec(null), 'source', () => () => {});
  dispatch.divertWindow(rec(null), 'source', () => () => {});
  await flush();
  assert.equal(opens, 2);
  assert.equal(reports, 2);
});

test('a pending main-window group report does not hold the workspace failure chain', async () => {
  const source = { id: 'source', displayName: 'Fixture · Source', workspace: 'ws',
    homeIdentity: { id: 'mouse-a-s1' }, workspaceIdentity: { id: 'mouse-a' },
    side: { parent: null, parentThread: 'archived', branch: 'archived-side', collected: true } };
  const main = { id: 'main', displayName: 'Fixture · Main', workspace: 'ws',
    homeIdentity: { id: 'mouse-a' }, workspaceIdentity: { id: 'mouse-a' } };
  let opens = 0, reports = 0;
  const never = new Promise(() => {});
  const dispatch = createSideDispatch({
    openings: { fallbackWindow: () => 'main', async open() {
      opens += 1;
      return { ok: false, status: 409, code: 'thread_archived', error: 'archived' };
    } },
    rosterStore: { roster: [source, main], workspaces: [{ id: 'ws', displayName: 'Fixture Mouse',
      homeIdentity: { id: 'mouse-a' } }] }, homeBridge: {}, threads: {}, queue: {},
    reportGroup: () => { reports += 1; return never; },
  });
  dispatch.divertWindow(rec(null), 'source', () => () => {});
  dispatch.divertWindow(rec(null), 'source', () => () => {});
  await flush();
  assert.equal(opens, 2);
  assert.equal(reports, 2);
});

test('main retarget reports distinguish accepted, false, and null results', async () => {
  const source = { id: 'source', displayName: 'Fixture · Source', workspace: 'ws',
    homeIdentity: { id: 'mouse-a-s1' }, workspaceIdentity: { id: 'mouse-a' },
    side: { parent: 'main', parentThread: 'topic', branch: 'topic-side', collected: true } };
  const main = { id: 'main', displayName: 'Fixture · Main', workspace: 'ws',
    homeIdentity: { id: 'mouse-a' }, workspaceIdentity: { id: 'mouse-a' } };
  for (const [result, reachesMain] of [[true, true], ['new-item-id', true], [false, false], [null, false]]) {
    const logs = [], reports = [];
    const dispatch = createSideDispatch({
      openings: { fallbackWindow: () => 'main' },
      rosterStore: { roster: [source, main], workspaces: [{ id: 'ws', displayName: 'Fixture Mouse',
        homeIdentity: { id: 'mouse-a' } }] }, homeBridge: {}, threads: {}, queue: {},
      say: text => logs.push(text), reportGroup: async (...args) => reports.push(args),
    });
    await dispatch.failMessage({ homeDelivery: true, record: rec(null), enqueue: () => result }, {
      workspace: 'ws', sourceId: 'source', step: 'open_side', error: new Error('fixture'), attempts: 1,
    });
    await flush(1);
    assert.equal(logs[0].includes('进了主窗'), reachesMain);
    assert.equal(logs[0].includes('home-pending.json'), !reachesMain);
    assert.equal(reports[0][1].includes('进了主窗'), reachesMain);
    assert.equal(reports[0][1].includes('home-pending.json'), !reachesMain);
  }
});

async function crossThreadSeatRace({ collected }) {
  let releaseOld;
  let markOldEntered;
  const oldRead = new Promise((resolve) => { releaseOld = resolve; });
  const oldEntered = new Promise((resolve) => { markOldEntered = resolve; });
  const parent = { id: 'parent', workspace: 'ws', homeIdentity: { id: 'mouse' } };
  const roster = [parent];
  if (collected) {
    roster.push({ id: 'side-new', workspace: 'ws', side: {
      parent: 'parent', parentThread: 'new', branch: 'new-branch', collected: true,
    } });
  }
  let awake = 0;
  const opened = [];
  const resumed = [];
  const delivered = [];
  const sides = {
    async open(args) {
      if (awake >= 1) return { ok: false, code: 'side_limit', status: 409 };
      awake += 1;
      opened.push(args.parentThread);
      return { ok: true, id: `side-${args.parentThread}` };
    },
    async resume({ id }) {
      if (awake >= 1) return { ok: false, code: 'side_limit', status: 409 };
      awake += 1;
      resumed.push(id);
      return { ok: true, id };
    },
    async prepare({ id }) {
      if (awake >= 1) return { ok: false, code: 'side_limit', status: 409 };
      awake += 1;
      resumed.push(id);
      return { ok: true, id, opening: `开场给 ${id}` };
    },
  };
  const homeBridge = { threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    async requestData(_method, endpoint) {
    if (endpoint.startsWith('/api/orders/')) return { thread: 'new' };
    if (homePath(endpoint) === '/api/threads/old') {
      markOldEntered();
      await oldRead;
      return { name: 'old', project: 'project-a' };
    }
    if (homePath(endpoint) === '/api/threads/new') return { name: 'new', project: 'project-a' };
    if (endpoint.startsWith('/api/threads?')) {
      return [{ owner: 'mouse', parent: 'new', name: 'new-branch' }];
    }
    throw new Error(`unexpected ${endpoint}`);
  } };
  const rosterStore = { roster };
  const threads = createSideThreads({ store: null, homeBridge });
  const { queue, dispatch } = wire({ sides, threads, rosterStore, homeBridge });
  queue.enqueueRequest({ parentId: 'parent', thread: 'old', branch: 'old-branch' });
  const draining = queue.onCollected('collected', 'ws');
  await oldEntered;
  dispatch.divert(rec('APP-2'), 'parent', () => (id) => delivered.push(id));
  await flush(4);
  releaseOld();
  await draining;
  await flush();
  return { opened, resumed, delivered, queued: queue.queued() };
}

test('an older request keeps the workspace seat ahead of a new-thread open', async () => {
  const result = await crossThreadSeatRace({ collected: false });
  assert.deepEqual(result.opened, ['old']);
  assert.deepEqual(result.delivered, []);
  assert.deepEqual(result.queued.map(({ thread, count }) => ({ thread, count })), [
    { thread: 'new', count: 1 },
  ]);
});

test('an older request keeps the workspace seat ahead of a collected-side resume', async () => {
  const result = await crossThreadSeatRace({ collected: true });
  assert.deepEqual(result.opened, ['old']);
  assert.deepEqual(result.resumed, []);
  assert.deepEqual(result.delivered, []);
  assert.deepEqual(result.queued.map(({ thread, count }) => ({ thread, count })), [
    { thread: 'new', count: 1 },
  ]);
});

async function expireWhileWaitingForWorkspace({ collected }) {
  let releaseOld;
  let markOldEntered;
  const oldRead = new Promise((resolve) => { releaseOld = resolve; });
  const oldEntered = new Promise((resolve) => { markOldEntered = resolve; });
  const parent = { id: 'parent', workspace: 'ws', homeIdentity: { id: 'mouse' } };
  const roster = [parent];
  if (collected) {
    roster.push({ id: 'side-new', workspace: 'ws', side: {
      parent: 'parent', parentThread: 'new', branch: 'new-branch', collected: true,
    } });
  }
  const opened = [];
  const resumed = [];
  const logs = [];
  const sides = {
    async open(args) {
      opened.push(args.parentThread);
      return { ok: true, id: `side-${args.parentThread}` };
    },
    async resume({ id }) {
      resumed.push(id);
      return { ok: true, id };
    },
  };
  const threads = {
    async orderRow() { return { thread: 'new' }; },
    async mainThread(thread) {
      if (thread === 'old') {
        markOldEntered();
        await oldRead;
      }
      return { name: thread };
    },
    async branchFor(_mouse, thread) { return `${thread}-branch`; },
  };
  const rosterStore = { roster };
  // Each timed-out attempt advances the injected retry clock while the
  // earlier workspace drain stays blocked. The six-minute expiry therefore
  // settles the front-window delivery before that workspace can open a side.
  let fakeNow = Date.now();
  const homeBridge = { async requestData() { return { thread: 'new' }; } };
  const { queue, dispatch } = wire({
    sides, threads, rosterStore, homeBridge, timeoutMs: 20,
    clock: { now: () => fakeNow, wait: async (ms) => { fakeNow += ms; } },
    say: text => logs.push(text),
  });
  queue.enqueueRequest({ parentId: 'parent', thread: 'old', branch: 'old-branch' });
  const draining = queue.drain('ws');
  await oldEntered;
  const delivered = [];
  dispatch.divert(rec('APP-1'), collected ? 'side-new' : 'parent', () => (id) => {
    delivered.push(id);
  });
  // 到点的是网络类失败：这一条留着等家里，不落主窗（离手那一下要等真的二十秒到点）。
  const began = Date.now();
  while (!logs.some(line => line.startsWith('分窗暂缓')) && Date.now() - began < 5_000) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  releaseOld();
  await draining;
  await flush();
  return { delivered, opened, resumed, logs };
}

test('an expired dispatch does not open a side after waiting for the workspace gate', async () => {
  const result = await expireWhileWaitingForWorkspace({ collected: false });
  assert.deepEqual(result.delivered, [], '点了头也不落主窗：这条留着等家里');
  assert.ok(result.logs.some(line => line.startsWith('分窗暂缓')));
  assert.deepEqual(result.opened, ['old']);
});

test('an expired dispatch does not resume a side after waiting for the workspace gate', async () => {
  const result = await expireWhileWaitingForWorkspace({ collected: true });
  assert.deepEqual(result.delivered, [], '点了头也不落主窗：这条留着等家里');
  assert.ok(result.logs.some(line => line.startsWith('分窗暂缓')));
  assert.deepEqual(result.opened, ['old']);
  assert.deepEqual(result.resumed, []);
});

async function collectBetweenPlacementAndMessagePublication({ retry }) {
  const rosterStore = { roster: [{
    id: 'parent', workspace: 'ws', homeIdentity: { id: 'mouse' },
  }] };
  let attempts = 0;
  const sides = {
    async open() {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 409, code: 'side_limit' };
      return retry;
    },
    async resume() { throw new Error('unexpected resume'); },
  };
  const threads = {
    async orderRow() { return { thread: 'new' }; },
    async mainThread(thread) { return { name: thread }; },
    async branchFor() { return 'new-branch'; },
  };
  let markPlaceCalled;
  const placeCalled = new Promise((resolve) => { markPlaceCalled = resolve; });
  const homeBridge = { async requestData() { return { thread: 'new' }; } };
  const { dispatch, baseQueue: realQueue } = wire({
    sides, threads, rosterStore, homeBridge, timeoutMs: 5000,
    wrapQueue(queue) {
      return {
        ...queue,
        place(...args) {
          const placed = queue.place(...args);
          markPlaceCalled();
          return placed;
        },
      };
    },
  });
  const delivered = [];
  dispatch.divert(rec('APP-1'), 'parent', () => (id) => delivered.push(id));
  await placeCalled;
  await realQueue.onCollected('collected', 'ws');
  await flush();
  return { delivered, queued: realQueue.queued() };
}

test('a collect after placement delivers the already-published message when recovery opens', async () => {
  const result = await collectBetweenPlacementAndMessagePublication({
    retry: { ok: true, status: 201, id: 'side-new' },
  });
  assert.deepEqual(result.delivered, ['side-new']);
  assert.deepEqual(result.queued, []);
});

test('a collect after placement foregrounds the already-published message when recovery fails', async () => {
  const result = await collectBetweenPlacementAndMessagePublication({
    retry: { ok: false, status: 500, code: 'open_failed' },
  });
  assert.deepEqual(result.delivered, ['parent']);
  assert.deepEqual(result.queued, []);
});

test('lookup failure lands in the front window with one log line', async (t) => {
  const { dispatch, delivered, logs } = makeRig({
    roster: [MAIN],
    orders: {},
    threads: [],
  });
  dispatch.divert(rec('APP-404'), 'w-main', () => (id) => delivered.push({ destId: id }));
  await flush();
  assert.deepEqual(delivered.map((d) => d.destId), ['w-main']);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /APP-404/);
  assert.ok(!logs[0].includes('派单'), 'the log never carries message text');
});

test('ordering: a slow first lookup does not let a later message deliver first', async (t) => {
  let releaseFirst;
  const gate = { promise: new Promise((r) => { releaseFirst = r; }) };
  const rig = makeRig({ roster: [MAIN] });
  const slowBridge = {
    threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    calls: 0,
    async requestData(method, endpoint) {
      this.calls += 1;
      if (this.calls === 1) await gate.promise;
      if (endpoint.startsWith('/api/orders/')) return { id: 'APP-1', thread: '主线程甲' };
      if (endpoint.startsWith('/api/threads?')) return [{ thread: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' }];
      if (endpoint === '/api/threads' && method === 'post') return { ok: true };
      if (endpoint.startsWith('/api/threads/')) return { thread: '主线程甲', project: 'project-a' };
      return {};
    },
  };
  const rosterStore = { roster: rig.roster };
  const sideThreads = createSideThreads({ store: null, homeBridge: slowBridge });
  const { dispatch: d2 } = wire({
    sides: rig.sides, threads: sideThreads, rosterStore, homeBridge: slowBridge, timeoutMs: 5000,
  });
  // same mouse, three messages; first lookup is slow
  assert.equal(d2.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 1, destId: id })), true);
  assert.equal(d2.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 2, destId: id })), true);
  assert.equal(d2.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 3, destId: id })), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(rig.delivered.length, 0, 'nothing delivers before the first lookup resolves');
  releaseFirst();
  await flush(12);
  assert.deepEqual(rig.delivered.map((d) => d.n), [1, 2, 3]);
});

test('a full workspace queues the message; a collect drains it in arrival order', async (t) => {
  const rig = makeRig({
    roster: [MAIN],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    sideOpenResults: null,
  });
  rig.sides.open = async (args) => ({ ok: false, status: 409, code: 'side_limit', error: '满了' });
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 1, destId: id }));
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 2, destId: id }));
  await flush();
  assert.equal(rig.delivered.length, 0, 'a full workspace holds both messages');
  const queued = rig.dispatch.queued();
  assert.equal(queued.length, 1);
  assert.equal(queued[0].count, 2);
  assert.equal(queued[0].thread, '主线程甲');
  assert.equal(queued[0].parent, 'w-main');

  // A seat frees: the queued group opens and both messages deliver to it.
  rig.sides.open = async (args) => {
    rig.opened.push(args);
    const id = 'side-drained';
    rig.roster.push({ id, workspace: 'ws', side: { parent: args.parentId,
      branch: args.branch, parentThread: args.parentThread, collected: false } });
    return { ok: true, status: 201, id };
  };
  rig.dispatch.onCollected('some-side', 'ws');
  await flush();
  assert.deepEqual(rig.delivered.map((d) => d.destId), ['side-drained', 'side-drained']);
  assert.deepEqual(rig.delivered.map((d) => d.n), [1, 2],
    'same-thread messages keep arrival order through the queue (R1-2)');
  assert.equal(rig.dispatch.queued().length, 0);
});

test('two messages on the same thread open only one side window', async (t) => {
  const rig = makeRig({
    roster: [MAIN],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
  });
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 1, destId: id }));
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 2, destId: id }));
  await flush();
  assert.equal(rig.opened.length, 1, 'one open for the same mouse+thread');
  assert.deepEqual(rig.delivered.map((d) => d.n), [1, 2]);
});


test("the resolved destination is the side window, never the parent (C-002+⑥)", async (t) => {
  const side = { ...SIDE_COLLECTED, id: 'w-s1', side: { ...SIDE_COLLECTED.side, collected: false } };
  const rig = makeRig({
    roster: [MAIN, side],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
  });
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ destId: id }));
  await flush();
  assert.equal(rig.delivered[0].destId, 'w-s1');
});

test('dispatch path: a collected side found for the branch is resumed before delivery', async (t) => {
  const rig = makeRig({
    roster: [MAIN, SIDE_COLLECTED],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
  });
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ destId: id }));
  await flush();
  assert.deepEqual(rig.resumed, ['w-side'], 'a found-but-collected side is resumed, not delivered straight');
  assert.deepEqual(rig.delivered.map((d) => d.destId), ['w-side']);
});

test('branch exists but no side window: the side opens and takes the message', async (t) => {
  const rig = makeRig({
    roster: [MAIN],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
  });
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ destId: id }));
  await flush();
  assert.equal(rig.opened.length, 1);
  assert.equal(rig.opened[0].branch, '梅鼠 · 主线程甲');
  assert.deepEqual(rig.delivered.map((d) => d.destId), ['side-1']);
});

test('branch create failure foregrounds with one log line', async (t) => {
  const rig = makeRig({ roster: [MAIN], orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    threads: [{ thread: '主线程甲', kind: '主线', project: 'project-a' }] });
  // fail the branch POST
  const hb = rig.homeBridge;
  const orig = hb.requestData.bind(hb);
  hb.requestData = async (m, e, b) => (m === 'post' && e === '/api/threads' ? { error: 'boom' } : orig(m, e, b));
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ destId: id }));
  await flush();
  assert.deepEqual(rig.delivered.map((d) => d.destId), ['w-main']);
  assert.equal(rig.logs.length, 1);
  assert.match(rig.logs[0], /APP-1/);
  assert.equal(rig.opened.length, 0);
});

test('open failure (not a full workspace) foregrounds with one log line', async (t) => {
  const rig = makeRig({
    roster: [MAIN],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
  });
  rig.sides.open = async () => ({ ok: false, status: 500, error: 'spawn blew up' });
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ destId: id }));
  await flush();
  assert.deepEqual(rig.delivered.map((d) => d.destId), ['w-main']);
  assert.equal(rig.logs.length, 1);
});

test('a timed-out lookup retries from the start and its late first result opens no second window', async (t) => {
  // The first lookup stays in flight while its timer fires. A retry succeeds;
  // releasing the old lookup afterwards proves it cannot create a duplicate.
  let fakeNow = Date.now();
  let fireTimer = () => {};
  const clock = {
    now: () => fakeNow,
    setTimer: (fn) => { fireTimer = fn; return { fired: true }; },
    clearTimer: () => {},
    wait: async (ms) => { fakeNow += ms; },
  };
  const rig = makeRig({ roster: [MAIN], timeoutMs: 5, clock,
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    threads: [{ thread: '主线程甲', kind: '主线', project: 'project-a' }] });
  const hb = rig.homeBridge;
  const orig = hb.requestData.bind(hb);
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });
  const calls = { started: 0, done: 0 };
  hb.requestData = async (m, e, b) => {
    calls.started += 1;
    if (calls.started === 1) await firstGate;
    try { return await orig(m, e, b); } finally { calls.done += 1; }
  };
  let markDelivered;
  const delivery = new Promise((r) => { markDelivered = r; });
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => {
    rig.delivered.push({ destId: id }); markDelivered();
  });
  const began = Date.now();
  while (calls.started < 1 && Date.now() - began < 5_000) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(calls.started, 1, 'the chain reached its first lookup');
  fireTimer();
  await delivery;
  releaseFirst();
  const began2 = Date.now();
  while (calls.started !== calls.done && Date.now() - began2 < 5_000) {
    await new Promise((r) => setTimeout(r, 5));
  }
  await flush();
  assert.deepEqual(rig.delivered.map((d) => d.destId), ['side-1']);
  assert.equal(rig.logs.length, 1);
  assert.match(rig.logs[0], /重试/);
  assert.equal(calls.started, calls.done, 'no request still in flight');
  assert.equal(rig.opened.length, 1, 'the retry opens exactly one side');
  assert.equal(rig.threads.filter((row) => row.kind === '分支').length, 1,
    'the late first lookup creates no second branch');
});

test('a message arriving while the queue drains does not overtake the parked one (R1-2)', async (t) => {
  const rig = makeRig({
    roster: [MAIN],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '布鼠 · 主线程甲', name: '布鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
  });
  // first open fills up; queue it
  rig.sides.open = async () => ({ ok: false, status: 409, code: 'side_limit', error: '满了' });
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 1, destId: id }));
  await flush();
  assert.equal(rig.dispatch.queued().length, 1);

  // drain starts: open registers the side row early (like commitRoster inside
  // the real open), then stays in-flight; the second message must queue, not
  // find the half-opened side.
  let releaseOpen;
  let openAttempts = 0;
  const gate = new Promise((r) => { releaseOpen = r; });
  rig.sides.open = async (args) => {
    openAttempts += 1;
    rig.roster.push({ id: 'side-mid', workspace: 'ws', side: { parent: args.parentId,
      branch: args.branch, parentThread: args.parentThread, collected: false } });
    await gate;
    return { ok: true, status: 201, id: 'side-mid' };
  };
  rig.dispatch.onCollected('w-side', 'ws');
  await flush(4);   // let drain reach the open
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 2, destId: id }));
  await flush(4);
  releaseOpen();
  await flush();
  assert.deepEqual(rig.delivered.map((d) => d.n), [1, 2],
    'a mid-drain open still delivers queued messages before later arrivals');
  assert.equal(openAttempts, 1, 'the later message joins the in-flight queue row');
});

test('an archived or unreadable main thread foregrounds the message (R1-3)', async (t) => {
  for (const bad of [
    { archived_at: '2026-10-22T00:00:00Z' },
    { status: '已归档' },
    { error: 'no' },
  ]) {
    const rig = makeRig({
      roster: [MAIN],
      threads: [
        { thread: '主线程甲', kind: '主线', project: 'project-a', ...bad },
        { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
      ],
      orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    });
    rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ destId: id }));
    await flush();
    assert.deepEqual(rig.delivered.map((d) => d.destId), ['w-main'], `bad main thread ${JSON.stringify(bad)} foregrounds`);
    assert.equal(rig.logs.length, 1);
    assert.equal(rig.opened.length, 0, 'no side opens against a dead main thread');
  }
});

test('failure logs carry the step and the order id, not message text (R1-4)', async (t) => {
  const rig = makeRig({
    roster: [MAIN],
    threads: [{ thread: '主线程甲', kind: '主线', project: 'project-a' }],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
  });
  rig.sides.open = async () => ({ ok: false, status: 423, code: 'locked_workspace', error: 'SENSITIVE-BODY' });
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ destId: id }));
  await flush();
  assert.deepEqual(rig.delivered.map((d) => d.destId), ['w-main']);
  assert.equal(rig.logs.length, 1);
  assert.match(rig.logs[0], /APP-1/);
  assert.match(rig.logs[0], /open_side/, 'the log names the failed step');
  assert.match(rig.logs[0], /locked_workspace/, 'the structured code lands');
  assert.ok(!rig.logs[0].includes('SENSITIVE-BODY'), 'error body never lands in the log');
});

test("a collect in one workspace never drains another workspace queue", async (t) => {
  const MAIN_W2 = { ...MAIN2, workspace: 'ws2' };
  const rig = makeRig({
    roster: [MAIN, MAIN_W2],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
      { thread: '青鼠 · 主线程甲', name: '青鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-b' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
  });
  rig.sides.open = async () => ({ ok: false, status: 409, code: 'side_limit', error: '满了' });
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 1, destId: id }));
  rig.dispatch.divert(rec('APP-1'), 'w-main2', () => (id) => rig.delivered.push({ n: 2, destId: id }));
  await flush();
  assert.equal(rig.dispatch.queued().length, 2);

  // a seat frees in ws (w-main's workspace): only that group may retry
  let attempts = 0;
  rig.sides.open = async (args) => {
    attempts += 1;
    const id = `side-open-${attempts}`;
    rig.roster.push({ id, workspace: args.workspaceId, side: { parent: args.parentId,
      branch: args.branch, parentThread: args.parentThread, collected: false } });
    return { ok: true, status: 201, id };
  };
  rig.dispatch.onCollected('w-something', 'ws');
  await flush();
  assert.equal(attempts, 1, 'only the freed workspace drains');
  assert.deepEqual(rig.delivered.map((d) => d.n), [1]);
  assert.equal(rig.dispatch.queued().length, 1, 'ws2 stays queued');
});

test('a slow main-thread GET retries and its late result does not duplicate the branch or side (R2-1)', async (t) => {
  // the main-thread GET is gated; the test fires the race timer while it
  // is in flight, releases it, and only then checks that the rest of the
  // route created nothing — the deadline was declared mid-lookup.
  let fakeNow = Date.now();
  let fireTimer = () => {};
  const clock = {
    now: () => fakeNow,
    setTimer: (fn) => { fireTimer = fn; return { fired: true }; },
    clearTimer: () => {},
    wait: async (ms) => { fakeNow += ms; },
  };
  const rig = makeRig({ roster: [MAIN], timeoutMs: 20, clock,
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    threads: [{ thread: '主线程甲', kind: '主线', project: 'project-a' }] });
  const posts = [];
  const orig = rig.homeBridge.requestData.bind(rig.homeBridge);
  let releaseSlow;
  const slowGate = new Promise((r) => { releaseSlow = r; });
  const calls = { started: 0, done: 0 };
  rig.homeBridge.requestData = async (m, e, b) => {
    calls.started += 1;
    if (m === 'post' && e === '/api/threads') posts.push(b);
    // only the main-thread GET is slow — the deadline is declared inside it
    if (m === 'get' && e.startsWith('/api/threads/')) {
      await slowGate;
    }
    try { return await orig(m, e, b); } finally { calls.done += 1; }
  };
  let markDelivered;
  const delivery = new Promise((r) => { markDelivered = r; });
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => {
    rig.delivered.push({ destId: id }); markDelivered();
  });
  const began = Date.now();
  while (calls.started < 2 && Date.now() - began < 5_000) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(calls.started, 2, 'the slow main-thread GET is in flight');
  fireTimer();
  releaseSlow();
  await delivery;
  const began2 = Date.now();
  while (calls.started !== calls.done && Date.now() - began2 < 5_000) {
    await new Promise((r) => setTimeout(r, 5));
  }
  await flush();
  assert.deepEqual(rig.delivered.map((d) => d.destId), ['side-1']);
  assert.equal(calls.started, calls.done, 'no request still in flight');
  assert.equal(posts.length, 1, 'only the retry may create the branch');
  assert.equal(rig.opened.length, 1, 'the late first request opens no second side');
});

test('a branch POST that finishes after timeout is superseded by one successful retry', async (t) => {
  // POST may begin inside the deadline but complete past it — the timedOut
  // check between openBranch and sides.open is the gate. The clock is
  // injected: frozen now() keeps the pre-deadline phase deterministic, and
  // the test fires the race timer itself so 'declared timed out' is exact.
  let fakeNow = Date.now();
  let fireTimer = () => {};
  const clock = {
    now: () => fakeNow,
    setTimer: (fn) => { fireTimer = fn; return { fired: true }; },
    clearTimer: () => {},
    wait: async (ms) => { fakeNow += ms; },
  };
  const rig = makeRig({ roster: [MAIN], timeoutMs: 20, clock,
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    threads: [{ thread: '主线程甲', kind: '主线', project: 'project-a' }] });
  const posts = [];
  const orig = rig.homeBridge.requestData.bind(rig.homeBridge);
  let releasePost;
  const gate = new Promise((r) => { releasePost = r; });
  rig.homeBridge.requestData = async (m, e, b) => {
    if (m === 'post' && e === '/api/threads') {
      posts.push(b);
      await gate;            // completes past the deadline, by the test's choice
    }
    return orig(m, e, b);
  };
  let markDelivered;
  const delivery = new Promise((r) => { markDelivered = r; });
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => {
    rig.delivered.push({ destId: id }); markDelivered();
  });
  // the POST must actually begin before the deadline is declared crossed —
  // otherwise the test never exercises 'in-flight POST finishes past it'.
  // The clock is injected, so the race timer cannot fire before the POST
  // begins and cannot misfire early after it fires.
  const began = Date.now();
  while (posts.length === 0 && Date.now() - began < 5_000) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(posts.length, 1, 'the POST itself may have been in flight');
  fireTimer();
  releasePost();
  await delivery;
  await flush();
  assert.deepEqual(rig.delivered.map((d) => d.destId), ['side-1']);
  assert.equal(rig.opened.length, 1, 'the retry opens one side and the late POST opens no second one');
});

test('the dispatch timer is cleared when routing settles (default path leaks no timer)', async (t) => {
  const roster = [{ id: 'main', workspace: 'ws', homeIdentity: { id: 'mouse' } }];
  const cleared = [];
  let timerHandle;
  const sides = { async open() { return { ok: true, id: 'side-1' }; }, async resume() {} };
  const threads = {
    async orderRow() { return { thread: 't' }; },
    async mainThread() { return { name: 't' }; },
    async branchFor() { return 'b'; },
  };
  const { dispatch } = wire({
    sides, threads, rosterStore: { roster },
    homeBridge: { async requestData() { return { thread: 't' }; } },
    timeoutMs: 5_000,
    clock: {
      now: Date.now,
      setTimer: (fn) => { timerHandle = { fn }; return timerHandle; },
      clearTimer: (handle) => { cleared.push(handle); },
    },
  });
  const delivered = [];
  dispatch.divert({ kind: 'group', message: { orderRef: { id: 'APP-1' } } },
    'main', () => (id) => delivered.push(id));
  await new Promise((r) => setImmediate(r));
  await flush();
  assert.deepEqual(delivered, ['side-1']);
  assert.equal(cleared.length, 1, 'the timer started for this dispatch is cleared');
  assert.equal(cleared[0], timerHandle, 'the cleared handle is the one setTimer returned');
});

test('two temporary order lookup failures wait 15s and 45s before the third attempt reaches the side', async () => {
  let fakeNow = 0, attempts = 0;
  const waits = [];
  const rig = makeRig({ roster: [MAIN],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    clock: { now: () => fakeNow, wait: async (ms) => { waits.push(ms); fakeNow += ms; } },
  });
  const request = rig.homeBridge.requestData.bind(rig.homeBridge);
  rig.homeBridge.requestData = async (method, endpoint, body) => {
    if (endpoint === '/api/orders/APP-1' && attempts++ < 2) {
      throw Object.assign(new Error('upstream'), { code: 'http_502' });
    }
    return request(method, endpoint, body);
  };
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ destId: id }));
  await flush();
  assert.deepEqual(waits, [15_000, 45_000]);
  assert.deepEqual(rig.delivered.map(row => row.destId), ['side-1']);
  assert.equal(rig.logs.filter(line => line.includes('分窗重试')).length, 2);
});

test('a temporary open failure retries once while permanent codes never retry', async () => {
  let fakeNow = 0;
  const waits = [];
  const rig = makeRig({ roster: [MAIN],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    clock: { now: () => fakeNow, wait: async (ms) => { waits.push(ms); fakeNow += ms; } },
  });
  const open = rig.sides.open.bind(rig.sides);
  let opens = 0;
  rig.sides.open = async args => {
    opens += 1;
    if (opens === 1) throw Object.assign(new Error('offline'), { code: 'network' });
    return open(args);
  };
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ destId: id }));
  await flush();
  assert.deepEqual(waits, [15_000]);
  assert.deepEqual(rig.delivered.map(row => row.destId), ['side-1']);

  for (const code of ['http_404', 'unauthorized', 'thread_archived', 'http_500']) {
    let waited = false, codeNow = 0;
    const one = makeRig({ roster: [MAIN], orders: { 'APP-2': { id: 'APP-2', thread: '主线程甲' } },
      clock: { now: () => codeNow, wait: async (ms) => { waited = true; codeNow += ms; } } });
    one.homeBridge.requestData = async () => { throw Object.assign(new Error('permanent'), { code }); };
    one.dispatch.divert(rec('APP-2'), 'w-main', () => (id) => one.delivered.push({ destId: id }));
    await flush();
    assert.equal(waited, false, `${code} is permanent`);
    assert.deepEqual(one.delivered.map(row => row.destId), ['w-main']);
    assert.equal(one.logs.some(line => line.includes('分窗重试')), false);
  }
});

test('three messages received during one outage share the original deadline and all wait for the home instead of falling into the main', async () => {
  let fakeNow = 0, lookups = 0;
  const rig = makeRig({ roster: [MAIN],
    clock: { now: () => fakeNow, wait: async (ms) => { fakeNow += ms; } } });
  rig.homeBridge.requestData = async () => {
    lookups += 1;
    throw Object.assign(new Error('offline'), { code: 'timeout' });
  };
  for (let n = 1; n <= 3; n++) {
    rig.dispatch.divert(rec(`APP-${n}`), 'w-main', () => (id) => rig.delivered.push({ n, destId: id }));
  }
  await flush(20);
  assert.equal(lookups, 8, '第一条试满 6 次；后面两条各读一次自己的线（期限早过了，只这一趟），不重新试满六分钟');
  assert.deepEqual(rig.delivered, [], '一条都没落主窗');
  assert.equal(rig.logs.filter(line => line.includes('分窗重试')).length, 5);
  const kept = rig.logs.filter(line => line.startsWith('分窗暂缓'));
  assert.equal(kept.length, 3);
  assert.match(kept[0], /工单 APP-1 那条线：试了 6 次/);
  assert.match(kept[1], /工单 APP-2 那条线：试了 1 次/);
  assert.match(kept[2], /工单 APP-3 那条线：试了 1 次/);
  assert.equal(rig.logs.filter(line => line.includes('分窗失败')).length, 0);
});

test('retained messages for one line go in when the home comes back, in the order they arrived', async () => {
  let fakeNow = 0, offline = true;
  const side = { ...SIDE_COLLECTED, id: 'w-s1', side: { ...SIDE_COLLECTED.side, collected: false } };
  const rig = makeRig({
    roster: [MAIN, side],
    threads: [
      { thread: '主线程甲', name: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    clock: { now: () => fakeNow, wait: async (ms) => { fakeNow += ms; } },
  });
  const request = rig.homeBridge.requestData.bind(rig.homeBridge);
  let lookups = 0;
  rig.homeBridge.requestData = async (method, endpoint, body) => {
    if (endpoint.startsWith('/api/orders/') && offline) {
      lookups += 1;
      throw Object.assign(new Error('offline'), { code: 'network' });
    }
    return request(method, endpoint, body);
  };
  for (let n = 1; n <= 3; n++) {
    rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n, destId: id }));
  }
  await flush(20);
  assert.deepEqual(rig.delivered, []);
  assert.ok(lookups >= 6);

  offline = false;
  fakeNow += 60_000;
  rig.dispatch.retryDeferred();
  await flush(20);
  assert.deepEqual(rig.delivered.map(row => ({ n: row.n, destId: row.destId })),
    [{ n: 1, destId: 'w-s1' }, { n: 2, destId: 'w-s1' }, { n: 3, destId: 'w-s1' }],
    '三条都进了同一条线的副窗，先后跟收到的一样');
  assert.equal(rig.logs.filter(line => line.startsWith('分窗补送')).length, 3);
  for (const line of rig.logs.filter(text => text.startsWith('分窗补送'))) {
    assert.match(line, /线「主线程甲」，留了 \d+ 分钟/);
  }
  assert.equal(rig.opened.length, 0, '接的是已经醒着的副窗，不再开一扇');
});

test('a retained message that fails again stays quiet instead of logging a line a minute', async () => {
  let fakeNow = 0, offline = true;
  const rig = makeRig({ roster: [MAIN],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    clock: { now: () => fakeNow, wait: async (ms) => { fakeNow += ms; } } });
  const request = rig.homeBridge.requestData.bind(rig.homeBridge);
  rig.homeBridge.requestData = async (method, endpoint, body) => {
    if (endpoint.startsWith('/api/orders/') && offline) {
      throw Object.assign(new Error('offline'), { code: 'timeout' });
    }
    return request(method, endpoint, body);
  };
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ destId: id }));
  await flush(20);
  assert.equal(rig.logs.filter(line => line.startsWith('分窗暂缓')).length, 1);
  for (let n = 0; n < 3; n += 1) {
    fakeNow += 60_000;
    rig.dispatch.retryDeferred();
    await flush(20);
  }
  assert.deepEqual(rig.delivered, [], '还是连不上，一条都没送');
  assert.equal(rig.logs.filter(line => line.startsWith('分窗暂缓')).length, 1,
    '补送再失败不重复记，断网一小时也只留一行');
  offline = false;
  fakeNow += 60_000;
  rig.dispatch.retryDeferred();
  await flush(20);
  assert.deepEqual(rig.delivered.map(row => row.destId), ['side-1']);
  assert.equal(rig.logs.filter(line => line.startsWith('分窗补送')).length, 1);
});

test('a message picked back off the disk after a restart still logs one delivery line', async () => {
  const rig = makeRig({ roster: [MAIN],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    clock: { now: () => 300_000, wait: async () => {} } });
  const record = { ...rec('APP-1'), recovered: true, recoveredAt: new Date(0).toISOString() };
  rig.dispatch.divert(record, 'w-main', () => (id) => rig.delivered.push({ destId: id }));
  await flush();
  assert.deepEqual(rig.delivered.map(row => row.destId), ['side-1']);
  const lines = rig.logs.filter(line => line.startsWith('分窗补送'));
  assert.equal(lines.length, 1, '重起以后送进去也要记一行');
  assert.match(lines[0], /留了 5 分钟/, '留了多久从盘上那条的排队时刻算');
});

test('one message routed to two workspaces keeps one retained row per target', async () => {
  let fakeNow = 0, offline = true;
  const rig = makeRig({ roster: [MAIN, MAIN2],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    clock: { now: () => fakeNow, wait: async (ms) => { fakeNow += ms; } } });
  const request = rig.homeBridge.requestData.bind(rig.homeBridge);
  rig.homeBridge.requestData = async (method, endpoint, body) => {
    if (endpoint.startsWith('/api/orders/') && offline) {
      throw Object.assign(new Error('offline'), { code: 'network' });
    }
    return request(method, endpoint, body);
  };
  const record = rec('APP-1');   // 同一条来信对象投两个工作区
  rig.dispatch.divert(record, 'w-main', () => (id) => rig.delivered.push({ n: 1, destId: id }));
  rig.dispatch.divert(record, 'w-main2', () => (id) => rig.delivered.push({ n: 2, destId: id }));
  await flush(20);
  assert.deepEqual(rig.delivered, []);
  assert.equal(rig.logs.filter(line => line.startsWith('分窗暂缓')).length, 2,
    '两个目标各留一行，不互相盖掉');
  offline = false;
  fakeNow += 60_000;
  rig.dispatch.retryDeferred();
  await flush(40);
  assert.deepEqual(rig.delivered.map(row => row.n).sort(), [1, 2], '两个目标都要补送');
  assert.equal(new Set(rig.delivered.map(row => row.destId)).size, 2, '各进各工作区的副窗');
  assert.equal(rig.logs.filter(line => line.startsWith('分窗补送')).length, 2);
});

test('a retained message that fails again does not let the next one on its line overtake it', async () => {
  let fakeNow = 0, offline = true, failOnce = false;
  const rig = makeRig({ roster: [MAIN],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    clock: { now: () => fakeNow, wait: async (ms) => { fakeNow += ms; } } });
  const request = rig.homeBridge.requestData.bind(rig.homeBridge);
  rig.homeBridge.requestData = async (method, endpoint, body) => {
    if (endpoint.startsWith('/api/orders/') && (offline || failOnce)) {
      failOnce = false;
      throw Object.assign(new Error('offline'), { code: 'network' });
    }
    return request(method, endpoint, body);
  };
  for (const n of [1, 2]) {
    rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n, destId: id }));
  }
  await flush(20);
  assert.deepEqual(rig.delivered, []);
  offline = false;
  failOnce = true;   // 第一条补送又撞一次网络错
  fakeNow += 60_000;
  rig.dispatch.retryDeferred();
  await flush(40);
  assert.deepEqual(rig.delivered, [], '前一条没落定，同线后一条不许先跑进去');
  fakeNow += 60_000;
  rig.dispatch.retryDeferred();
  await flush(60);
  assert.deepEqual(rig.delivered.map(row => row.n), [1, 2], '按收到的先后送');
  assert.equal(new Set(rig.delivered.map(row => row.destId)).size, 1, '进的是同一条线的副窗');
});

test('one order notified to two workspaces: a failing probe on one does not hold the other', async () => {
  let fakeNow = 0, offline = true;
  const rig = makeRig({ roster: [MAIN, MAIN2],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
      { thread: '青鼠 · 主线程甲', name: '青鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-b' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    sideOpenResults: { next: (args) => (args.parentId === 'w-main' ? { status: 502 } : null) },
    clock: { now: () => fakeNow, wait: async (ms) => { fakeNow += ms; } } });
  const request = rig.homeBridge.requestData.bind(rig.homeBridge);
  rig.homeBridge.requestData = async (method, endpoint, body) => {
    if (endpoint.startsWith('/api/orders/') && offline) {
      throw Object.assign(new Error('offline'), { code: 'network' });
    }
    return request(method, endpoint, body);
  };
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ ws: 'ws', destId: id }));
  rig.dispatch.divert(rec('APP-1'), 'w-main2', () => (id) => rig.delivered.push({ ws: 'ws2', destId: id }));
  await flush(20);
  assert.deepEqual(rig.delivered, []);
  offline = false;   // A 那一条补送还会再撞一次 502，B 不该跟着等
  fakeNow += 60_000;
  rig.dispatch.retryDeferred();
  await flush(40);
  assert.deepEqual(rig.delivered.map(row => row.ws), ['ws2'], 'B 的副窗照常收到');
  fakeNow += 60_000;
  rig.dispatch.retryDeferred();
  await flush(40);
  assert.deepEqual(rig.delivered.map(row => row.ws).sort(), ['ws', 'ws2'], 'A 后来也送到自己的副窗');
});

test('two different orders on the same line keep the earlier retained one first', async () => {
  let fakeNow = 0, offline = true, failOnce = false;
  const rig = makeRig({ roster: [MAIN],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' }, 'APP-2': { id: 'APP-2', thread: '主线程甲' } },
    clock: { now: () => fakeNow, wait: async (ms) => { fakeNow += ms; } } });
  const request = rig.homeBridge.requestData.bind(rig.homeBridge);
  rig.homeBridge.requestData = async (method, endpoint, body) => {
    if (endpoint.startsWith('/api/orders/') && (offline || failOnce)) {
      failOnce = false;
      throw Object.assign(new Error('offline'), { code: 'network' });
    }
    return request(method, endpoint, body);
  };
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 1, destId: id }));
  rig.dispatch.divert(rec('APP-2'), 'w-main', () => (id) => rig.delivered.push({ n: 2, destId: id }));
  await flush(20);
  assert.deepEqual(rig.delivered, []);
  offline = false;
  failOnce = true;   // 前一张单的补送又撞一次网络错
  fakeNow += 60_000;
  rig.dispatch.retryDeferred();
  await flush(40);
  assert.deepEqual(rig.delivered, [], '前一条没落定，同线后一条不许先跑进去');
  fakeNow += 60_000;
  rig.dispatch.retryDeferred();
  await flush(60);
  assert.deepEqual(rig.delivered.map(row => row.n), [1, 2], '按收到的先后送');
  assert.equal(new Set(rig.delivered.map(row => row.destId)).size, 1, '进的是同一条线的副窗');
});

function twoLineRig({ orders, roster = [MAIN], openFails = () => false, lookupFails = () => false } = {}) {
  let fakeNow = 0;
  const rig = makeRig({ roster,
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '主线程乙', kind: '主线', project: 'project-a' },
    ],
    orders,
    sideOpenResults: { next: (args) => (openFails(args.parentThread) ? { status: 502 } : null) },
    clock: { now: () => fakeNow, wait: async (ms) => { fakeNow += ms; } } });
  const request = rig.homeBridge.requestData.bind(rig.homeBridge);
  rig.lookups = {};
  rig.homeBridge.requestData = async (method, endpoint, body) => {
    if (endpoint.startsWith('/api/orders/')) {
      const id = decodeURIComponent(endpoint.slice(12));
      rig.lookups[id] = (rig.lookups[id] || 0) + 1;
      // 防空转：一张单查到 20 次就当永久失败走退路，补试一直重叫时这格红在断言上，不把整份测试挂住。
      if (rig.lookups[id] > 20) throw Object.assign(new Error('fixture: runaway lookups'), { code: 'fixture_runaway' });
      if (lookupFails(id)) throw Object.assign(new Error('offline'), { code: 'network' });
    }
    return request(method, endpoint, body);
  };
  rig.tick = (ms) => { fakeNow += ms; };
  rig.send = (orderId, n, windowId = 'w-main') => rig.dispatch.divert(rec(orderId), windowId,
    () => (id) => rig.delivered.push({ n, destId: id }));
  rig.lineOf = (destId) => rig.roster.find((row) => row.id === destId)?.side?.parentThread;
  return rig;
}

test('one line held on a 502 does not hold a later message for another line in the same workspace (B5)', async () => {
  const rig = twoLineRig({
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' }, 'APP-2': { id: 'APP-2', thread: '主线程乙' } },
    openFails: (line) => line === '主线程甲',
  });
  rig.send('APP-1', 1);
  await flush(20);
  assert.deepEqual(rig.delivered, [], '甲线开窗一直 502，话留着');
  assert.equal(rig.logs.filter(line => line.startsWith('分窗暂缓')).length, 1);
  rig.send('APP-2', 2);
  await flush(20);
  assert.deepEqual(rig.delivered.map(row => row.n), [2], '乙线照常送到，不等甲恢复');
  assert.equal(rig.lineOf(rig.delivered[0].destId), '主线程乙', '进的是乙线的副窗');
  assert.equal(rig.logs.filter(line => line.startsWith('分窗暂缓')).length, 1, '乙没被记成留着');
});

test('a later order whose own line turns out to be the held line waits behind it and goes in second', async () => {
  let failing = true;
  const rig = twoLineRig({
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' }, 'APP-2': { id: 'APP-2', thread: '主线程甲' } },
    openFails: (line) => failing && line === '主线程甲',
  });
  rig.send('APP-1', 1);
  await flush(20);
  failing = false;   // 网通了，可甲那条要等下一拍补送
  rig.send('APP-2', 2);
  await flush(20);
  assert.deepEqual(rig.delivered, [], '读出来是同一条线：排在前面那条后面，不抢先');
  assert.match(rig.logs.filter(line => line.startsWith('分窗暂缓'))[1], /线「主线程甲」：前面那条还没送进去，先排着/);
  rig.tick(60_000);
  rig.dispatch.retryDeferred();
  await flush(40);
  assert.deepEqual(rig.delivered.map(row => row.n), [1, 2], '按收到的先后送');
  assert.equal(new Set(rig.delivered.map(row => row.destId)).size, 1, '进的是同一条线的副窗');
});

test('an earlier message whose line was never read gets one more try first, so the same line keeps its order', async () => {
  let offline = true;
  const rig = twoLineRig({
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' }, 'APP-2': { id: 'APP-2', thread: '主线程甲' } },
    lookupFails: () => offline,
  });
  rig.send('APP-1', 1);
  await flush(20);
  assert.deepEqual(rig.delivered, [], '读单就断，线都不知道，话留着');
  offline = false;   // 家里连上了，可补送那一拍还没到
  rig.send('APP-2', 2);
  await flush(40);
  assert.deepEqual(rig.delivered.map(row => row.n), [1, 2], '先让前面那条再试一趟、读出同一条线，先后不反');
  assert.equal(new Set(rig.delivered.map(row => row.destId)).size, 1);
});

test('an earlier message whose line still cannot be read after that one try does not hold the later one', async () => {
  const rig = twoLineRig({
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' }, 'APP-2': { id: 'APP-2', thread: '主线程乙' } },
    lookupFails: (id) => id === 'APP-1',
  });
  rig.send('APP-1', 1);
  await flush(20);
  const before = rig.lookups['APP-1'];
  rig.send('APP-2', 2);
  await flush(40);
  assert.equal(rig.lookups['APP-1'] - before, 1, '前面那条只被叫去多试了一趟');
  assert.deepEqual(rig.delivered.map(row => row.n), [2], '那一趟还读不出线：后来这条不再等，照常送');
  assert.equal(rig.lineOf(rig.delivered[0].destId), '主线程乙');
  assert.equal(rig.logs.filter(line => line.includes('分窗失败')).length, 0, '前面那条仍留着，没落主窗');
});

test('two earlier messages for one window whose lines were never read each get one more try before the later one goes (B6)', async () => {
  let offline = true;
  const rig = twoLineRig({
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程乙' }, 'APP-2': { id: 'APP-2', thread: '主线程乙' },
      'APP-3': { id: 'APP-3', thread: '主线程乙' } },
    lookupFails: (id) => offline || id === 'APP-1',
  });
  rig.send('APP-1', 1);
  await flush(20);
  rig.send('APP-2', 2);
  await flush(20);
  assert.deepEqual(rig.delivered, [], '两条读单都断，线都不知道，话留着');
  assert.equal(rig.logs.filter(line => line.startsWith('分窗暂缓')).length, 2);
  offline = false;   // 家里连上了，可 APP-1 那张单还是读不出
  const before = { ...rig.lookups };
  rig.send('APP-3', 3);
  await flush(60);
  assert.equal(rig.lookups['APP-1'] - before['APP-1'], 1, '第一条只被叫去多试了一趟');
  assert.equal(rig.lookups['APP-2'] - before['APP-2'], 1, '同一个目标窗口的第二条也被叫去试了一趟');
  assert.deepEqual(rig.delivered.map(row => row.n), [2, 3], '第二条读出乙线先进，第三条排在它后面');
  assert.equal(new Set(rig.delivered.map(row => row.destId)).size, 1);
  assert.equal(rig.lineOf(rig.delivered[0].destId), '主线程乙');
  assert.equal(rig.logs.filter(line => line.includes('分窗失败')).length, 0, '还读不出的第一条仍留着，没落主窗');
});

test('earlier messages for two different windows whose lines were never read each get one more try before the later one goes', async () => {
  let offline = true;
  const rig = twoLineRig({
    roster: [MAIN, SIDE_COLLECTED],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程乙' }, 'APP-2': { id: 'APP-2', thread: '主线程乙' },
      'APP-3': { id: 'APP-3', thread: '主线程乙' } },
    lookupFails: (id) => offline || id === 'APP-1',
  });
  rig.send('APP-1', 1, 'w-main');
  await flush(20);
  rig.send('APP-2', 2, 'w-side');
  await flush(20);
  assert.deepEqual(rig.delivered, []);
  assert.equal(rig.logs.filter(line => line.startsWith('分窗暂缓')).length, 2);
  offline = false;
  const before = { ...rig.lookups };
  rig.send('APP-3', 3, 'w-main');
  await flush(60);
  assert.equal(rig.lookups['APP-1'] - before['APP-1'], 1, '主窗那条只被叫去多试了一趟');
  assert.equal(rig.lookups['APP-2'] - before['APP-2'], 1, '另一扇窗那条也被叫去试了一趟');
  assert.deepEqual(rig.delivered.map(row => row.n), [2, 3], '读出乙线的那条先进，第三条排在它后面');
  assert.equal(new Set(rig.delivered.map(row => row.destId)).size, 1);
  assert.equal(rig.lineOf(rig.delivered[0].destId), '主线程乙');
  assert.equal(rig.logs.filter(line => line.includes('分窗失败')).length, 0);
});

test('an earlier message that reads the same line on its extra try but still cannot open keeps the later ones behind it', async () => {
  let offline = true, openFailing = false;
  const rig = twoLineRig({
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' }, 'APP-2': { id: 'APP-2', thread: '主线程甲' },
      'APP-3': { id: 'APP-3', thread: '主线程甲' } },
    lookupFails: () => offline,
    openFails: (line) => openFailing && line === '主线程甲',
  });
  rig.send('APP-1', 1);
  await flush(20);
  rig.send('APP-2', 2);
  await flush(20);
  offline = false;
  openFailing = true;   // 读单通了，甲线开窗还 502
  const before = { ...rig.lookups };
  rig.send('APP-3', 3);
  await flush(60);
  assert.equal(rig.lookups['APP-1'] - before['APP-1'], 1);
  assert.equal(rig.lookups['APP-2'] - before['APP-2'], 1);
  assert.deepEqual(rig.delivered, [], '前面那条补试读出同一条线但没开成：后面的都排在它后面，不抢先');
  openFailing = false;
  rig.tick(60_000);
  rig.dispatch.retryDeferred();
  await flush(60);
  assert.deepEqual(rig.delivered.map(row => row.n), [1, 2, 3], '按收到的先后送');
  assert.equal(new Set(rig.delivered.map(row => row.destId)).size, 1, '进的是同一条线的副窗');
});

test('a later message already queued for its retry waits for an earlier one called to its extra try in the same beat', async () => {
  let offline = true;
  const rig = twoLineRig({
    roster: [MAIN, SIDE_COLLECTED],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程乙' }, 'APP-2': { id: 'APP-2', thread: '主线程乙' },
      'APP-3': { id: 'APP-3', thread: '主线程乙' } },
    lookupFails: () => offline,
  });
  rig.send('APP-1', 1, 'w-main');
  await flush(20);
  rig.send('APP-2', 2, 'w-side');
  await flush(20);
  rig.tick(30_000);
  rig.dispatch.retryDeferred();   // 只到了第一条的点：它再撞一次，下一拍比第二条晚
  await flush(20);
  assert.deepEqual(rig.delivered, []);
  rig.tick(30_000);
  offline = false;
  const before = { ...rig.lookups };
  rig.send('APP-3', 3, 'w-main');
  rig.dispatch.retryDeferred();   // 第二条到点、先排上了补送，排在第三条后面
  await flush(80);
  assert.equal(rig.lookups['APP-1'] - before['APP-1'], 1, '第一条被叫去补试一趟');
  assert.deepEqual(rig.delivered.map(row => row.n), [1, 2, 3], '第二条读出同一条线，也等第一条这趟补试落定，先后不反');
  assert.equal(new Set(rig.delivered.map(row => row.destId)).size, 1);
});

test('a message retained for a line does not hold the same workspace main window', async () => {
  let fakeNow = 0, offline = true;
  const rig = makeRig({ roster: [MAIN],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    clock: { now: () => fakeNow, wait: async (ms) => { fakeNow += ms; } } });
  const request = rig.homeBridge.requestData.bind(rig.homeBridge);
  rig.homeBridge.requestData = async (method, endpoint, body) => {
    if (endpoint.startsWith('/api/orders/') && offline) {
      throw Object.assign(new Error('offline'), { code: 'timeout' });
    }
    return request(method, endpoint, body);
  };
  // The order message is retained first…
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 1, destId: id }));
  await flush(20);
  assert.deepEqual(rig.delivered, []);
  // …a plain group message to the main window takes the normal path at once（它在 HomeDelivery 里直接写待递，不排队等副窗）。
  const plain = { kind: 'group', room: 'board-room', message: { sender: 'server-bot', content: '普通一句' } };
  assert.equal(rig.dispatch.divert(plain, 'w-main', () => () => {}), false,
    '主窗的话不走分窗，不被留着的那条挡住');
  assert.deepEqual(rig.delivered, [], '留着的还在等家里');
});

test('a permanent failure past the retry window still takes the main-window fallback', async () => {
  const rig = makeRig({ roster: [MAIN], timeoutMs: 5,
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
    clock: { now: () => 0, wait: async () => {} } });
  rig.homeBridge.requestData = async () => {
    throw Object.assign(new Error('archived'), { code: 'thread_archived' });
  };
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ destId: id }));
  await flush();
  assert.deepEqual(rig.delivered.map(row => row.destId), ['w-main'], '线归档照旧退回主窗');
  assert.equal(rig.logs.some(line => line.startsWith('分窗暂缓')), false);
  assert.equal(rig.logs.filter(line => line.includes('分窗失败')).length, 1);
  rig.dispatch.retryDeferred();
  await flush();
  assert.deepEqual(rig.delivered.map(row => row.destId), ['w-main'], '没留着的不用再试');
});

test('a blocked workspace chain does not hold another workspace', async () => {
  const rig = makeRig({ roster: [MAIN, MAIN2], orders: {
    'APP-1': { id: 'APP-1', thread: '主线程甲' }, 'APP-2': { id: 'APP-2', thread: null },
  } });
  const request = rig.homeBridge.requestData.bind(rig.homeBridge);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  rig.homeBridge.requestData = async (method, endpoint, body) => {
    if (endpoint === '/api/orders/APP-1') await gate;
    return request(method, endpoint, body);
  };
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 1, destId: id }));
  rig.dispatch.divert(rec('APP-2'), 'w-main2', () => (id) => rig.delivered.push({ n: 2, destId: id }));
  await flush();
  assert.deepEqual(rig.delivered, [{ n: 2, destId: 'w-main2' }]);
  release();
  await flush();
  assert.deepEqual(rig.delivered.map(row => row.n), [2, 1]);
});

test('an order-driven open stamps its orderRefs on the opening message (326)', async (t) => {
  const rig = makeRig({
    roster: [MAIN],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: { 'APP-1': { id: 'APP-1', thread: '主线程甲' } },
  });
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 1, destId: id }));
  await flush();
  assert.equal(rig.opened.length, 1);
  assert.deepEqual(rig.opened[0].orderRefs, ['APP-1'],
    'the order that caused the open rides the first message as an orderRef');
});

test('a full-workspace drain-open stamps every queued message\'s order id on the opening message', async (t) => {
  const rig = makeRig({
    roster: [MAIN],
    threads: [
      { thread: '主线程甲', kind: '主线', project: 'project-a' },
      { thread: '梅鼠 · 主线程甲', name: '梅鼠 · 主线程甲', kind: '分支', parent: '主线程甲', owner: 'mouse-a' },
    ],
    orders: {
      'APP-1': { id: 'APP-1', thread: '主线程甲' },
      'APP-2': { id: 'APP-2', thread: '主线程甲' },
    },
  });
  rig.sides.open = async () => ({ ok: false, status: 409, code: 'side_limit', error: '满了' });
  rig.dispatch.divert(rec('APP-1'), 'w-main', () => (id) => rig.delivered.push({ n: 1, destId: id }));
  rig.dispatch.divert(rec('APP-2'), 'w-main', () => (id) => rig.delivered.push({ n: 2, destId: id }));
  await flush();
  assert.equal(rig.dispatch.queued().length, 1);
  assert.equal(rig.dispatch.queued()[0].count, 2);

  rig.sides.open = async (args) => {
    rig.opened.push(args);
    const id = 'side-drained';
    rig.roster.push({ id, workspace: 'ws', side: { parent: args.parentId,
      branch: args.branch, parentThread: args.parentThread, collected: false } });
    return { ok: true, status: 201, id };
  };
  rig.dispatch.onCollected('x', 'ws');
  await flush();
  assert.equal(rig.opened.length, 1);
  assert.deepEqual(rig.opened[0].orderRefs, ['APP-1', 'APP-2'],
    'the opening message names every order that queued on the drain');
});

test('an order @ to a collected side resumes it with that order as its ref', async (t) => {
  const rig = makeRig({
    roster: [MAIN, SIDE_COLLECTED],
    orders: { 'APP-3': { id: 'APP-3', thread: '主线程甲' } },
  });
  const resumed = [];
  rig.sides.prepare = async (args) => { resumed.push(args); return { ok: true, status: 200, id: args.id, opening: `开场给 ${args.id}` }; };
  rig.dispatch.divert(rec('APP-3'), 'w-side', () => (id) => rig.delivered.push({ n: 1, destId: id }));
  await flush();
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].id, 'w-side');
  assert.deepEqual(resumed[0].orderRefs, ['APP-3'],
    'the resume carries the order that woke the collected side');
});

test('home retarget rejection uses the failure route and reports to the group when a main exists', async () => {
  const reports = [], attempts = [];
  const rig = makeRig({ roster: [MAIN, SIDE_COLLECTED],
    reportGroup: async (...args) => reports.push(args) });
  rig.dispatch.divertWindow(rec(null), 'w-side', () => (id, failure) => {
    attempts.push({ id, failure });
    return id === MAIN.id;
  });
  await flush();
  assert.deepEqual(attempts.map(row => row.id), ['w-side', MAIN.id]);
  assert.match(attempts[1].failure.reason, /enqueue_rejected/);
  assert.equal(rig.logs.filter(line => line.startsWith('分窗失败（')).length, 1);
  assert.match(rig.logs[0], /话现在进了主窗/);
  assert.equal(reports.length, 1);
});

test('home retarget rejection without a main preserves the pending item and calls the main agent', async () => {
  const reports = [], attempts = [];
  const rig = makeRig({ roster: [SIDE_COLLECTED],
    workspaces: [{ id: 'ws', displayName: '梅鼠', workDir: '/tmp/ws', homeIdentity: MAIN.homeIdentity }],
    reportMain: async (...args) => reports.push(args) });
  rig.dispatch.divertWindow(rec(null), 'w-side', () => id => { attempts.push(id); return false; });
  await flush();
  assert.deepEqual(attempts, ['w-side']);
  assert.equal(rig.logs.filter(line => line.startsWith('分窗失败（')).length, 1);
  assert.match(rig.logs[0], /home-pending.json 待递行/);
  assert.equal(reports.length, 1);
  assert.match(reports[0][2], /主 agent 请立刻处理/);
});

test('an undefined enqueue result is not a home retarget rejection', async () => {
  const delivered = [];
  const rig = makeRig({ roster: [MAIN, SIDE_COLLECTED] });
  rig.dispatch.divertWindow(rec(null), 'w-side', () => id => { delivered.push(id); });
  await flush();
  assert.deepEqual(delivered, ['w-side']);
  assert.deepEqual(rig.logs, []);
});
