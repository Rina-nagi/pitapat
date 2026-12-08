'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyToMemberFixture } = require('./mouse-bodies-fixture.cjs');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');
const { DOC_FILES } = require('../src/lib/workspace-docs');
test.after(() => mock.timers.reset());

for (const claimed of [true, false]) test(`to_member overwrite：${claimed ? '有旧身份' : '无身份'}双窗留旧会话和交接、每份留底、删多余skill`, async t => {
  const f = await copyToMemberFixture(t, { memberWindows: 2 });
  const ids = ['copy-member-main', 'copy-member-second'];
  if (!claimed) assert.equal((await f.member.call('PATCH', '/api/agents/copy-member-main/settings', { homeIdentity: null })).status, 200);
  f.put(f.memberDir, '.agents/skills/only-member/SKILL.md', '成员独有待留底');
  const before = Object.fromEntries([...Object.values(DOC_FILES), '.agents/skills/copy-test/SKILL.md', '.agents/skills/only-member/SKILL.md']
    .map(file => [file, fs.readFileSync(path.join(f.memberDir, file), 'utf8')]));
  for (const id of ids) assert.equal((await f.member.call('POST', `/api/agents/${id}/session/new`, {})).status, 200);
  const sessions = await Promise.all(ids.map(id => f.member.call('GET', `/api/agents/${id}/sessions`).then(reply => reply.body)));
  for (const id of ids) {
    const { handoff, compact, handoffPrewrite } = washDirectories(f.memberDir, id);
    for (const directory of [handoff, compact, handoffPrewrite]) {
      fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(path.join(directory, 'old.md'), `${id}旧交接`);
    }
  }
  const candidates = (await f.listed()).body.candidates.find(space => space.workspaceId === 'copy-home');
  assert.equal(candidates.state, 'clash');
  assert.ok(candidates.clashes.some(space => space.workspaceId === 'copy-member'));
  const result = await f.done((await f.start('overwrite', 'copy-member')).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal(result.workspaceId, 'copy-member');
  const workspace = await f.assertFiles(result.workspaceId, result.mouse);
  assert.equal(workspace.homeIdentity.id, result.mouse);
  assert.equal(fs.existsSync(path.join(f.memberDir, '.agents/skills/only-member/SKILL.md')), false);
  const history = fs.readdirSync(path.join(f.memberDir, '.mousecrew/doc-history')).map(name => ({ name,
    content: fs.readFileSync(path.join(f.memberDir, '.mousecrew/doc-history', name), 'utf8') }));
  for (const [file, content] of Object.entries(before)) assert.ok(history.some(row => row.content === content), `${file}没有留底`);
  assert.ok(history.some(row => row.name.includes('--skill--') && row.content === '成员独有待留底'));
  for (const [index, id] of ids.entries()) {
    const after = (await f.member.call('GET', `/api/agents/${id}/sessions`)).body;
    assert.notEqual(after.currentLocalSessionId, sessions[index].currentLocalSessionId);
    assert.ok(after.sessions.some(row => row.localSessionId === sessions[index].currentLocalSessionId));
    const { handoff, compact, handoffPrewrite } = washDirectories(f.memberDir, id);
    for (const directory of [handoff, compact, handoffPrewrite]) {
      assert.equal(fs.existsSync(path.join(directory, 'old.md')), false);
      const retired = fs.readdirSync(path.join(directory, 'retired'));
      assert.equal(fs.readFileSync(path.join(directory, 'retired', retired[0], 'old.md'), 'utf8'), `${id}旧交接`);
    }
  }
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === result.mouse);
  assert.deepEqual(record, { mouse: result.mouse, origin: { workspaceId: 'copy-home', device: null }, devices: [f.device] });
});

test('to_member overwrite：B第二窗忙则target_busy，B文件身份会话不变且释放第一窗锁', async t => {
  const f = await copyToMemberFixture(t, { memberWindows: 2 });
  const proc = require('./fixtures/pi-fixture.js').createFakeProcess({ input: 'raw' });
  t.mock.method(f.member.ctx.manager.deps, 'spawn', () => { f.member.spawned.add(proc); return proc; });
  const runtime = f.member.ctx.manager.runtime('copy-member-second');
  const idle = runtime.beginSessionChange(); assert.ok(idle); runtime.endSessionChange(idle);
  const turn = runtime.send('这轮还没说完', { source: 'dm', caller: 'dm' });
  await f.wait(async () => runtime.state, state => state === 'busy', '成员目标窗没有进入真实一轮');
  const before = await f.snapshot();
  const started = await f.start('overwrite', 'copy-member');
  const result = await f.wait(() => f.job(started.id), job => job.state !== 'running' || job.error !== null, '忙目标没有返回结果');
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.error.code, 'target_busy');
  await f.assertMemberUnchanged(before);
  const first = f.member.ctx.manager.runtime('copy-member-main'), released = first.beginSessionChange();
  assert.ok(released); first.endSessionChange(released);
  proc.stdout.write('这一轮说完了'); proc.closeNow(0);
  await turn;
});
