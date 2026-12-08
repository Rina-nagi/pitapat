'use strict';

const { test, assert, untilDone, flushEventLoop } = require('./routes-helpers.cjs');
const { syncFixture, holdFilesList } = require('./mouse-bodies-fixture.cjs');

async function execFixture(t) {
  const f = await syncFixture(t, 'exec', 1);
  f.local('AGENTS.md', 'exec旧说明书');
  await f.set('AGENTS.md', 'exec旧说明书');
  assert.equal((await f.target.call('PUT', '/api/workspaces/sync-space/docs/agents', { content: 'exec旧说明书' })).status, 200);
  let baseline;
  const deadline = Date.now() + 3000;
  do {
    baseline = await f.status();
    if (baseline.lastSyncedAt) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  assert.ok(baseline.lastSyncedAt, '真实UI入口先建立B');
  assert.equal(f.runtime(0).runner.persistent, false);
  return f;
}

async function runExec(f, message) {
  const before = f.snapshots.length;
  const reply = f.runtime(0).send(message, { source: 'dm', caller: 'dm' });
  await untilDone(() => f.snapshots.length > before, 'exec命令没有启动');
  const snapshot = f.snapshots.at(-1), proc = f.processes.at(-1);
  assert.equal(proc.written.join(''), message);
  proc.stdout.write('命令已跑');
  proc.closeNow(0);
  assert.equal((await reply).text, '命令已跑');
  return snapshot;
}

test('exec每轮命令前都取：上一轮已跑过，家再改后下一轮spawn读到新版', async t => {
  const f = await execFixture(t);
  assert.equal((await runExec(f, '第一轮')).agents, 'exec旧说明书');
  await f.set('AGENTS.md', 'exec下一轮新版');
  assert.equal((await runExec(f, '第二轮')).agents, 'exec下一轮新版');
  assert.equal(f.snapshots.length, 2);
});

test('exec同步中排着的命令不先跑也不丢：对完原队列按顺序各跑一次', async t => {
  const f = await execFixture(t);
  await f.set('AGENTS.md', 'exec排队取到的新版');
  const hold = holdFilesList(t, f.mouseFiles);
  const first = f.runtime(0).send('排着的第一轮', { source: 'dm', caller: 'dm' }).then(value => ({ value }), error => ({ error }));
  const second = f.runtime(0).send('同步中来的第二轮', { source: 'dm', caller: 'dm' }).then(value => ({ value }), error => ({ error }));
  await flushEventLoop();
  assert.equal(f.snapshots.length, 0, '清单未回之前不能起exec命令');
  assert.equal(f.runtime(0).queue.length, 2);
  await hold.ready;
  hold.release();
  await untilDone(() => f.snapshots.length === 1, '同步完成没有接回排着的exec轮次');
  assert.equal(f.snapshots[0].agents, 'exec排队取到的新版');
  assert.equal(f.processes[0].written.join(''), '排着的第一轮');
  f.processes[0].closeNow(0);
  assert.ifError((await first).error);
  await untilDone(() => f.snapshots.length === 2, '第一轮结束没有继续第二轮');
  assert.equal(f.snapshots[1].agents, 'exec排队取到的新版');
  assert.equal(f.processes[1].written.join(''), '同步中来的第二轮');
  f.processes[1].closeNow(0);
  assert.ifError((await second).error);
  await flushEventLoop();
  assert.equal(f.snapshots.length, 2);
  assert.equal(f.runtime(0).queue.length, 0);
});
