const test = require('node:test');
const assert = require('node:assert');
const { piSetup, waitFor } = require('./BackgroundTaskFixture');
const { piRpc } = require('./fixtures/pi-fixture');

const wake = rt => rt.queue.find(job => job.opts.caller === 'self-wake');

async function launchingTurn(t) {
  const fixture = piSetup(t);
  const launching = fixture.rt.send('WORK', { source: 'dm', caller: 'dm' });
  fixture.ready();
  await waitFor(() => fixture.prompts().length === 1);
  const end = () => {
    fixture.procs[0].say(piRpc.messageEnd('first answer'));
    fixture.procs[0].say(piRpc.agentSettled());
  };
  return { ...fixture, launching, end };
}

test('Pi 正跑着一轮时被 background_output 读到结束 ⇒ 排着的那一轮拿空、不起', async t => {
  const h = await launchingTurn(t);
  const task = (await h.tools.background_run.execute('start', { command: 'sleep 0.1; printf done', waitSeconds: 0 })).details;
  await waitFor(() => wake(h.rt));
  const read = (await h.tools.background_output.execute('read', { taskId: task.id })).details;
  assert.equal(read.status, 'exited');
  assert.match(read.output, /done/);
  h.end();
  await h.launching;
  await waitFor(() => !h.rt.currentJob);
  assert.equal(h.prompts().length, 1, '读过了就不再叫一轮');
  assert.equal(h.rt._backgroundWakePending, false, '排着的那一轮已经拿空、丢掉');
  assert.equal(h.rt.canArchive(), true, '没有叫醒挡着收会话');
});

test('Pi 用 background_list 把结束的任务算作读过 ⇒ 那一轮叫醒不剩任务、不起', async t => {
  const h = await launchingTurn(t);
  const task = (await h.tools.background_run.execute('start', { command: 'sleep 0.1; printf done', waitSeconds: 0 })).details;
  await waitFor(() => wake(h.rt));
  const rows = (await h.tools.background_list.execute('list', {})).details;
  assert.ok(rows.some(row => row.id === task.id && row.endedAt));
  h.end();
  await h.launching;
  await waitFor(() => !h.rt.currentJob);
  assert.equal(h.prompts().length, 1);
  assert.equal(h.rt._backgroundWakePending, false);
});

test('Pi 跑一条当场返回的短命令 ⇒ 自己叫的那一轮拿空、不起', async t => {
  const h = await launchingTurn(t);
  const task = (await h.tools.background_run.execute('short', { command: 'printf short', waitSeconds: process.platform === 'win32' ? 10 : 2 })).details;
  assert.equal(task.status, 'exited');
  assert.equal(h.rt._backgroundWakePending, true, '结束那一下先排了一轮');
  h.end();
  await h.launching;
  await waitFor(() => !h.rt.currentJob);
  await waitFor(() => h.rt._backgroundWakePending === false);
  assert.equal(h.prompts().length, 1, '短命令的结束没有再叫一轮');
  assert.equal(h.rt.canArchive(), true);
});
test('乱序①：叫醒那张排着时，模型在正在跑的那一轮里读到它 ⇒ 那张拿空、不起', async t => {
  const h = await launchingTurn(t);
  const task = (await h.tools.background_run.execute('a', { command: 'sleep 0.1; printf done', waitSeconds: 0 })).details;
  await waitFor(() => wake(h.rt));
  assert.equal(h.rt._backgroundWakePending, true, 'a wake is queued and waiting');
  const read = (await h.tools.background_output.execute('read', { taskId: task.id })).details;
  assert.match(read.output, /done/);
  assert.equal(h.rt._backgroundWakePending, true, 'the queue still holds the wake until it is picked up');
  h.end();
  await h.launching;
  await waitFor(() => !h.rt.currentJob);
  assert.equal(h.prompts().length, 1, 'the queued wake was emptied and never started');
});

test('乱序②：叫醒那一轮已经写进 pi，「读过了」才到 ⇒ 不撤、不补', async t => {
  const h = piSetup(t);
  const launching = h.rt.send('WORK', { source: 'dm', caller: 'dm' });
  h.ready();
  await waitFor(() => h.prompts().length === 1);
  const task = (await h.tools.background_run.execute('a', { command: 'sleep 30', waitSeconds: 0 })).details;
  await h.tools.background_stop.execute('stop-a', { taskId: task.id });
  h.procs[0].say(piRpc.messageEnd('first answer'));
  h.procs[0].say(piRpc.agentSettled());
  await launching;
  await waitFor(() => h.prompts().length === 2);
  const wakeTurn = h.rt.currentJob;
  const read = (await h.tools.background_output.execute('read', { taskId: task.id })).details;
  assert.equal(read.status, 'stopped');
  h.procs[0].say(piRpc.messageEnd('woke up, read it'));
  h.procs[0].say(piRpc.agentSettled());
  await waitFor(() => !h.rt.currentJob);
  assert.equal(wakeTurn.opts.caller, 'self-wake');
  assert.equal(h.prompts().length, 2, 'the turn already written into pi stayed and no second one was added');
  assert.equal(wake(h.rt), undefined);
});
