'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyToMemberFixture, copyPeer, fileChange, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('to_member already_body：B已登记且有M，候选there，三种拷法均拒且全不变', async t => {
  const f = await copyToMemberFixture(t, { configureSpaces(home) { home[0].homeIdentity = { id: MOUSE, name: 'Companion', aliases: [] }; } });
  assert.equal((await f.h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: f.device })).status, 200);
  assert.equal((await f.listed()).body.candidates.find(space => space.workspaceId === 'copy-home').state, 'there');
  const before = await f.snapshot();
  for (const mode of ['new', 'overwrite', 'keep_both']) {
    const result = await f.done((await f.start(mode, mode === 'overwrite' ? 'copy-member' : null)).id);
    assert.equal(result.state, 'failed', JSON.stringify(result));
    assert.equal(result.error.code, 'already_body');
    assert.deepEqual(await f.snapshot(), before);
  }
});

test('to_member bad_source：认领会新增名册错误，在登记、文件和B变动之前拒绝', async t => {
  const f = await copyToMemberFixture(t, { noClash: true, configureSpaces(home) {
    const workDir = path.join(path.dirname(home[0].workDir), 'held-home-name'); fs.mkdirSync(workDir);
    home.push({ id: 'held-home-name', displayName: '另一间本地', workDir, homeIdentity: { id: 'held-name', name: 'Companion', aliases: [] } });
  } });
  const before = await f.snapshot();
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.error.code, 'bad_source');
  assert.deepEqual(await f.snapshot(), before);
});

test('to_member files_conflict：W与家文件同时改同一份，带份数停止且B完全不变', async t => {
  const f = await copyToMemberFixture(t, { noClash: true, configureSpaces(home) { home[0].homeIdentity = { id: MOUSE, name: 'Companion', aliases: [] }; } });
  await copyPeer(f, 'conflict-body-c', []);
  assert.equal((await f.h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'conflict-body-c' })).status, 200);
  await f.h.ctx.manager.deps.homeFilesSync.copySync('copy-home', new AbortController().signal);
  const entry = (await f.h.call('GET', `/api/mouse-files/${MOUSE}`)).body.files.find(file => file.path === 'SYSTEM.md');
  assert.ok(entry);
  const written = await f.h.call('POST', `/api/mouse-files/${MOUSE}/write`, { changes: [fileChange('SYSTEM.md', '家里改过这份', entry.sha256)] });
  assert.equal(written.status, 200);
  assert.equal(written.body.results[0].written, true);
  f.put(f.homeDir, 'SYSTEM.md', 'W本地也改过这份');
  const before = await f.snapshot();
  const result = await f.done((await f.start('overwrite', 'copy-member')).id);
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.error.code, 'files_conflict');
  assert.match(result.error.message, /1/);
  await f.assertMemberUnchanged(before);
  assert.equal(fs.readFileSync(path.join(f.homeDir, 'SYSTEM.md'), 'utf8'), 'W本地也改过这份');
});
