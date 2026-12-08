'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { family, group, groups } = require('./home-move-fixture.cjs');

async function until(predicate, label) {
  const deadline = Date.now() + 10000;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, label);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('两台成员页：迁入的旧时间大行号，刷新和往上翻仍回到原时间点', async t => {
  const h = await family(t, { bridge: { group: { name: '家里的群', room: 'group-dev', members: [] } } });
  const { createHomeGroupState } = await import('../desktop/renderer/src/homeGroupState.js');
  const client = { device: () => ({ state: 'ready' }), subscribe: () => () => {},
    connection: async () => ({ baseUrl: h.peer.baseUrl, token: h.peer.token }),
    api: async route => {
      const result = await h.peer.request('GET', route);
      assert.equal(result.status, 200);
      return result.body;
    } };
  const page = createHomeGroupState(client, () => {});
  h.peer.onClose(() => page.close());
  page.setLocalReady(true);
  page.setVisible(true);
  for (const message of ['B 原来第一句', 'B 原来第二句']) {
    const result = await h.home.request('POST', '/api/group/chat', { sender: 'human', message });
    assert.equal(result.status, 200);
  }
  await until(() => page.snapshot().messages.length === 2, '真实前端状态经 SSE 先收到 B 原来的两句');
  group(h.peer, '搬来的旧句', '2026-01-01T00:00:00.000Z');
  await groups(h).run();
  assert.equal(h.peer.ctx.homeBridge.group.snapshot().messages.length, 2, '迁入旧句不实时推到成员页');
  assert.equal((await h.peer.request('POST', '/api/home-bridge/retry', {})).status, 200);
  await until(() => h.peer.ctx.homeBridge.connected && h.peer.ctx.homeBridge.group.snapshot().messages.some(row => row.content === '搬来的旧句'), '真实重连补历史后成员页读到旧句');
  const refreshed = await h.peer.request('GET', '/api/home-group');
  assert.equal(refreshed.status, 200);
  assert.deepEqual(refreshed.body.messages.map(row => row.content), ['搬来的旧句', 'B 原来第一句', 'B 原来第二句'], '成员页刷新在原来的时间点');
  const before = refreshed.body.messages[1].before;
  const older = await h.peer.request('GET', '/api/home-group/history?' + new URLSearchParams({ before, limit: '1' }));
  assert.equal(older.status, 200);
  assert.deepEqual(older.body.messages.map(row => row.content), ['搬来的旧句'], '成员页往上翻在原来的时间点');
  await until(() => page.snapshot().messages.some(row => row.content === '搬来的旧句'), '前端状态收到了重连后的历史');
  assert.deepEqual(page.snapshot().messages.map(row => row.content), ['搬来的旧句', 'B 原来第一句', 'B 原来第二句'], '成员页实际消费流也按原时间，原消息不丢不重复');
});

test('群聊送完挪开前 A 新来一句，条数变化保留整群，下一趟补齐', async t => {
  const h = await family(t);
  group(h.peer, '开始时的一句', '2026-01-01T00:00:00.000Z');
  const send = h.move.request;
  let added = false;
  h.move.request = (...args) => {
    if (args[2] === '/api/home-move/group/commit' && !added) {
      added = true;
      group(h.peer, '挪开前新来一句', '2026-01-02T00:00:00.000Z');
    }
    return send(...args);
  };
  let error;
  try { await groups(h).run(); } catch (caught) { error = caught; }
  assert.equal(h.peer.ctx.hub.history(200).length, 2, '数对不上不挪');
  assert.equal(error?.backendCode ?? error?.code, 'count_changed');
  assert.equal(h.peer.ctx.store.db.prepare('SELECT COUNT(*) n FROM group_moved_messages').get().n, 0);
  await groups(h).run();
  assert.equal(h.peer.ctx.hub.history(200).length, 0);
  assert.deepEqual(h.home.ctx.hub.history(200).map(row => row.content), ['开始时的一句', '挪开前新来一句']);
});
