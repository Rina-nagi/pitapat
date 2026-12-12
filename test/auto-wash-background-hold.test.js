'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AutoWashScheduler = require('../src/lib/auto-wash-scheduler');
const PiBackgroundWake = require('../src/lib/pi-background-wake');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { BACKGROUND_HOLD_CALLER } = require('../src/lib/session-change-lock');
const { createFakeProcess } = require('./fixtures/pi-fixture');

const tick = () => new Promise(resolve => setImmediate(resolve));
const task = (taskId, extra = {}) => ({
  taskId, kind: 'bash', description: `run ${taskId}`, startedAt: '2026-11-23T13:05:00.000Z', ...extra,
});

function harness({ tokens = 310000, tasks = [task('a1')], runner = 'claude' } = {}) {
  const sent = [];
  const runtime = {
    cfg: { runner, transport: 'local', acp: { provider: 'kiro' }, autoWash: { enabled: true, by: 'tokens', limit: 300000 } },
    state: 'idle', sessionId: 'session-a', localSessionId: 'local-a',
    sessions: [{ localSessionId: 'local-a', autoWashAttempted: false }],
    tasks,
    currentSessionHasContent: () => true,
    backgroundTaskCount: () => runtime.tasks.length,
    canArchive: ({ backgroundTasks = true } = {}) => runtime.otherHold !== true
      && (!backgroundTasks || runtime.tasks.length === 0),
    readBackgroundTasks: () => ({ sessionId: 'local-a', tasks: runtime.tasks }),
    washLocked: () => false,
    status: () => ({ context: { tokens: runtime.tokens, window: 1000000 } }),
    tokens,
  };
  const manager = {
    instances: new Map([['w', runtime]]),
    _handoffPrewrites: new Map(),
    _compactionReserveTokens: () => 0,
    said: [],
    _say(level, message) { this.said.push([level, message]); },
    emit() {},
    next: 'written',
    sendBackgroundMessage(id, message, options) {
      const outcome = this.next;
      this.next = 'written';
      if (outcome === 'fail') return Promise.reject(new Error('window gone'));
      sent.push({ id, message, options });
      if (outcome === 'deferred') {
        return new Promise(resolve => {
          this.deferred = () => { options.onPromptWritten(id); resolve(); };
        });
      }
      if (outcome === 'written') options.onPromptWritten(id);
      return Promise.resolve();
    },
  };
  const scheduler = new AutoWashScheduler(manager);
  const run = async () => { scheduler.schedule('w', runtime); await tick(); await tick(); };
  return { runtime, manager, sent, run };
}

for (const [runner, stopTool, queuesWake] of [
  ['pi', 'background_stop', true], ['acp', 'background_stop', true],
  ['claude', 'TaskStop', false], ['exec', '', false],
]) {
  test(`后台提示：${runner}换窗被挡和完成叫醒只点手上真有的工具`, async () => {
    const w = harness({ runner, tasks: stopTool ? [task('a1')] : [] });
    await w.run();
    assert.equal(w.sent.length, stopTool ? 1 : 0);
    if (stopTool) {
      assert.equal(w.sent[0].message.includes(`用 ${stopTool} 停掉`), true);
      assert.equal(w.sent[0].message.includes(stopTool === 'TaskStop' ? 'background_stop' : 'TaskStop'), false);
    }
    const sent = [];
    const wake = new PiBackgroundWake({ cfg: { runner }, queue: [], send: text => {
      sent.push(text); return Promise.resolve();
    } });
    wake.finished({ taskId: '12345678-1234-1234-1234-123456789abc', status: 'completed' });
    assert.equal(sent.length, queuesWake ? 1 : 0);
    if (queuesWake) assert.match(sent[0], /Read their final output with background_output/);
  });
}

test('a window over its switch line that is held only by background tasks is told once, with the tasks listed', async () => {
  const w = harness({ tasks: [task('a1', { description: 'npm test   --all' }), task('b2', { kind: 'agent', description: '' })] });
  await w.run();
  assert.equal(w.sent.length, 1);
  const [{ id, message, options }] = w.sent;
  assert.equal(id, 'w');
  assert.equal(options.showReply, true);
  assert.equal(options.caller, BACKGROUND_HOLD_CALLER);
  assert.equal(BACKGROUND_HOLD_CALLER, 'auto-wash:background-hold');
  assert.match(message, /^【App 的提醒，不是她说的话】/);
  assert.match(message, /还有 2 个后台任务在跑/);
  assert.match(message, /- npm test --all（bash，任务号 a1，\d\d:\d\d 起）/);
  assert.match(message, /- 没写说明（agent，任务号 b2，\d\d:\d\d 起）/);
  assert.match(message, /不要的现在用 TaskStop 停掉/);

  w.runtime.state = 'busy';
  await w.run();
  w.runtime.state = 'idle';
  await w.run();
  await w.run();
  assert.equal(w.sent.length, 1, 'the same set of tasks is not announced again');
});

test('a newly started task while still held is announced again with everything still running', async () => {
  const w = harness();
  await w.run();
  w.runtime.tasks = [...w.runtime.tasks, task('c3')];
  await w.run();
  assert.equal(w.sent.length, 2);
  assert.match(w.sent[1].message, /还有 2 个后台任务在跑/);
  assert.match(w.sent[1].message, /任务号 a1/);
  assert.match(w.sent[1].message, /任务号 c3/);

  w.runtime.tasks = [task('c3')];
  await w.run();
  assert.equal(w.sent.length, 2, 'stopping one of them is not a new hold');
});

test('after the hold clears, the next hold on new tasks is announced', async () => {
  const w = harness({ tokens: 100000 });
  await w.run();
  assert.equal(w.sent.length, 0, 'below the line nobody is told');
  w.runtime.tokens = 310000;
  await w.run();
  assert.equal(w.sent.length, 1);

  w.runtime.tasks = [];
  w.runtime.tokens = 100000;
  await w.run();
  w.runtime.tasks = [task('a1')];
  w.runtime.tokens = 310000;
  await w.run();
  assert.equal(w.sent.length, 2, 'the earlier notice is forgotten once the window was free to switch');
  assert.match(w.sent[1].message, /任务号 a1/);
});

test('busy windows, windows also held by something else, and windows with auto switching off are not told', async () => {
  const busy = harness();
  busy.runtime.state = 'busy';
  await busy.run();
  assert.equal(busy.sent.length, 0);

  const other = harness();
  other.runtime.otherHold = true;
  await other.run();
  assert.equal(other.sent.length, 0, 'tasks plus another hold: the other hold decides');
  other.runtime.otherHold = false;
  await other.run();
  assert.equal(other.sent.length, 1, 'once only the tasks hold, the window is told');

  const off = harness();
  off.runtime.cfg = { ...off.runtime.cfg, autoWash: { enabled: false, by: 'tokens', limit: 300000 } };
  await off.run();
  assert.equal(off.sent.length, 0);

  const staleLock = harness({ tokens: 100000 });
  staleLock.runtime.cfg = { ...staleLock.runtime.cfg, autoWash: { enabled: false, by: 'tokens', limit: 300000 } };
  staleLock.runtime.washLocked = () => true;
  await staleLock.run();
  assert.equal(staleLock.sent.length, 0, 'a leftover failure lock does not speak for a switched-off rule');
});

test('a window locked after a failed switch is told while its one automatic retry is still owed', async () => {
  const w = harness({ tokens: 100000 });
  w.runtime.washLocked = () => true;
  await w.run();
  assert.equal(w.sent.length, 1);

  const spent = harness({ tokens: 310000 });
  spent.runtime.washLocked = () => true;
  spent.runtime.sessions[0].autoWashAttempted = true;
  await spent.run();
  assert.equal(spent.sent.length, 0, 'no switch is coming, so there is nothing to wait for');
});

test('a message that joins while the notice is being written counts as told with it', async () => {
  const w = harness();
  w.runtime.washStopPending = () => true;
  w.runtime.queue = [];
  w.manager.next = 'deferred';
  await w.run();
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].message, /还有 1 个后台任务在跑/);

  const hers = { message: 'her message', opts: { source: 'dm', caller: 'dm' } };
  w.runtime.queue.push(hers);
  await w.run();
  assert.equal(w.sent.length, 1, 'the notice in flight is not duplicated while unconfirmed');

  w.manager.deferred();
  await w.run();
  await w.run();
  assert.equal(w.sent.length, 1,
    'the message already queued when the notice landed in the window was told about in it');

  w.runtime.queue.push({ message: 'her second message', opts: { source: 'dm', caller: 'dm' } });
  await w.run();
  await w.run();
  assert.equal(w.sent.length, 2, 'a message that arrives after that confirmation is reminded');
  assert.match(w.sent[1].message, /现在排着 2 份/);
});

test('a notice that failed or was never written into the window is tried again on the next check', async () => {
  const w = harness();
  w.manager.next = 'fail';
  await w.run();
  assert.equal(w.sent.length, 0);
  assert.match(w.manager.said.at(-1)[1], /background hold notice failed: window gone/);
  await w.run();
  assert.equal(w.sent.length, 1);

  const queued = harness();
  queued.manager.next = 'unwritten';
  await queued.run();
  assert.equal(queued.sent.length, 1);
  assert.match(queued.manager.said.at(-1)[1], /background hold notice failed: the turn ended before the notice was written/);
  await queued.run();
  assert.equal(queued.sent.length, 2, 'only a notice written into the window counts as told');
  await queued.run();
  assert.equal(queued.sent.length, 2);
});

const quiet = { get: async () => null };
const PI = { runner: 'pi', pi: { provider: 'provider-a', model: 'model-a', extensions: [], args: [] } };
const TASK_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const OTHER_TASK_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const piTask = (type, id = TASK_ID) => ({ type: 'extension_ui_request', method: 'notify',
  message: 'mousecrew-background:' + JSON.stringify(type === 'started'
    ? { type, task: { id, status: 'running' } }
    : { type, task: { id, status: 'exited', exitCode: 0 } }) });
const piStats = tokens => ({ type: 'response', command: 'get_session_stats', success: true,
  data: { contextUsage: { tokens, contextWindow: 1048576 } } });
const piPrompts = proc => proc.written.join('').split('\n').filter(Boolean)
  .map(line => JSON.parse(line)).filter(row => row.type === 'prompt');

function liveWindow(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-bg-hold-'));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'held', transport: 'local', runner: 'claude', model: 'opus', workDir: root,
    claudeHome: path.join(root, 'claude-home'), permissions: 'never', localMcp: false, kimiCu: false,
    autoWash: { enabled: true, by: 'tokens', limit: 200000 }, ...overrides,
  });
  const manager = new AgentManager([cfg], { dataDir: root, kimiQuota: quiet, codexQuota: quiet,
    spawn: () => { const proc = createFakeProcess(); procs.push(proc); return proc; } });
  const runtime = manager.runtime('held');
  const events = [];
  manager.on('wash', event => events.push(event));
  t.after(() => { manager.destroyAll(); fs.rmSync(root, { recursive: true, force: true }); });
  return { procs, manager, runtime, events };
}

async function piTurnWithTask(w) {
  const first = w.runtime.send('first', { source: 'dm' });
  const proc = w.procs[0];
  proc.say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-a', isStreaming: false } });
  await tick();
  proc.say(piTask('started'));
  return { first, proc };
}

test('a Claude window locked after a failed switch gets the notice into a turn, other background work stays held', async t => {
  const w = liveWindow(t);
  const first = w.runtime.send('first', { source: 'dm' });
  const proc = w.procs[0];
  proc.say({ type: 'system', subtype: 'init', session_id: 'original' });
  await tick();
  proc.say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-a', task_type: 'local_bash' }] });
  assert.equal(w.runtime.markWashFailure({
    reason: 'prewrite_failed', detail: null, at: '2026-11-23T00:00:00.000Z', current: 10, limit: 20, by: 'tokens',
  }), true);
  w.runtime.send('group ping', { source: 'background', caller: 'group:bridge' }).catch(() => {});
  proc.say({ type: 'result', result: 'done', session_id: 'original' });
  await first;
  await tick();
  await tick();

  assert.equal(w.runtime.currentJob?.opts.caller, BACKGROUND_HOLD_CALLER, 'the notice turn started under the lock');
  assert.ok(proc.written.join('').includes('任务号 task-a'), 'the notice was written into the window');
  assert.deepEqual(w.runtime.queue.map(job => job.message), ['group ping'], 'the lock still holds other background work');
  assert.equal(w.events.length, 0);
  proc.say({ type: 'result', result: 'keeping task-a', session_id: 'original' });
  await tick();
  await tick();
  assert.equal(w.runtime.currentJob, null, 'the same task is not announced twice');
});

test('a Pi window compacting while idle is not told until the compaction ends', async t => {
  const w = liveWindow(t, PI);
  const { first, proc } = await piTurnWithTask(w);
  proc.say(piStats(250000));
  proc.say({ type: 'compaction_start', reason: 'manual' });
  proc.say({ type: 'agent_settled' });
  await first;
  await tick();
  await tick();
  assert.equal(w.runtime.state, 'idle');
  assert.equal(w.runtime.currentJob, null, 'compaction holds the window too, so nobody is told yet');
  assert.equal(piPrompts(proc).length, 1);

  proc.say({ type: 'compaction_end', aborted: true });
  proc.say(piStats(250000));
  await tick();
  await tick();
  assert.equal(w.runtime.currentJob?.opts.caller, BACKGROUND_HOLD_CALLER);
  assert.match(piPrompts(proc).at(-1).message, new RegExp(`任务号 ${TASK_ID}`));
  assert.equal(w.events.length, 0);
});

test('a Pi window stopped at its switch line gets the notice through the hold, queued messages stay held', async t => {
  const w = liveWindow(t, PI);
  const { first, proc } = await piTurnWithTask(w);
  proc.say(piStats(250000));
  await tick();
  proc.say({ type: 'extension_ui_request', method: 'notify',
    message: 'mousecrew-wash-stop:' + JSON.stringify({ phase: 'stop', turnIndex: 1, session: 'pi-a' }) });
  await tick();
  assert.equal(w.runtime.washStopPending(), true);
  w.runtime.send('her message', { source: 'dm', caller: 'dm' }).catch(() => {});
  proc.say({ type: 'agent_settled' });
  await first;
  await tick();
  await tick();

  assert.equal(w.runtime.currentJob?.opts.caller, BACKGROUND_HOLD_CALLER, 'the notice passes the stop hold');
  const notice = piPrompts(proc).at(-1);
  assert.match(notice.message, /还有 1 个后台任务在跑/);
  assert.deepEqual(w.runtime.queue.map(job => job.message), ['her message'], 'everything else waits for the new session');
  proc.say({ type: 'response', command: 'prompt', id: notice.id, success: true });
  proc.say({ type: 'agent_settled' });
  await tick();
  await tick();
  assert.equal(w.runtime.currentJob, null, 'the same task is not announced twice');
  assert.deepEqual(w.runtime.queue.map(job => job.message), ['her message']);
  assert.equal(w.events.length, 0);
});

test('a Pi window stopped at its switch line switches once the last of two tasks ends, though the first wake is still queued', async t => {
  const w = liveWindow(t, PI);
  const { first, proc } = await piTurnWithTask(w);
  proc.say(piTask('started', OTHER_TASK_ID));
  proc.say(piStats(250000));
  await tick();
  proc.say({ type: 'extension_ui_request', method: 'notify',
    message: 'mousecrew-wash-stop:' + JSON.stringify({ phase: 'stop', turnIndex: 1, session: 'pi-a' }) });
  await tick();
  proc.say(piTask('finished', TASK_ID));
  proc.say({ type: 'agent_settled' });
  await first;
  await tick();
  await tick();

  assert.equal(w.runtime.currentJob?.opts.caller, BACKGROUND_HOLD_CALLER, 'the notice turn starts after the stop');
  assert.equal(w.runtime.backgroundTaskCount(), 1, 'one of the two tasks is still running');
  const notice = piPrompts(proc).at(-1);
  assert.match(notice.message, /还有 1 个后台任务在跑/);
  proc.say({ type: 'response', command: 'prompt', id: notice.id, success: true });
  proc.say({ type: 'agent_settled' });
  await tick();
  await tick();
  assert.equal(w.runtime.currentJob, null);
  assert.equal(w.events.length, 0, 'the switch cannot start while a task still runs');

  proc.say(piTask('finished', OTHER_TASK_ID));
  for (let i = 0; i < 200 && !w.events.some(event => event.phase === 'start'); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(w.runtime.backgroundTaskCount(), 0);
  assert.ok(w.events.some(event => event.phase === 'start'),
    'the finished task re-judges the wash even though its wake is still queued');

  const handoff = piPrompts(proc).filter(row => /存到 (\S+\.md)/.test(row.message)).at(-1);
  assert.ok(handoff, 'the wash asks the window to write its handoff');
  const handoffPath = handoff.message.match(/存到 (\S+\.md)/)[1];
  fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
  fs.writeFileSync(handoffPath, '# handoff\n');
  proc.say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'written' }] } });
  proc.say({ type: 'agent_settled' });
  for (let i = 0; i < 200 && !w.events.some(event => ['done', 'fallback', 'skipped'].includes(event.phase)); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(w.events.some(event => ['done', 'fallback', 'skipped'].includes(event.phase)),
    'the switch reaches an ending after the start it asserted');
});

test('a Pi window held after the notice is reminded again when a new message joins the queue, once per message', async t => {
  const w = liveWindow(t, PI);
  const { first, proc } = await piTurnWithTask(w);
  proc.say(piStats(250000));
  await tick();
  proc.say({ type: 'extension_ui_request', method: 'notify',
    message: 'mousecrew-wash-stop:' + JSON.stringify({ phase: 'stop', turnIndex: 1, session: 'pi-a' }) });
  await tick();
  assert.equal(w.runtime.washStopPending(), true);
  proc.say({ type: 'agent_settled' });
  await first;
  await tick();
  await tick();

  const notice = piPrompts(proc).at(-1);
  assert.equal(w.runtime.currentJob?.opts.caller, BACKGROUND_HOLD_CALLER);
  assert.match(notice.message, /还有 1 个后台任务在跑/);
  proc.say({ type: 'response', command: 'prompt', id: notice.id, success: true });
  proc.say({ type: 'agent_settled' });
  await tick();
  await tick();
  assert.equal(w.runtime.currentJob, null);
  const count = () => piPrompts(proc).filter(row => row.message.includes('后台任务')).length;
  const written = count();

  w.runtime.send('her message', { source: 'dm', caller: 'dm' }).catch(() => {});
  await tick();
  await tick();
  assert.equal(w.runtime.currentJob?.opts.caller, BACKGROUND_HOLD_CALLER, 'the queued message triggers a reminder');
  const reminder = piPrompts(proc).at(-1);
  assert.match(reminder.message, /这扇窗还在等后台任务跑完才换新会话；这期间又有消息进来，现在排着 1 份/);
  assert.match(reminder.message, /任务号 aaaaaaaa/);
  assert.match(reminder.message, /没人会替你停，也不会到点硬换。/);
  assert.deepEqual(w.runtime.queue.map(job => job.message), ['her message'], 'the message still waits for the new session');
  proc.say({ type: 'response', command: 'prompt', id: reminder.id, success: true });
  proc.say({ type: 'agent_settled' });
  await tick();
  await tick();
  assert.equal(count(), written + 1, 'the same message is not announced twice');

  w.runtime.send('her second message', { source: 'dm', caller: 'dm' }).catch(() => {});
  await tick();
  await tick();
  const second = piPrompts(proc).at(-1);
  assert.match(second.message, /现在排着 2 份/, 'the count includes the message already told about');
  proc.say({ type: 'response', command: 'prompt', id: second.id, success: true });
  proc.say({ type: 'agent_settled' });
  await tick();
  await tick();
});

test('a Pi process exit during a live session change does not end its marker', async t => {
  const w = liveWindow(t, PI);
  const first = w.runtime.send('first', { source: 'dm' });
  const proc = w.procs[0];
  proc.say({ type: 'response', command: 'get_state', success: true,
    data: { sessionId: 'pi-a', isStreaming: false } });
  await tick();
  proc.say({ type: 'agent_settled' });
  await first;
  const token = w.runtime.beginSessionChange();
  assert.ok(token, 'real runtime acquires the session-change lock');
  const marker = path.join(w.runtime.cfg.workDir, '.mousecrew', 'wash-stop', 'held', 'session-change.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), { session: 'pi-a' });
  proc.emit('close', 1, null);
  assert.equal(w.runtime.ownsSessionChange(token), true, 'the session-change token is still live');
  assert.equal(w.runtime.sessionId, 'pi-a', 'the session has not changed');
  assert.equal(fs.existsSync(marker), true, 'a restartable Pi process exit must not clear a live token marker');
});

test('a Pi window over its line that never stopped is not reminded: its queue is not held', async t => {
  const w = liveWindow(t, PI);
  const { first, proc } = await piTurnWithTask(w);
  proc.say(piStats(250000));
  await tick();
  proc.say({ type: 'agent_settled' });
  await first;
  await tick();
  await tick();

  assert.equal(w.runtime.currentJob?.opts.caller, BACKGROUND_HOLD_CALLER, 'the plain notice starts');
  const notice = piPrompts(proc).at(-1);
  assert.match(notice.message, /还有 1 个后台任务在跑/);
  w.runtime.send('her message', { source: 'dm', caller: 'dm' }).catch(() => {});
  proc.say({ type: 'response', command: 'prompt', id: notice.id, success: true });
  proc.say({ type: 'agent_settled' });
  await tick();
  await tick();
  await tick();
  const notices = piPrompts(proc).filter(row => row.message.includes('后台任务'));
  assert.equal(notices.length, 1, 'a window that never stopped gets no reminder');
  assert.equal(piPrompts(proc).at(-1).message, 'her message', 'the queued message runs instead');
});

test('a Pi window already stopped at its switch line keeps the gate off for the turn that follows the stop', async t => {
  const w = liveWindow(t, PI);
  const { first, proc } = await piTurnWithTask(w);
  const stopDir = path.join(w.runtime.cfg.workDir, '.mousecrew', 'wash-stop', 'held');
  const gate = path.join(stopDir, 'gate.json');
  const line = path.join(stopDir, 'line.json');
  proc.say(piStats(250000));
  await tick();
  assert.equal(fs.existsSync(gate), true, 'the gate and the line are armed while the turn is over them');
  assert.equal(fs.existsSync(line), true);
  proc.say({ type: 'extension_ui_request', method: 'notify',
    message: 'mousecrew-wash-stop:' + JSON.stringify({ phase: 'stop', turnIndex: 1, session: 'pi-a' }) });
  await tick();
  assert.equal(w.runtime.washStopPending(), true);
  assert.equal(fs.existsSync(gate), false, 'receiving the stop clears both files');
  assert.equal(fs.existsSync(line), false);

  proc.say({ type: 'agent_settled' });
  await first;
  await tick();
  await tick();
  assert.equal(w.runtime.currentJob?.opts.caller, BACKGROUND_HOLD_CALLER, 'the notice turn starts after the stop');
  assert.equal(fs.existsSync(gate), false, 'the turn after the stop is not stopped at its first step');
  assert.equal(fs.existsSync(line), false);
});

test('a Claude window with auto switching off and a leftover failure lock is not told', async t => {
  const w = liveWindow(t, { autoWash: { enabled: false, by: 'tokens', limit: 200000 } });
  const first = w.runtime.send('first', { source: 'dm' });
  const proc = w.procs[0];
  proc.say({ type: 'system', subtype: 'init', session_id: 'original' });
  await tick();
  proc.say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-a', task_type: 'local_bash' }] });
  assert.equal(w.runtime.markWashFailure({
    reason: 'prewrite_failed', detail: null, at: '2026-11-23T00:00:00.000Z', current: 10, limit: 20, by: 'tokens',
  }), true);
  proc.say({ type: 'result', result: 'done', session_id: 'original' });
  await first;
  await tick();
  await tick();
  assert.equal(w.runtime.currentJob, null);
  assert.equal(proc.written.join('').includes('后台任务在跑'), false);
});

const claudeNotices = proc => proc.written.join('').split('\n').filter(line => line.includes('后台任务在跑'));
const backgroundLines = events => events.filter(event => event.delivery === 'background');

test('a Claude notice turn that starts another task is followed by a notice listing every task', async t => {
  const w = liveWindow(t);
  const first = w.runtime.send('first', { source: 'dm' });
  const proc = w.procs[0];
  proc.say({ type: 'system', subtype: 'init', session_id: 'original' });
  await tick();
  proc.say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'task-a', task_type: 'local_bash' }] });
  assert.equal(w.runtime.markWashFailure({
    reason: 'prewrite_failed', detail: null, at: '2026-11-23T00:00:00.000Z', current: 10, limit: 20, by: 'tokens',
  }), true);
  proc.say({ type: 'result', result: 'done', session_id: 'original' });
  await first;
  await tick();
  await tick();
  assert.equal(w.runtime.currentJob?.opts.caller, BACKGROUND_HOLD_CALLER);

  proc.say({ type: 'system', subtype: 'background_tasks_changed', tasks: [
    { task_id: 'task-a', task_type: 'local_bash' }, { task_id: 'task-b', task_type: 'local_bash' },
  ] });
  proc.say({ type: 'result', result: 'started task-b as well', session_id: 'original' });
  await tick();
  await tick();
  await tick();

  assert.equal(w.runtime.currentJob?.opts.caller, BACKGROUND_HOLD_CALLER, 'the check at the end of the notice turn was kept');
  const notices = claudeNotices(proc);
  assert.equal(notices.length, 2);
  assert.match(notices[1], /还有 2 个后台任务在跑/);
  assert.match(notices[1], /任务号 task-a/);
  assert.match(notices[1], /任务号 task-b/);
  proc.say({ type: 'result', result: 'keeping both', session_id: 'original' });
  await tick();
  await tick();
  assert.equal(w.runtime.currentJob, null);
  assert.equal(claudeNotices(proc).length, 2);
});

async function piHeldAtLine(t) {
  const w = liveWindow(t, PI);
  const deliveries = [];
  w.manager.on('delivery', event => deliveries.push(event));
  const { first, proc } = await piTurnWithTask(w);
  proc.say(piStats(250000));
  proc.say({ type: 'agent_settled' });
  await first;
  await tick();
  await tick();
  assert.equal(w.runtime.currentJob?.opts.caller, BACKGROUND_HOLD_CALLER);
  return { w, proc, deliveries };
}

async function refuse(proc, prompt) {
  proc.say({ type: 'response', command: 'prompt', id: prompt.id, success: false, error: 'not now' });
  await tick();
  await tick();
  await tick();
}

test('a Pi notice refused before it was written is tried again and shows one line once it is written', async t => {
  const { w, proc, deliveries } = await piHeldAtLine(t);
  const refused = piPrompts(proc).at(-1);
  assert.match(refused.message, /还有 1 个后台任务在跑/);
  await refuse(proc, refused);

  assert.equal(backgroundLines(deliveries).length, 0, 'a refused notice leaves no line in the window');
  const retried = piPrompts(proc).at(-1);
  assert.notEqual(retried.id, refused.id, 'the check at the end of the refused turn tried again');
  assert.match(retried.message, new RegExp(`任务号 ${TASK_ID}`));
  proc.say({ type: 'response', command: 'prompt', id: retried.id, success: true });
  await tick();
  const lines = backgroundLines(deliveries);
  assert.equal(lines.length, 1);
  assert.match(lines[0].content, new RegExp(`任务号 ${TASK_ID}`));
  assert.equal(lines[0].turnId, w.runtime.currentJob._turn.id);

  proc.say({ type: 'agent_settled' });
  await tick();
  await tick();
  assert.equal(w.runtime.currentJob, null);
  assert.equal(piPrompts(proc).filter(row => row.message.includes('后台任务在跑')).length, 2);
  assert.equal(backgroundLines(deliveries).length, 1);
});

test('a Pi window that refuses the notice twice in a row waits for something else before trying again', async t => {
  const { proc, deliveries } = await piHeldAtLine(t);
  const notices = () => piPrompts(proc).filter(row => row.message.includes('后台任务在跑'));
  await refuse(proc, notices().at(-1));
  assert.equal(notices().length, 2);
  await refuse(proc, notices().at(-1));
  await tick();
  assert.equal(notices().length, 2, 'two refusals in a row do not loop on their own');

  proc.say(piStats(260000));
  await tick();
  await tick();
  assert.equal(notices().length, 3, 'the next check from something else tries again');
  assert.equal(backgroundLines(deliveries).length, 0);

  proc.say({ type: 'response', command: 'prompt', id: notices().at(-1).id, success: true });
  proc.say({ type: 'agent_settled' });
  await tick();
  await tick();
  assert.equal(backgroundLines(deliveries).length, 1);
  proc.say({ type: 'extension_ui_request', method: 'notify', message: 'mousecrew-background:' + JSON.stringify(
    { type: 'started', task: { id: OTHER_TASK_ID, status: 'running' } }) });
  proc.say(piStats(270000));
  await tick();
  await tick();
  assert.match(notices().at(-1).message, /还有 2 个后台任务在跑/);
  await refuse(proc, notices().at(-1));
  assert.equal(notices().length, 5, 'a notice that got through clears the count, so the next refusal is retried');
});

test('a window over its wash line that does not switch logs where it stopped, once per place', async () => {
  const w = harness();
  const lines = () => w.manager.said.filter(([level]) => level === 'info').map(([, message]) => message);
  await w.run();
  assert.equal(lines().length, 1);
  assert.match(lines()[0],
    /^automatic wash not started: the window cannot archive \(1 background task\(s\), 0 queued message\(s\)\)$/);

  w.runtime.tasks = [task('a1'), task('b2')];
  await w.run();
  assert.equal(lines().length, 1, 'the same stop with different numbers is not logged again');

  w.runtime.state = 'busy';
  await w.run();
  assert.equal(lines().length, 2);
  assert.match(lines()[1], /^automatic wash not started: the window is busy$/);

  w.runtime.state = 'idle';
  w.runtime.tokens = 100000;
  await w.run();
  assert.equal(lines().length, 2);
  w.runtime.tokens = 310000;
  await w.run();
  assert.equal(lines().length, 3, 'a window that went back under the line logs again when it is over');
});

test('a window over its wash line that is rotating or held by a human logs where it stopped, once per place', async () => {
  const w = harness();
  const lines = () => w.manager.said.filter(([level]) => level === 'info').map(([, message]) => message);
  w.runtime.rotationPerforming = () => true;
  await w.run();
  assert.deepEqual(lines(), ['automatic wash not started: the window is rotating']);
  await w.run();
  assert.equal(lines().length, 1, 'the same place is not logged twice');

  w.runtime.rotationPerforming = () => false;
  w.runtime.humanReviewHeld = () => true;
  await w.run();
  assert.equal(lines().length, 2);
  assert.match(lines()[1], /^automatic wash not started: a human is holding the window$/);

  w.manager.instances.set('w', {});
  await w.run();
  assert.equal(lines().length, 2, 'a window that is no longer current has nothing to report');
});

test('a rotation that already holds the session change lock is reported as changing session', async () => {
  const w = harness();
  const lines = () => w.manager.said.filter(([level]) => level === 'info').map(([, message]) => message);
  w.runtime.rotationPerforming = () => true;
  w.runtime.sessionChangeActive = true;
  await w.run();
  assert.deepEqual(lines(), ['automatic wash not started: the window is changing session']);
});

test('a window changing its session logs that once and the scheduler stops there', async () => {
  const w = harness();
  const lines = () => w.manager.said.filter(([level]) => level === 'info').map(([, message]) => message);
  w.runtime.sessionChangeActive = true;
  await w.run();
  assert.deepEqual(lines(), ['automatic wash not started: the window is changing session']);
  assert.equal(w.sent.length, 0, 'no notice is written mid-change');
  await w.run();
  assert.equal(lines().length, 1, 'the same stop is not logged twice');

  w.runtime.sessionChangeActive = false;
  await w.run();
  assert.equal(lines().length, 2, 'the end of the change is judged on its own');
  assert.match(lines()[1], /^automatic wash not started: the window cannot archive/);
});

test('a finished background task logs which task, its status and whether the wake was queued', () => {
  const said = [];
  const runtime = {
    cfg: { runner: 'pi' },
    queue: [],
    _say(level, message) { said.push([level, message]); },
    send() { return Promise.resolve(); },
  };
  const wake = new PiBackgroundWake(runtime);
  wake.finished({ taskId: 'a1', description: 'run a1', status: 'failed' });
  assert.deepEqual(said, [['info', 'background task a1 finished: failed; wake queued']]);

  runtime._stopping = true;
  wake.finished({ taskId: 'b2', status: 'completed' });
  assert.match(said.at(-1)[1], /background task b2 finished: completed; wake not queued because the window is stopping$/);

  runtime._stopping = false;
  wake.finished({ taskId: 'c3', description: 'run c3', status: 'failed', processGone: true });
  assert.match(said.at(-1)[1], /background task c3 finished: failed; wake not queued because the brain process was already gone$/);
});
