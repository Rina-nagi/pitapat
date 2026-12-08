'use strict';

const { test, assert, untilDone, flushEventLoop } = require('./routes-helpers.cjs');
const { syncFixture, holdFilesList } = require('./mouse-bodies-fixture.cjs');

test('同工作区两扇窗共等同一回，真实家清单只读一次而两扇都起', async t => {
  const f = await syncFixture(t, 'member', 2);
  await f.baseline('AGENTS.md', '共同旧版');
  await f.set('AGENTS.md', '同回新版本');
  assert.ok(f.lists.length, '真实清单计数有正对照');
  f.lists.length = 0;
  const hold = holdFilesList(t, f.mouseFiles), before = f.snapshots.length;
  f.runtime(0).start(); f.runtime(1).start();
  await hold.ready;
  assert.equal(f.snapshots.length, before);
  hold.release();
  await untilDone(() => f.snapshots.length === before + 2, 'both windows did not resume');
  assert.deepEqual(f.snapshots.slice(before).map(value => value.agents), ['同回新版本', '同回新版本']);
  assert.equal(f.lists.length, 1);
});

test('同步中又发一句：先排着，启动后只递一次', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('AGENTS.md', '旧版');
  await f.set('AGENTS.md', '新版本');
  const hold = holdFilesList(t, f.mouseFiles), before = f.snapshots.length;
  f.runtime(0).start();
  await hold.ready;
  const reply = f.runtime(0).send('对的中途又发一句', { source: 'user' }).then(value => ({ value }), error => ({ error }));
  assert.equal(f.snapshots.length, before);
  hold.release();
  await untilDone(() => f.processes.at(-1).written.some(value => value.type === 'prompt'), 'queued message was not delivered');
  assert.equal(f.snapshots.at(-1).agents, '新版本');
  const proc = f.processes.at(-1);
  assert.equal(proc.written.filter(value => value.type === 'prompt' && value.message.includes('对的中途又发一句')).length, 1);
  proc.say(f.piRpc.messageEnd('收到')); proc.say(f.piRpc.agentSettled());
  assert.ifError((await reply).error);
  await flushEventLoop();
  assert.equal(proc.written.filter(value => value.type === 'prompt' && value.message.includes('对的中途又发一句')).length, 1);
});

test('换会话锁期间照旧排队，放锁后还要先对再起和递话', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('AGENTS.md', '旧说明书');
  await f.set('AGENTS.md', '放锁前家里改了');
  const rt = f.runtime(0), token = rt.beginSessionChange();
  assert.ok(token);
  t.after(() => rt.endSessionChange(token));
  const before = f.snapshots.length;
  assert.ok(f.lists.length, '清单计数有正对照'); f.lists.length = 0;
  const reply = rt.send('锁期间来的话', { source: 'group', caller: 'group:chat' }).then(value => ({ value }), error => ({ error }));
  await flushEventLoop();
  assert.equal(f.snapshots.length, before);
  assert.equal(f.lists.length, 0);
  assert.equal(rt.endSessionChange(token), true);
  await untilDone(() => f.processes.at(-1).written.some(value => value.type === 'prompt' && value.message.includes('锁期间来的话')), 'release did not deliver queued group message');
  assert.equal(f.snapshots.at(-1).agents, '放锁前家里改了');
  const proc = f.processes.at(-1);
  proc.say(f.piRpc.messageEnd('收到')); proc.say(f.piRpc.agentSettled());
  assert.ifError((await reply).error);
});

test('CAS遇另一台先写：按真实旧B期望送，再取新家一次后留冲突', async t => {
  const f = await syncFixture(t, 'member', 1);
  await f.baseline('AGENTS.md', '共同旧版');
  const base = (await f.get('AGENTS.md')).entry.sha256;
  f.local('AGENTS.md', '本机新版');
  const write = f.mouseFiles.write.bind(f.mouseFiles);
  let expected;
  const intercept = t.mock.method(f.mouseFiles, 'write', async (mouse, changes, device) => {
    intercept.mock.restore();
    expected = changes[0].expectedSha256;
    await f.set('AGENTS.md', '另一台刚送过');
    return write(mouse, changes, device);
  });
  const bridge = f.target.ctx.homeBridge, request = bridge.requestData.bind(bridge);
  let listCalls = 0;
  t.mock.method(bridge, 'requestData', (...args) => {
    if (args[0] === 'GET' && args[1] === '/api/mouse-files/mouse-m') listCalls++;
    return request(...args);
  });
  assert.equal((await f.wake(0)).agents, '本机新版');
  assert.equal(expected, base);
  assert.equal(listCalls, 2);
  const home = await f.get('AGENTS.md'), state = await f.status();
  assert.equal(Buffer.from(home.content, 'base64').toString(), '另一台刚送过');
  assert.equal(state.conflicts[0].homeSha, home.entry.sha256);
  assert.equal(state.conflicts[0].path, 'AGENTS.md');
});
