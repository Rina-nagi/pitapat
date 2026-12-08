'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const { test, assert } = require('./routes-helpers.cjs');
const { copyFixture, copyPeer, fileChange, MOUSE, ORIGIN } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('任何mode：M原身已在家，候选home，already_home且没有改动', async t => {
  const f = await copyFixture(t, { configureSpaces(home) {
    home[0].homeIdentity = { id: MOUSE, name: '本机原身', aliases: [] };
  } });
  await copyPeer(f, 'copy-peer', []);
  assert.equal((await f.h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'copy-peer' })).status, 200);
  const before = await f.snapshot();
  assert.equal((await f.listed()).body.candidates[0].state, 'home');
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'failed');
  assert.equal(result.error.code, 'already_home');
  assert.deepEqual(await f.snapshot(), before);
});

test('任何mode：另一台C名册收着M，other_origin且没有新登记', async t => {
  const f = await copyFixture(t, { beforeConnect: setup => copyPeer(setup, 'copy-peer', [
    { ...ORIGIN, id: 'copy-other-main', name: '另一台的窗', mouseName: '另一台的鼠', mouseAliases: [] },
  ]) });
  const before = await f.snapshot();
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'failed');
  assert.equal(result.error.code, 'other_origin');
  assert.deepEqual(await f.snapshot(), before);
});

test('任何mode：成员与家都改同一份，files_conflict带份数，未建工作区或换原身', async t => {
  const f = await copyFixture(t);
  await f.wait(async () => f.h.ctx.manager.list().some(window => window.bridged && window.bridgedDevice === f.device), Boolean, '来源名册未到');
  await copyPeer(f, 'copy-peer', []);
  assert.equal((await f.h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'copy-peer' })).status, 200);
  const synced = await f.member.ctx.manager.deps.homeFilesSync.sync('copy-member', null);
  assert.equal(synced.enabled, true);
  const heads = (await f.h.call('GET', `/api/mouse-files/${MOUSE}`)).body.files;
  const previous = heads.find(file => file.path === 'SYSTEM.md');
  assert.ok(previous);
  assert.equal((await f.h.call('POST', `/api/mouse-files/${MOUSE}/write`, {
    changes: [fileChange('SYSTEM.md', '家里改过的说明书', previous.sha256)],
  })).status, 200);
  f.put(f.memberDir, 'SYSTEM.md', 'A也改过的说明书');
  const before = await f.snapshot();
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.error.code, 'files_conflict');
  assert.match(result.error.message, /1 份/);
  assert.deepEqual(await f.snapshot(), before);
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === MOUSE);
  assert.equal(record.origin.device, f.device);
});
