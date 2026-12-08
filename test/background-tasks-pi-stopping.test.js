const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { piSetup, waitFor } = require('./BackgroundTaskFixture');
const { piRpc } = require('./fixtures/pi-fixture');

const wakes = rt => rt.queue.filter(job => job.opts.caller === 'self-wake');

test('Pi 正跑着一轮时两个任务一起停 ⇒ 只排一轮叫醒，字里列全，不塞进那一轮', async t => {
  const { rt, ready, prompts, procs, sent, tools } = piSetup(t);
  const working = rt.send('WORK', { source: 'dm', caller: 'dm' });
  ready();
  await waitFor(() => prompts().length === 1);
  const first = (await tools.background_run.execute('a', { command: 'sleep 30', waitSeconds: 0 })).details;
  const second = (await tools.background_run.execute('b', { command: 'sleep 30', waitSeconds: 0 })).details;
  const finished = [];
  rt.on('background-task', event => {
    if (event.action === 'finished') finished.push([event.taskId, event.status]);
  });
  await tools.background_stop.execute('stop-a', { taskId: first.id });
  await tools.background_stop.execute('stop-b', { taskId: second.id });
  await waitFor(() => rt.backgroundTaskCount() === 0);
  assert.deepEqual(finished.map(row => row[0]).sort(), [first.id, second.id].sort(), '每个任务只有一条结束');
  assert.deepEqual(finished.map(row => row[1]), ['stopped', 'stopped']);
  assert.equal(wakes(rt).length, 1, '两个结束并成一轮');
  assert.equal(prompts().length, 1, '没有往正在跑的那一轮里塞东西');
  procs[0].say(piRpc.messageEnd('first answer'));
  procs[0].say(piRpc.agentSettled());
  await working;
  await waitFor(() => prompts().length === 2);
  assert.match(prompts()[1], new RegExp(first.id));
  assert.match(prompts()[1], new RegExp(second.id));
  assert.equal(sent.length, 0, '扩展从不自己叫 pi 起一轮');
});

test('Pi 关窗时停掉在跑的任务、账本清干净，旧 id 不留着', async t => {
  const { directory, events, handlers, tools } = piSetup(t);
  const completed = (await tools.background_run.execute('short', { command: 'printf done', waitSeconds: process.platform === 'win32' ? 10 : 1 })).details;
  const running = (await tools.background_run.execute('long', { command: 'sleep 30', waitSeconds: 0 })).details;
  await handlers.session_shutdown();
  assert.equal(events.filter(event => event.action === 'finished' && event.taskId === running.id).length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'tasks.json'))).tasks, []);
  handlers.session_start({}, { cwd: directory, isIdle: () => false, ui: { notify() {} } });
  await assert.rejects(tools.background_output.execute('old', { taskId: completed.id }), /unknown background task/);
});

test('窗口正在拆掉时结束的任务不排叫醒：杀掉那一侧自己会说清掉几个', async t => {
  const { rt, ready, tools, prompts } = piSetup(t);
  const working = rt.send('WORK', { source: 'dm', caller: 'dm' }).catch(() => {});
  ready();
  await waitFor(() => prompts().length === 1);
  const running = (await tools.background_run.execute('long', { command: 'sleep 30', waitSeconds: 0 })).details;
  const finished = [];
  rt.on('background-task', event => { if (event.action === 'finished') finished.push([event.taskId, event.status]); });
  rt._killAndRestart('no output for 10min', { watchdog: { minutes: 10, backgroundTasks: 1, late: true } });
  assert.deepEqual(finished, [[running.id, 'stopped']]);
  assert.equal(wakes(rt).length, 0, '拆窗那一侧的话已经交代过，不再另起一轮');
  await working;
});
