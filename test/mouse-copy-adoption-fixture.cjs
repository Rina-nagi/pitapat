'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { assert } = require('./routes-helpers.cjs');
const { copyToMemberFixture, copyMemberProcess, MOUSE } = require('./mouse-bodies-fixture.cjs');
const State = require('../src/lib/mouse-copy-receiver-state');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');

async function adoptionCrash(t, completed) {
  const identity = { id: MOUSE, name: 'Companion', aliases: [] };
  const f = await copyToMemberFixture(t, { memberWindows: 2, configureSpaces(home, member) {
    home[0].homeIdentity = identity;
    member[0].homeIdentity = { id: 'old-target', aliases: [] };
  } });
  assert.equal((await f.h.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: f.device })).status, 200);
  const synced = await f.h.ctx.manager.deps.homeFilesSync.copySync('copy-home', new AbortController().signal);
  assert.equal(synced.total, 0); assert.deepEqual(synced.issues, []);
  const manifest = await f.h.call('GET', `/api/mouse-files/${MOUSE}`);
  assert.equal(manifest.status, 200);
  const ids = ['copy-member-main', 'copy-member-second'];
  const previous = [];
  for (const id of ids) {
    assert.equal((await f.member.call('POST', `/api/agents/${id}/session/new`, {})).status, 200);
    previous.push((await f.member.call('GET', `/api/agents/${id}/sessions`)).body.currentLocalSessionId);
    const { handoff, compact, handoffPrewrite } = washDirectories(f.memberDir, id);
    for (const directory of [handoff, compact, handoffPrewrite]) f.put(directory, 'old.md', `旧交接 ${id}`);
  }
  await f.member.close();
  const member = await copyMemberProcess(t, f, f.h.base);
  const killed = member.backend;
  assert.notEqual(killed.child.pid, process.pid);
  await killed.rpc('copyCrash', completed);
  const params = { target: 'copy-member', homeIdentity: identity, homeDevice: manifest.body.homeDevice,
    retiredAt: new Date().toISOString().replaceAll(':', '-') };
  const issue = () => f.h.ctx.deviceCommands.issue({ device: f.device, name: 'mouse-copy-adopt', params, ttlMs: 60000, timeoutMs: 600000 });
  const first = issue();
  const marker = path.join(f.member.dir, 'copy-crash.json');
  for (let round = 0; round < 300 && !fs.existsSync(marker); round++) {
    try { await killed.rpc('tick', 250); }
    catch {
      await killed.closed;
      assert.equal(fs.existsSync(marker), true, '只有到指定接管断点的真实自杀才允许RPC中断');
    }
    f.clock.tick(250);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(fs.existsSync(marker), true, 'B未走到接管后的真杀进程断点');
  await killed.closed;
  assert.ok(killed.child.signalCode !== null || killed.child.exitCode !== null);
  assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).completed, completed);
  const clockIndex = f.clocks.indexOf(killed);
  assert.ok(clockIndex >= 0); f.clocks.splice(clockIndex, 1);
  const state = new State(path.dirname(f.member.ctx.config.dbPath), () => {});
  const record = state.read('copy-member');
  assert.equal(record.retiredAt, params.retiredAt);
  assert.deepEqual(record.sessions, ids.map((id, index) => ({ id, localSessionId: previous[index] })));
  const restarted = await copyMemberProcess(t, f, f.h.base);
  assert.notEqual(restarted.backend.child.pid, killed.child.pid);
  const midpoint = [];
  for (const [index, id] of ids.entries()) {
    const session = (await f.member.call('GET', `/api/agents/${id}/sessions`)).body.currentLocalSessionId;
    midpoint.push(session);
    if (index < completed) assert.notEqual(session, previous[index]);
    else assert.equal(session, previous[index]);
  }
  const source = (await f.member.call('GET', '/api/workspaces')).body.workspaces.find(space => space.id === 'copy-member');
  assert.equal(source.homeIdentity.id, MOUSE);
  const homeFiles = f.member.ctx.manager.deps.homeFilesSync;
  assert.equal(homeFiles.preparedFor('copy-member', MOUSE, params.homeDevice), true);
  const roster = fs.readFileSync(f.member.agentsFile, 'utf8');
  if (completed) f.put(washDirectories(f.memberDir, ids[0]).handoff, 'new.md', '新会话交接不能收走');
  const second = issue(); assert.notEqual(second, first);
  const result = await f.wait(() => f.h.ctx.deviceCommands.read(second), value => ['done', 'failed'].includes(value.status), '接管重发未结束');
  assert.equal(result.status, 'done', JSON.stringify(result));
  const final = [];
  for (const [index, id] of ids.entries()) {
    const sessions = (await f.member.call('GET', `/api/agents/${id}/sessions`)).body;
    final.push(sessions.currentLocalSessionId);
    assert.notEqual(sessions.currentLocalSessionId, previous[index]);
    assert.ok(sessions.sessions.some(row => row.localSessionId === previous[index]), '旧会话仍在权威列表');
    if (index < completed) assert.equal(sessions.currentLocalSessionId, midpoint[index]);
    const { handoff, compact, handoffPrewrite } = washDirectories(f.memberDir, id);
    for (const directory of [handoff, compact, handoffPrewrite]) {
      assert.equal(fs.existsSync(path.join(directory, 'old.md')), false);
      assert.equal(fs.readFileSync(path.join(directory, 'retired', params.retiredAt, 'old.md'), 'utf8'), `旧交接 ${id}`);
      assert.deepEqual(fs.readdirSync(path.join(directory, 'retired')), [params.retiredAt]);
    }
  }
  if (completed) assert.equal(fs.readFileSync(path.join(washDirectories(f.memberDir, ids[0]).handoff, 'new.md'), 'utf8'), '新会话交接不能收走');
  assert.equal(fs.readFileSync(f.member.agentsFile, 'utf8'), roster, '已认领不重复提交名册');
  assert.equal(state.read('copy-member'), null, '全部换完后清掉快照');
  const history = fs.readdirSync(path.join(f.memberDir, '.mousecrew/doc-history')).sort();
  const third = issue();
  const repeated = await f.wait(() => f.h.ctx.deviceCommands.read(third), value => ['done', 'failed'].includes(value.status), '完成后重发未结束');
  assert.equal(repeated.status, 'done', JSON.stringify(repeated));
  for (const [index, id] of ids.entries()) assert.equal((await f.member.call('GET', `/api/agents/${id}/sessions`)).body.currentLocalSessionId, final[index]);
  assert.deepEqual(fs.readdirSync(path.join(f.memberDir, '.mousecrew/doc-history')).sort(), history);
  await f.assertFiles('copy-member', MOUSE);
}

module.exports = { adoptionCrash };
