'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const { MOUSE, BODY, home } = require('./mouse-bodies-fixture.cjs');
const exportAll = require('./conversation-export-fixture.cjs');

test('mouse bodies: local workspace export and window recall read an utterance actually written by the body', async t => {
  const h = await home(t, 'local');
  assert.equal((await h.add()).status, 200);
  assert.deepEqual((await h.push('device-b', [BODY], h.b.key)).body.accepted, [BODY.id]);
  h.ctx.conversationArchive.backfill({ created: true });
  const content = '这一句原话是在身体B说的。';
  const posted = await h.call('POST', `/api/dm/${BODY.id}/post`, { content }, { token: h.b.key, agent: BODY.id });
  assert.equal(posted.status, 200);
  const archive = await exportAll(h.call, '/api/workspaces/space-m/conversation-export');
  assert.equal(archive.status, 200);
  assert.ok(archive.body.entries.some(row => row.content === content), 'W权威原话分区已读到身体写入');
  const atOrigin = await h.call('GET', `/api/windows/self/recall?term=${encodeURIComponent('身体B')}`, undefined,
    { token: h.ctx.scopedTokens.create('local-m') });
  assert.equal(atOrigin.status, 200);
  assert.match(atOrigin.body.output, /这一句原话是在身体B说的/, '本机M窗从自己的召回口搜到B的原话');
});

test('mouse bodies: phone HEAD cannot list and leaves registration unchanged', async t => {
  const h = await home(t, 'local');
  assert.equal((await h.add()).status, 200);
  const before = (await h.call('GET', '/api/mouse-bodies')).body;
  assert.equal((await h.call('HEAD', '/api/mouse-bodies')).status, 200, '后台令牌的HEAD确实走得通');
  const token = h.ctx.phoneKeys.pair(h.ctx.phoneKeys.createCode().code, '身体HEAD测试手机').token;
  assert.equal((await h.call('HEAD', '/api/mouse-bodies', undefined, { token })).status, 403, '手机HEAD不能列身体');
  assert.deepEqual((await h.call('GET', '/api/mouse-bodies')).body, before, '手机HEAD被拒后登记不变');
});

test('mouse bodies: list paginates by mouse and rejects an invalid cursor', async t => {
  const h = await home(t, 'local');
  assert.equal((await h.add()).status, 200);
  assert.equal((await h.add('mouse-other')).status, 200);
  const first = await h.call('GET', '/api/mouse-bodies?limit=1');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.mice.map(record => record.mouse), [MOUSE]);
  assert.equal(typeof first.body.nextCursor, 'string');
  const second = await h.call('GET', `/api/mouse-bodies?limit=1&cursor=${first.body.nextCursor}`);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.mice.map(record => record.mouse), ['mouse-other']);
  assert.equal(second.body.nextCursor, null);
  assert.equal((await h.call('GET', '/api/mouse-bodies?cursor=broken')).status, 400);
  assert.equal((await h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'device-b', origin: { device: 'device-c' } })).status, 400);
});
