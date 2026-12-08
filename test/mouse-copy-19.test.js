'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const { test, assert } = require('./routes-helpers.cjs');
const { copyToMemberFixture, MOUSE } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('to_member new：B已有Companion则name_taken，家和成员都未改', async t => {
  const f = await copyToMemberFixture(t);
  assert.equal((await f.listed()).body.candidates.find(space => space.workspaceId === 'copy-home').state, 'clash');
  const before = await f.snapshot();
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.error.code, 'name_taken');
  assert.deepEqual(await f.snapshot(), before);
});

test('to_member new：B没设workspaceRoot则no_workspace_root，家和成员都未改', async t => {
  const f = await copyToMemberFixture(t, { noClash: true, noMemberRoot: true });
  const before = await f.snapshot();
  const result = await f.done((await f.start('new')).id);
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.error.code, 'no_workspace_root');
  assert.deepEqual(await f.snapshot(), before);
});

test('to_member旧版B：候选全blocked、POST未改即member_outdated，原to_home两命令仍能做', async t => {
  let member;
  const handlers = {
    'mouse-copy-list': () => ({ workspaces: [{ workspaceId: 'copy-member', displayName: 'Companion',
      homeIdentity: { id: MOUSE, name: 'Companion', aliases: [] }, companion: true, locked: false,
      conversationRelay: { enabled: false, content: 'messages_and_tools' } }] }),
    'mouse-copy-push': async (_params, { signal }) => {
      const status = await member.ctx.manager.deps.homeFilesSync.copySync('copy-member', signal);
      return { conflicts: status.total, issues: status.issues.length };
    },
  };
  const f = await copyToMemberFixture(t, { commandHandlers: handlers }); member = f.member;
  const listed = await f.listed();
  assert.ok(listed.body.candidates.length);
  assert.ok(listed.body.candidates.every(space => space.state === 'blocked' && /更新/.test(space.reason)));
  const before = await f.snapshot();
  const result = await f.done((await f.start('overwrite', 'copy-member')).id);
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.error.code, 'member_outdated');
  assert.deepEqual(await f.snapshot(), before);
  const old = await f.h.call('POST', '/api/mouse-copy', { direction: 'to_home', device: f.device, mouse: MOUSE, mode: 'overwrite', target: 'copy-home' });
  assert.equal(old.status, 202, JSON.stringify(old.body));
  assert.equal((await f.done(old.body.job.id)).state, 'done');
});
