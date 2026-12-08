'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const { test, assert } = require('./routes-helpers.cjs');
const { copyToMemberFixture, copyPeer, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('to_member设备钥匙：device不归本钥匙则三口403，归本台的新建确实能完成', async t => {
  const f = await copyToMemberFixture(t, { noClash: true });
  const other = await copyPeer(f, 'other-device-key', []);
  const body = { direction: 'to_member', device: f.device, workspace: 'copy-home', mode: 'new', target: null };
  const before = await f.snapshot();
  assert.equal((await f.h.call('POST', '/api/mouse-copy', body, { token: other.key })).status, 403);
  assert.equal((await f.h.call('GET', `/api/mouse-copy/candidates?device=${f.device}&direction=to_member`, undefined, { token: other.key })).status, 403);
  assert.deepEqual(await f.snapshot(), before);
  const started = await f.h.call('POST', '/api/mouse-copy', body, { token: f.key.key });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const id = started.body.job.id;
  assert.equal((await f.h.call('GET', `/api/mouse-copy/${id}`, undefined, { token: other.key })).status, 403);
  assert.equal((await f.h.call('GET', `/api/mouse-copy/${id}`, undefined, { token: f.key.key })).status, 200);
  const result = await f.done(id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  await f.assertFiles(result.workspaceId, result.mouse);
});

test('to_member成员后台真实转发new和进度，合法双查询出网、坏查询不出网', async t => {
  const f = await copyToMemberFixture(t, { noClash: true });
  const connection = f.member.ctx.homeBridge.connection, original = connection._exchange;
  const observed = t.mock.method(connection, '_exchange', function(...args) { return original.apply(this, args); });
  const sent = () => observed.mock.calls.filter(call => call.arguments[0].exact.startsWith('/api/mouse-copy')).length;
  assert.equal((await f.member.call('GET', `/api/mouse-copy/candidates?device=${f.device}&direction=to_member`)).status, 202);
  assert.ok(sent() > 0);
  const count = sent();
  for (const query of [`device=${f.device}`, `device=${f.device}&direction=unknown`, `device=${f.device}&direction=to_member&extra=1`,
    'device=not-this-member&direction=to_member']) {
    assert.equal((await f.member.call('GET', `/api/mouse-copy/candidates?${query}`)).status, 400);
    assert.equal(sent(), count);
  }
  const result = await f.done((await f.start('new', null, f.member)).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  await f.assertFiles(result.workspaceId, result.mouse);
  const progress = await f.member.call('GET', `/api/mouse-copy/${result.id}`);
  assert.equal(progress.status, 200);
  assert.deepEqual(progress.body, result);
});

test('to_member严格schema：缺方向、混用来源键、未知键、坏方向或target均400，合法形状能做', async t => {
  const f = await copyToMemberFixture(t, { noClash: true });
  const body = { direction: 'to_member', device: f.device, workspace: 'copy-home', mode: 'new', target: null };
  const before = await f.snapshot();
  const missingDirection = { device: f.device, workspace: 'copy-home', mode: 'new', target: null };
  for (const invalid of [null, [], missingDirection, { ...body, extra: true }, { ...body, direction: 'other' },
    { ...body, mouse: MOUSE }, { ...body, direction: 'to_home' }, { ...body, workspace: '' }, { ...body, workspace: [] },
    { ...body, mode: 'other' }, { ...body, target: 'not-null' }, { ...body, mode: 'overwrite' }, { ...body, mode: 'overwrite', target: ' ' }]) {
    assert.equal((await f.h.call('POST', '/api/mouse-copy', invalid)).status, 400, JSON.stringify(invalid));
  }
  for (const query of [`device=${f.device}`, 'direction=to_member', `device=${f.device}&direction=to_member&extra=1`,
    `device=${f.device}&direction=to_member&direction=to_home`]) {
    assert.equal((await f.h.call('GET', `/api/mouse-copy/candidates?${query}`)).status, 400, query);
  }
  assert.deepEqual(await f.snapshot(), before);
  assert.equal((await f.done((await f.start('new')).id)).state, 'done');
});
