'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const { test, assert } = require('./routes-helpers.cjs');
const { copyFixture, copyPeer, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('设备钥匙：别人台号的POST与候选403不变，进度也只给本台', async t => {
  const f = await copyFixture(t);
  const other = await copyPeer(f, 'copy-other-device', []);
  const body = { direction: 'to_home', device: f.device, mouse: MOUSE, mode: 'new', target: null };
  const before = await f.snapshot();
  assert.equal((await f.h.call('POST', '/api/mouse-copy', body, { token: other.key })).status, 403);
  assert.equal((await f.h.call('GET', `/api/mouse-copy/candidates?device=${f.device}&direction=to_home`, undefined, { token: other.key })).status, 403);
  assert.deepEqual(await f.snapshot(), before);
  const started = await f.h.call('POST', '/api/mouse-copy', body, { token: f.key.key });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const id = started.body.job.id;
  assert.equal((await f.h.call('GET', `/api/mouse-copy/${id}`, undefined, { token: other.key })).status, 403);
  assert.equal((await f.h.call('GET', `/api/mouse-copy/${id}`, undefined, { token: f.key.key })).status, 200);
  assert.equal((await f.done(id)).state, 'done');
});

test('手机、小机和关联本台成员视图钥匙：三个口全部403，账与目标不变', async t => {
  const f = await copyFixture(t);
  const job = await f.start('new');
  const phone = f.h.ctx.phoneKeys.pair(f.h.ctx.phoneKeys.createCode().code, '拷贝测试手机').token;
  const scoped = f.h.ctx.scopedTokens.create('copy-local-1');
  assert.equal((await f.h.call('GET', `/api/mouse-copy/${job.id}`)).status, 200, '正对照：后台令牌能读真实job');
  const before = await f.snapshot();
  for (const token of [phone, scoped, f.key.viewKey]) {
    for (const [method, route, body] of [
      ['GET', `/api/mouse-copy/candidates?device=${f.device}&direction=to_home`, undefined],
      ['POST', '/api/mouse-copy', { direction: 'to_home', device: f.device, mouse: MOUSE, mode: 'new', target: null }],
      ['GET', `/api/mouse-copy/${job.id}`, undefined],
    ]) assert.equal((await f.h.call(method, route, body, { token })).status, 403, `${method} ${route}`);
  }
  assert.deepEqual(await f.snapshot(), before);
  assert.equal((await f.done(job.id)).state, 'done');
});

test('成员自己的后台真转发new与进度；device正例出网，别键、额外query或别台号不出成员', async t => {
  const f = await copyFixture(t);
  const connection = f.member.ctx.homeBridge.connection, original = connection._exchange;
  const observed = t.mock.method(connection, '_exchange', function(...args) { return original.apply(this, args); });
  const sent = () => observed.mock.calls.filter(call => call.arguments[0].exact.startsWith('/api/mouse-copy')).length;
  const first = await f.member.call('GET', `/api/mouse-copy/candidates?device=${f.device}&direction=to_home`);
  assert.equal(first.status, 202);
  assert.ok(sent() > 0, '正对照：合法device query实际发到了家');
  const count = sent();
  for (const suffix of [`device=${f.device}&extra=1`, 'other=1', 'device=', 'device=not-my-device']) {
    assert.equal((await f.member.call('GET', `/api/mouse-copy/candidates?${suffix}&direction=to_home`)).status, 400, suffix);
    assert.equal(sent(), count, suffix);
  }
  assert.equal((await f.listed()).status, 200);
  const result = await f.done((await f.start('new', null, f.member)).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  await f.assertFiles(result.workspaceId);
  const progress = await f.member.call('GET', `/api/mouse-copy/${result.id}`);
  assert.equal(progress.status, 200);
  assert.deepEqual(progress.body, result);
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === MOUSE);
  assert.equal(record.origin.workspaceId, result.workspaceId);
  assert.deepEqual(record.devices, [f.device]);
});
