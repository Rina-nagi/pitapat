'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyToMemberFixture, MOUSE } = require('./mouse-bodies-fixture.cjs');
const Adoption = require('../src/lib/mouse-copy-adoption');
const State = require('../src/lib/mouse-copy-receiver-state');
test.after(() => mock.timers.reset());

test('B认领落盘后、换会话前失败：同笔重发跳过认领，按旧快照换完两窗', async t => {
  const f = await copyToMemberFixture(t, { memberWindows: 2, configureSpaces(home, member) {
    home[0].homeIdentity = { id: MOUSE, name: 'Companion', aliases: [] };
    member[0].homeIdentity = { id: 'old-target', aliases: [] };
  } });
  const ids = ['copy-member-main', 'copy-member-second'], previous = [];
  for (const id of ids) {
    assert.equal((await f.member.call('POST', `/api/agents/${id}/session/new`, {})).status, 200);
    previous.push((await f.member.call('GET', `/api/agents/${id}/sessions`)).body.currentLocalSessionId);
  }
  const commit = Adoption.prototype.commit;
  const held = t.mock.method(Adoption.prototype, 'commit', function(workspaceId, claim) {
    commit.call(this, workspaceId, claim);
    if (workspaceId === 'copy-member') throw Object.assign(new Error('fixture_member_after_claim_denied'), { code: 'EACCES' });
  });
  const first = await f.start('overwrite', 'copy-member');
  const paused = await f.wait(() => f.job(first.id), job => job.error?.code === 'member_offline', '未停在B已认领的断点');
  assert.equal(paused.state, 'running'); assert.equal(paused.step, 'member');
  const workspace = (await f.member.call('GET', '/api/workspaces')).body.workspaces.find(space => space.id === 'copy-member');
  assert.equal(workspace.homeIdentity.id, MOUSE);
  const state = new State(path.dirname(f.member.ctx.config.dbPath), () => {}), saved = state.read('copy-member');
  assert.deepEqual(saved.sessions, ids.map((id, index) => ({ id, localSessionId: previous[index] })));
  assert.equal(f.member.ctx.manager.deps.homeFilesSync.preparedFor('copy-member', MOUSE, saved.homeDevice), true);
  for (const [index, id] of ids.entries()) assert.equal((await f.member.call('GET', `/api/agents/${id}/sessions`)).body.currentLocalSessionId, previous[index]);
  held.mock.restore();
  assert.equal((await f.start('overwrite', 'copy-member')).id, first.id);
  const result = await f.done(first.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  for (const [index, id] of ids.entries()) {
    const session = (await f.member.call('GET', `/api/agents/${id}/sessions`)).body;
    assert.notEqual(session.currentLocalSessionId, previous[index]);
    assert.ok(session.sessions.some(row => row.localSessionId === previous[index]));
  }
  assert.equal(state.read('copy-member'), null);
  await f.assertFiles('copy-member', MOUSE);
});
