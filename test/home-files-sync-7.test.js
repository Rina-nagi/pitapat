'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, assert, untilDone, flushEventLoop } = require('./routes-helpers.cjs');
const { SKILL_LIMIT } = require('../src/lib/mouse-files');
const { syncFixture } = require('./mouse-bodies-fixture.cjs');

test('超过1MiB的skill不送且一份只说一次，别的AGENTS照取', async t => {
  const f = await syncFixture(t, 'member', 1), file = '.agents/skills/过大的/SKILL.md';
  f.local(file, Buffer.alloc(SKILL_LIMIT + 1, 'x'));
  await f.set('AGENTS.md', '这份照常取');
  assert.equal((await f.wake(0)).agents, '这份照常取');
  const files = (await f.client.list()).files.map(value => value.path);
  assert.ok(files.includes('AGENTS.md'));
  assert.equal(files.includes(file), false);
  const notices = () => f.flows.filter(value => value.showInConversation && value.text.includes(file) && value.text.includes('大小上限'));
  assert.equal(notices().length, 1);
  await f.stop(0); await f.wake(0);
  assert.equal(notices().length, 1);
  assert.equal(fs.statSync(path.join(f.targetDir, ...file.split('/'))).size, SKILL_LIMIT + 1);
});

test('界面PUT先回，进行中再次改也要跟上，DELETE成了同样送家', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('AGENTS.md', '界面改之前');
  const entered = Promise.withResolvers(), gate = Promise.withResolvers(), second = Promise.withResolvers(), removed = Promise.withResolvers();
  const original = f.mouseFiles.write.bind(f.mouseFiles);
  let first = true;
  t.mock.method(f.mouseFiles, 'write', async (mouse, changes, device) => {
    if (first) { first = false; entered.resolve(); await gate.promise; }
    const value = await original(mouse, changes, device);
    if (changes.some(change => change.path === 'AGENTS.md' && change.content === Buffer.from('界面第二次改').toString('base64'))) second.resolve();
    if (changes.some(change => change.path === 'AGENTS.md' && change.content === null)) removed.resolve();
    return value;
  });
  t.after(() => gate.resolve());
  const before = Date.now();
  const reply = await f.target.call('PUT', '/api/workspaces/sync-space/docs/agents', { content: '界面刚改的' });
  assert.equal(reply.status, 200);
  assert.ok(Date.now() - before < 2500, '不能等家三秒超时后才回PUT');
  assert.equal(f.read('AGENTS.md'), '界面刚改的');
  await entered.promise;
  assert.equal(Buffer.from((await f.get('AGENTS.md')).content, 'base64').toString(), '界面改之前');
  assert.equal((await f.target.call('PUT', '/api/workspaces/sync-space/docs/agents', { content: '界面第二次改' })).status, 200);
  gate.resolve(); await second.promise;
  assert.equal(Buffer.from((await f.get('AGENTS.md')).content, 'base64').toString(), '界面第二次改');
  assert.equal((await f.target.call('DELETE', '/api/workspaces/sync-space/docs/agents')).status, 200);
  await removed.promise;
  assert.equal((await f.get('AGENTS.md')).entry, null);
  assert.equal(f.read('AGENTS.md'), null);
});

test('界面改软链仍409，而且没有在失败之后另开同步', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('CLAUDE.md', '原CLAUDE');
  f.local('AGENTS.md', '软链指向的说明书');
  const file = path.join(f.targetDir, 'CLAUDE.md');
  fs.unlinkSync(file); fs.symlinkSync(path.join(f.targetDir, 'AGENTS.md'), file, 'file');
  assert.ok(f.dataRequests.length, '同一请求计数器先由成功同步触发');
  f.dataRequests.length = 0;
  const reply = await f.target.call('PUT', '/api/workspaces/sync-space/docs/claude', { content: '不能写进去' });
  assert.equal(reply.status, 409);
  await flushEventLoop(); await flushEventLoop();
  assert.equal(f.dataRequests.length, 0);
  assert.equal(f.read('AGENTS.md'), '软链指向的说明书');
});

test('模型忙的这一轮真改AGENTS，变闲后送回家且不重启正在用的进程', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('AGENTS.md', '本轮开始前');
  const completed = Promise.withResolvers(), write = f.mouseFiles.write.bind(f.mouseFiles);
  t.mock.method(f.mouseFiles, 'write', async (mouse, changes, device) => {
    const value = await write(mouse, changes, device);
    if (changes.some(change => change.path === 'AGENTS.md')) completed.resolve();
    return value;
  });
  const reply = f.runtime(0).send('做这一轮', { source: 'user' }).then(value => ({ value }), error => ({ error }));
  await untilDone(() => f.processes.at(-1).written.some(value => value.type === 'prompt'), 'model did not receive this turn');
  const proc = f.processes.at(-1), starts = f.snapshots.length;
  assert.equal(f.runtime(0).state, 'busy');
  f.local('AGENTS.md', '这一轮模型改的');
  proc.say(f.piRpc.messageEnd('本轮做完')); proc.say(f.piRpc.agentSettled());
  assert.ifError((await reply).error);
  await completed.promise;
  const home = await f.get('AGENTS.md');
  assert.equal(Buffer.from(home.content, 'base64').toString(), '这一轮模型改的');
  assert.equal(home.entry.device, f.device);
  assert.equal(f.runtime(0).proc, proc);
  assert.equal(f.snapshots.length, starts);
});
