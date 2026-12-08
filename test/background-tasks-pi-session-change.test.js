'use strict';

const { assert, path, test } = require('./routes-helpers.cjs');
const { piRpc } = require('./fixtures/pi-fixture');
const { piSetup, waitFor } = require('./BackgroundTaskFixture');

const WAKE_HEAD = 'Background tasks finished:';
const piBackground = (type, task) => ({ type: 'extension_ui_request', method: 'notify',
  message: `mousecrew-background:${JSON.stringify({ type, task })}` });

const promptsOf = proc => proc.written
  .flatMap(chunk => chunk.split('\n')).filter(Boolean)
  .map(line => { try { return JSON.parse(line); } catch { return null; } })
  .filter(row => row && row.type === 'prompt').map(row => row.message);

async function openTurn(h, prompt) {
  const pending = h.rt.send(prompt, { source: 'dm', caller: 'dm' });
  h.ready();
  await waitFor(() => h.prompts().some(text => text.includes(prompt)));
  return { pending };
}

async function settle(proc, reply) {
  proc.say(piRpc.messageEnd(reply));
  proc.say(piRpc.agentSettled());
}

// A background task that really ends through the extension's own manager: only that
// makes the completion path run, the same way it runs in a pi window.
async function runTask(h) {
  const task = (await h.tools.background_run.execute('a', { command: 'sleep 30', waitSeconds: 0 })).details;
  return {
    stop: async () => {
      await h.tools.background_stop.execute(`stop-${task.id}`, { taskId: task.id });
      await waitFor(() => h.rt.backgroundTaskCount() === 0);
    },
    id: task.id,
    logPath: path.join(h.directory, 'logs', `${task.id}.log`),
  };
}

async function wakeInNewSession(t, h, token) {
  const before = h.procs.length;
  assert.notEqual(h.rt.newSession(token).previous, undefined, 'the old session is archived');
  assert.equal(h.rt.endSessionChange(token), true, 'the session change ends');
  await waitFor(() => h.procs.length > before);
  const fresh = h.procs.at(-1);
  h.ready();
  await waitFor(() => promptsOf(fresh).some(text => text.includes(WAKE_HEAD)));
  const wake = promptsOf(fresh).find(text => text.includes(WAKE_HEAD));
  assert.match(wake, /background_output no longer has it/, 'it says how to read a task the restart took away');
  assert.ok(wake.includes(path.join(h.directory, 'logs')), 'the log path is named, so it can still be read');
  return wake;
}

// ① 换窗那句和任务做完同一秒：窗口空着，锁先拿住，完成先到，换窗那句还没写。
test('a pi completion that lands while the wash line is still unwritten never inserts a turn', async t => {
  const h = piSetup(t, { extensionWritesPrompts: true });
  const { pending: opening } = await openTurn(h, 'PROMPT_open');
  await settle(h.procs.at(-1), 'opened');
  await opening;

  const token = h.rt.beginSessionChange();
  assert.ok(token, 'the session change takes the lock');
  const proc = h.procs.at(-1);
  const task = await runTask(h);
  await task.stop();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(promptsOf(proc), ['PROMPT_open'],
    'nothing grabbed a turn of its own between the completion and the wash line');

  const wash = h.rt.send('PROMPT_wash', { source: 'background', caller: 'wash', showReply: true, sessionChangeToken: token });
  await waitFor(() => promptsOf(proc).some(text => text.includes('PROMPT_wash')));
  assert.equal(promptsOf(proc).filter(text => text.includes(WAKE_HEAD)).length, 0,
    'the wash turn was not preceded by a turn the queue did not write');
  await settle(proc, 'wash done');
  await wash;

  const wake = await wakeInNewSession(t, h, token);
  assert.match(wake, new RegExp(task.id));
});

// ② 换窗那句已经写进 pi、pi 还没开始这一轮：这一刻任务做完，扩展会觉得窗口空着，
//    要是它自己起一轮，换窗那句就卡在 prompt 里等不到这一轮结束。等这一轮真收住再排叫醒。
test('a pi completion right after the wash line is written, before pi starts that turn, is neither inserted nor appended', async t => {
  const h = piSetup(t, { idleFromPi: true });
  const { pending: opening } = await openTurn(h, 'PROMPT_open');
  await settle(h.procs.at(-1), 'opened');
  await opening;

  const proc = h.procs.at(-1);
  const token = h.rt.beginSessionChange();
  assert.ok(token, 'the session change takes the lock');
  const wash = h.rt.send('PROMPT_wash', { source: 'background', caller: 'wash', showReply: true, sessionChangeToken: token });
  await waitFor(() => promptsOf(proc).some(text => text.includes('PROMPT_wash')));
  const washRow = proc.written.flatMap(chunk => chunk.split('\n')).filter(Boolean)
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(row => row && row.type === 'prompt' && String(row.message).includes('PROMPT_wash')).at(-1);
  assert.ok(washRow, 'the wash line reached pi');
  assert.equal(h.context.isIdle(), true, 'pi has not started that turn, so the extension sees an idle window');

  const task = await runTask(h);
  await task.stop();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(h.sent.length, 0, 'no turn was started from the extension side');
  assert.deepEqual(promptsOf(proc), ['PROMPT_open', 'PROMPT_wash'],
    'the completion neither grabbed a turn of its own nor was appended to the wash prompt');

  proc.say({ type: 'response', command: 'prompt', id: washRow.id, success: true });
  proc.say({ type: 'agent_start' });
  await settle(proc, 'wash done');
  await wash;
  h.handlers.agent_before_settle?.({ outcome: 'completed' }, h.context);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(promptsOf(proc), ['PROMPT_open', 'PROMPT_wash'],
    'the wash turn closed as it was; nothing was appended to keep it open');

  const wake = await wakeInNewSession(t, h, token);
  assert.match(wake, new RegExp(task.id), 'the wake waited for the session change and names the task');
});

// ③ 换窗那一轮正要收住时又有任务做完：这一轮照常收住，不被续上。
test('a pi completion as the wash turn is about to close never extends it', async t => {
  const h = piSetup(t, { extensionWritesPrompts: true });
  const { pending: opening } = await openTurn(h, 'PROMPT_open');
  await settle(h.procs.at(-1), 'opened');
  await opening;

  const token = h.rt.beginSessionChange();
  assert.ok(token, 'the session change takes the lock');
  const proc = h.procs.at(-1);
  const task = await runTask(h);
  const wash = h.rt.send('PROMPT_wash', { source: 'background', caller: 'wash', showReply: true, sessionChangeToken: token });
  await waitFor(() => promptsOf(proc).some(text => text.includes('PROMPT_wash')));

  await task.stop();
  h.handlers.agent_before_settle?.({ outcome: 'completed' }, h.context);
  await settle(proc, 'wash done');
  await wash;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(promptsOf(proc), ['PROMPT_open', 'PROMPT_wash'],
    'the turn that was about to close closed; nothing was appended to it');
  assert.equal(h.rt._activeTurn(), null, 'the session change turn is over');

  await wakeInNewSession(t, h, token);
});