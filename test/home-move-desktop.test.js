'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const HubMove = require('../desktop/main/HubMove');
const HubSelection = require('../desktop/main/HubSelection');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');

function desktop(t, formerHome = true) {
  const { root } = temporaryRoot(t), calls = [], logs = [];
  const { files: privateFiles } = createFakeWindowsPrivateFiles();
  const selection = new HubSelection({ file: path.join(root, 'hub.json'), logger() {}, privateFiles });
  selection.save(state => {
    state.homeDeviceId = 'B';
    state.members.A = { homeDeviceId: 'B', configFingerprint: 'joined', needsRestart: false, formerHome };
    if (formerHome) state.ports.A = { local: 1234, members: {} };
    state.archiveMoves = { A: { homeDeviceId: 'B', configFingerprint: 'joined',
      categories: { archive: { status: 'done' }, memory: { status: 'done' } } } };
  });
  const h = { intercept: null };
  const request = async (id, method, route, body) => {
    calls.push({ id, method, route, body });
    const intercepted = await h.intercept?.(id, route, body);
    if (intercepted !== undefined) return intercepted;
    if (route === '/api/home-move/board/export') return { epoch: '11111111-1111-4111-8111-111111111111', manifest: { work_orders: { count: 0, digest: 'a'.repeat(64) } } };
    if (route === '/api/home-move/group/export') return { epoch: '11111111-1111-4111-8111-111111111111', manifest: { messages: { count: 0, digest: 'a'.repeat(64) } } };
    if (route === '/api/home-move/custody/export') return { archive: [], memory: [] };
    throw new Error(`unexpected route ${route}`);
  };
  const mover = new HubMove({ selection, request, logger: text => logs.push(text), notify() {},
    devices: () => [{ id: 'A', state: 'ready' }, { id: 'B', state: 'ready' }] });
  t.after(() => mover.stop());
  return Object.assign(h, { mover, selection, calls, logs });
}

for (const ready of [true, false]) test(`从来没当过家的成员：三类直接 done、零请求，在线=${ready}`, async t => {
  const h = desktop(t, false);
  if (!ready) h.mover.devices = () => [{ id: 'A', state: 'offline' }, { id: 'B', state: 'ready' }];
  await h.mover.run();
  for (const name of ['board', 'group', 'custody']) assert.equal(h.selection.moveProgress('A').categories[name].status, 'done');
  assert.equal(h.calls.length, 0);
  assert.equal(h.selection.archiveMoveFor('A').status, 'done');
});

test('加入家后一直当成员、仅预分配过端口：三类零请求 done', async t => {
  const h = desktop(t, false);
  h.selection.save(state => { state.ports.A = { local: 1234, members: {}, used: false }; });
  await h.mover.run();
  assert.equal(h.calls.length, 0);
  assert.equal(h.selection.archiveMoveFor('A').status, 'done');
});

test('旧家看板库读不了不挡群聊和代存；仍保留原件、退避后重试', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const h = desktop(t);
  let broken = true;
  h.intercept = (id, route) => { if (broken && route.endsWith('/board/export')) throw Object.assign(new Error('unreadable'), { backendCode: 'db_unreadable' }); };
  await h.mover.run();
  assert.equal(h.selection.moveProgress('A').categories.board.status, 'blocked');
  assert.equal(h.selection.moveProgress('A').categories.group.status, 'done');
  assert.equal(h.selection.moveProgress('A').categories.custody.status, 'done');
  assert.deepEqual(h.selection.archiveMoveFor('A').windows, []);
  const calls = h.calls.length;
  await h.mover.run(); assert.equal(h.calls.length, calls);
  broken = false; t.mock.timers.tick(60000); await h.mover.run();
  assert.equal(h.selection.archiveMoveFor('A').status, 'done');
  assert.equal(h.calls.length, calls + 1);
});

test('一趟没完又触发一次：只运行一趟，三类空只读 A 不碰 B', async t => {
  const h = desktop(t);
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  h.intercept = async (id, route) => { if (route.endsWith('/board/export')) await wait; };
  const one = h.mover.run(), two = h.mover.run();
  assert.equal(one, two);
  release(); await one;
  assert.equal(h.calls.length, 3);
  assert.ok(h.calls.every(call => call.id === 'A'));
  await h.mover.run(); assert.equal(h.calls.length, 3);
});

test('原话一类被挡仍运行记忆和三类，不把代存的拒绝窗混入原话 windows', async t => {
  const h = desktop(t);
  h.selection.save(state => { state.archiveMoves.A.categories = {}; });
  h.intercept = (id, route) => {
    if (route === '/api/archive-move/export') throw Object.assign(new Error('offline'), { code: 'home_unreachable' });
    if (route === '/api/memory-move/export') return { kind: 'mousecrew', windows: [] };
  };
  await h.mover.run();
  assert.equal(h.selection.moveProgress('A').categories.archive.status, 'blocked');
  for (const name of ['memory', 'board', 'group', 'custody']) assert.equal(h.selection.moveProgress('A').categories[name].status, 'done');
});
