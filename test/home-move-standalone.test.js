'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, backfill } = require('./archive-move-fixture.cjs');
const { project, order, group } = require('./home-move-fixture.cjs');
const HubFiles = require('../desktop/main/HubFiles');
const HubSelection = require('../desktop/main/HubSelection');
const HubMove = require('../desktop/main/HubMove');

async function standalone(t) {
  let source = await fixture(t, null);
  const home = await fixture(t, null), root = source.root, calls = [];
  const devices = () => [{ id: 'local', name: 'A', state: 'ready' }, { id: 'home', name: 'B', state: 'ready' }];
  const request = async (id, method, route, body) => {
    calls.push({ id, route, body });
    const result = await (id === 'local' ? source : home).request(method, route, body);
    if (result.status !== 200) throw Object.assign(new Error(result.body.code), { backendCode: result.body.code });
    return result.body;
  };
  const selection = new HubSelection({ file: path.join(root, 'hub.json'), files: new HubFiles({ userData: root }), devices,
    request, findOpenPort: async () => 12345, logger() {},
    planRoutes: async () => ({ members: new Map([['local', { route: 'tailnet', url: home.baseUrl }]]) }),
    restart: async () => {
      await source.close({ preserveRoot: true });
      const bridge = JSON.parse(fs.readFileSync(path.join(root, 'home-bridge.json'), 'utf8'));
      source = await fixture(t, { ...bridge, tokenFile: path.join(root, bridge.tokenFile) }, { root });
      backfill(source);
    } });
  const move = new HubMove({ selection, devices, request, logger() {}, notify() {} });
  t.after(() => move.stop());
  return { get source() { return source; }, home, selection, move, calls };
}

test('单机 A 选 B 当家 ⇒ B 的群和看板里有 A 的，同名出厂项目只一份', async t => {
  const h = await standalone(t);
  const daily = project(h.source, '日常', 'DAILY');
  project(h.home, '日常', 'DAILY');
  order(h.source, 'DAILY-001', daily, { title: '单机时写下的事' });
  group(h.source, '单机时说的一句', '2026-01-01T00:00:00.000Z');
  assert.deepEqual(h.selection.snapshot().ports, {}, 'A 没有桌面当家端口历史');
  const selected = await h.selection.configure('home', ['local']);
  assert.equal(selected.rolledBack, false); assert.equal(selected.errors.size, 0);
  await h.move.run();
  assert.deepEqual(h.home.ctx.hub.history(200).map(row => row.content), ['单机时说的一句'], '单机 A 选 B 当家 ⇒ B 的群和看板里有 A 的');
  const orders = h.home.ctx.store.db.prepare('SELECT * FROM work_orders').all();
  assert.deepEqual(orders.map(row => row.title), ['单机时写下的事'], '单机 A 选 B 当家 ⇒ B 的群和看板里有 A 的');
  assert.equal(h.home.ctx.projectRegistry.records(true).filter(row => row.name === '日常').length, 1);
  assert.equal(h.source.ctx.hub.history(200).length, 0);
  assert.equal(h.source.ctx.store.db.prepare('SELECT COUNT(*) n FROM work_orders').get().n, 0);
  assert.equal(h.selection.archiveMoveFor('local').status, 'done', JSON.stringify(h.selection.moveProgress('local').categories));
});

test('空单机首次选家：零资料不向 B 发搬迁请求，完成状态持久读回', async t => {
  const h = await standalone(t);
  assert.equal((await h.selection.configure('home', ['local'])).rolledBack, false);
  const start = h.calls.length;
  await h.move.run();
  assert.ok(h.calls.slice(start).every(call => call.id === 'local'), '空资料只从 A 枚举，不向 B 发空搬迁请求');
  assert.equal(h.selection.archiveMoveFor('local').status, 'done', JSON.stringify(h.selection.moveProgress('local').categories));
  const reopened = new HubSelection({ file: h.selection.store.file, logger() {} });
  assert.equal(reopened.formerHome('local'), true);
  assert.equal(reopened.archiveMoveFor('local').status, 'done');
});
