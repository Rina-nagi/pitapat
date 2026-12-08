'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyFixture, interruptCopy, commandProxy, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('new：workspaceRoot为空先拒，没有第二目录兜底也不动任何拷贝目标', async t => {
  const f = await copyFixture(t, { noRoot: true });
  const before = await f.snapshot();
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'failed');
  assert.equal(result.error.code, 'no_workspace_root');
  assert.deepEqual(await f.snapshot(), before);
});

test('推完文件后A真断开又回来，同一job续成，不重复推、登记或建工作区', async t => {
  let offline = false;
  const f = await copyFixture(t, { bridgeBase: h => commandProxy(t, h, (req, res) => {
    if (!offline) return false;
    res.writeHead(503); res.end('{"error":"fixture_offline"}');
    return true;
  }) });
  const paused = await interruptCopy(t, f, 'create');
  offline = true;
  f.member.ctx.homeBridge.retry();
  await f.wait(async () => f.member.ctx.homeBridge.connected, value => !value, '成员没有断开');
  assert.equal((await f.h.call('GET', `/api/mouse-files/${MOUSE}`)).body.files.length, Object.keys(f.files).length);
  offline = false;
  f.member.ctx.homeBridge.retry();
  await f.wait(async () => f.member.ctx.homeBridge.connected, Boolean, '成员没有重新连回家');
  paused.release();
  const repeated = await f.start('new');
  assert.equal(repeated.id, paused.job.id);
  const result = await f.done(repeated.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  await f.assertFiles(result.workspaceId);
  const commands = JSON.parse(fs.readFileSync(path.join(f.h.dir, 'device-commands.json'), 'utf8'));
  assert.equal(commands.filter(row => row.name === 'mouse-copy-push').length, 1);
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === MOUSE);
  assert.deepEqual(record.devices, [f.device]);
  const spaces = (await f.h.call('GET', '/api/workspaces')).body.workspaces;
  assert.equal(spaces.filter(space => space.homeIdentity?.id === MOUSE).length, 1);
});

test('POST严格收方向和四项，未知字段、坏mode或target形状400且不动；合法请求实际能做', async t => {
  const f = await copyFixture(t);
  const body = { direction: 'to_home', device: f.device, mouse: MOUSE, mode: 'new', target: null };
  const before = await f.snapshot();
  for (const invalid of [null, [], { ...body, extra: true }, { ...body, mode: 'unknown' },
    { ...body, target: 'not-null' }, { ...body, mode: 'overwrite' }, { ...body, mode: 'overwrite', target: ' ' },
    { ...body, mouse: '../mouse' }, { ...body, device: '' }, { direction: 'to_home', device: f.device, mouse: MOUSE, mode: 'new' }]) {
    assert.equal((await f.h.call('POST', '/api/mouse-copy', invalid)).status, 400, JSON.stringify(invalid));
  }
  assert.deepEqual(await f.snapshot(), before);
  assert.equal((await f.done((await f.start('new')).id)).state, 'done');
});
