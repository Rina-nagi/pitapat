'use strict';

const { test, assert, boot, bootMember, fakeChatHome } = require('./routes-helpers.cjs');
const { createHistoryPager } = require('../src/lib/message-history');

test('三个真实历史口 around/after：同时间、混合时间、首中尾、双向续页、删锚点和参数冲突', async t => {
  const { ctx, call } = await boot(t);
  ctx.store.meeting.create.run({ id: 'one', topic: '测试会议', initiator: 'human', members: '["backend","auditor"]',
    status: 'paused', created_at: '2026-12-01', next_member: 0, round_seen: '[]', round_skips: '[]', cursors: '{}' });
  for (const [channel, url] of [['dm-backend', '/api/agent/backend/history'], ['group', '/api/group/history'],
    ['meeting-one', '/api/meetings/one/history']]) {
    const ids = [];
    for (let i = 0; i < 61; i++) ids.push(Number(ctx.store.msg.insert.run(channel, 'user', `第${i}条`,
      i < 2 ? '2026-12-01 01:00:00' : '2026-12-01T01:00:00Z', '{}').lastInsertRowid));
    for (const at of [0, 25, 30, 60]) {
      const result = await call('GET', `${url}?around=${ids[at]}&limit=25`);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.target, ids[at]);
      assert.deepEqual(result.body.messages.map(row => row.id), ids.slice(Math.max(0, at - 25), at + 26));
      assert.equal(result.body.older === null, at <= 25, '恰有limit条更旧时没有下一页');
      assert.equal(result.body.newer === null, at + 25 >= 60);
      if (result.body.older) {
        const older = await call('GET', `${url}?before=${result.body.older}&limit=25`);
        assert.equal(older.status, 200);
        assert.deepEqual(older.body.messages.map(row => row.id), ids.slice(Math.max(0, at - 50), at - 25));
      }
      if (result.body.newer) {
        const newer = await call('GET', `${url}?after=${result.body.newer}&limit=25`);
        assert.equal(newer.status, 200);
        assert.deepEqual(newer.body.messages.map(row => row.id), ids.slice(at + 26, at + 51));
        assert.equal(newer.body.newer === null, at + 50 >= 60);
      }
    }
    const defaultPage = await call('GET', `${url}?around=${ids[30]}`);
    assert.equal(defaultPage.body.messages.length, 51);
    for (const query of ['around=1&after=x', 'around=1&before=x', 'after=x&before=x',
      'around=1&localSessionId=', 'after=x&localSessionId=s1']) {
      const bad = await call('GET', `${url}?${query}`);
      assert.equal(bad.status, 400);
      assert.equal(bad.body.error, 'invalid_query');
    }
    const foreign = Number(ctx.store.msg.insert.run('dm-foreign', 'user', '别的通道', '2026-12-01', '{}').lastInsertRowid);
    assert.equal((await call('GET', `${url}?around=${foreign}`)).status, 404);
    const cursor = createHistoryPager({ db: ctx.store.db }).cursorFor({ id: ids[30], ts: '2026-12-01T01:00:00Z' }, channel);
    ctx.store.db.prepare('DELETE FROM messages WHERE id = ?').run(ids[30]);
    const gone = await call('GET', `${url}?after=${cursor}`);
    assert.equal(gone.status, 400); assert.equal(gone.body.error, 'invalid_after');
    assert.equal((await call('GET', `${url}?around=${ids[30]}`)).status, 404);
  }
});

test('成员旧家around明确409，不拿本地半份冒充；本机单源游标不能冒充合并after', async t => {
  const home = await fakeChatHome(t);
  const { ctx, call } = await bootMember(t, { homeUrl: home.url });
  const id = Number(ctx.store.msg.insert.run('dm-w1', 'user', '本机半份', '2026-12-01', '{}').lastInsertRowid);
  const cursor = createHistoryPager({ db: ctx.store.db }).cursorFor({ id, ts: '2026-12-01' }, 'dm-w1');
  const around = await call('GET', `/api/agent/w1/history?around=${id}`);
  assert.equal(around.status, 409); assert.equal(around.body.error, 'around_unsupported');
  const after = await call('GET', `/api/agent/w1/history?after=${cursor}`);
  assert.equal(after.status, 400); assert.equal(after.body.error, 'invalid_after');
});
