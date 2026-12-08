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

test('迁入旧句在最近二百条之外：已开的成员页刷新后仍能往上翻到它', async t => {
  const h = await family(t, { bridge: { group: { name: '家里的群', room: 'group-dev', members: [] } } });
  for (let n = 0; n < 200; n++) group(h.home, `B 原话 ${n}`, `2026-02-01T00:00:00.${String(n).padStart(3, '0')}Z`);
  assert.equal((await h.peer.request('POST', '/api/home-bridge/retry', {})).status, 200);
  await until(() => h.peer.ctx.homeBridge.connected && h.peer.ctx.homeBridge.group.snapshot().messages.length === 200, '成员先拿到 B 的二百句');
  const { createHomeGroupState } = await import('../desktop/renderer/src/homeGroupState.js');
  const page = createHomeGroupState({ device: () => ({ state: 'ready' }), subscribe: () => () => {},
    connection: async () => ({ baseUrl: h.peer.baseUrl, token: h.peer.token }),
    api: async route => {
      const result = await h.peer.request('GET', route);
      assert.equal(result.status, 200);
      return result.body;
    } }, () => {});
  h.peer.onClose(() => page.close());
  page.setLocalReady(true);
  page.setVisible(true);
  await until(() => page.snapshot().messages.length === 200 && page.snapshot().connected, '前端状态拿到真实快照');
  assert.equal(page.snapshot().paging.older, null, '搬前确实没有更早的页');
  group(h.peer, '二百条之外的旧句', '2026-01-01T00:00:00.000Z');
  await groups(h).run();
  assert.equal(page.snapshot().messages.length, 200, '旧句不走实时消息');
  assert.equal((await h.peer.request('POST', '/api/home-bridge/retry', {})).status, 200);
  await until(() => h.peer.ctx.homeBridge.connected, '成员重连完成');
  const refreshed = await h.peer.request('GET', '/api/home-group');
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body.messages.length, 200, '最近页仍有界');
  assert.ok(refreshed.body.older, '旧历史在最近页之外也有翻页入口');
  await until(() => page.snapshot().paging.older !== null, '已开的前端状态刷新出翻页入口');
  await page.loadOlder();
  const messages = page.snapshot().messages;
  assert.equal(messages.length, 201);
  assert.equal(messages[0].content, '二百条之外的旧句', '往上翻回到原时间点');
  assert.equal(new Set(messages.map(row => row.homeMessageId)).size, 201);
  assert.equal(page.snapshot().paging.older, null);
});
