'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyFixture, copyRestart, MOUSE } = require('./mouse-bodies-fixture.cjs');
const Ledger = require('../src/lib/mouse-copy-ledger');
test.after(() => mock.timers.reset());

test('家重启：工作区已写名册但create未记完成，按原id跳过重建并做完', async t => {
  const f = await copyFixture(t);
  const update = Ledger.prototype.update;
  const held = t.mock.method(Ledger.prototype, 'update', function(id, patch) {
    if (patch.step === 'adopt') throw Object.assign(new Error('fixture_create_step_write_denied'), { code: 'EACCES' });
    return update.call(this, id, patch);
  });
  const first = await f.start('new');
  const paused = await f.wait(() => f.job(first.id), job => job.error?.code === 'EACCES', '没有停在工作区建成未记账处');
  assert.equal(paused.step, 'create');
  assert.equal(paused.state, 'running');
  const before = (await f.h.call('GET', '/api/workspaces')).body.workspaces;
  assert.equal(before.filter(space => space.id === paused.workspaceId).length, 1);
  const root = path.join(f.root, 'workspaces');
  assert.deepEqual(fs.readdirSync(root), [MOUSE]);
  held.mock.restore();
  const restarted = await copyRestart(t, f);
  assert.notEqual(restarted.child.pid, process.pid);
  const result = await f.done(first.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal(result.workspaceId, paused.workspaceId);
  const after = (await f.h.call('GET', '/api/workspaces')).body.workspaces;
  assert.equal(after.filter(space => space.id === paused.workspaceId).length, 1);
  assert.equal(after.filter(space => space.homeIdentity?.id === MOUSE).length, 1);
  assert.deepEqual(fs.readdirSync(root), [MOUSE]);
  await f.assertFiles(result.workspaceId);
});
