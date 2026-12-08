'use strict';

const test = require('node:test');
const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const assert = require('node:assert/strict');
const { homeThreadName } = require('./home-thread-url.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { createSideRotateGreeting } = require('../src/lib/side-rotate-greeting');
const { open } = require('../src/db');
const { ensure } = require('../src/lib/schema-metadata');
const { createRosterStore } = require('../src/lib/roster-store');
const { createSideWindows } = require('../src/lib/side-window');
const { LogBook, createSay } = require('../src/lib/logbook');
const { fakeProcess, finishClaude, finishPi, messages, prompts, readyPi } = require('./fixtures/runtime-contract-harness');

const flush = () => new Promise(resolve => setImmediate(resolve));
async function settle() { await flush(); await flush(); }
async function many(count = 8) { for (let index = 0; index < count; index++) await flush(); }

const SIDE = { side: { parent: 'main', parentThread: '主线', branch: '分支 · 换窗线', collected: false } };

const THREADS = {
  getThread: async name => (name === '分支 · 换窗线' ? { name, status: 'building', goal: '分支目标' } : { name, status: 'building', goal: '主线目标' }),
  threadOrders: async () => [{ id: 'WO-999', status: 'in_progress', title: '换窗' }],
};

function incident() {
  return {
    reason: 'prewrite_failed', detail: 'EXIT_7', at: '2026-11-02T00:00:00.000Z',
    current: 10, limit: 20, by: 'tokens', stage: 'prewrite_failed',
  };
}

function makeManaged(t, { config = {}, wash, root } = {}) {
  root = root || fs.mkdtempSync(path.join(os.tmpdir(), 'side-rotate-greeting-'));
  const procs = [];
  let sequence = 0;
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: root,
    claudeHome: path.join(root, 'claude-home'), compactKind: 'work',
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    workspace: 'ws',
    ...config,
  });
  // The real session-wash would run a whole handoff turn; the scheduler's
  // fallback path only needs the session-change protocol: claim a token,
  // switch to a fresh adopted session, release. Same shape as the
  // graceful-rotation contract fixture.
  const defaultWash = async (manager, id, options) => {
    const runtime = manager.runtime(id);
    const token = runtime.beginSessionChange();
    if (!token) return { status: 'busy' };
    try {
      if (!runtime.currentSessionHasContent()) {
        runtime.newSession(token);
        return { status: 'plain' };
      }
      const sessionId = `washed-${++sequence}`;
      assert.equal(runtime.adoptSession(sessionId, null, runtime.cfg.runner), true);
      const adopted = runtime.listSessions().sessions.find(entry => entry.sessionId === sessionId);
      runtime.switchSession(adopted.localSessionId, 'wash', token);
      options.onProgress?.({ type: 'wash', phase: 'done', auto: true, localSessionId: adopted.localSessionId });
      return { status: 'done', sessionId, localSessionId: adopted.localSessionId };
    } finally {
      runtime.endSessionChange(token);
    }
  };
  const deps = {
    dataDir: root,
    spawn: (command, args) => {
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
  };
  deps.washSession = wash || defaultWash;
  const loginGate = { locked: false };
  deps.loginExpiry = {
    register: () => ({
      locked: () => loginGate.locked, required: () => false, status: () => ({}),
      retry: job => job, updateConfig: () => {}, close: () => {},
    }),
  };
  const manager = new AgentManager([cfg], deps);
  const openings = [];
  const realBackground = manager.sendBackgroundMessage.bind(manager);
  manager.sendBackgroundMessage = (id, message, options) => {
    openings.push({ id, message, options });
    return realBackground(id, message, options);
  };
  const runtime = manager.runtime(cfg.id);
  t.after(() => manager.destroyAll());
  cleanupDirs.push(root);
  return { root, cfg, manager, runtime, procs, openings, loginGate };
}

// Wire exactly like server.js: a real createSay over a real LogBook, so a
// signature slip on the module's side shows up as the same empty line
// production would write.
function wire(t, made, { threads = THREADS, homeBridge = null,
  workspaces = [{ id: 'ws', displayName: 'W', workDir: made.root }] } = {}) {
  const book = new LogBook(path.join(made.root, 'logs'), { mirror: false });
  t.after(() => { try { book.close(); } catch {} });
  createSideRotateGreeting({
    manager: made.manager,
    workspaces,
    threads,
    homeBridge,
    say: createSay({ logbook: book, kind: 'side-window' }),
  });
  return book;
}

function said(book) {
  return book.query({ limit: 200 }).entries.filter((row) => row.kind === 'side-window');
}

async function makeIdlePi(made, sessionId = 'old-session') {
  made.runtime.adoptSession(sessionId, 'Session', 'pi');
  const selected = made.runtime.listSessions().sessions.find(entry => entry.sessionId === sessionId);
  assert.equal(made.runtime.switchSession(selected.localSessionId).ok, true);
  made.runtime.start();
  const initial = made.runtime.send('initial turn', { source: 'dm' });
  await settle();
  const proc = made.procs.at(-1);
  readyPi(proc, sessionId);
  await settle();
  const prompt = messages(proc).filter((message) => message.type === 'prompt').at(-1);
  proc.say({ type: 'response', command: 'prompt', id: prompt.id, success: true, data: {} });
  finishPi(proc);
  await initial;
  proc.written.length = 0;
  await settle();
  assert.equal(made.runtime.status().state, 'idle');
  return sessionId;
}

async function makeIdle(made, sessionId = 'old-session') {
  made.runtime.adoptSession(sessionId, 'Session', 'claude');
  const selected = made.runtime.listSessions().sessions.find(entry => entry.sessionId === sessionId);
  assert.equal(made.runtime.switchSession(selected.localSessionId).ok, true);
  made.runtime.start();
  const initial = made.runtime.send('initial turn', { source: 'dm' });
  await settle();
  made.procs[0].say({ type: 'system', subtype: 'init', session_id: sessionId });
  made.procs[0].say({ type: 'assistant', message: { content: [{ type: 'text', text: 'ready' }] } });
  finishClaude(made.procs[0], 'ready', sessionId);
  await initial;
  made.procs[0].written.length = 0;
  await settle();
  assert.equal(made.runtime.status().state, 'idle');
  return sessionId;
}

test('a forced rotation on a side window greets the new session with the side opening', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  const book = wire(t, made);

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  const replacement = made.procs.at(-1);
  replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  await settle();
  finishClaude(replacement, 'read it', 'fresh-session');
  await settle();

  assert.equal(made.openings.length, 1);
  const [greeting] = made.openings;
  assert.equal(greeting.options.showReply, true);
  assert.ok(greeting.options.sessionChangeToken, 'the greeting rides the session-change hold');
  assert.ok(greeting.message.includes('副窗'), 'the opening names the window a side window');
  assert.ok(greeting.message.includes('WO-999'), 'the opening lists the orders on the thread');
  assert.equal(said(book).length, 0);
  assert.deepEqual(prompts(replacement), [greeting.message],
    'the greeting is the first prompt the fresh session sees');
  assert.equal(made.runtime.sessionChangeActive, false, 'the hold is released once the greeting settles');
});

test('a forced rotation on a main window stays silent and holds nothing', async t => {
  const made = makeManaged(t);
  await makeIdle(made);
  wire(t, made);
  let begins = 0;
  const realBegin = made.runtime.beginSessionChange.bind(made.runtime);
  made.runtime.beginSessionChange = (...args) => { begins++; return realBegin(...args); };
  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  assert.equal(made.openings.length, 0);
  assert.equal(begins, 0, 'a main window never takes the lock (C-005)');
  assert.equal(made.runtime.sessionChangeActive, false, 'no hold exists to release');
  const replacement = made.procs.at(-1);
  const turn = made.runtime.send('NEXT', { source: 'dm' });
  await settle();
  replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  await settle();
  assert.deepEqual(prompts(replacement), ['NEXT'], 'the next message drains normally, first');
  finishClaude(replacement, 'done', 'fresh-session');
  await turn;
});

test('a forced rotation refused by busy sends nothing', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  wire(t, made);
  const turn = made.runtime.send('WORK', { source: 'dm' });
  await settle();
  assert.equal(made.runtime.status().state, 'busy');
  assert.deepEqual(made.runtime.rotate({ force: true }), { ok: false, reason: 'agent_busy' });
  await many();
  assert.equal(made.openings.length, 0);
  finishClaude(made.procs.at(-1), 'done');
  await turn;
});

test('a collected side is refused before any greeting is possible', async t => {
  const made = makeManaged(t, { config: {
    side: { parent: 'main', parentThread: '主线', branch: '分支 · 换窗线', collected: true },
  } });
  wire(t, made);
  assert.deepEqual(made.runtime.rotate({ force: true }), { ok: false, reason: 'side_collected' });
  await many();
  assert.equal(made.openings.length, 0);
});

// Contract row: a repeated-crash restart drops the session and starts clean.
// A live side window must greet that fresh session before anything queued —
// the same hold, the same greeting, the same release as the emergency rotation.
test('a repeated-crash drop greets the fresh session first and releases the hold', async t => {
  const made = makeManaged(t, { config: SIDE });
  const book = wire(t, made);
  await makeIdle(made);
  made.runtime.stop();
  made.runtime._restartCount = 2;
  made.runtime.start();
  made.procs.at(-1).emit('close', 1);
  await many();
  assert.equal(made.runtime.sessionId, null, 'the third pre-handshake exit drops the session');
  assert.equal(made.openings.length, 1, 'the drop sends the side opening');

  const queued = made.runtime.send('QUEUED AFTER DROP', { source: 'dm' });
  await many();
  const replacement = made.procs.at(-1);
  const [greeting] = made.openings;
  assert.ok(greeting.options.sessionChangeToken, 'the greeting rides the session-change hold');
  assert.deepEqual(prompts(replacement), [greeting.message], 'only the greeting is admitted while the hold is up');
  replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  await many();
  assert.deepEqual(prompts(replacement), [greeting.message],
    'the greeting is the first prompt the fresh session sees');
  finishClaude(replacement, 'read it', 'fresh-session');
  await many();
  assert.deepEqual(prompts(replacement), [greeting.message, 'QUEUED AFTER DROP'],
    'the queued message follows the greeting, in order');
  finishClaude(replacement, 'done', 'fresh-session');
  await queued;
  assert.equal(made.runtime.sessionChangeActive, false, 'the hold is released once the greeting settles');
  assert.equal(said(book).length, 0);
});

test('a repeated-crash drop on a main window stays silent and holds nothing', async t => {
  const made = makeManaged(t);
  await makeIdle(made);
  wire(t, made);
  made.runtime.stop();
  made.runtime._restartCount = 2;
  made.runtime.start();
  made.procs.at(-1).emit('close', 1);
  await many();
  assert.equal(made.runtime.sessionId, null);
  assert.equal(made.openings.length, 0, 'a main window greets nobody');
  assert.equal(made.runtime.sessionChangeActive, false, 'no hold exists to release');
  const queued = made.runtime.send('NEXT AFTER DROP', { source: 'dm' });
  await many();
  const replacement = made.procs.at(-1);
  replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  await many();
  assert.deepEqual(prompts(replacement), ['NEXT AFTER DROP']);
  finishClaude(replacement, 'done', 'fresh-session');
  await queued;
});

test('a repeated-crash drop on a collected side sends no greeting', async t => {
  const made = makeManaged(t, { config: { ...SIDE, side: { ...SIDE.side, collected: true } } });
  await makeIdle(made);
  wire(t, made);
  made.runtime.stop();
  made.runtime._restartCount = 2;
  made.runtime.start();
  made.procs.at(-1).emit('close', 1);
  await many();
  assert.equal(made.runtime.sessionId, null);
  assert.equal(made.openings.length, 0, 'a collected side has nobody to greet');
  assert.equal(made.runtime.sessionChangeActive, false);
});

test('a normal rotation never greets', async t => {
  const made = makeManaged(t, {
    config: SIDE,
    wash: async () => ({ status: 'done' }),
  });
  await makeIdle(made);
  wire(t, made);
  assert.deepEqual(made.runtime.rotate(), { queued: false, rotating: true });
  await many();
  assert.equal(made.openings.length, 0);
});

// Contract row (C-001, B1a): a side window whose session is wash-locked —
// ledger says the one automatic attempt already ran, so no fallback fires —
// with a message still held, is forced. The greeting must be the first thing
// the fresh session sees; the held message drains once, after it.
test('held messages wait for the greeting, then drain once (B1a, C-001)', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'side-rotate-greeting-'));
  fs.writeFileSync(path.join(root, 'session_tester.json'), JSON.stringify({
    sessionId: 's-restart', localSessionId: 'local-1',
    sessions: [{ localSessionId: 'local-1', sessionId: 's-restart', runner: 'claude',
      sessionMessages: 3, autoWashAttempted: true,
      washFailure: { reason: 'prewrite_exited', stage: 'prewrite_failed',
        at: '2026-11-02T00:00:00.000Z', current: 1, limit: 1, by: 'tokens' } }],
  }));
  const made = makeManaged(t, { config: SIDE, root });
  const book = wire(t, made);
  assert.equal(made.runtime.washLocked(), true);
  // caller 'dm' is on the wash-lock allowlist (deliverable → canArchive false),
  // while the login lock keeps it queued — the queue that must not beat the
  // greeting. Asserting canArchive() === false here is what makes the
  // {force:true} gate load-bearing for this test.
  // The login lock holds the send in the queue without spawning a process;
  // the wash lock makes that caller-'dm' job deliverable, so canArchive() is
  // false and only the {force:true} gate gets the hold.
  made.loginGate.locked = true;
  const held = made.runtime.send('HELD MESSAGE', { source: 'dm', caller: 'dm' });
  held.catch(() => {});
  await settle();
  assert.equal(made.runtime.status().queueLength, 1, 'the queued message waits');
  assert.equal(made.runtime.canArchive(), false, 'a deliverable queued message needs the force gate');

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true },
    'force ignores the old-session wash lock');
  await many();
  made.loginGate.locked = false;
  made.runtime.start();
  const replacement = made.procs.at(-1);
  replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  await many();

  assert.equal(made.openings.length, 1);
  const [greeting] = made.openings;
  assert.deepEqual(prompts(replacement), [greeting.message],
    'the greeting runs while the held message waits behind the lock');
  finishClaude(replacement, 'read it', 'fresh-session');
  await many();
  assert.deepEqual(prompts(replacement), [greeting.message, 'HELD MESSAGE'],
    'the held message is delivered once, after the greeting');
  finishClaude(replacement, 'done', 'fresh-session');
  await held;
  assert.equal(said(book).length, 0);
});

// Contract row (C-002): the fresh process becomes ready — and a message
// arrives — while the briefing lookup is still in flight. The hold must keep
// the queue shut until the greeting lands.
test('a ready process and an arriving message wait for the greeting lookup (B1b)', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  let releaseLookup;
  const lookup = new Promise((resolve) => { releaseLookup = resolve; });
  const book = wire(t, made, { threads: {
    getThread: THREADS.getThread,
    threadOrders: async () => { await lookup; return THREADS.threadOrders(); },
  } });

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  const replacement = made.procs.at(-1);
  const arrived = made.runtime.send('ARRIVED DURING LOOKUP', { source: 'dm' });
  await settle();
  await many();
  assert.deepEqual(prompts(replacement), [], 'nothing drains while the hold is up');
  assert.equal(made.openings.length, 0, 'the lookup has not landed yet');

  releaseLookup();
  await many();
  assert.equal(made.openings.length, 1);
  const [greeting] = made.openings;
  replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  assert.deepEqual(prompts(replacement), [greeting.message],
    'the greeting still wins the first slot');
  finishClaude(replacement, 'read it', 'fresh-session');
  await many();
  assert.deepEqual(prompts(replacement), [greeting.message, 'ARRIVED DURING LOOKUP'],
    'the arriving message is delivered once, after the greeting');
  finishClaude(replacement, 'done', 'fresh-session');
  await arrived;
  assert.equal(said(book).length, 0);
});

// Contract row: assembling the greeting fails — release the hold and let the
// queued message through anyway.
test('a failed greeting assembly releases the hold and logs one line', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  // A throwing read port is swallowed inside briefingContext; the assembly
  // failure path is the call site itself exploding (a missing port).
  const book = wire(t, made, { threads: { getThread: null, threadOrders: async () => [] } });

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  const replacement = made.procs.at(-1);
  const arrived = made.runtime.send('AFTER FAILURE', { source: 'dm' });
  await many();
  replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  await many();

  assert.equal(made.openings.length, 0);
  assert.equal(made.runtime.sessionChangeActive, false, 'the hold is released');
  assert.deepEqual(prompts(replacement), ['AFTER FAILURE'], 'queued work drains normally');
  const lines = said(book);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.ok(lines[0].text.includes('开场白没拼出来'));
  finishClaude(replacement, 'done', 'fresh-session');
  await arrived;
});

// A broken prompt must reject the greeting turn through the real runner path,
// release its own lock, and leave a repaired follow-up able to start normally.
test('a forced rotation prompt read failure rejects the greeting, releases the hold, and recovers', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  const book = wire(t, made);
  const prompt = path.join(made.root, 'SYSTEM.md');
  fs.symlinkSync('missing-persona.md', prompt);

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  assert.equal(made.procs.length, 1, 'the broken prompt prevents a replacement process');
  assert.equal(made.openings.length, 1, 'the greeting is attempted through the held queue');
  assert.equal(made.runtime.status().state, 'error');
  assert.equal(made.runtime.sessionChangeActive, false, 'the greeting finally releases the hold');
  const lines = said(book);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.ok(lines[0].text.includes('开场白没送到'));
  assert.ok(lines[0].text.includes(prompt));

  fs.unlinkSync(prompt);
  fs.writeFileSync(prompt, 'repaired side persona');
  const after = made.runtime.send('AFTER PROMPT REPAIR', { source: 'dm' });
  await settle();
  const replacement = made.procs.at(-1);
  assert.deepEqual(prompts(replacement), ['AFTER PROMPT REPAIR']);
  finishClaude(replacement, 'done', 'fresh-session');
  assert.equal((await after).text, 'done');
});

// Contract row: the fresh process gives up before the greeting can run — the
// hold must not stay up forever; the greeting is cancelled and the queue frees.
test('a dead fresh process releases the hold and cancels the greeting', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  const book = wire(t, made);

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  assert.equal(made.runtime.sessionChangeActive, true, 'the greeting owns the hold');
  made.manager.emit('gave-up', { agent: 'tester', kind: 'handshake' });
  await many();

  assert.equal(made.runtime.sessionChangeActive, false, 'gave-up releases the hold');
  const lines = said(book);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.ok(lines[0].text.includes('开场白没送到'), 'the cancelled send is logged');
});

// Contract row: a second emergency rotation while the hold is up is busy; the
// next one after the hold releases works.
test('a second force during the greeting hold is busy, the next one rotates', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  let releaseLookup;
  const lookup = new Promise((resolve) => { releaseLookup = resolve; });
  wire(t, made, { threads: {
    getThread: THREADS.getThread,
    threadOrders: async () => { await lookup; return THREADS.threadOrders(); },
  } });

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  assert.equal(made.runtime.sessionChangeActive, true);
  assert.deepEqual(made.runtime.rotate({ force: true }), { ok: false, reason: 'agent_busy' },
    'a second force while the greeting holds the lock is busy');

  releaseLookup();
  await many();
  const first = made.procs.at(-1);
  first.say({ type: 'system', subtype: 'init', session_id: 'fresh-one' });
  await many();
  assert.equal(made.openings.length, 1);
  finishClaude(first, 'read it', 'fresh-one');
  await many();
  assert.equal(made.runtime.sessionChangeActive, false, 'hold released after the greeting settles');

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true },
    'a later force rotates again');
  await many();
  const second = made.procs.at(-1);
  second.say({ type: 'system', subtype: 'init', session_id: 'fresh-two' });
  await many();
  assert.equal(made.openings.length, 2, 'the second rotation greets again');
  const [latest] = made.openings.slice(-1);
  assert.deepEqual(prompts(second), [latest.message]);
  finishClaude(second, 'read it', 'fresh-two');
});

// Contract row (C-003): if the greeting turn never finishes, the ordinary
// turn watchdog still kills it — the send settles, the hold is released, and
// the queue is not stuck forever.
test('a greeting turn that never finishes is killed by the watchdog and releases the hold', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  const book = wire(t, made);

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  const replacement = made.procs.at(-1);
  replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  await many();
  const queued = made.runtime.send('AFTER WATCHDOG', { source: 'dm' });
  queued.catch(() => {});
  await many();
  assert.equal(made.runtime.sessionChangeActive, true, 'the hold is up while the greeting hangs');

  // The ordinary turn watchdog fires _killAndRestart exactly like this when
  // the turn produces no output (turn-watchdogs.js idle deadline).
  made.runtime._killAndRestart('no output for 10min');
  await many();
  assert.equal(made.runtime.sessionChangeActive, false, 'the send settled and released the hold');
  const lines = said(book);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.ok(lines[0].text.includes('开场白没送到'), 'the watchdog settle is logged');
  // The queued message drains on the replacement process, once, normally.
  // (start() directly instead of waiting out the 2s restart backoff.)
  made.runtime.start();
  const recovered = made.procs.at(-1);
  recovered.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  await many();
  finishClaude(recovered, 'read it', 'fresh-session');
  await queued;
  assert.deepEqual(prompts(recovered), ['AFTER WATCHDOG']);
});

test('the greeting precedes the interrupted replay, then the already waiting message', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  const book = wire(t, made);
  const running = made.runtime.send('RUNNING TURN', { source: 'dm' });
  running.catch(() => {});
  await many();
  assert.equal(made.runtime.state, 'busy', 'a turn is running when the drop lands');
  made.runtime._restartCount = 2;
  const waiting = made.runtime.send('WAITING BEHIND', { source: 'dm' });
  waiting.catch(() => {});
  await many();
  made.procs.at(-1).emit('close', 1);
  await many();
  assert.equal(made.runtime.sessionId, null, 'the drop took the session');

  const replacement = made.procs.at(-1);
  replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  await many();
  const greeting = made.openings[0].message;
  assert.deepEqual(prompts(replacement), [greeting], 'the greeting owns the first prompt');
  finishClaude(replacement, 'read it', 'fresh-session');
  await many();
  assert.deepEqual(prompts(replacement), [greeting, 'RUNNING TURN'],
    'the interrupted turn resumes before the waiting message');
  finishClaude(replacement, 'running done', 'fresh-session');
  assert.equal((await running).text, 'running done');
  await many();
  assert.deepEqual(prompts(replacement), [greeting, 'RUNNING TURN', 'WAITING BEHIND'],
    'the waiting message keeps its place after the original turn');
  finishClaude(replacement, 'waiting done', 'fresh-session');
  assert.equal((await waiting).text, 'waiting done');
  await many();
  assert.equal(said(book).length, 0);
});

// 生死表：急救口 × 刚丢会话 — the drop's greeting already owns the first slot,
// so an emergency rotation right behind it greets nobody a second time.
test('an emergency rotation right after a dropped session sends no second greeting', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  const book = wire(t, made);
  made.runtime.stop();
  made.runtime._restartCount = 2;
  made.runtime.start();
  made.procs.at(-1).emit('close', 1);
  await many();
  assert.equal(made.runtime.sessionId, null, 'the third pre-handshake exit dropped the session');
  assert.equal(made.openings.length, 1, 'the drop queued one greeting');

  assert.deepEqual(made.runtime.rotate({ force: true }), { ok: false, reason: 'agent_busy' },
    'the held greeting still owns the fresh session first slot');
  await many();
  assert.equal(made.openings.length, 1, 'no second opening for the same window');

  const replacement = made.procs.at(-1);
  replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  await many();
  finishClaude(replacement, 'read it', 'fresh-session');
  await many();
  assert.equal(made.runtime.sessionChangeActive, false, 'the greeting settled and freed the hold');
  assert.equal(said(book).length, 0);

  // Once settled, the next emergency rotation is a different session and greets once.
  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  assert.equal(made.openings.length, 2, 'one greeting per forced session');
  const second = made.procs.at(-1);
  second.say({ type: 'system', subtype: 'init', session_id: 'second-session' });
  await many();
  finishClaude(second, 'read it', 'second-session');
  await many();
  assert.equal(made.runtime.sessionChangeActive, false);
});

// 生死表：开场白那一轮被拒 — that turn ends as a failure, the hold frees, and
// whatever waited behind it drains in order.
test('a rejected greeting turn ends that turn, frees the hold and drains what waited', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  const book = wire(t, made);
  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  const replacement = made.procs.at(-1);
  replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  await many();
  const queued = made.runtime.send('AFTER REJECTED', { source: 'dm' });
  queued.catch(() => {});
  await many();
  assert.equal(made.runtime.sessionChangeActive, true, 'the greeting still owns the hold');
  const greeting = made.openings[0].message;
  assert.deepEqual(prompts(replacement), [greeting], 'the greeting is the only admitted prompt');

  replacement.say({ type: 'result', is_error: true, result: 'No API key found for openai-codex.',
    session_id: 'fresh-session' });
  await many();
  assert.equal(made.runtime.sessionChangeActive, false, 'the failed greeting released the hold');
  const lines = said(book);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.ok(lines[0].text.includes('开场白没送到'));
  assert.deepEqual(prompts(replacement), [greeting, 'AFTER REJECTED'],
    'the message that waited follows the failed greeting, once');
  finishClaude(replacement, 'done', 'fresh-session');
  await queued;
});

// 生死表：副窗收起 × 刚丢会话（新会话刚起来、开场白这一轮还没走完）— the
// window is still starting, so collect() defers: the greeting takes its turn
// as usual and the hold is freed by that turn.
test('a collect arriving during the dropped session first turn defers and the greeting still goes', async t => {
  const made = makeManaged(t, { config: { ...SIDE, displayName: '甲 · 换窗线' } });
  await makeIdle(made);
  const book = wire(t, made);
  made.runtime.stop();
  made.runtime._restartCount = 2;
  made.runtime.start();
  made.procs.at(-1).emit('close', 1);
  await many();
  assert.equal(made.runtime.sessionId, null, 'the third pre-handshake exit dropped the session');
  assert.equal(made.runtime.sessionChangeActive, true, 'the drop took the hold');
  assert.equal(made.openings.length, 1, 'the greeting is queued behind the hold');

  const rig = rigged(t, made);
  await rig.sides.collect('tester');
  assert.equal(made.manager.get('tester').side.collected, false,
    'the collect waits: the window is not idle while its first turn is due');

  const replacement = made.procs.at(-1);
  replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  await many();
  assert.deepEqual(prompts(replacement), [made.openings[0].message],
    'the greeting is the first prompt of the fresh session, the collect did not jump it');
  assert.equal(made.runtime.sessionChangeActive, true, 'the hold is still the greeting own');
  finishClaude(replacement, 'read it', 'fresh-session');
  await many();
  assert.equal(made.runtime.sessionChangeActive, false, 'the greeting turn settling freed the hold');
  assert.equal(made.manager.get('tester').side.collected, false, 'a deferred collect never collects on its own');
  assert.equal(said(book).length, 0);
});

// 生死表：副窗收起 × 刚丢会话 — the other moment: collect() is already running
// (its mark is on) when the session drops. The greeting stays silent — the
// collect owns the note — and the hold nobody claims is freed at once, so what
// waits behind it still goes.
test('a drop while the collect is already running sends no greeting and frees the hold at once', async t => {
  const made = makeManaged(t, { config: { ...SIDE, displayName: '甲 · 换窗线' } });
  await makeIdle(made);
  wire(t, made);
  const rig = rigged(t, made, { collectTimeoutMs: 120 });
  // Park the collect inside its first order read so the drop lands with its
  // mark on; the read after the note must not park again.
  let releaseRead;
  let reads = 0;
  const orders = [{ id: 'WO-999', status: 'in_progress', title: '换窗' }];
  rig.sides.threads.threadOrders = () => (++reads === 1
    ? new Promise((resolve) => { releaseRead = resolve; })
    : Promise.resolve(orders));
  const running = rig.sides.collect('tester');
  await many();
  assert.equal(made.runtime.sessionChangeActive, false);
  made.runtime.stop();
  made.runtime._restartCount = 2;
  made.runtime.start();
  made.procs.at(-1).emit('close', 1);
  await many();
  assert.equal(made.runtime.sessionId, null, 'the third pre-handshake exit dropped the session');
  assert.equal(made.runtime.sessionChangeActive, false, 'the hold nobody claimed was freed at once');
  assert.equal(made.openings.length, 0, 'a collecting window is never greeted');
  const queued = made.runtime.send('AFTER COLLECT DROP', { source: 'dm' });
  queued.catch(() => {});
  await many();
  releaseRead(orders);
  await running;
  await many();
  const replacement = made.runtime.proc;
  assert.ok(replacement, 'the replacement process is running before its prompts are read');
  assert.ok(prompts(replacement).includes('AFTER COLLECT DROP'), JSON.stringify(prompts(replacement)));
});

// 生死表：pi 拒掉开场白那一轮 × 刚丢会话 — the greeting prompt carries an id and
// pi answers that id with success:false: the greeting turn fails, the hold is
// freed, and what waited behind it goes.
test('a pi window rejecting the greeting right after a dropped session frees the queue', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'side-rotate-greeting-pi-'));
  const made = makeManaged(t, { root, config: {
    ...SIDE, displayName: '甲 · 换窗线', runner: 'pi',
    pi: { provider: 'provider-a', model: 'model-a', command: [process.execPath],
      sessionDir: path.join(root, 'pi-sessions'), extensions: [], args: [] },
  } });
  await makeIdlePi(made);
  const book = wire(t, made);
  made.runtime.stop();
  made.runtime._restartCount = 2;
  made.runtime.start();
  made.procs.at(-1).emit('close', 1);
  await many();
  assert.equal(made.runtime.sessionId, null, 'the third pre-handshake exit dropped the session');
  assert.equal(made.runtime.sessionChangeActive, true, 'the drop took the hold');
  assert.equal(made.openings.length, 1, 'the greeting waits behind the hold');

  const replacement = made.procs.at(-1);
  made.runtime.start();
  await many();
  assert.equal(made.runtime.proc, made.procs.at(-1), 'the fresh process is the running one');
  const fresh = made.procs.at(-1);
  readyPi(fresh, 'fresh-session');
  await many();
  const greeting = messages(fresh).filter((message) => message.type === 'prompt').at(-1);
  assert.equal(typeof greeting.id, 'string', 'the greeting prompt carries an id');
  assert.equal(greeting.message, made.openings[0].message);

  const queued = made.runtime.send('AFTER REJECTED', { source: 'dm' });
  queued.catch(() => {});
  await many();
  fresh.say({ type: 'response', command: 'prompt', id: greeting.id, success: false,
    error: 'No API key found for openai-codex.' });
  await many();
  assert.equal(made.runtime.sessionChangeActive, false, 'the rejected greeting freed the hold');
  const sent = messages(fresh).filter((message) => message.type === 'prompt').map((message) => message.message);
  assert.deepEqual(sent, [greeting.message, 'AFTER REJECTED'], 'the message that waited follows, once');
  finishPi(fresh);
});

// R2-B3 regression: a first rotation's late async cleanup must not release
// the second rotation's hold — only the token that rotation itself took.
test('a stale lookup from a first rotation cannot release the second hold (R2-B3)', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  let firstLookup;
  const firstWait = new Promise((resolve) => { firstLookup = resolve; });
  let call = 0;
  wire(t, made, { threads: {
    getThread: THREADS.getThread,
    threadOrders: async () => {
      call++;
      if (call === 1) await firstWait;
      return THREADS.threadOrders();
    },
  } });

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  assert.equal(made.runtime.sessionChangeActive, true, 'the first rotation holds its lock');
  // The first fresh process gives up before the lookup returns: its hold is
  // released and a second emergency rotation may take a fresh one.
  made.manager.emit('gave-up', { agent: 'tester', kind: 'handshake' });
  await many();
  assert.equal(made.runtime.sessionChangeActive, false, 'gave-up freed the first hold');

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  assert.equal(made.runtime.sessionChangeActive, true, 'the second rotation holds its own lock');
  const secondJob = made.runtime.send('WORK FOR SECOND SESSION', { source: 'dm' });
  secondJob.catch(() => {});
  await many();

  // The first rotation's lookup finally returns; its send is refused (stale
  // token), and its finally must not drop the second hold.
  firstLookup();
  await many();
  assert.equal(made.runtime.sessionChangeActive, true, 'the second hold survived the late callback');

  const second = made.procs.at(-1);
  second.say({ type: 'system', subtype: 'init', session_id: 'second-session' });
  await many();
  const [greeting] = made.openings.slice(-1);
  assert.deepEqual(prompts(second), [greeting.message],
    'the second greeting is still the first thing delivered');
  finishClaude(second, 'read it', 'second-session');
  await many();
  assert.deepEqual(prompts(second), [greeting.message, 'WORK FOR SECOND SESSION'],
    'the queued message drains once, after the second greeting');
  finishClaude(second, 'done', 'second-session');
  await secondJob;
});

// C-005: a side collected while its greeting still waits behind the hold must
// never be delivered; the hold frees and later work runs normally.
test('a side collected before the greeting dequeues never delivers it (C-005)', async t => {
  // A private side object: this test flips collected, and SIDE is shared.
  const made = makeManaged(t, { config: { side: { ...SIDE.side } } });
  await makeIdle(made);
  let releaseLookup;
  const lookup = new Promise((resolve) => { releaseLookup = resolve; });
  const book = wire(t, made, { threads: {
    getThread: THREADS.getThread,
    threadOrders: async () => { await lookup; return THREADS.threadOrders(); },
  } });

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  assert.equal(made.runtime.sessionChangeActive, true, 'the greeting owns the hold');
  made.manager.get('tester').side.collected = true;

  releaseLookup();
  await many();
  const replacement = made.procs.at(-1);
  await many();

  assert.equal(made.runtime.sessionChangeActive, false, 'the hold is released');
  // openings records the send call itself; freshness drops it at dequeue, so
  // the assembled message exists but nothing reaches the process.
  assert.equal(made.openings.length, 1, 'the greeting was assembled after the late lookup');
  assert.equal(prompts(replacement).length, 0, 'nothing was delivered to the collected window');
  const work = made.runtime.send('AFTER COLLECT', { source: 'dm' });
  await many();
  replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  finishClaude(replacement, 'done', 'fresh-session');
  await work;
  assert.deepEqual(prompts(replacement), ['AFTER COLLECT'], 'later work runs normally');
  assert.equal(said(book).length, 0, 'a skipped delivery is not a failure');
});

// C-003: the force gate may only skip the queue-empty check — a window that is
// genuinely blocked (busy turn, another lock, fork, ...) must still refuse.
test('the force gate still refuses a blocked window (C-003)', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  const work = made.runtime.send('KEEP BUSY', { source: 'dm' });
  work.catch(() => {});
  await many();
  assert.equal(made.runtime._sessionChangeBlocked(), true, 'an active turn blocks session change');
  assert.equal(made.runtime.beginSessionChange({ force: true }), null,
    'force only skips the queue check, not the busy gate');
  finishClaude(made.procs[0], 'done', 'old-session');
  await work;
});

test('server.js wires the greeting listener during build', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  const build = source.match(/function build\(.*?\n\}/s)?.[0] || '';
  assert.match(build, /createSideRotateGreeting\(\{/, 'dropping the wiring silences every greeting');
});

test('a failed greeting send leaves a diagnosable log line, never an unhandled rejection', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  const book = wire(t, made);
  made.manager.sendBackgroundMessage = () => Promise.reject(new Error('boom'));
  const result = made.runtime.rotate({ force: true });
  assert.deepEqual(result, { queued: false, rotating: true }, 'the rotate reply is unaffected');
  await many();
  assert.equal(made.runtime.sessionChangeActive, false, 'the hold is released after the failed send');
  const lines = said(book);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.equal(lines[0].agent, 'tester');
  assert.ok(lines[0].text.includes('开场白没送到'), 'the line says what failed');
  assert.ok(lines[0].text.includes('boom'), 'the line carries the real reason');
});

test('a failed greeting assembly also leaves a diagnosable log line', async t => {
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  const book = wire(t, made, { threads: { getThread: null, threadOrders: async () => [] } });
  made.manager.sendBackgroundMessage = () => Promise.reject(new Error('must not be called'));
  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  const lines = said(book);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.equal(lines[0].agent, 'tester');
  assert.ok(lines[0].text.includes('开场白没拼出来'), 'the line says what failed');
  assert.ok(lines[0].text.includes('getThread'), 'the line carries the real reason');
});

// R3-B1 / C-006: the collection below drives a real collect()/resume() — a
// side row in a real roster store, thread reads through the same side-threads
// layer production uses. The greeting listener gets sides.threads, exactly
// like server.js wires it.
// The note wait is a real-time limit: a busy machine can miss a short one, so the default
// is generous; the cases that are let through by that limit pass a short one themselves.
function rigged(t, made, { collectTimeoutMs = 5000, homeBridge = null } = {}) {
  const dir = made.root;
  const store = open(path.join(dir, 'test.db'));
  ensure(store.db);
  if (!homeBridge) {
    store.thread.create.run('主线', 'owner', 'building', 'public', 'main', '', '', null, '', '', null, '');
    store.thread.create.run('分支 · 换窗线', 'owner', 'building', 'public', 'branch', '', '', null, '', '主线', null, '');
  }
  const workspaces = [{ id: 'ws', displayName: 'W', workDir: dir }];
  const raw = [{
    id: 'tester', displayName: '甲 · 换窗线', transport: 'local', runner: 'claude',
    workDir: dir, workspace: 'ws',
    side: { parent: 'main', parentThread: '主线', branch: '分支 · 换窗线', collected: false, resume: 'session' },
  }];
  const rosterStore = createRosterStore({
    manager: made.manager, identity: { replace() {} }, workspace: { refresh() {} },
    config: { workspaces }, roster: raw, agentsFile: path.join(dir, 'agents.json'),
  });
  rosterStore.writeRoster(rosterStore.roster);
  const book = new LogBook(path.join(dir, 'logs', 'sides'), { mirror: false });
  const sides = createSideWindows({
    manager: made.manager, rosterStore, store, homeBridge, logbook: book,
    collectTimeoutMs,
  });
  createSideRotateGreeting({
    manager: made.manager, workspaces, threads: sides.threads,
    say: createSay({ logbook: book, kind: 'side-window' }),
  });
  t.after(() => { try { book.close(); } catch {} try { store.close(); } catch {} });
  return { sides, store, book, homeBridge };
}

// A one-shot read gate over the homeBridge protocol: the first call for each
// gated url waits, so the collect's own holder read can never wedge behind
// the same lock that is holding the greeting open.
function gatedHome() {
  const gated = new Map();
  return {
    threadProtocol: new (require('../src/lib/HomeThreadProtocol'))('external'),
    gate(url) { gated.set(url, new Promise((resolve) => { gated.set(`${url}:release`, resolve); })); },
    release(url) { gated.get(`${url}:release`)?.(); },
    async requestData(method, url, body) {
      const gate = gated.get(url);
      if (gate) { gated.delete(url); await gate; }
      if (method === 'get' && url === '/api/orders?brief=1&thread=%E4%B8%BB%E7%BA%BF') return [];
      if (url.startsWith('/api/threads/')) {
        const name = homeThreadName(url);
        if (method === 'patch') return { ok: true };
        if (method === 'get') {
          const gate = gated.get(name);
          if (gate) { gated.delete(name); await gate; }
          return { name, status: 'building', goal: '分支目标', parent: '主线', holder: '' };
        }
      }
      return null;
    },
  };
}

// A greeting already queued behind its own hold; collecting must release the
// hold, splice the greeting, and deliver the collect note before anything
// else after the side comes back.
test('a real collect frees the greeting hold and the greeting never comes back', async t => {
  const made = makeManaged(t, { config: { ...SIDE, displayName: '甲 · 换窗线' } });
  await makeIdle(made);
  const rig = rigged(t, made, { collectTimeoutMs: 120 });

  made.loginGate.locked = true;
  made.runtime.rotate({ force: true });
  await many();
  assert.equal(made.runtime.sessionChangeActive, true, 'the greeting owns the hold');
  assert.ok(made.openings.some(opening => opening.options.sessionChangeToken), 'the greeting was queued');
  assert.equal(made.runtime.state, 'stopped', 'the login lock kept the replacement from spawning');
  assert.equal(made.runtime.queue.length, 1, 'only the greeting sits in the queue');

  await rig.sides.collect('tester');
  assert.equal(made.runtime.sessionChangeActive, false, 'collect released the greeting hold');
  assert.equal(made.runtime.queue.some(job => job.opts.sessionChangeToken), false,
    'the queued greeting was spliced, not left to deliver later');
  assert.equal(made.manager.get('tester').side.collected, true);
  assert.equal(made.procs.length, 1, 'the login lock kept the freed hold from pulling the process up');

  made.loginGate.locked = false;
  const res = await rig.sides.resume({ id: 'tester' });
  assert.equal(res.ok, true);
  await many();
  const woken = made.procs.at(-1);
  woken.say({ type: 'system', subtype: 'init', session_id: 'woken-session' });
  await many();
  assert.equal(made.openings.length, 3, 'greeting + collect note + resume message');
  assert.equal(prompts(woken)[0], made.openings[1].message, 'the collect note comes first');
  finishClaude(woken, 'noted', 'woken-session');
  await many();
  assert.equal(prompts(woken)[1], made.openings[2].message, 'then the resume message');
  assert.notEqual(prompts(woken)[0], made.openings[0].message, 'the old greeting is never delivered');
  finishClaude(woken, 'ok', 'woken-session');
  await many();
  assert.deepEqual(prompts(woken).slice(2), [], 'nothing else leaks in');
});

// The greeting is still assembling when collect lands: the emitted collect
// frees the hold first, so the "note the next step" message delivers without
// waiting out the timeout, and the late assembly never sends.
test('a collect during greeting assembly sends the note at once and aborts the send', async t => {
  const made = makeManaged(t, { config: { ...SIDE, displayName: '甲 · 换窗线' } });
  await makeIdle(made);
  const home = gatedHome();
  const rig = rigged(t, made, { homeBridge: home });

  home.gate('分支 · 换窗线');
  made.runtime.rotate({ force: true });
  await many();
  assert.equal(made.runtime.sessionChangeActive, true, 'the hold is taken while the greeting assembles');
  const replacement = made.procs.at(-1);
  await many();
  assert.equal(made.runtime.state, 'idle');

  const collecting = rig.sides.collect('tester');
  await many();
  const collectNote = made.openings.find(opening => !opening.options.sessionChangeToken);
  assert.ok(collectNote, 'the collect note was sent');
  assert.deepEqual(prompts(replacement), [collectNote.message],
    'the note delivered at once — the freed hold did not hold it behind the timeout');
  replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
  finishClaude(replacement, 'noted', 'fresh-session');
  await many();
  await collecting;
  assert.equal(said(rig.book).some(row => row.text.includes('等它记')), false,
    'no timeout line');

  home.release('分支 · 换窗线');
  await many();
  assert.equal(made.openings.length, 1, 'collect note only — the greeting aborted before it could queue');
  assert.equal(made.manager.get('tester').side.collected, true);

  const res = await rig.sides.resume({ id: 'tester' });
  assert.equal(res.ok, true);
  await many();
  const woken = made.procs.at(-1);
  woken.say({ type: 'system', subtype: 'init', session_id: 'woken-session' });
  await many();
  assert.equal(made.openings.length, 2, 'collect note + resume message');
  assert.deepEqual(prompts(woken), [made.openings[1].message], 'the resume message is first');
  finishClaude(woken, 'ok', 'woken-session');
  await many();
});

// A stopped side with queued work: freeing the hold pulls the process up
// (C-008 allows this — the collect note would start it anyway), and the note
// still lands before the greeting ever could.
test('a stopped side collects: the note lands first on the pulled-up process', async t => {
  const made = makeManaged(t, { config: { ...SIDE, displayName: '甲 · 换窗线' } });
  await makeIdle(made);
  const home = gatedHome();
  const rig = rigged(t, made, { homeBridge: home });

  home.gate('分支 · 换窗线');
  made.runtime.rotate({ force: true });
  const heldWork = made.runtime.send('HELD-MSG', { source: 'dm' });
  heldWork.catch(() => {});
  await many();
  assert.equal(made.runtime.sessionChangeActive, true, 'the hold is taken while the greeting assembles');
  assert.equal(made.runtime.queue.length, 1, 'HELD-MSG waits behind the hold');
  // Stand the window down while the replacement is still starting: the
  // greeting can never drain, and isIdleNow counts a stopped window as idle.
  made.runtime.stop();
  await many();
  assert.equal(made.runtime.state, 'stopped');

  const collecting = rig.sides.collect('tester');
  await many();
  assert.equal(made.procs.length, 3, 'freeing the hold pulled the process up');
  const pulled = made.procs.at(-1);
  pulled.say({ type: 'system', subtype: 'init', session_id: 'pulled-session' });
  await many();
  assert.equal(prompts(pulled)[0], 'HELD-MSG', 'queued work drains first, before the note');
  finishClaude(pulled, 'held done', 'pulled-session');
  await many();
  await heldWork;
  const collectNote = made.openings.find(opening => !opening.options.sessionChangeToken);
  assert.ok(collectNote, 'the collect note was sent');
  assert.equal(prompts(pulled)[1], collectNote.message,
    'the collect note lands before the greeting ever could');
  finishClaude(pulled, 'noted', 'pulled-session');
  await many();
  await collecting;

  home.release('分支 · 换窗线');
  await many();
  assert.equal(made.openings.some(opening => opening.options.sessionChangeToken), false,
    'the greeting aborted before it could queue');
  assert.equal(made.runtime.sessionChangeActive, false);
  assert.equal(made.runtime.queue.length, 0);
  assert.equal(made.manager.get('tester').side.collected, true);

  const res = await rig.sides.resume({ id: 'tester' });
  assert.equal(res.ok, true);
  await many();
  const woken = made.procs.at(-1);
  woken.say({ type: 'system', subtype: 'init', session_id: 'woken-session' });
  await many();
  assert.deepEqual(prompts(woken), [made.openings[1].message], 'the resume message is first');
  finishClaude(woken, 'ok', 'woken-session');
  await many();
});

// C-009 / R4-Q1: a forced rotation landing while the collect is still in
// flight must not take a lock or queue a greeting. Two moments, same rules:
// the collect is stuck reading orders (#5471), or stuck waiting for the
// "note the next step" delivery (#5474).

// Stuck reading orders: a one-shot gate on this thread's order read holds the
// collect where #5471 probed it.
test('a forced rotation during a collect in flight stays silent (orders gate)', async t => {
  const made = makeManaged(t, { config: { ...SIDE, displayName: '甲 · 换窗线' } });
  await makeIdle(made);
  const home = gatedHome();
  const rig = rigged(t, made, { homeBridge: home, collectTimeoutMs: 120 });

  made.loginGate.locked = true;
  home.gate('/api/orders?brief=1&thread=%E4%B8%BB%E7%BA%BF');
  const collecting = rig.sides.collect('tester');
  await many();

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  assert.equal(made.runtime.sessionChangeActive, false, 'the hold was never taken');
  assert.equal(made.openings.some(opening => opening.options.sessionChangeToken), false,
    'no greeting was sent');

  home.release('/api/orders?brief=1&thread=%E4%B8%BB%E7%BA%BF');
  await collecting;
  assert.equal(made.runtime.sessionChangeActive, false, 'no lock survives the collect');
  assert.equal(made.runtime.queue.some(job => job.opts.sessionChangeToken), false,
    'no greeting job sits in the queue');
  assert.equal(made.manager.get('tester').side.collected, true);

  made.loginGate.locked = false;
  const res = await rig.sides.resume({ id: 'tester' });
  assert.equal(res.ok, true);
  await many();
  const woken = made.procs.at(-1);
  woken.say({ type: 'system', subtype: 'init', session_id: 'woken-session' });
  await many();
  assert.equal(prompts(woken)[0], made.openings[0].message, 'the collect note comes first');
  finishClaude(woken, 'noted', 'woken-session');
  await many();
  assert.equal(prompts(woken)[1], made.openings[1].message, 'then the resume message');
  finishClaude(woken, 'ok', 'woken-session');
  await many();
});

// Stuck waiting for the note: the login lock keeps the queued collect
// message undelivered, so the collect sits inside withTimeout when the
// forced rotation lands.
test('a forced rotation during a collect in flight stays silent (note wait)', async t => {
  const made = makeManaged(t, { config: { ...SIDE, displayName: '甲 · 换窗线' } });
  await makeIdle(made);
  const rig = rigged(t, made, { collectTimeoutMs: 120 });

  made.loginGate.locked = true;
  const collecting = rig.sides.collect('tester');
  await many();
  assert.equal(made.runtime.queue.length, 1, 'the collect note is queued and held back by the login lock');

  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  assert.equal(made.runtime.sessionChangeActive, false, 'the hold was never taken');
  assert.equal(made.openings.some(opening => opening.options.sessionChangeToken), false,
    'no greeting was sent');

  await collecting;
  assert.equal(made.runtime.sessionChangeActive, false, 'no lock survives the collect');
  assert.equal(made.runtime.queue.some(job => job.opts.sessionChangeToken), false,
    'no greeting job sits in the queue');
  assert.equal(made.manager.get('tester').side.collected, true);

  made.loginGate.locked = false;
  const res = await rig.sides.resume({ id: 'tester' });
  assert.equal(res.ok, true);
  await many();
  const woken = made.procs.at(-1);
  woken.say({ type: 'system', subtype: 'init', session_id: 'woken-session' });
  await many();
  assert.equal(prompts(woken)[0], made.openings[0].message, 'the collect note comes first');
  finishClaude(woken, 'noted', 'woken-session');
  await many();
  assert.equal(prompts(woken)[1], made.openings[1].message, 'then the resume message');
  finishClaude(woken, 'ok', 'woken-session');
  await many();
});

// C-011 / #5484 四-1: once collect ends, the "collecting" mark must be gone —
// a side that collected and resumed (or whose collect threw mid-flight) is an
// ordinary side again and greets on the next forced rotation.

function phases(made) {
  const seen = [];
  made.manager.on('side:collect', (event) => seen.push(event.phase || 'none'));
  return seen;
}

test('a forced rotation after collect + resume greets again', async t => {
  const made = makeManaged(t, { config: { ...SIDE, displayName: '甲 · 换窗线' } });
  await makeIdle(made);
  const rig = rigged(t, made, { collectTimeoutMs: 120 });
  const seen = phases(made);

  made.loginGate.locked = true;
  await rig.sides.collect('tester');
  assert.deepEqual(seen, ['start', 'end'], 'one collect emits start then end');
  made.loginGate.locked = false;
  const res = await rig.sides.resume({ id: 'tester' });
  assert.equal(res.ok, true);
  await many();
  const woken = made.procs.at(-1);
  woken.say({ type: 'system', subtype: 'init', session_id: 'woken-session' });
  await many();
  finishClaude(woken, 'noted', 'woken-session');
  await many();
  finishClaude(woken, 'ok', 'woken-session');
  await many();

  assert.equal(made.runtime.rotate({ force: true }).rotating, true);
  await many();
  assert.equal(made.runtime.sessionChangeActive, true, 'the greeting took the lock');
  const greet = made.openings.at(-1);
  assert.ok(greet.options.sessionChangeToken, 'the greeting rides the session-change hold');
  const proc = made.procs.at(-1);
  proc.say({ type: 'system', subtype: 'init', session_id: 'new-session' });
  await many();
  assert.equal(prompts(proc)[0], greet.message, 'the first sentence is the greeting');
  finishClaude(proc, 'ok', 'new-session');
  await many();
  assert.equal(made.runtime.sessionChangeActive, false, 'the lock frees when the greeting settles');
});

test('a forced rotation after a collect that threw still greets', async t => {
  const made = makeManaged(t, { config: { ...SIDE, displayName: '甲 · 换窗线' } });
  await makeIdle(made);
  const rig = rigged(t, made, { collectTimeoutMs: 120 });
  const seen = phases(made);

  made.loginGate.locked = true;
  const realStop = made.runtime.stop.bind(made.runtime);
  made.runtime.stop = () => { made.runtime.stop = realStop; throw new Error('stop boom'); };
  let err = null;
  try { await rig.sides.collect('tester'); } catch (e) { err = e.message; }
  assert.equal(err, 'stop boom', 'the collect blew up mid-flight');
  assert.deepEqual(seen, ['start', 'end'], 'the end phase still fired from the finally block');
  assert.equal(made.manager.get('tester').side.collected, false, 'the window was never collected');

  assert.equal(made.runtime.rotate({ force: true }).rotating, true);
  await many();
  assert.equal(made.runtime.sessionChangeActive, true, 'the greeting took the lock');
  const greet = made.openings.at(-1);
  assert.ok(greet.options.sessionChangeToken, 'the greeting rides the session-change hold');
  made.loginGate.locked = false;
  const wake = made.runtime.send('WAKE', { source: 'dm' });
  wake.catch(() => {});
  await many();
  const proc = made.procs.at(-1);
  proc.say({ type: 'system', subtype: 'init', session_id: 'new-session' });
  await many();
  assert.equal(prompts(proc)[0], greet.message, 'the greeting delivered first');
  finishClaude(proc, 'ok', 'new-session');
  await many();
  assert.equal(made.runtime.sessionChangeActive, false, 'the lock frees when the greeting settles');
});

test('rotation greetings keep automatic home replies and use external hints only when configured', async t => {
  for (const [kind, group] of [['mousecrew', 'sample-publish {name} {as}'],
    ['external', 'sample-publish {name} {as}'], ['external', undefined]]) {
    const made = makeManaged(t, { config: { ...SIDE, displayName: 'Sample side' } });
    await makeIdle(made);
    wire(t, made, { homeBridge: { config: { kind, replyHints: { group } } },
      workspaces: [{ id: 'ws', displayName: 'W', workDir: made.root, homeIdentity: { id: 'sample-a', aliases: [] } }] });

    assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
    await many();
    const replacement = made.procs.at(-1);
    replacement.say({ type: 'system', subtype: 'init', session_id: 'fresh-session' });
    await settle();
    finishClaude(replacement, 'read it', 'fresh-session');
    await settle();

    assert.equal(made.openings.length, 1);
    const message = made.openings[0].message;
    if (kind === 'mousecrew') assert.ok(message.includes('- 家里的群叫醒你的那一轮，你最后的回复会自动以你的名字回到家里的群，不用另外发'));
    if (kind === 'external' && group) assert.ok(message.includes('- sample-publish sample-a Sample side'));
    else assert.ok(!message.includes('sample-publish'));
  }
});

test('a home start-retrying report does not release the forced-session greeting hold', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const made = makeManaged(t, { config: SIDE });
  await makeIdle(made);
  let releaseLookup;
  const lookup = new Promise(resolve => { releaseLookup = resolve; });
  const book = wire(t, made, { threads: {
    getThread: THREADS.getThread,
    threadOrders: async () => { await lookup; return THREADS.threadOrders(); },
  } });
  const reports = [];
  made.manager.on('start-retrying', event => reports.push(event));
  assert.deepEqual(made.runtime.rotate({ force: true }), { queued: false, rotating: true });
  await many();
  for (let i = 0; i < 3; i++) {
    made.procs.at(-1).emit('close', 1);
    if (i < 2) { t.mock.timers.tick(2000 * 2 ** i); await many(); }
  }
  await many();
  assert.equal(reports.length, 1, 'the manager forwarded the continuing-start report');
  assert.equal(made.runtime.sessionChangeActive, true, 'the continuing process did not give up the greeting');
  assert.equal(said(book).length, 0);
  releaseLookup();
  t.mock.timers.tick(8000);
  await many();
  const replacement = made.procs.at(-1);
  replacement.say({ type: 'system', subtype: 'init', session_id: 'eventually-ready' });
  await many();
  assert.equal(prompts(replacement).length, 1);
  finishClaude(replacement, 'opening read', 'eventually-ready');
  await many();
  assert.equal(made.runtime.sessionChangeActive, false);
});
