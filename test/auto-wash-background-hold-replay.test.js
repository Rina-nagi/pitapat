'use strict';

const { EventEmitter, assert, boot, flushEventLoop, fs, normalizeAgent, os, path, test } = require('./routes-helpers.cjs');
const { createFakeProcess, piRpc } = require('./fixtures/pi-fixture');

const TASK_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SESSION = 'replay-session';
const ENTERED_AT = '2026-11-25T11:16:00.000Z';
const ENDED_AT = '2026-11-25T11:23:50.000Z';

const taskSignal = (type, status, extra = {}) => ({ type: 'extension_ui_request', method: 'notify',
  message: 'mousecrew-background:' + JSON.stringify({ type, task: {
    id: TASK_ID, status, startedAt: ENTERED_AT, endedAt: ENDED_AT, command: 'npm test', ...extra,
  } }) });
const piStats = tokens => ({ type: 'response', command: 'get_session_stats', success: true,
  data: { contextUsage: { tokens, contextWindow: 1000000 } } });
const piStop = () => ({ type: 'extension_ui_request', method: 'notify',
  message: 'mousecrew-wash-stop:' + JSON.stringify({ phase: 'stop', turnIndex: 1, session: SESSION }) });

async function bootWindow(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wash-replay-'));
  const raw = [{
    id: 'w', transport: 'local', runner: 'pi', workDir: root,
    autoWash: { enabled: true, by: 'tokens', limit: 200000 },
    pi: { provider: 'provider-a', model: 'k3', sessionDir: path.join(root, 'sessions'), extensions: [], args: [] },
  }];
  const telegram = new EventEmitter();
  telegram.send = async () => true;
  const { call, ctx, base } = await boot(t, raw.map(normalizeAgent), {}, raw, {
    telegram, phonePush: { notify: async () => {} }, kimiQuota: { get: () => Promise.resolve(null) },
  });
  const sessionDir = path.join(root, 'sessions');
  const sessionFile = path.join(sessionDir, `${SESSION}.jsonl`);
  const procs = [];
  ctx.manager.deps.spawn = (_command, args) => {
    const proc = createFakeProcess({ onKill: p => p.closeNow(143, 'SIGTERM') });
    if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
      process.nextTick(() => {
        proc.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
        proc.emit('close', 0, null);
      });
      return proc;
    }
    procs.push(proc);
    return proc;
  };
  const washes = [];
  ctx.manager.on('wash', event => washes.push(event));
  const prompts = proc => proc.written
    .flatMap(chunk => chunk.split('\n')).filter(Boolean)
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(row => row && row.type === 'prompt');
  const stopPaths = path.join(root, '.mousecrew', 'wash-stop', 'w');
  // What kit/pi/washStop.ts looks at: the gate for this session, or a line this
  // session's context usage has reached.
  const read = name => {
    try { return JSON.parse(fs.readFileSync(path.join(stopPaths, name), 'utf8')); } catch { return null; }
  };
  const stopArmed = (tokens = 0) => {
    const gate = read('gate.json'); if (gate?.session === SESSION) return true;
    const line = read('line.json');
    return line?.session === SESSION && line.tokens > 0 && tokens >= line.tokens;
  };
  // The wash reads the previous session's own transcript; the fake pi never writes one.
  const writeSessionFile = () => {
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(sessionFile, [
      JSON.stringify({ type: 'session', id: SESSION }),
      JSON.stringify({ type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } }),
      JSON.stringify({ type: 'message', id: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }),
    ].join('\n') + '\n');
  };
  return { call, ctx, base, procs, washes, prompts, stopArmed, writeSessionFile, sessionFile };
}

async function until(check, what) {
  for (let i = 0; i < 600; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`${what} did not happen`);
}

// One model call. Its `turn_end` is where kit/pi/washStop.ts looks at gate.json and
// line.json: when the window is armed it sends the stop and aborts the turn, so the
// call ends as an aborted error instead of the tool work the prompt asked for.
function modelCall(w, proc, step, tokens = 0) {
  proc.say(piRpc.turnEnd());
  if (w.stopArmed(tokens)) {
    proc.say(piStop());
    proc.say(piRpc.messageEnd('', { stopReason: 'error', errorMessage: 'This operation was aborted' }));
    proc.say(piRpc.agentSettled());
    return true;
  }
  const id = `step-${step}`;
  proc.say(piRpc.toolStart({ toolName: 'bash', toolCallId: id, args: { command: 'true' } }));
  proc.say(piRpc.toolEnd({ toolName: 'bash', toolCallId: id, result: { content: [{ type: 'text', text: 'ok' }] } }));
  return false;
}

// The switch's own turn asks the window to write the handoff; the file the prompt
// names is what the wash reads back.
function writeHandoff(w, proc) {
  const prompt = w.prompts(proc).filter(row => /存到 (\S+\.md)/.test(row.message)).at(-1);
  const handoffPath = prompt.message.match(/存到 (\S+\.md)/)[1];
  fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
  fs.writeFileSync(handoffPath, '# handoff\n\n## 正在做\nreplay\n');
  proc.say(piRpc.messageEnd('written'));
  proc.say(piRpc.agentSettled());
  return handoffPath;
}

test('a Pi window stopped at its line runs the notice turn whole, then switches once its task ends', async t => {
  const w = await bootWindow(t);
  const runtime = w.ctx.manager.runtime('w');
  const first = runtime.send('first', { source: 'dm' });
  await until(() => w.procs.length, 'window process');
  const proc = w.procs[0];
  proc.say(piRpc.getState({ sessionId: SESSION }));
  w.writeSessionFile();
  await until(() => w.prompts(proc).length === 1, 'the first prompt reaches the window');

  proc.say(taskSignal('started', 'running'));
  assert.equal(modelCall(w, proc, 1, 40000), false, 'well under the line the turn keeps going');
  proc.say(piStats(250000));
  await until(() => w.stopArmed(250000), 'the line is reached and the gate is armed');
  assert.equal(modelCall(w, proc, 2, 250000), true, 'the turn is stopped at the line');
  proc.say(piStats(250000));
  await first;

  await until(() => w.prompts(proc).length === 2, 'the notice turn starts');
  assert.match(w.prompts(proc)[1].message, /后台任务在跑/);
  for (let step = 3; step <= 5; step += 1) {
    assert.equal(modelCall(w, proc, step, 250000), false, `notice turn step ${step} runs to its own errand`);
  }
  proc.say(piRpc.messageEnd('notice done'));
  proc.say(piRpc.agentSettled());
  await until(() => runtime.state === 'idle' && !runtime.currentJob, 'the notice turn ends');
  assert.deepEqual(runtime.queue, []);

  runtime.send('group ping', { source: 'background', caller: 'group:bridge' }).catch(() => {});
  await until(() => runtime.queue.length === 1, 'the group message waits behind the stop');
  proc.say(taskSignal('finished', 'exited', { exitCode: 0 }));
  await until(() => runtime.backgroundTaskCount() === 0, 'the background task ends');
  await until(() => w.washes.some(event => event.phase === 'start'), 'the switch starts on its own');
  await flushEventLoop();
  assert.equal(w.prompts(proc).at(-1).message.includes('group ping'), false,
    'the queued message waits for the new session instead of the old one');

  writeHandoff(w, proc);
  await until(() => w.procs.length > 1, 'the new window starts');
  const fresh = w.procs[1];
  fresh.say(piRpc.getState({ sessionId: 'replay-session-2' }));
  await until(() => w.prompts(fresh).length >= 1, 'the new session gets its opening turn');
  fresh.say(piRpc.messageEnd('opened'));
  fresh.say(piRpc.agentSettled());
  await until(() => w.prompts(fresh).some(row => row.message.includes('group ping')),
    'the queued message lands in the new session');
  assert.equal(w.prompts(proc).some(row => row.message.includes('group ping')), false,
    'the old session never sees it');
  fresh.say(piRpc.messageEnd('answered'));
  fresh.say(piRpc.agentSettled());
  await until(() => w.prompts(fresh).some(row => row.message.includes(TASK_ID)),
    'the finished task is announced in the new session too');
  runtime.destroy();
});
test('a wash stopped by hand stays paused until an outside turn ends', async t => {
  const w = await bootWindow(t);
  const runtime = w.ctx.manager.runtime('w');
  t.after(() => { runtime.destroy(); for (const proc of w.procs) proc.closeNow(0); });
  const first = runtime.send('first', { source: 'dm' });
  await until(() => w.procs.length, 'window process');
  const proc = w.procs[0];
  proc.say(piRpc.getState({ sessionId: SESSION }));
  w.writeSessionFile();
  await until(() => w.prompts(proc).length === 1, 'the first prompt reaches the window');
  proc.say(piStats(250000));
  await until(() => w.stopArmed(250000), 'the line is reached and the gate is armed');
  assert.equal(modelCall(w, proc, 1, 250000), true, 'the turn is stopped at the line');
  proc.say(piStats(250000));
  await first;

  await until(() => w.prompts(proc).some(row => row.message.includes('要换新会话了')),
    'the handoff turn starts');
  // 人点停：abort 到 pi，那一轮以 This operation was aborted 收尾
  assert.equal(runtime.abort().ok, true);
  await until(() => proc.written.some(chunk => String(chunk).includes('"abort"')), 'the abort reaches pi');
  proc.say(piRpc.turnEnd());
  proc.say(piRpc.messageEnd(''));
  proc.say(piRpc.agentSettled());
  await until(() => w.washes.some(event => event.phase === 'skipped'), 'the stopped wash hands the attempt back');
  const skipped = w.washes.find(event => event.phase === 'skipped');
  assert.equal(skipped.reason, 'wash_interrupted');
  assert.equal(skipped.locked, undefined, 'a stopped turn is not a failure');

  await until(() => !runtime.sessionChangeActive, 'the stopped wash releases the lock');
  await flushEventLoop();
  assert.equal(w.washes.filter(event => event.phase === 'start').length, 1,
    'releasing the lock cannot restart a wash stopped by hand');
  assert.equal(w.prompts(proc).filter(row => /存到 (\S+\.md)/.test(row.message)).length, 1);
  const outside = runtime.send('outside group ping', { source: 'background', caller: 'group:bridge' });
  await until(() => w.prompts(proc).some(row => row.message.includes('outside group ping')),
    'the outside turn reaches the original session');
  assert.equal(w.washes.filter(event => event.phase === 'start').length, 1,
    'the outside turn must finish before washing again');
  proc.say(piRpc.messageEnd('outside answered'));
  proc.say(piRpc.agentSettled());
  await outside;
  await until(() => w.washes.filter(event => event.phase === 'start').length === 2,
    'the switch starts again after the outside turn ends');
  await until(() => w.prompts(proc).filter(row => /存到 (\S+\.md)/.test(row.message)).length === 2,
    'the second handoff turn');
  await new Promise(resolve => setTimeout(resolve, 10));
  writeHandoff(w, proc);
  await until(() => w.procs.length > 1, 'the new window starts after the retried switch');
});

test('a wash cut off by a requested restart hands the attempt back and the window switches again', async t => {
  const w = await bootWindow(t);
  const runtime = w.ctx.manager.runtime('w');
  t.after(() => { runtime.destroy(); for (const proc of w.procs) proc.closeNow(0); });
  const first = runtime.send('first', { source: 'dm' });
  await until(() => w.procs.length, 'window process');
  const proc = w.procs[0];
  proc.say(piRpc.getState({ sessionId: SESSION }));
  w.writeSessionFile();
  await until(() => w.prompts(proc).length === 1, 'the first prompt reaches the window');
  proc.say(piStats(250000));
  await until(() => w.stopArmed(250000), 'the line is reached and the gate is armed');
  assert.equal(modelCall(w, proc, 1, 250000), true, 'the turn is stopped at the line');
  proc.say(piStats(250000));
  await first;

  await until(() => w.prompts(proc).some(row => /存到 (\S+\.md)/.test(row.message)), 'the handoff turn starts');
  assert.equal(runtime.restart().ok, true);
  await until(() => w.washes.some(event => event.phase === 'skipped'), 'the restarted wash hands the attempt back');
  const skipped = w.washes.find(event => event.phase === 'skipped');
  assert.equal(skipped.locked, undefined, 'a restarted turnaround is not a failure');
  assert.equal(runtime.washLocked(), false, 'a restart does not lock the window');

  await until(() => w.procs.length > 1, 'the restarted window process');
  const fresh = w.procs[1];
  fresh.say(piRpc.getState({ sessionId: SESSION }));
  fresh.say(piStats(250000));
  await until(() => w.washes.filter(event => event.phase === 'start').length === 2,
    'the switch starts again after the restart');
  await until(() => w.prompts(fresh).some(row => /存到 (\S+\.md)/.test(row.message)),
    'the second handoff turn reaches the restarted window');
  writeHandoff(w, fresh);
  await until(() => w.washes.some(event => event.phase === 'done'), 'the retried switch completes');
});

test('a notice turn that stops its own task with background_stop switches as soon as it ends', async t => {
  const w = await bootWindow(t);
  const runtime = w.ctx.manager.runtime('w');
  t.after(() => { runtime.destroy(); for (const proc of w.procs) proc.closeNow(0); });
  const first = runtime.send('first', { source: 'dm' });
  await until(() => w.procs.length, 'window process');
  const proc = w.procs[0];
  proc.say(piRpc.getState({ sessionId: SESSION }));
  w.writeSessionFile();
  await until(() => w.prompts(proc).length === 1, 'the first prompt reaches the window');
  proc.say(taskSignal('started', 'running'));
  proc.say(piStats(250000));
  await until(() => w.stopArmed(250000), 'the line is reached and the gate is armed');
  assert.equal(modelCall(w, proc, 1, 250000), true, 'the turn is stopped at the line');
  proc.say(piStats(250000));
  await first;

  await until(() => w.prompts(proc).length === 2, 'the notice turn starts');
  assert.match(w.prompts(proc)[1].message, /后台任务在跑/);
  proc.say(piRpc.toolStart({ toolName: 'background_stop', toolCallId: 'stop-1', args: { taskId: TASK_ID } }));
  proc.say(piRpc.toolEnd({ toolName: 'background_stop', toolCallId: 'stop-1',
    result: { content: [{ type: 'text', text: 'stopped' }] } }));
  proc.say(taskSignal('finished', 'stopped'));
  proc.say(piRpc.messageEnd('stopped it'));
  proc.say(piRpc.agentSettled());
  await until(() => w.washes.some(event => event.phase === 'start'), 'the switch starts once the notice turn ends');
  await until(() => w.prompts(proc).some(row => /存到 (\S+\.md)/.test(row.message)), 'the handoff turn');
  writeHandoff(w, proc);
  await until(() => w.washes.some(event => event.phase === 'done'), 'the switch completes');
});

test('a window that already tried this session does not take the lock again when the change ends', async t => {
  const w = await bootWindow(t);
  const runtime = w.ctx.manager.runtime('w');
  t.after(() => { runtime.destroy(); for (const proc of w.procs) proc.closeNow(0); });
  const first = runtime.send('first', { source: 'dm' });
  await until(() => w.procs.length, 'window process');
  const proc = w.procs[0];
  proc.say(piRpc.getState({ sessionId: SESSION }));
  w.writeSessionFile();
  await until(() => w.prompts(proc).length === 1, 'the first prompt reaches the window');
  proc.say(piStats(250000));
  assert.equal(runtime._sessionLedger.markAutoWashAttempted(), true, 'this session already tried a wash');
  proc.say(piRpc.messageEnd('done'));
  proc.say(piRpc.agentSettled());
  await first;
  await until(() => runtime.state === 'idle', 'the window back to idle');
  assert.equal(runtime.washLocked(), false, 'nothing is locked');
  assert.equal(w.washes.filter(event => event.phase === 'start').length, 0, 'nothing switched yet');

  let changes = 0;
  const begin = runtime.beginSessionChange.bind(runtime);
  runtime.beginSessionChange = (...args) => {
    changes += 1;
    assert.ok(changes <= 2, `the window took the lock ${changes} times for a session that already tried`);
    return begin(...args);
  };
  runtime.emit('session-change:end');
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(changes, 0, `the window took the lock ${changes} times for a session that already tried`);
  assert.equal(w.washes.filter(event => event.phase === 'start').length, 0, 'still nothing switched');
});
