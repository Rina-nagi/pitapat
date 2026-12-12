'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createFakeProcess: fakeProcess } = require('./fixtures/pi-fixture');
const { AgentManager } = require('../src/lib/agent-manager');
const createWatchdogFollowup = require('../src/lib/watchdog-followup');
const { normalizeAgent } = require('../src/config');

function writtenMessages(proc, type) {
  return proc.written.map(line => JSON.parse(line)).filter(message => message.type === type);
}

function userMessages(proc) {
  return writtenMessages(proc, 'user');
}

function watchdogFixture(t, runner = 'claude', overrides = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-watchdog-boundary-'));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner, workDir: dir,
    idleTimeoutMs: 120_000, turnIdleMs: 60_000, turnHardMs: 120_000, ...overrides,
    ...(runner === 'pi' ? { pi: {
      provider: 'provider-a', model: 'model-a', sessionDir: dir, extensions: [], args: [],
    } } : {}),
  });
  const manager = new AgentManager([cfg], {
    dataDir: dir,
    spawn: (_command, args) => {
      const proc = fakeProcess();
      if (Array.isArray(args) && args.includes('auth') && args.includes('check')) {
        process.nextTick(() => {
          proc.say({ status: 'ready', provider: 'provider-a', authType: 'api_key' });
          proc.emit('close', 0, null);
        });
        return proc;
      }
      procs.push(proc);
      return proc;
    },
  });
  const followup = createWatchdogFollowup({ manager, logger: { warn() {} } });
  const rt = manager.runtime('tester');
  t.after(() => {
    followup.stop();
    manager.destroyAll();
    t.mock.timers.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { rt, procs };
}

function piReady(proc, sessionId) {
  proc.say({
    type: 'response', command: 'get_state', success: true,
    data: { sessionId, isStreaming: false },
  });
}

for (const [runner, tool] of [['pi', 'background_run'], ['acp', 'background_run'], ['claude', 'Bash 后台'], ['exec', '']]) {
  test(`续做提示：${runner}只点自己真有的后台工具`, () => {
    const manager = new EventEmitter();
    manager.get = () => ({ runner });
    const sent = [];
    manager.sendBackgroundMessage = (_agent, message) => { sent.push(message); return new Promise(() => {}); };
    const followup = createWatchdogFollowup({ manager, logger: { warn() {} } });
    manager.emit('watchdog', { agent: 'mouse', minutes: 1, tool: true, caller: 'dm' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].includes('要长等的命令放'), !!tool);
    if (tool) assert.equal(sent[0].includes(`要长等的命令放 ${tool}`), true);
    assert.equal(sent[0].includes(tool === 'background_run' ? 'Bash 后台' : 'background_run'), false);
    followup.stop();
  });
}

test('queues exact copy once, cancels pending work, and stops a repeat loop', () => {
  const manager = new EventEmitter();
  manager.get = () => ({ runner: 'pi' });
  const sent = [];
  const warnings = [];
  const gaveUps = [];
  manager.on('gave-up', event => gaveUps.push(event));
  manager.sendBackgroundMessage = (agent, message, options) => {
    sent.push({ agent, message, options });
    return new Promise(() => {});
  };
  const followup = createWatchdogFollowup({
    manager,
    logger: { warn: message => warnings.push(message) },
  });

  manager.emit('watchdog', { agent: 'mouse', minutes: 8, tool: false, caller: 'dm' });
  manager.emit('watchdog', { agent: 'mouse', minutes: 8, tool: false, caller: 'dm' });
  assert.equal(gaveUps.length, 0, 'a first kill that still gets a follow-up is not a give-up');
  assert.equal(sent.length, 1, 'a queued follow-up is unique');
  assert.equal(sent[0].message, '上一轮被掐断了，8 分钟没等到模型回话；手上的事接着做。要长等的命令放 background_run');
  assert.equal(sent[0].options.showReply, true);
  assert.equal(sent[0].options.caller, 'watchdog-followup');
  assert.equal(sent[0].options.prepend, true);
  assert.equal(sent[0].options.freshness(), null);
  manager.emit('state', { agent: 'mouse', state: 'stopped' });
  assert.deepEqual(sent[0].options.freshness(), {
    skip: true, reason: 'watchdog follow-up cancelled',
  });

  manager.emit('watchdog', { agent: 'mouse', minutes: 10, tool: true, caller: 'group' });
  assert.equal(sent[1].message, '上一轮被掐断了，最后那条命令 10 分钟没输出；手上的事接着做，那条命令别原样再跑。要长等的命令放 background_run');
  sent[1].options.onStart();
  manager.emit('watchdog', {
    agent: 'mouse', minutes: 10, tool: false, caller: 'watchdog-followup',
  });
  manager.emit('watchdog', {
    agent: 'mouse', minutes: 10, tool: false, caller: 'watchdog-followup',
  });
  manager.emit('watchdog', { agent: 'mouse', minutes: 10, tool: false, caller: 'dm' });
  assert.equal(sent.length, 2, 'the timed-out follow-up and its duplicate cannot enqueue another');
  assert.deepEqual(warnings, ['mouse: 续做提示轮再次被看门狗掐断，不再补发']);
  assert.deepEqual(gaveUps.map(e => e.kind), ['watchdog'],
    'the blocked turn reports gave-up exactly once');
  assert.equal(gaveUps[0].agent, 'mouse');
  assert.equal(gaveUps[0].minutes, 10);
  assert.equal(gaveUps[0].tool, false);
  manager.emit('abort', { agent: 'mouse', pendingOnly: true });
  manager.emit('watchdog', { agent: 'mouse', minutes: 10, tool: false, caller: 'dm' });
  assert.equal(sent.length, 2, 'an idle abort does not clear the consecutive-timeout marker');

  manager.emit('done', { agent: 'mouse', text: 'normal turn finished' });
  manager.emit('watchdog', { agent: 'mouse', minutes: 10, tool: false, caller: 'dm' });
  assert.equal(sent.length, 3, 'a normal turn ending clears the consecutive-timeout marker');
  assert.equal(gaveUps.length, 1, 'a plain watchdog is still just a follow-up, not a report');
  sent[2].options.onStart();
  manager.emit('done', { agent: 'mouse', partial: true, text: 'process died' });
  manager.emit('watchdog', {
    agent: 'mouse', minutes: 10, tool: false, caller: 'watchdog-followup',
  });
  manager.emit('done', { agent: 'mouse', partial: true, text: 'process died again' });
  manager.emit('watchdog', { agent: 'mouse', minutes: 10, tool: false, caller: 'dm' });
  assert.equal(sent.length, 3, 'a partial process-loss result is not a normal ending');
  assert.equal(gaveUps.length, 2, 'blocked again after the marker was cleared reports again');

  followup.stop();
  manager.emit('watchdog', { agent: 'mouse', minutes: 10, tool: false, caller: 'dm' });
  assert.equal(sent.length, 3);
});

for (const ahead of ['queued message', 'requeued interjection']) {
  test(`the recovery note precedes an existing ${ahead}`, async (t) => {
    const state = watchdogFixture(t);
    const hung = state.rt.send('HUNG', { source: 'dm', caller: 'dm' });
    hung.catch(() => {});
    let aheadWork;
    if (ahead === 'queued message') {
      aheadWork = state.rt.send('ALREADY-QUEUED', { source: 'dm', caller: 'dm' });
    } else {
      aheadWork = new Promise((resolve, reject) => {
        state.rt._interjections.push({
          message: 'INTERRUPTION', opts: { source: 'dm', caller: 'dm' }, resolve, reject,
          localSessionId: state.rt.localSessionId, awaitingClaudeTurn: false,
        });
      });
    }
    aheadWork.catch(() => {});

    t.mock.timers.tick(60_000);
    await assert.rejects(hung, /no output for 1min/);
    assert.equal(state.rt.queue[0].opts.caller, 'watchdog-followup');
    assert.equal(state.rt.queue[0].opts.prepend, true);
    assert.equal(state.rt.queue[1].message,
      ahead === 'queued message' ? 'ALREADY-QUEUED' : 'INTERRUPTION');
    t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));
    const first = userMessages(state.procs[1])[0];
    assert.ok(JSON.stringify(first).includes('上一轮被掐断了，1 分钟没等到模型回话；手上的事接着做'));
  });
}

test('an interrupt note still waiting is rewritten by the late kill; only one note lands', () => {
  const manager = new EventEmitter();
  manager.get = () => ({ runner: 'pi' });
  const sent = [];
  manager.sendBackgroundMessage = (agent, message, options) => {
    sent.push({ message, options });
    return new Promise(() => {});
  };
  const followup = createWatchdogFollowup({ manager, logger: { warn() {} } });

  // 先打断（后台任务还在）—— 补话还在排队
  manager.emit('watchdog', { agent: 'mouse', minutes: 10, tool: true, interrupted: true, backgroundTasks: 2 });
  assert.equal(sent.length, 1);
  assert.match(sent[0].message, /后台任务都还在/);
  // 90 秒后 pi 还卡着 ⇒ 整窗杀、清掉 2 个后台任务
  manager.emit('watchdog', { agent: 'mouse', minutes: 10, tool: true, late: true, backgroundTasks: 2 });
  assert.equal(sent.length, 2, '换了句子，不是又补一条');
  assert.match(sent[1].message, /清掉了 2 个后台任务/);
  assert.ok(!sent[1].message.includes('后台任务都还在'));
  // 排队里那一条自己作废：窗口只会收到一句
  assert.deepEqual(sent[0].options.freshness(), { skip: true, reason: 'watchdog follow-up cancelled' });
  assert.equal(sent[1].options.freshness(), null);

  // 已经发出去以后，同一个事故里的整窗杀不再补第二句
  sent[1].options.onStart();
  manager.emit('watchdog', { agent: 'mouse', minutes: 10, tool: true, late: true, backgroundTasks: 2 });
  assert.equal(sent.length, 2);
  followup.stop();
});

test('the note says what the interrupt kept and what the kill cleaned', () => {
  const manager = new EventEmitter();
  manager.get = () => ({ runner: 'pi' });
  const sent = [];
  manager.sendBackgroundMessage = (agent, message) => { sent.push(message); return new Promise(() => {}); };
  const followup = createWatchdogFollowup({ manager, logger: { warn() {} } });

  manager.emit('watchdog', { agent: 'mouse', minutes: 10, tool: true, interrupted: true, backgroundTasks: 2 });
  assert.equal(sent[0],
    '上一轮被打断了：最后那条命令 10 分钟没输出、已经停掉；后台任务都还在。要长等的命令放 background_run');
  manager.emit('state', { agent: 'mouse', state: 'stopped' });

  manager.emit('watchdog', { agent: 'mouse', minutes: 10, tool: false, backgroundTasks: 3 });
  assert.equal(sent[1],
    '上一轮被掐断了，10 分钟没等到模型回话；清掉了 3 个后台任务；手上的事接着做。要长等的命令放 background_run');
  manager.emit('state', { agent: 'mouse', state: 'stopped' });

  manager.emit('watchdog', { agent: 'mouse', minutes: 10, tool: false, backgroundTasks: 0 });
  assert.equal(sent[2],
    '上一轮被掐断了，10 分钟没等到模型回话；手上的事接着做。要长等的命令放 background_run');
  followup.stop();
});

test('Pi abort while the replacement is starting cancels only the pending follow-up', async (t) => {
  const state = watchdogFixture(t, 'pi');
  const hung = state.rt.send('HUNG', { source: 'dm', caller: 'dm' });
  hung.catch(() => {});
  piReady(state.procs[0], 'pi-before-watchdog');
  await new Promise(resolve => setImmediate(resolve));

  t.mock.timers.tick(60_000);
  await assert.rejects(hung, /no output for 1min/);
  assert.equal(state.rt.queue[0].opts.caller, 'watchdog-followup');
  const followup = state.rt.queue[0].opts;
  t.mock.timers.tick(2000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.rt.state, 'starting');
  assert.equal(state.rt.currentJob, null);

  assert.deepEqual(state.rt.abort(), { ok: false, reason: 'idle' });
  assert.deepEqual(followup.freshness(), {
    skip: true, reason: 'watchdog follow-up cancelled',
  });
  piReady(state.procs[1], 'pi-after-watchdog');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writtenMessages(state.procs[1], 'prompt'), []);
});

for (const queued of ['ordinary message', 'requeued interjection']) {
  test(`Pi idle abort leaves the ${queued} behind the pending follow-up`, async (t) => {
    const state = watchdogFixture(t, 'pi');
    const hung = state.rt.send('HUNG', { source: 'dm', caller: 'dm' });
    hung.catch(() => {});
    piReady(state.procs[0], 'pi-before-watchdog');
    await new Promise(resolve => setImmediate(resolve));

    const text = queued === 'ordinary message' ? 'STILL-QUEUED' : 'INTERRUPTION';
    const queuedWork = queued === 'ordinary message'
      ? state.rt.send(text, { source: 'dm', caller: 'dm' })
      : new Promise((resolve, reject) => {
        state.rt._interjections.push({
          message: text, opts: { source: 'dm', caller: 'dm' }, resolve, reject,
          localSessionId: state.rt.localSessionId, awaitingClaudeTurn: false,
        });
      });
    queuedWork.catch(() => {});
    t.mock.timers.tick(60_000);
    await assert.rejects(hung, /no output for 1min/);
    assert.deepEqual(state.rt.queue.map(job => job.opts.caller), ['watchdog-followup', 'dm']);
    t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(state.rt.abort(), { ok: false, reason: 'idle' });
    piReady(state.procs[1], 'pi-after-watchdog');
    await new Promise(resolve => setImmediate(resolve));
    const delivered = writtenMessages(state.procs[1], 'prompt');
    for (const message of delivered) {
      assert.equal(typeof message.id, 'string', 'every turn prompt carries its own request id');
      delete message.id;
    }
    assert.deepEqual(delivered, [{ type: 'prompt', message: text, streamingBehavior: 'followUp' }],
      'the watch-dog turn wrote exactly this one prompt');
    state.procs[1].say({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'continued' }], usage: {} },
    });
    state.procs[1].say({ type: 'agent_settled' });
    assert.equal((await queuedWork).text, 'continued');
  });
}

test('Claude abort after the follow-up starts interrupts that turn without another follow-up', async (t) => {
  const state = watchdogFixture(t);
  const hung = state.rt.send('HUNG', { source: 'dm', caller: 'dm' });
  hung.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(60_000);
  await assert.rejects(hung, /no output for 1min/);
  t.mock.timers.tick(2000);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(state.rt.currentJob.opts.caller, 'watchdog-followup');
  assert.equal(userMessages(state.procs[1]).length, 1);
  assert.deepEqual(state.rt.abort(), { ok: true });
  state.procs[1].say({ type: 'system', subtype: 'init' });
  state.procs[1].say({
    type: 'result', subtype: 'error_during_execution', is_error: true,
    terminal_reason: 'aborted_streaming', errors: ['interrupted'],
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(userMessages(state.procs[1]).length, 1);
  assert.equal(state.rt.queue.some(job => job.opts.caller === 'watchdog-followup'), false);
});

test('a process exit without the watchdog never queues a follow-up', async (t) => {
  const state = watchdogFixture(t);
  const work = state.rt.send('PROCESS-EXIT', { source: 'dm', caller: 'dm' });
  work.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  state.procs[0].emit('close', 1, null);
  assert.equal(state.rt.queue.some(job => job.opts.caller === 'watchdog-followup'), false);
  t.mock.timers.tick(2000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.procs.length, 2);
  const replayed = userMessages(state.procs[1]);
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].message.content, 'PROCESS-EXIT');
  state.procs[1].say({ type: 'result', result: 'continued', session_id: 'recovered-session' });
  assert.equal((await work).text, 'continued');
});

for (const mode of ['new', 'switch', 'wash']) {
  test(`${mode} session during restart backoff cancels the old follow-up`, async (t) => {
    const state = watchdogFixture(t);
    const hung = state.rt.send('HUNG', { source: 'dm', caller: 'dm' });
    hung.catch(() => {});
    t.mock.timers.tick(60_000);
    await assert.rejects(hung, /no output for 1min/);
    assert.equal(state.rt.proc, null);
    assert.equal(state.rt.queue.length, 1);
    const previous = state.rt.localSessionId;

    let replacement;
    if (mode === 'new') replacement = state.rt.newSession();
    if (mode === 'switch' || mode === 'wash') {
      state.rt.adoptSession('target-session', 'Target', 'claude');
      const target = state.rt.listSessions().sessions
        .find(session => session.sessionId === 'target-session');
      replacement = state.rt.switchSession(target.localSessionId, mode);
    }

    assert.notEqual(replacement.ok, false);
    assert.notEqual(state.rt.localSessionId, previous);
    assert.deepEqual(state.rt.queue[0].opts.freshness(), {
      skip: true, reason: 'watchdog follow-up cancelled',
    });
    t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.procs.length, 2);
    assert.deepEqual(userMessages(state.procs[1]), []);
  });
}

test('abort and each requested session replacement cancel a queued follow-up', async () => {
  function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-watchdog-cancel-'));
    const procs = [];
    const cfg = normalizeAgent({
      id: 'tester', transport: 'local', runner: 'claude', workDir: dir,
      idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    });
    const manager = new AgentManager([cfg], {
      dataDir: dir,
      spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; },
    });
    const sent = [];
    manager.sendBackgroundMessage = (agent, message, options) => {
      sent.push({ agent, message, options });
      return new Promise(() => {});
    };
    const followup = createWatchdogFollowup({ manager, logger: { warn() {} } });
    const rt = manager.runtime('tester');
    const queueFollowup = () => {
      rt.emit('watchdog', { agent: 'tester', minutes: 1, tool: false, caller: 'dm' });
      assert.equal(sent.length, 1);
      assert.equal(sent[0].options.freshness(), null);
      return sent[0].options;
    };
    const close = () => { followup.stop(); manager.destroyAll(); };
    return { rt, procs, sent, queueFollowup, close };
  }

  const interrupted = fixture();
  const active = interrupted.rt.send('message ahead of the follow-up', { source: 'dm', caller: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  const abortOptions = interrupted.queueFollowup();
  assert.deepEqual(interrupted.rt.abort(), { ok: true });
  assert.deepEqual(abortOptions.freshness(), {
    skip: true, reason: 'watchdog follow-up cancelled',
  });
  interrupted.procs[0].say({ type: 'result', result: 'interrupted' });
  await active;
  assert.equal(interrupted.sent.length, 1, 'an abort does not create a follow-up');
  interrupted.close();

  const rotated = fixture();
  rotated.rt.start();
  const rotateOptions = rotated.queueFollowup();
  rotated.rt.newSession();
  assert.deepEqual(rotateOptions.freshness(), {
    skip: true, reason: 'watchdog follow-up cancelled',
  });
  assert.equal(rotated.sent.length, 1, 'requested rotation does not create a follow-up');
  rotated.close();

  const switched = fixture();
  const first = switched.rt.send('seed first session', { source: 'dm', caller: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  switched.procs[0].say({ type: 'result', result: 'seeded', session_id: 'first-session' });
  await first;
  assert.equal(switched.rt.adoptSession('second-session', 'Second', 'claude'), true);
  const target = switched.rt.listSessions().sessions.find(session => session.sessionId === 'second-session');
  const switchOptions = switched.queueFollowup();
  assert.equal(switched.rt.switchSession(target.localSessionId).ok, true);
  assert.deepEqual(switchOptions.freshness(), {
    skip: true, reason: 'watchdog follow-up cancelled',
  });
  assert.equal(switched.sent.length, 1, 'session switch does not create a follow-up');
  switched.close();

  const washed = fixture();
  const washSeed = washed.rt.send('seed wash source', { source: 'dm', caller: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  washed.procs[0].say({ type: 'result', result: 'seeded', session_id: 'wash-base' });
  await washSeed;
  assert.equal(washed.rt.adoptSession('wash-target', 'Wash target', 'claude'), true);
  const washTarget = washed.rt.listSessions().sessions.find(session => session.sessionId === 'wash-target');
  const token = washed.rt.beginSessionChange();
  assert.ok(token);
  const washOptions = washed.queueFollowup();
  assert.equal(washed.rt.switchSession(washTarget.localSessionId, 'wash', token).ok, true);
  assert.deepEqual(washOptions.freshness(), {
    skip: true, reason: 'watchdog follow-up cancelled',
  });
  assert.equal(washed.sent.length, 1, 'wash switch does not create a follow-up');
  washed.close();

  const imported = fixture();
  const importSeed = imported.rt.send('seed import source', { source: 'dm', caller: 'dm' });
  await new Promise(resolve => setImmediate(resolve));
  imported.procs[0].say({ type: 'result', result: 'seeded', session_id: 'import-base' });
  await importSeed;
  const importOptions = imported.queueFollowup();
  assert.equal(imported.rt.adoptImportedSession(
    'external-session', 'Imported', 'claude',
  ).ok, true);
  assert.deepEqual(importOptions.freshness(), {
    skip: true, reason: 'watchdog follow-up cancelled',
  });
  assert.equal(imported.sent.length, 1, 'an import does not create a follow-up');
  imported.close();
});

test('a tool in flight: the watchdog interrupts this turn, and only kills when pi will not settle', async (t) => {
  const state = watchdogFixture(t, 'pi', { turnHardMs: 600_000 });
  const events = [];
  state.rt.on('watchdog', event => events.push(event));
  const hung = state.rt.send('HUNG', { source: 'dm', caller: 'dm' });
  hung.catch(() => {});
  piReady(state.procs[0], 'pi-tool');
  await new Promise(resolve => setImmediate(resolve));
  const job = state.rt.currentJob;
  const proc = state.procs[0];
  state.rt._activeTools.set('call-1', 'bash');

  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.rt.state, 'busy', 'the turn is interrupted, not the process');
  assert.equal(state.rt.proc, proc, 'same pi process');
  assert.equal(state.rt.currentJob, job, 'the turn is still the same one, just interrupted');
  assert.equal(writtenMessages(proc, 'abort').length, 1, 'pi got the abort');
  assert.equal(events.length, 1);
  assert.equal(events[0].interrupted, true);
  assert.equal(events[0].tool, true);
  assert.ok(!events.some(event => event.late));

  // pi 不理打断（这一轮还忙着）：限时到了照旧整窗杀，补话说清后台任务个数
  t.mock.timers.tick(90_000);
  await assert.rejects(hung, /no output for 1min/);
  assert.equal(state.rt.proc, null, 'the late kill replaces the process');
  assert.deepEqual(events.map(event => [event.interrupted, !!event.late]),
    [[true, false], [undefined, true]]);
  assert.equal(events[1].backgroundTasks, 0);
});

test('a tool in flight: her stop during the settle window cancels the late kill', async (t) => {
  const state = watchdogFixture(t, 'pi', { turnHardMs: 600_000 });
  const events = [];
  state.rt.on('watchdog', event => events.push(event));
  const hung = state.rt.send('HUNG', { source: 'dm', caller: 'dm' });
  hung.catch(() => {});
  piReady(state.procs[0], 'pi-tool-stop');
  await new Promise(resolve => setImmediate(resolve));
  const proc = state.procs[0];
  state.rt._activeTools.set('call-1', 'bash');
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 1);

  state.rt.abort();            // 她按了停
  state.rt.state = 'idle';
  t.mock.timers.tick(200_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.rt.proc, proc, 'no second kill after her stop');
  assert.equal(events.length, 1, 'no second watchdog note');
  hung.catch(() => {});
});

// 已复现的跨场边界：上一场事故的提示开始过、
// 然后失败/被停/换会话/窗口停掉，都不挡下一场事故 —— 「这次补过话了」只管这一次。
for (const ended of ['failed', 'her stop', 'session change', 'window stopped']) {
  test(`a previous follow-up that ended by ${ended} does not swallow this episode's late kill`, async () => {
    const manager = new EventEmitter();
    manager.get = () => ({ runner: 'pi' });
    const queued = [];
    manager.sendBackgroundMessage = (agent, message, options) => new Promise((resolve, reject) => {
      queued.push({ message, options, resolve, reject });
    });
    const followup = createWatchdogFollowup({ manager, logger: { warn() {} } });
    const event = { agent: 'window', minutes: 10, tool: true, caller: 'dm', backgroundTasks: 2 };

    manager.emit('watchdog', { ...event, interrupted: true });
    queued[0].options.onStart();
    if (ended === 'failed') queued[0].reject(new Error('previous follow-up model failure'));
    if (ended === 'her stop') manager.emit('abort', { agent: 'window' });
    if (ended === 'session change') manager.emit('session:change', { agent: 'window' });
    if (ended === 'window stopped') manager.emit('state', { agent: 'window', state: 'stopped' });
    manager.emit('state', { agent: 'window', state: 'idle' });
    await new Promise(resolve => setImmediate(resolve));

    // 新一轮：先打断（真 fire() 的顺序是先 abort 再 watchdog），再被整窗杀
    manager.emit('abort', { agent: 'window' });
    manager.emit('watchdog', { ...event, interrupted: true });
    manager.emit('watchdog', { ...event, late: true });

    const deliverable = queued.filter(row => !row.options.freshness());
    assert.equal(deliverable.length, 1, '这一场事故只有一条有效待发补话');
    assert.match(deliverable[0].message, /清掉了 2 个后台任务/);
    followup.stop();
  });
}
