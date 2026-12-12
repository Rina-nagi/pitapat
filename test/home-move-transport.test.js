'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { family, project, order, group } = require('./home-move-fixture.cjs');
const { REQUEST_BYTES } = require('../src/lib/dm-attachments');

function ownClassesDone(h) {
  h.selection.recordMove('local', { homeDeviceId: 'home', configFingerprint: 'joined-family',
    categories: { archive: { status: 'done' }, memory: { status: 'done' } } });
}

const orders = h => h.ctx.store.db.prepare('SELECT * FROM work_orders ORDER BY id').all();

test('真调度：看板确认数不对不挪；B 并行新开单不撞号，重试沿用第一次的号', async t => {
  const h = await family(t), a = project(h.peer), b = project(h.home);
  order(h.peer, 'ORD-001', a); order(h.home, 'ORD-001', b);
  const original = orders(h.home);
  ownClassesDone(h);
  const send = h.move.request;
  let corrupt = true;
  h.move.request = async (...args) => {
    const result = await send(...args);
    if (args[2] === '/api/home-move/board/finish' && corrupt) {
      corrupt = false;
      result.totals.work_orders.imported -= 1;
      const created = await h.home.request('POST', '/api/orders', { project_id: b.id, title: '搬到一半新开', created_by: '她' });
      assert.equal(created.status, 200);
      assert.equal(created.body.id, 'ORD-003');
    }
    return result;
  };
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').categories.board.reason, 'count_mismatch');
  assert.equal(orders(h.peer).length, 1, '收下加已有不等于送出，A 不挪');
  assert.equal(orders(h.home).length, 3);
  await h.move.retry();
  assert.equal(h.selection.archiveMoveFor('local').status, 'done');
  const result = orders(h.home);
  assert.equal(result.length, 3, '第二趟同一个新号');
  assert.deepEqual(result.slice(0, 1), original, 'B 原件不变');
  assert.equal(result[1].id, 'ORD-002');
  assert.equal(result[2].title, '搬到一半新开');
  assert.equal(orders(h.peer).length, 0);
});

test('真调度：群聊送到一半断线保留 A；重连补齐、已到不重复，类别才 done', async t => {
  const h = await family(t);
  const limit = 64 * 1024;
  const contents = ['先送到的一条', '同批的小消息', '甲'.repeat(Math.floor(limit / 6) + 1), '乙'.repeat(Math.floor(limit / 6) + 1)];
  for (const [index, content] of contents.entries()) group(h.peer, content, `2026-01-0${index + 1}T00:00:00.000Z`);
  ownClassesDone(h);
  const send = h.move.request;
  let imports = 0, disconnected = true;
  const sizes = [], announced = [];
  h.move.request = async (...args) => {
    if (args[2] === '/api/home-move/group/import') {
      sizes.push(args[3].items.length);
      assert.ok(Buffer.byteLength(JSON.stringify(args[3])) <= limit, '实际请求连信封不超旧家报的上限');
      if (++imports === 2 && disconnected)
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
    const result = await send(...args);
    if (args[2] === '/api/home-move/group/export' && result.requestBytes !== undefined) {
      announced.push(result.requestBytes);
      result.requestBytes = limit;
    }
    return result;
  };
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').categories.group.status, 'blocked');
  assert.equal(h.selection.moveProgress('local').categories.group.reason, 'home_unreachable');
  assert.equal(h.peer.ctx.hub.history(200).length, 4);
  assert.equal(h.home.ctx.hub.history(200).length, 3, '同页三条累加成一批，第二批断线');
  assert.deepEqual(sizes, [3, 1]);
  disconnected = false;
  await h.move.retry();
  assert.equal(h.selection.archiveMoveFor('local').status, 'done');
  assert.equal(h.peer.ctx.hub.history(200).length, 0);
  assert.deepEqual(h.home.ctx.hub.history(200).map(row => row.content), contents);
  assert.equal(h.peer.ctx.store.db.prepare('SELECT COUNT(*) n FROM group_moved_messages').get().n, 4);
  assert.deepEqual(announced, [REQUEST_BYTES, REQUEST_BYTES], '两趟旧家报的都是真上限');
});
