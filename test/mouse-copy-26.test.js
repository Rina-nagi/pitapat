'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { writeConfig } = require('./server-cli-fixture.cjs');
const { copyToMemberFixture, commandProxy, commandBackend, copyMemberProcess } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('to_member家真重启：已认领登记未叫B，持久账续完且W不重复认领、B只一个', async t => {
  const f = await copyToMemberFixture(t, { noClash: true });
  const sync = f.h.ctx.manager.deps.homeFilesSync;
  const held = t.mock.method(sync, 'copySync', () => { throw Object.assign(new Error('fixture_sync_paused'), { code: 'EACCES' }); });
  const first = await f.start('new');
  const paused = await f.wait(() => f.job(first.id), job => job.error?.code === 'EACCES', '没有停在认领登记后W同步前');
  assert.equal(paused.state, 'running'); assert.equal(paused.step, 'sync');
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === paused.mouse);
  assert.deepEqual(record, { mouse: paused.mouse, origin: { workspaceId: 'copy-home', device: null }, devices: [f.device] });
  const roster = fs.readFileSync(f.h.agentsFile, 'utf8');
  held.mock.restore();
  writeConfig(f.h.dir, { ...f.h.ctx.config, port: 0 });
  await f.member.close(); await f.h.close();
  const token = JSON.parse(fs.readFileSync(f.h.ctx.config.tokenFile, 'utf8')).token;
  const home = await commandBackend(t, { dir: f.h.dir, fakeHome: path.join(f.root, 'home'), mode: 'copy', authToken: token,
    workspaceRoot: f.h.ctx.config.workspaceRoot });
  const backend = await home.start();
  assert.notEqual(backend.child.pid, process.pid);
  f.h.call = (method, route, body, auth = {}) => home.call(method, route, body, auth.token);
  f.clocks.push(backend);
  const member = await copyMemberProcess(t, f, home.base);
  assert.notEqual(member.backend.child.pid, backend.child.pid);
  const result = await f.done(first.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal(result.workspaceId, paused.workspaceId); assert.equal(result.mouse, paused.mouse);
  assert.equal(fs.readFileSync(f.h.agentsFile, 'utf8'), roster);
  await f.assertFiles(result.workspaceId, result.mouse);
  const spaces = (await f.member.call('GET', '/api/workspaces')).body.workspaces;
  assert.equal(spaces.filter(space => space.homeIdentity?.id === result.mouse).length, 1);
});

test('to_member B真重启：同id工作区已建而文件读取在途，重发不建第二个且对完', async t => {
  let entered = false, hold = true;
  const f = await copyToMemberFixture(t, { noClash: true, bridgeBase: h => commandProxy(t, h, (req, _res) => {
    if (!hold || req.method !== 'GET' || !req.url.startsWith('/api/mouse-files/')) return false;
    entered = true; return true;
  }) });
  const first = await f.start('new');
  await f.wait(async () => entered, Boolean, 'B没有进入真实文件读取');
  const paused = await f.job(first.id);
  assert.equal(paused.step, 'member');
  const before = (await f.member.call('GET', '/api/workspaces')).body.workspaces;
  assert.equal(before.filter(space => space.id === paused.workspaceId && space.homeIdentity?.id === paused.mouse).length, 1);
  await f.member.close(); hold = false;
  const member = await copyMemberProcess(t, f, f.member.ctx.config.homeBridge.privateUrl);
  assert.notEqual(member.backend.child.pid, process.pid);
  const interrupted = await f.wait(() => f.job(first.id), job => job.error?.code === 'member_offline', 'B重启后的interrupted没有回到家');
  assert.equal(interrupted.state, 'running');
  const resumed = await f.start('new'); assert.equal(resumed.id, first.id);
  const result = await f.done(first.id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal(result.workspaceId, paused.workspaceId);
  await f.assertFiles(result.workspaceId, result.mouse);
  const after = (await f.member.call('GET', '/api/workspaces')).body.workspaces;
  assert.equal(after.filter(space => space.homeIdentity?.id === result.mouse).length, 1);
  assert.deepEqual(fs.readdirSync(f.member.ctx.config.workspaceRoot), [result.mouse]);
});

test('to_member adopt重发：同身份同家B来源只同步，不再换会话或重复留底', async t => {
  const f = await copyToMemberFixture(t, { memberWindows: 2 });
  const ids = ['copy-member-main', 'copy-member-second'];
  for (const id of ids) assert.equal((await f.member.call('POST', `/api/agents/${id}/session/new`, {})).status, 200);
  const previous = await Promise.all(ids.map(id => f.member.call('GET', `/api/agents/${id}/sessions`).then(reply => reply.body)));
  const result = await f.done((await f.start('overwrite', 'copy-member')).id);
  assert.equal(result.state, 'done', JSON.stringify(result));
  const sessions = await Promise.all(ids.map(id => f.member.call('GET', `/api/agents/${id}/sessions`).then(reply => reply.body)));
  for (const [index, current] of sessions.entries()) assert.notEqual(current.currentLocalSessionId, previous[index].currentLocalSessionId);
  const history = fs.readdirSync(path.join(f.memberDir, '.mousecrew/doc-history')).sort();
  const commands = JSON.parse(fs.readFileSync(path.join(f.h.dir, 'device-commands.json'), 'utf8'));
  const original = commands.find(row => row.name === 'mouse-copy-adopt');
  assert.ok(original);
  const id = f.h.ctx.deviceCommands.issue({ device: f.device, name: original.name, params: original.params, ttlMs: 60000, timeoutMs: 600000 });
  const repeated = await f.wait(() => f.h.ctx.deviceCommands.read(id), command => ['done', 'failed'].includes(command.status), '重发的adopt没有结束');
  assert.equal(repeated.status, 'done', JSON.stringify(repeated));
  for (const [index, window] of ids.entries()) assert.equal((await f.member.call('GET', `/api/agents/${window}/sessions`)).body.currentLocalSessionId,
    sessions[index].currentLocalSessionId);
  assert.deepEqual(fs.readdirSync(path.join(f.memberDir, '.mousecrew/doc-history')).sort(), history);
  await f.assertFiles(result.workspaceId, result.mouse);
});
