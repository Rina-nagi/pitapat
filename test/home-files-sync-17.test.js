'use strict';

const { test, assert, untilDone } = require('./routes-helpers.cjs');
const { syncFixture, holdFilesList } = require('./mouse-bodies-fixture.cjs');

test('登记的鼠同步后spawn同步抛：按现有起不来收尾，无无人接拒绝，下次仍先对', async t => {
  const f = await syncFixture(t, 'member', 1);
  const spawn = f.target.ctx.manager.deps.spawn;
  let calls = 0, failNext = false, failures = 0;
  t.mock.method(f.target.ctx.manager.deps, 'spawn', (...args) => {
    calls++;
    if (failNext) { failNext = false; failures++; throw new Error('fixture synchronous spawn failure'); }
    return spawn(...args);
  });
  await f.baseline('AGENTS.md', '抛错前旧版');
  assert.ok(calls > 0, '构造Runtime前注入的spawn已有真实调用正对照');
  await f.set('AGENTS.md', '本回家里新版');
  const rt = f.runtime(0), before = f.snapshots.length;
  failNext = true;
  const work = rt.send('这一轮起不来', { source: 'dm', caller: 'dm' }).then(value => ({ value }), error => ({ error }));
  await untilDone(() => rt.state === 'error', '同步后的spawn抛错没有落到起不来');
  assert.match((await work).error?.message || '', /fixture synchronous spawn failure/);
  assert.equal(failures, 1);
  assert.equal(rt.status().process.reason, 'error');
  assert.equal(f.snapshots.length, before);
  await f.set('AGENTS.md', '起不来后家里又改');
  assert.equal((await f.wake(0)).agents, '起不来后家里又改');
});

test('exec同步后spawn同步抛：本轮回错并记failed，下轮仍先取家再起', async t => {
  const f = await syncFixture(t, 'exec', 1);
  const spawn = f.target.ctx.manager.deps.spawn;
  let failNext = false, failures = 0;
  t.mock.method(f.target.ctx.manager.deps, 'spawn', (...args) => {
    if (failNext) { failNext = false; failures++; throw new Error('exec synchronous spawn failure'); }
    return spawn(...args);
  });
  f.local('AGENTS.md', 'exec旧版');
  await f.set('AGENTS.md', 'exec旧版');
  const rt = f.runtime(0), ended = [];
  rt.on('log', event => { if (event.kind === 'turn-end') ended.push(event.outcome); });
  const positive = rt.send('起得来的正对照', { source: 'dm', caller: 'dm' });
  await untilDone(() => f.snapshots.length === 1, '正对照没有起');
  f.processes[0].stdout.write('正对照结果');
  f.processes[0].closeNow(0);
  assert.equal((await positive).text, '正对照结果');
  await f.set('AGENTS.md', '失败这轮家里新版');
  failNext = true;
  let outcome;
  const failed = rt.send('本轮要回错', { source: 'dm', caller: 'dm' })
    .then(value => { outcome = { value }; }, error => { outcome = { error }; });
  await untilDone(() => outcome, 'exec同步spawn抛后本轮没有回错');
  await failed;
  assert.match(outcome.error?.message || '', /exec synchronous spawn failure/);
  assert.equal(failures, 1);
  assert.equal(rt.currentJob, null);
  assert.equal(rt.state, 'idle');
  assert.deepEqual(ended, ['finished', 'failed']);
  await f.set('AGENTS.md', '下一轮家里又改');
  const next = rt.send('下一轮', { source: 'dm', caller: 'dm' });
  await untilDone(() => f.snapshots.length === 2, '失败后下一轮卡住');
  assert.equal(f.snapshots[1].agents, '下一轮家里又改');
  f.processes[1].stdout.write('下一轮结果');
  f.processes[1].closeNow(0);
  assert.equal((await next).text, '下一轮结果');
  assert.deepEqual(ended, ['finished', 'failed', 'finished']);
});

test('exec 同步后第一轮启动抛错，早已排队的第二轮重新同步再起', async t => {
  const f = await syncFixture(t, 'exec', 1);
  const spawn = f.target.ctx.manager.deps.spawn;
  const copies = [], endings = [];
  let holdNext;
  t.mock.method(f.target.ctx.manager.deps, 'spawn', (...args) => {
    copies.push(f.read('AGENTS.md'));
    if (copies.length === 1) {
      holdNext = holdFilesList(t, f.mouseFiles);
      throw new Error('queued exec fixture spawn failure');
    }
    return spawn(...args);
  });
  const rt = f.runtime(0), opts = { source: 'dm', caller: 'dm' };
  rt.on('log', event => { if (event.kind === 'turn-end') endings.push(event.outcome); });
  await f.set('AGENTS.md', '第一轮家版');
  const holdFirst = holdFilesList(t, f.mouseFiles);
  let result;
  void rt.send('已经在等同步的第一轮', opts).then(value => { result = { value }; }, error => { result = { error }; });
  await holdFirst.ready;
  const second = rt.send('第一轮尚未启动就排好的第二轮', opts).then(value => ({ value }), error => ({ error }));
  assert.equal(rt.queue.length, 2);
  assert.deepEqual(copies, []);
  holdFirst.release();
  await untilDone(() => result, '第一轮没有回错');
  assert.match(result.error?.message || '', /queued exec fixture spawn failure/);
  assert.deepEqual(endings, ['failed']);
  assert.deepEqual(copies, ['第一轮家版']);
  assert.equal(rt.state, 'idle');
  await holdNext.ready;
  await f.set('AGENTS.md', '第二轮家版');
  holdNext.release();
  await untilDone(() => f.snapshots.length === 1, '第一轮报错后，已排队的第二轮没续起来');
  assert.deepEqual(copies, ['第一轮家版', '第二轮家版']);
  assert.equal(f.processes[0].written.join(''), '第一轮尚未启动就排好的第二轮');
  f.processes[0].stdout.write('第二轮结束');
  f.processes[0].closeNow(0);
  assert.equal((await second).value?.text, '第二轮结束');
  assert.deepEqual(endings, ['failed', 'finished']);
});
