'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { writeConfig } = require('./server-cli-fixture.cjs');
const { copyToMemberFixture, commandBackend, copyMemberProcess, fileTree } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

test('to_member隔离真现场：家和成员独立进程，家端overwrite后成员转发另一工作区keep_both', async t => {
  let secondDir;
  const f = await copyToMemberFixture(t, { configureSpaces(home) {
    secondDir = path.join(path.dirname(home[0].workDir), 'second-source'); fs.mkdirSync(secondDir);
    home.push({ id: 'second-source', displayName: '第二只出厂鼠', workDir: secondDir, companion: true });
  } });
  const secondFiles = Object.fromEntries(Object.keys(f.files).map(file => [file, `第二间的 ${file}\n`]));
  for (const [file, content] of Object.entries(secondFiles)) f.put(secondDir, file, content);
  f.put(secondDir, 'source-project.js', '项目代码不能拷');
  const secondBefore = fileTree(secondDir);
  writeConfig(f.h.dir, { ...f.h.ctx.config, port: 0 });
  await f.member.close(); await f.h.close();
  const token = JSON.parse(fs.readFileSync(f.h.ctx.config.tokenFile, 'utf8')).token;
  const home = await commandBackend(t, { dir: f.h.dir, fakeHome: path.join(f.root, 'home'), mode: 'copy', authToken: token,
    workspaceRoot: f.h.ctx.config.workspaceRoot });
  const backend = await home.start();
  f.h.call = (method, route, body, auth = {}) => home.call(method, route, body, auth.token);
  f.clocks.push(backend);
  const member = await copyMemberProcess(t, f, home.base);
  assert.notEqual(backend.child.pid, process.pid); assert.notEqual(member.backend.child.pid, process.pid);
  assert.notEqual(member.backend.child.pid, backend.child.pid);
  const candidate = (await f.listed()).body.candidates.find(space => space.workspaceId === 'copy-home');
  assert.equal(candidate.state, 'clash');
  const first = await f.done((await f.start('overwrite', 'copy-member')).id);
  assert.equal(first.state, 'done', JSON.stringify(first));
  await f.assertFiles(first.workspaceId, first.mouse);
  const historyDir = path.join(f.memberDir, '.mousecrew/doc-history');
  const history = fs.readdirSync(historyDir).map(file => fs.readFileSync(path.join(historyDir, file), 'utf8'));
  assert.ok(history.includes('成员 SYSTEM.md\n'));
  const bodies = (await f.h.call('GET', '/api/mouse-bodies')).body.mice;
  assert.deepEqual(bodies.find(row => row.mouse === first.mouse), {
    mouse: first.mouse, origin: { workspaceId: 'copy-home', device: null }, devices: [f.device],
  });
  const listed = await f.member.call('GET', `/api/mouse-copy/candidates?direction=to_member&device=${encodeURIComponent(f.device)}`);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.ok(listed.body.candidates.some(space => space.workspaceId === 'second-source'));
  const started = await f.member.call('POST', '/api/mouse-copy', {
    direction: 'to_member', device: f.device, workspace: 'second-source', mode: 'keep_both', target: null,
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const second = await f.wait(() => f.member.call('GET', `/api/mouse-copy/${started.body.job.id}`),
    reply => reply.body.state !== 'running', '成员转发的独立副本没有结束');
  assert.equal(second.status, 200); assert.equal(second.body.state, 'done', JSON.stringify(second.body));
  const workspace = (await f.member.call('GET', '/api/workspaces')).body.workspaces.find(space => space.id === second.body.workspaceId);
  assert.equal(workspace.displayName, '第二只出厂鼠 (1)');
  for (const [file, content] of Object.entries(secondFiles)) assert.equal(fs.readFileSync(path.join(workspace.workDir, file), 'utf8'), content);
  assert.equal(fs.existsSync(path.join(workspace.workDir, 'source-project.js')), false);
  assert.deepEqual(fileTree(secondDir), secondBefore);
  const source = (await f.h.call('GET', '/api/workspaces')).body.workspaces.find(space => space.id === 'second-source');
  assert.ok(!source.homeIdentity);
  const record = (await f.h.call('GET', '/api/mouse-bodies')).body.mice.find(row => row.mouse === second.body.mouse);
  assert.deepEqual(record, { mouse: second.body.mouse, origin: { workspaceId: second.body.mouse, device: f.device }, devices: [] });
});
