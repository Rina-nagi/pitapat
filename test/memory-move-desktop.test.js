'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { LOCAL, HOME, entry, database, seed, desktop } = require('./memory-move-fixture.cjs');

const home = h => h.calls.filter(call => call.route.endsWith('/memory/move'));
const commits = h => h.calls.filter(call => call.route === '/api/memory-move/commit');

test('真的旧 hub.json 只有 done：升级记忆照搬，原话不导出；重跑不再送', async t => {
  const source = database(t), target = database(t), h = desktop(t, source, target);
  seed(source.memory, LOCAL, entry(1));
  const old = h.selection.snapshot();
  old.archiveMoves = { local: { homeDeviceId: 'home', configFingerprint: 'family', status: 'done', reason: null } };
  fs.writeFileSync(h.selection.store.file, JSON.stringify(old));
  const HubSelection = require('../desktop/main/HubSelection');
  h.selection.store = new HubSelection({ file: h.selection.store.file, logger() {}, privateFiles: h.privateFiles }).store;
  await h.worker.run();
  assert.equal(target.memory.list(HOME).length, 1, '老记录升级后记忆照搬');
  assert.equal(h.calls.filter(call => call.route === '/api/archive-move/export').length, 0);
  assert.equal(h.selection.moveProgress('local').categories.archive.status, 'done');
  assert.equal(h.selection.moveProgress('local').categories.memory.status, 'done');
  assert.equal(h.selection.archiveMoveFor('local').status, 'done');
  const before = h.calls.length;
  await h.worker.run();
  assert.equal(h.calls.length, before);
});

test('配置指纹改变且设备离线时旧 done 不复用，重新上线两类按新配置搬', async t => {
  const source = database(t), target = database(t), h = desktop(t, source, target);
  seed(source.memory, LOCAL, entry(1));
  await h.worker.run();
  assert.equal(h.selection.archiveMoveFor('local').status, 'done');
  seed(source.memory, LOCAL, entry(2));
  h.selection.save(value => { value.members.local.configFingerprint = 'next-family'; });
  const ready = h.worker.devices;
  let online = false;
  h.worker.devices = () => ready().map(device => device.id === 'local' ? { ...device, state: online ? 'ready' : 'offline' } : device);
  const calls = h.calls.length;
  await h.worker.run();
  const progress = h.selection.moveProgress('local');
  assert.equal(progress.configFingerprint, 'next-family');
  assert.equal(progress.categories.archive.status, 'pending');
  assert.equal(progress.categories.memory.status, 'pending');
  assert.equal(h.selection.archiveMoveFor('local').status, 'pending');
  assert.equal(h.calls.length, calls);
  online = true;
  await h.worker.run();
  assert.equal(h.selection.archiveMoveFor('local').status, 'done');
  assert.equal(source.memory.list(LOCAL).length, 0);
  assert.equal(target.memory.list(HOME).length, 2);
});

for (const mode of ['timeout', 'count', 'stop', 'stop-resolve']) test(`记忆 ${mode} 不挪本机，原话完成进度保留`, async t => {
  const source = database(t), target = database(t), h = desktop(t, source, target);
  seed(source.memory, LOCAL, entry(1));
  h.intercept = async (id, route) => {
    if (!route.endsWith('/memory/move')) return;
    if (mode === 'timeout') throw new DOMException('timeout', 'TimeoutError');
    if (mode === 'count') return { imported: 0, duplicate: 0 };
    if (mode === 'stop' || home(h).length === 2) h.worker.generation++;
    return { imported: 1, duplicate: 0 };
  };
  await h.worker.run();
  assert.equal(source.memory.list(LOCAL).length, 1);
  assert.equal(commits(h).length, 0);
  assert.equal(h.selection.moveProgress('local').categories.archive.status, 'done');
  h.intercept = null;
  h.worker = h.make();
  await h.worker.run();
  assert.equal(source.memory.list(LOCAL).length, 0);
  assert.equal(h.calls.filter(call => call.route === '/api/archive-move/export').length, 1);
});

for (const timeout of [false, true]) test(`原话拒窗不挡记忆，记忆${timeout ? '超时' : '完成'}仍显示原话拒窗`, async t => {
  const source = database(t), target = database(t), h = desktop(t, source, target);
  seed(source.memory, LOCAL, entry(1));
  h.intercept = (id, route, body) => {
    if (route === '/api/archive-move/export') return body.windowId
      ? { device: 'device', rows: [{ original: 1 }], done: true }
      : { kind: 'mousecrew', device: 'device', windows: [{ windowId: 'raw', name: '原话窗', count: 1, digest: 'a'.repeat(64) }] };
    if (route === '/api/archive-move/import') throw Object.assign(new Error('missing'), { status: 409, backendCode: 'not_registered' });
    if (timeout && route.endsWith('/memory/move')) throw Object.assign(new Error('timeout'), { code: 'timeout' });
  };
  await h.worker.run();
  const progress = h.selection.moveProgress('local');
  assert.equal(progress.categories.archive.status, 'partial');
  assert.equal(progress.categories.memory.status, timeout ? 'blocked' : 'done');
  assert.equal(source.memory.list(LOCAL).length, timeout ? 1 : 0);
  assert.equal(h.selection.archiveMoveFor('local').status, 'partial');
  assert.equal(h.selection.archiveMoveFor('local').reason, 'windows_refused');
  assert.deepEqual(h.selection.archiveMoveFor('local').windows, [{ windowId: 'raw', name: '原话窗', reason: 'not_registered' }]);
});

test('W2 被拒不挡 W1，分工作区提交，界面 windows 仍只给原话拒窗', async t => {
  const source = database(t), target = database(t), h = desktop(t, source, target);
  seed(source.memory, LOCAL, entry(1));
  const secondScope = { partition: '', workspaceId: 'second' };
  seed(source.memory, secondScope, entry(2));
  const windows = [{ id: 'second', workspace: 'second', transport: 'local', homeIdentity: { id: 'missing-home' } },
    { id: 'window', workspace: 'seat', transport: 'local', homeIdentity: { id: 'home-window' } }];
  h.moving.manager = { list: () => windows, get: id => windows.find(row => row.id === id) };
  h.intercept = (id, route) => {
    if (route === '/api/agent/missing-home/memory/move') throw Object.assign(new Error('missing'), { status: 404 });
  };
  await h.worker.run();
  assert.equal(source.memory.list(LOCAL).length, 0);
  assert.equal(source.memory.list(secondScope).length, 1);
  assert.equal(target.memory.list(HOME).length, 1);
  assert.equal(h.selection.moveProgress('local').categories.memory.status, 'partial');
  assert.deepEqual(h.selection.archiveMoveFor('local').windows, []);
});

test('记忆被拒只记一次，60 秒翻倍重试，记忆未完成不会重跑原话', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const source = database(t), target = database(t), h = desktop(t, source, target);
  seed(source.memory, LOCAL, entry(1));
  h.intercept = (id, route) => {
    if (route.endsWith('/memory/move')) throw Object.assign(new Error('missing'), { status: 409, backendCode: 'not_registered' });
  };
  await h.worker.run();
  assert.equal(h.selection.archiveMoveFor('local').status, 'partial');
  assert.deepEqual(h.selection.archiveMoveFor('local').windows, []);
  const before = home(h).length;
  t.mock.timers.tick(59999); await h.worker.run();
  assert.equal(home(h).length, before);
  t.mock.timers.tick(1); await h.worker.run();
  assert.equal(home(h).length, before + 1);
  assert.equal(h.logs.length, 1);
  assert.equal(h.calls.filter(call => call.route === '/api/archive-move/export').length, 1);
  h.intercept = null;
  t.mock.timers.tick(120000); await h.worker.run();
  assert.equal(h.selection.archiveMoveFor('local').status, 'done');
});

test('送一半断线叠加家中手动同文：重来并入只一份，跨页连线不断', async t => {
  const source = database(t), target = database(t), h = desktop(t, source, target);
  for (let id = 1; id <= 201; id++) seed(source.memory, LOCAL, entry(id));
  source.repository.moveReferences(1, [{ to: 201, label: null, why: '跨页' }], null);
  let count = 0;
  h.intercept = (id, route) => {
    if (route.endsWith('/memory/move') && ++count === 2) throw new Error('connection dropped');
  };
  await h.worker.run();
  assert.equal(source.memory.list(LOCAL).length, 201);
  assert.equal(target.memory.list(HOME).length, 200);
  const [manual] = target.memory.write(HOME, [entry(201)], { source: 'import' });
  assert.equal(manual.inserted, true);
  const manualBefore = target.memory.list(HOME).find(row => row.id === manual.id);
  h.intercept = null;
  await h.worker.retry();
  const arrived = target.memory.list(HOME);
  assert.equal(arrived.length, 201);
  assert.equal(source.memory.list(LOCAL).length, 0);
  assert.deepEqual(arrived.find(row => row.id === manual.id), { ...manualBefore, status: 'current',
    triggers: [...new Set([...manualBefore.triggers, ...entry(201).triggers])].sort(),
    aliases: [...new Set([...manualBefore.aliases, ...entry(201).aliases])].sort(),
    antiTriggers: [...new Set([...manualBefore.antiTriggers, ...entry(201).antiTriggers])].sort() });
  assert.deepEqual(arrived.find(row => row.content === entry(1).content).links.map(link => link.to), [manual.id]);
  assert.equal(h.selection.moveProgress('local').categories.memory.status, 'done');
});

test('W1收完W2传输超时整趟不挪，重试收齐两工作区才提交', async t => {
  const source = database(t), target = database(t), h = desktop(t, source, target);
  const second = { partition: '', workspaceId: 'second' }, secondHome = { ...HOME, workspaceId: 'second-home' };
  seed(source.memory, LOCAL, entry(1));
  seed(source.memory, second, entry(2));
  const windows = [{ id: 'window', workspace: 'seat', transport: 'local', homeIdentity: { id: 'home-window' } },
    { id: 'second', workspace: 'second', transport: 'local', homeIdentity: { id: 'second-home' } }];
  h.moving.manager = { list: () => windows, get: id => windows.find(row => row.id === id) };
  let timeout = true;
  h.intercept = (id, route, body) => {
    if (route !== '/api/agent/second-home/memory/move') return;
    if (timeout) throw Object.assign(new Error('timeout'), { code: 'timeout' });
    return target.move.accept('device', secondHome, body);
  };
  await h.worker.run();
  assert.deepEqual([source.memory.list(LOCAL).length, source.memory.list(second).length], [1, 1]);
  assert.equal(commits(h).length, 0);
  assert.equal(target.memory.list(HOME).length, 1, 'W1已收下，传输中断仍保留本机');
  timeout = false;
  await h.worker.retry();
  assert.deepEqual([source.memory.list(LOCAL).length, source.memory.list(second).length], [0, 0]);
  assert.equal(commits(h).length, 2);
  assert.deepEqual([target.memory.list(HOME).length, target.memory.list(secondHome).length], [1, 1]);
});

for (const mode of ['unreadable', 'overlap']) test(`搬记忆 ${mode}：本机库失败保留并重试，重入只跑一趟`, async t => {
  const source = database(t), target = database(t), h = desktop(t, source, target);
  seed(source.memory, LOCAL, entry(1));
  if (mode === 'unreadable') {
    const original = source.repository.moveManifest.bind(source.repository);
    let broken = true;
    t.mock.method(source.repository, 'moveManifest', scope => {
      if (broken) throw new Error('database unreadable');
      return original(scope);
    });
    await h.worker.run();
    assert.equal(source.memory.list(LOCAL).length, 1);
    assert.equal(home(h).length, 0);
    broken = false;
    await h.worker.retry();
    assert.equal(source.memory.list(LOCAL).length, 0);
  } else {
    let release;
    const wait = new Promise(resolve => { release = resolve; });
    h.intercept = async (id, route) => { if (route.endsWith('/memory/move')) await wait; };
    const one = h.worker.run(), two = h.worker.run();
    assert.equal(one, two);
    release(); await one;
    assert.equal(commits(h).length, 1);
  }
});
