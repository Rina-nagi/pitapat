'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyToMemberFixture, interruptMemberCreation, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

for (const nonempty of [false, true]) test(`B原有${nonempty ? '非空' : '空'}M目录：首次拷贝落M-2，原目录不认领不改写`, async t => {
  const f = await copyToMemberFixture(t, { noClash: true, configureSpaces(home) {
    home[0].homeIdentity = { id: MOUSE, name: 'Companion', aliases: [] };
  } });
  const root = f.member.ctx.config.workspaceRoot, original = path.join(root, MOUSE);
  fs.mkdirSync(original, { recursive: true });
  if (nonempty) f.put(original, 'SYSTEM.md', '原有文件，不能拿来拷');
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  const workspace = await f.assertFiles(result.workspaceId, result.mouse);
  assert.equal(workspace.workDir, path.join(root, `${MOUSE}-2`));
  assert.deepEqual(fs.readdirSync(root).sort(), [MOUSE, `${MOUSE}-2`]);
  if (nonempty) assert.equal(fs.readFileSync(path.join(original, 'SYSTEM.md'), 'utf8'), '原有文件，不能拿来拷');
  else assert.deepEqual(fs.readdirSync(original), []);
});

test('B原有非空M，M-2建后名册未写：同笔重发仍M-2，不落M-3不留空壳', async t => {
  const f = await copyToMemberFixture(t, { noClash: true, configureSpaces(home) {
    home[0].homeIdentity = { id: MOUSE, name: 'Companion', aliases: [] };
  } });
  const root = f.member.ctx.config.workspaceRoot;
  f.put(path.join(root, MOUSE), 'SYSTEM.md', '原有文件，不能拿来拷');
  const interrupted = await interruptMemberCreation(t, f), paused = interrupted.job;
  assert.equal(interrupted.directory, path.join(root, `${MOUSE}-2`));
  assert.deepEqual(fs.readdirSync(root).sort(), [MOUSE, `${MOUSE}-2`]);
  assert.deepEqual(fs.readdirSync(path.join(root, `${MOUSE}-2`)), []);
  assert.equal((await f.member.call('GET', '/api/workspaces')).body.workspaces.some(space => space.id === paused.workspaceId), false);
  interrupted.release();
  assert.equal((await f.start('new')).id, paused.id);
  const result = await f.done(paused.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  const workspace = await f.assertFiles(result.workspaceId, result.mouse);
  assert.equal(workspace.workDir, path.join(root, `${MOUSE}-2`));
  assert.deepEqual(fs.readdirSync(root).sort(), [MOUSE, `${MOUSE}-2`]);
  assert.ok(fs.readdirSync(workspace.workDir).length > 0);
  assert.equal(interrupted.state.readCreation(result.workspaceId), null);
  assert.equal(fs.readFileSync(path.join(root, MOUSE, 'SYSTEM.md'), 'utf8'), '原有文件，不能拿来拷');
});
