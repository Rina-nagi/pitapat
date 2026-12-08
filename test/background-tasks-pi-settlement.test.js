const test = require('node:test');
const assert = require('node:assert');
const { piSetup, waitFor } = require('./BackgroundTaskFixture');
const { piRpc } = require('./fixtures/pi-fixture');
const PiBackgroundWake = require('../src/lib/pi-background-wake');

const wakeOf = rt => rt.queue.find(job => job.opts.caller === 'self-wake');
const promptRows = proc => proc.written
  .flatMap(chunk => chunk.split('\n')).filter(Boolean)
  .map(line => { try { return JSON.parse(line); } catch { return null; } })
  .filter(row => row && row.type === 'prompt');
// The ack pi sends when it has taken a prompt — the receipt the wake settles on.
const ackPrompt = (proc, index) => proc.say({ type: 'response', command: 'prompt', success: true,
  id: promptRows(proc)[index].id, data: { disposition: 'prompted' } });
const wakeOptions = rt => {
  const { source, caller, showReply } = wakeOf(rt).opts;
  return { source, caller, showReply };
};

test('扩展只报、不起：任务做完只报 started 和 finished，不替壳子叫一轮', async t => {
  const { rt, sent, tools } = piSetup(t);
  const running = (await tools.background_run.execute('a', { command: 'sleep 0.6; printf done', waitSeconds: 0 })).details;
  assert.equal(rt.backgroundTaskCount(), 1);
  await waitFor(() => rt.backgroundTaskCount() === 0);
  assert.deepEqual(sent, [], '扩展从不直接叫 pi 起一轮');
  assert.deepEqual(wakeOptions(rt), { source: 'background', caller: 'self-wake', showReply: true });
});

test('窗口空着时任务做完 ⇒ 叫醒那一轮排进队列，壳子写 prompt，回话照旧给她', async t => {
  const { rt, sent, procs, ready, prompts, tools } = piSetup(t);
  const launching = rt.send('PROMPT_launch', { source: 'dm', caller: 'dm' });
  ready();
  await waitFor(() => prompts().length === 1);
  const task = (await tools.background_run.execute('a', { command: 'sleep 30', waitSeconds: 0 })).details;
  procs[0].say(piRpc.messageEnd('launched'));
  procs[0].say(piRpc.agentSettled());
  await launching;
  await waitFor(() => rt.state === 'idle');
  assert.equal(rt._backgroundWakePending, false, 'nothing is waiting while the launching turn is still open');
  await tools.background_stop.execute('stop-a', { taskId: task.id });
  await waitFor(() => prompts().length === 2);
  assert.equal(sent.length, 0);
  const prompt = prompts()[1];
  assert.match(prompt, /^Background tasks finished:\n/);
  assert.match(prompt, new RegExp(`${task.id} \\(unlabelled\\): stopped`));
  assert.doesNotMatch(prompt, /ended before a pi restart/);
  assert.match(prompt, /Read their final output with background_output, then keep working on the task they belong to/);
  const turn = rt.currentJob;
  assert.equal(turn.opts.source, 'background');
  assert.equal(turn.opts.caller, 'self-wake');
  assert.equal(turn.opts.showReply, true);
  procs[0].say(piRpc.messageEnd('done with the task'));
  procs[0].say(piRpc.agentSettled());
  await waitFor(() => !rt.currentJob);
  assert.equal(rt.state, 'idle');
});

test('正跑着一轮时做完 ⇒ 不并进这一轮，这一轮收住以后才排一轮叫醒', async t => {
  const { rt, ready, prompts, procs, tools } = piSetup(t);
  const working = rt.send('WORK', { source: 'dm', caller: 'dm' });
  ready();
  await waitFor(() => prompts().length === 1);
  const task = (await tools.background_run.execute('a', { command: 'sleep 0.1; printf done', waitSeconds: 0 })).details;
  await waitFor(() => wakeOf(rt));
  assert.equal(prompts().length, 1, '没有往正在跑的那一轮里塞东西');
  procs[0].say(piRpc.messageEnd('first answer'));
  procs[0].say(piRpc.agentSettled());
  await waitFor(() => prompts().length === 2);
  assert.match(prompts()[1], new RegExp(`Background tasks finished:\n${task.id}`));
  await working;
});

test('两个一起做完 ⇒ 排一轮、字里列全', async t => {
  const { rt, ready, prompts, procs, tools } = piSetup(t);
  const working = rt.send('WORK', { source: 'dm', caller: 'dm' });
  ready();
  await waitFor(() => prompts().length === 1);
  const first = (await tools.background_run.execute('a', { command: 'sleep 30', waitSeconds: 0 })).details;
  const second = (await tools.background_run.execute('b', { command: 'sleep 30', waitSeconds: 0 })).details;
  await tools.background_stop.execute('stop-a', { taskId: first.id });
  await tools.background_stop.execute('stop-b', { taskId: second.id });
  await waitFor(() => rt.backgroundTaskCount() === 0);
  assert.equal(rt.queue.filter(job => job.opts.caller === 'self-wake').length, 1, '只排一轮');
  procs[0].say(piRpc.messageEnd('first answer'));
  procs[0].say(piRpc.agentSettled());
  await waitFor(() => prompts().length === 2);
  assert.match(prompts()[1], new RegExp(first.id));
  assert.match(prompts()[1], new RegExp(second.id));
  await working;
});
test('叫醒那一轮已经写进 pi、模型报错 ⇒ 同一串不再发一遍', async t => {
  const { rt, ready, prompts, procs, tools } = piSetup(t);
  const opening = rt.send('PROMPT_open', { source: 'dm', caller: 'dm' });
  ready();
  await waitFor(() => prompts().length === 1);
  const task = (await tools.background_run.execute('a', { command: 'sleep 30', waitSeconds: 0 })).details;
  procs[0].say(piRpc.messageEnd('opened'));
  procs[0].say(piRpc.agentSettled());
  await opening;
  await waitFor(() => rt.state === 'idle');
  await tools.background_stop.execute('stop-a', { taskId: task.id });
  await waitFor(() => prompts().length === 2);
  ackPrompt(procs[0], 1);
  await new Promise(resolve => setTimeout(resolve, 20));
  procs[0].say(piRpc.messageEnd('', { stopReason: 'error', errorMessage: 'model fell over' }));
  procs[0].say(piRpc.agentSettled());
  await waitFor(() => !rt.currentJob);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(prompts().length, 2, 'pi 已经收到过那串字，报错不是重发的理由');
  assert.equal(rt._backgroundWakePending, false, '也没有再排一轮');
});

test('窗口被停掉 ⇒ 叫醒那一轮不把窗口拉起来', async t => {
  const { rt, procs, ready, prompts, tools } = piSetup(t);
  const opening = rt.send('PROMPT_open', { source: 'dm', caller: 'dm' });
  ready();
  await waitFor(() => prompts().length === 1);
  const task = (await tools.background_run.execute('a', { command: 'sleep 30', waitSeconds: 0 })).details;
  procs[0].say(piRpc.messageEnd('opened'));
  procs[0].say(piRpc.agentSettled());
  await opening;
  await waitFor(() => rt.state === 'idle');
  await tools.background_stop.execute('stop-a', { taskId: task.id });
  await waitFor(() => prompts().length === 2);
  rt.stop();
  const started = procs.length;
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(procs.length, started, '停掉的窗口没有被叫醒重新拉起');
  assert.equal(prompts().length, 2, '也没有再往任何进程写一遍');
});

test('排着的时候有一个被读到 ⇒ 开场的字里没有它', async t => {
  const { rt, ready, prompts, procs, tools } = piSetup(t);
  const openings = [];
  rt.on('delivery', event => { if (event.delivery === 'background') openings.push(event); });
  const working = rt.send('WORK', { source: 'dm', caller: 'dm' });
  ready();
  await waitFor(() => prompts().length === 1);
  const read = (await tools.background_run.execute('a', { command: 'sleep 30', waitSeconds: 0 })).details;
  const kept = (await tools.background_run.execute('b', { command: 'sleep 30', waitSeconds: 0 })).details;
  await tools.background_stop.execute('stop-a', { taskId: read.id });
  await tools.background_stop.execute('stop-b', { taskId: kept.id });
  await waitFor(() => wakeOf(rt));
  await tools.background_output.execute('read-b', { taskId: read.id });
  procs[0].say(piRpc.messageEnd('first answer'));
  procs[0].say(piRpc.agentSettled());
  await waitFor(() => prompts().length === 2);
  assert.match(prompts()[1], new RegExp(kept.id));
  assert.doesNotMatch(prompts()[1], new RegExp(read.id));
  ackPrompt(procs[0], 1);
  await waitFor(() => openings.length === 1);
  assert.match(openings[0].content, new RegExp(kept.id), '开场里是这一轮真正带的那些');
  assert.doesNotMatch(openings[0].content, new RegExp(read.id), '读到的那一条连开场里也没有');
  await working;
});

test('A 写进去、模型报错；B 在 A 期间排上、被 pi 拒写 ⇒ B 重排一张、A 不重报', async t => {
  const { rt, ready, prompts, procs, tools } = piSetup(t);
  const working = rt.send('WORK', { source: 'dm', caller: 'dm' });
  ready();
  await waitFor(() => prompts().length === 1);
  const a = (await tools.background_run.execute('a', { command: 'sleep 30', waitSeconds: 0 })).details;
  await tools.background_stop.execute('stop-a', { taskId: a.id });
  await waitFor(() => wakeOf(rt));

  procs[0].say(piRpc.messageEnd('work done'));
  procs[0].say(piRpc.agentSettled());
  await waitFor(() => prompts().length === 2);
  assert.match(prompts()[1], new RegExp(a.id));
  ackPrompt(procs[0], 1);

  const b = (await tools.background_run.execute('b', { command: 'sleep 30', waitSeconds: 0 })).details;
  await tools.background_stop.execute('stop-b', { taskId: b.id });
  await waitFor(() => wakeOf(rt));

  procs[0].say(piRpc.messageEnd('', { stopReason: 'error', errorMessage: 'model blew up' }));
  procs[0].say(piRpc.agentSettled());
  await waitFor(() => prompts().length === 3);
  assert.match(prompts()[2], new RegExp(b.id), 'B 排上的这一张轮到它了');
  const second = promptRows(procs[0]).at(-1);
  procs[0].say({ type: 'response', command: 'prompt', success: false, id: second.id, error: 'denied' });

  await waitFor(() => prompts().length === 4);
  assert.match(prompts()[3], new RegExp(b.id), 'B 被拒写以后重排了一张');
  assert.equal(prompts().filter(text => text.includes(a.id)).length, 1, 'A 写进去过，模型报错也不重报');
  await working;
});

test('普通写入Error不冒充Hook已处理记号，后台完成通知仍重递', async () => {
  const runtime = { cfg: { runner: 'pi' }, queue: [], proc: {} };
  const delivered = [];
  const wake = new PiBackgroundWake(runtime, { deliver(text, options) {
    delivered.push(options.composeMessage());
    if (delivered.length === 1) {
      const error = new Error('ordinary write failure');
      options.onPromptWritten('window', error);
      return Promise.reject(error);
    }
    options.onPromptWritten('window', null);
    return Promise.resolve();
  } });
  wake.finished({ taskId: 'ordinary-error', status: 'completed' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0], delivered[1]);
});

test('Pi 拒收这一轮的 prompt ⇒ 那批任务回队列、再递一遍（不丢在队列外）', async t => {
  const { rt, ready, prompts, procs, tools } = piSetup(t);
  const working = rt.send('WORK', { source: 'dm', caller: 'dm' });
  ready();
  await waitFor(() => prompts().length === 1);
  const task = (await tools.background_run.execute('a', { command: 'sleep 30', waitSeconds: 0 })).details;
  await tools.background_stop.execute('stop-a', { taskId: task.id });
  procs[0].say(piRpc.messageEnd('first answer'));
  procs[0].say(piRpc.agentSettled());
  await waitFor(() => prompts().length === 2);
  assert.match(prompts()[1], new RegExp(task.id));
  const wakeRow = promptRows(procs[0]).at(-1);
  procs[0].say({ type: 'response', command: 'prompt', success: false, id: wakeRow.id, error: 'denied' });
  await waitFor(() => prompts().length === 3);
  assert.match(prompts()[2], new RegExp(task.id), '同一批任务被重新递进来，没有丢');
  await working;
});
