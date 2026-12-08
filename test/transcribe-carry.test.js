'use strict';
require('./clean-caller-env');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { normalizeAgent } = require('../src/config');
const { AgentManager } = require('../src/lib/agent-manager');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { createRosterStore } = require('../src/lib/roster-store');
const { createMouseReplacement } = require('../src/lib/mouse-replacement');
const { mouseConfigError } = require('../src/lib/window-entry');
const { createBrainSwitch } = require('../src/lib/brain-switch');
const { transcribeStage } = require('../src/lib/brain-switch-carry');
const { currentSessionFile } = require('../src/lib/session-handoff');
const { LogBook } = require('../src/lib/logbook');
const { runnerNames, washProfileFor } = require('../src/lib/runners');
const { capabilitiesFor } = require('../src/lib/runner-capabilities');
const readClaudeCodeConversation = require('../kit/import/readClaudeCodeConversation');
const readPiConversation = require('../kit/import/readPiConversation');
const claudeProjectDirectory = require('../kit/import/claudeProjectDirectory');
const defaultClaudeHome = require('../kit/import/claudeHome');
const planImport = require('../kit/import/planImport');
const washDirectories = require('../kit/core/wash-dirs/washDirectories');
const { cleanup, finishPi, makeRuntime, prompts, readyPi, stopPiAtStep } = require('./fixtures/runtime-contract-harness');

const PI_PACKAGE = path.join(__dirname, '..', 'desktop', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js');
const CLAUDE_RECORDED = path.join(__dirname, 'fixtures', 'session-tail', 'recorded', 'claude-s1-linear.jsonl');

const fakeCli = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const [runner, root, marker, sessionId, record] = process.argv.slice(2);
const say = row => process.stdout.write(JSON.stringify(row) + '\n');
if (runner === 'claude') say({ type: 'system', subtype: 'init', session_id: sessionId });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (runner === 'pi' && message.type === 'get_state') {
    say({ type: 'response', command: 'get_state', success: true,
      data: { sessionId, sessionFile: record || null, isStreaming: false,
        contextUsage: { tokens: 1000, contextWindow: 200000 } } });
    return;
  }
  if (runner === 'pi' && message.type === 'get_session_stats') {
    say({ type: 'response', id: message.id, command: 'get_session_stats', success: true,
      data: { sessionFile: record || null, contextUsage: { tokens: 1000, contextWindow: 200000 } } });
    return;
  }
  const text = message.type === 'prompt' ? message.message
    : message.type === 'user' ? message.message.content : null;
  if (typeof text !== 'string') return;
  fs.appendFileSync(path.join(root, 'received.jsonl'), JSON.stringify({ runner, text }) + '\n');
  const match = text.match(/存到[： ]+([^。\n]+\.md)/);
  if (match) {
    fs.mkdirSync(path.dirname(match[1]), { recursive: true });
    fs.writeFileSync(match[1], marker);
    const time = new Date(Date.now() + 1000);
    fs.utimesSync(match[1], time, time);
  }
  if (runner === 'claude') {
    say({ type: 'assistant', message: { content: [], usage: { input_tokens: 1000, output_tokens: 1 } } });
    say({ type: 'result', result: text, session_id: sessionId, usage: { input_tokens: 1000, output_tokens: 1 } });
  } else {
    say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
      content: [{ type: 'text', text: 'ok' }], usage: { input: 1000, output: 1 } } });
    say({ type: 'agent_settled' });
  }
});
`;

function rows(file) {
  return fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function piTexts(file) {
  const pi = require(PI_PACKAGE);
  return pi.SessionManager.open(file, path.dirname(file)).buildSessionContext().messages.map((message) => {
    if (message.role === 'compactionSummary') return { role: 'compactionSummary', text: message.summary };
    const content = message.content;
    const text = typeof content === 'string' ? content
      : (content || []).filter(block => block.type === 'text').map(block => block.text).join('\n\n');
    return { role: message.role, text };
  });
}

function oldSession({ root, runner, claudeHome, pi }) {
  if (runner === 'pi') {
    const { SessionManager } = require(PI_PACKAGE);
    const session = SessionManager.create(root, pi.sessionDir, { id: 'pi-old' });
    ['USER-ONE', 'ASSISTANT-ONE', 'USER-TWO'].forEach((text, index) => session.appendMessage({
      role: index % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text }],
    }));
    return { file: session.sessionFile, sessionId: 'pi-old' };
  }
  const file = path.join(claudeHome, 'projects', claudeProjectDirectory(root), 'cc-old.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(CLAUDE_RECORDED, file);
  return { file, sessionId: 'cc-old' };
}

function filesUnder(root) {
  if (!root || !fs.existsSync(root)) return [];
  const seen = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full); else seen.push(full);
    }
  };
  walk(root);
  return seen.sort();
}

async function until(check, diagnostic = () => null) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  assert.fail(`condition did not settle: ${JSON.stringify(diagnostic())}`);
}

function fixture(t, { runner = 'claude', content = true, accounts = false,
  windowSize = () => 200000, forge = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-transcribe-'));
  const script = path.join(dir, 'fake-cli.cjs');
  fs.writeFileSync(script, fakeCli);
  const marker = `HANDOFF-${crypto.randomUUID()}`;
  const accountsRoot = path.join(dir, 'accounts');
  const accountA = path.join(accountsRoot, 'acc-a');
  const accountB = path.join(accountsRoot, 'acc-b');
  const newClaudeHome = path.join(accountsRoot, 'acc-new');
  for (const home of accounts ? [accountA, accountB, newClaudeHome] : [newClaudeHome]) {
    fs.mkdirSync(home, { recursive: true });
  }
  const pi = { provider: 'provider-a', model: 'model-a', command: [process.execPath],
    sessionDir: path.join(dir, '.mousecrew', 'sessions', 'switcher'), extensions: [], args: [] };
  const row = { id: 'switcher', transport: 'local', runner, workDir: dir,
    claudeHome: accounts ? accountA : path.join(dir, 'old-claude-home'),
    permissions: 'ask', idleTimeoutMs: 60_000, ...(runner === 'pi' ? { pi } : {}) };
  const cfg = normalizeAgent(row);
  const procs = [];
  const logbook = new LogBook(path.join(dir, 'logs'));
  let manager;
  const fakeSpawn = (command, args, options) => {
    if (args.includes('auth') && args.includes('check')) {
      return spawn(process.execPath, ['-e',
        'console.log(JSON.stringify({status:"ready",provider:"provider-a",authType:"api_key"}))'], options);
    }
    const current = manager.runtime('switcher');
    const proc = spawn(process.execPath, [script, current.cfg.runner, dir, marker,
      current.sessionId || `new-${current.cfg.runner}`,
      currentSessionFile(fs, current.cfg, current) || ''], options);
    procs.push(proc);
    return proc;
  };
  manager = new AgentManager([cfg], { dataDir: dir, spawn: fakeSpawn, logbook });
  const config = { workspaces: [] };
  const agentsFile = path.join(dir, 'agents.json');
  const roster = createRosterStore({ manager, config, roster: [row], agentsFile,
    identity: { replace() {} }, workspace: { refresh() {} } });
  roster.writeRoster(roster.roster);
  const checkMouse = body => mouseConfigError(body, { claudeAccountsDir: accountsRoot });
  const replacement = createMouseReplacement({ manager, config, rosterStore: roster, mouseConfigError: checkMouse });
  const prepareBodies = [];
  const prepare = (id, body) => {
    prepareBodies.push({ ...body });
    return replacement.prepare(id, body);
  };
  const service = createBrainSwitch({ manager, prepare, validate: replacement.validate,
    commit: replacement.commit, afterReplace() {} }, { windowSize, ...(forge ? { forge } : {}) });
  const configHome = filesUnder(defaultClaudeHome());
  manager.setBrainSwitch(service);
  const runtime = manager.runtime('switcher');
  let oldFile = null;
  if (content) {
    const seeded = oldSession({ root: dir, runner, claudeHome: row.claudeHome, pi });
    oldFile = seeded.file;
    assert.equal(runtime.adoptSession(seeded.sessionId, null, runner), true);
    const entry = runtime.listSessions().sessions.find(item => item.sessionId === seeded.sessionId);
    assert.equal(runtime.switchSession(entry.localSessionId, 'switch').ok, true);
  }
  t.after(async () => {
    await manager.destroyAll();
    for (const proc of procs) {
      if (proc.exitCode === null && proc.signalCode === null) {
        const closed = once(proc, 'close');
        proc.kill('SIGTERM');
        await closed;
      }
    }
    logbook.close();
    const ours = new Set([claudeProjectDirectory(dir), claudeProjectDirectory(fs.realpathSync(dir))]);
    const leaked = filesUnder(defaultClaudeHome())
      .filter(file => !configHome.includes(file))
      .filter(file => [...ours].some(folder => file.includes(folder)));
    assert.deepEqual(leaked, [], '假 Claude 家没多出这扇窗口的会话');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const target = runner === 'pi' ? { runner: 'claude', claudeHome: newClaudeHome } : { runner: 'pi', pi };
  const received = () => rows(path.join(dir, 'received.jsonl'));
  const persistedRow = () => JSON.parse(fs.readFileSync(agentsFile, 'utf8')).agents[0];
  function newSession() {
    const current = manager.runtime('switcher');
    const file = currentSessionFile(fs, current.cfg, current);
    assert.ok(typeof file === 'string', 'the new session has a real file');
    return { file, runner: current.cfg.runner };
  }
  return { dir, manager, runtime, service, target, oldFile, marker, pi, agentsFile, prepareBodies,
    received, persistedRow, newSession, accountA, accountB,
    warnings: () => logbook.query({ level: 'warn' }).entries,
    diagnostic: () => ({ log: logbook.query().entries }) };
}

async function readBack(session) {
  if (session.runner === 'pi') return piTexts(session.file);
  return (await readClaudeCodeConversation(session.file)).messages
    .map(message => ({ role: message.role, text: message.text }));
}

for (const runner of ['claude', 'pi']) {
  test(`${runner}: carry transcribe writes the whole transcript into the new brain and adopts it`, async t => {
    const f = fixture(t, { runner });
    const taken = [];
    f.manager._handoffPrewrites.set('switcher', {
      availableForSwitch: () => true,
      isReady: () => true,
      reconcile: () => true,
      canPrepare: () => true,
      take: (runtime) => { taken.push(runtime.status().sessionId); return null; },
      commit: () => true,
      used: () => true,
      discard: () => true,
      destroy() {},
      invalidateSession() {},
    });
    const before = sha256(f.oldFile);
    const old = (await (runner === 'pi' ? readPiConversation : readClaudeCodeConversation)(f.oldFile)).messages;
    const result = await f.service.switchManual('switcher', { ...f.target, carry: 'transcribe' });
    assert.deepEqual([result.ok, result.carried, result.reason], [true, 'transcript', null], JSON.stringify(result));
    assert.equal(sha256(f.oldFile), before);
    const session = f.newSession();
    assert.equal(session.runner, f.target.runner);
    assert.equal(f.persistedRow().carry, undefined);
    const back = await readBack(session);
    assert.deepEqual(back.map(message => message.text), old.map(message => message.text));
    assert.deepEqual(back.map(message => message.role), old.map(message => message.role));
    const dirs = washDirectories(f.dir, 'switcher');
    assert.equal(fs.existsSync(dirs.handoff), false, 'the whole transcript takes no handoff');
    assert.equal(fs.existsSync(dirs.handoffPrewrite), false, 'and takes no prewrite first');
    assert.deepEqual(taken, [], 'the whole transcript never takes the ready prewrite');
  });
}

test('the target size comes from the new brain config, not the old one', async t => {
  const f = fixture(t, { windowSize: async cfg => (cfg.runner === 'pi' ? 10 : 200000) });
  const result = await f.service.switchManual('switcher', { ...f.target, carry: 'transcribe' });
  assert.deepEqual([result.ok, result.carried], [true, 'transcript_tail'], JSON.stringify(result));
});

for (const runner of ['claude', 'pi']) {
  test(`${runner}: carry transcribe that does not fit keeps the handoff summary and the tail verbatim`, async t => {
    const f = fixture(t, { runner, windowSize: () => 10 });
    const old = (await (runner === 'pi' ? readPiConversation : readClaudeCodeConversation)(f.oldFile)).messages;
    const plan = planImport(old, { contextWindow: 10 });
    assert.equal(plan.fits, false);
    const result = await f.service.switchManual('switcher', { ...f.target, carry: 'transcribe' });
    assert.deepEqual([result.ok, result.carried], [true, 'transcript_tail'], JSON.stringify(result));
    const session = f.newSession();
    const tail = old.slice(plan.keepFromIndex).map(message => message.text);
    const back = await readBack(session);
    const texts = back.map(message => message.text);
    if (session.runner === 'pi') {
      assert.equal(back[0].role, 'compactionSummary');
      assert.ok(back[0].text.includes(f.marker), back[0].text);
      assert.deepEqual(texts.slice(1), tail);
    } else {
      const summary = rows(session.file).find(row => row.isCompactSummary === true);
      assert.ok(summary, 'the new session keeps the handoff summary as its compact summary');
      assert.ok(summary.message.content.includes(f.marker), summary.message.content);
      assert.ok(texts[0].includes(f.marker), texts[0]);
      assert.ok(texts[0].endsWith(tail[0]), texts[0]);
      assert.deepEqual(texts.slice(1), tail.slice(1));
    }
    assert.equal(f.warnings().filter(row => row.text.includes('最后一段原话')).length, 0);
  });
}

test('carry transcribe that does not fit and whose handoff fails keeps the mechanical summary with the reason', async t => {
  const f = fixture(t, { windowSize: () => 10 });
  f.runtime.holdForHumanReview({ reason: 'quota' });
  const result = await f.service.switchManual('switcher', { ...f.target, carry: 'transcribe' }, { timeoutMs: 1000 });
  assert.deepEqual([result.ok, result.carried, result.reason], [true, 'transcript_tail', 'held'], JSON.stringify(result));
  const back = await readBack(f.newSession());
  const summary = f.newSession().runner === 'pi' ? back[0].text
    : rows(f.newSession().file).find(row => row.isCompactSummary === true).message.content;
  assert.ok(summary.includes('上一个模型没写成交接（原因：held）'), summary);
});

test('carry handoff keeps every today path and never writes the transcript', async t => {
  const f = fixture(t);
  const old = (await readClaudeCodeConversation(f.oldFile)).messages;
  assert.ok(old.length > 0 && old[0].text.includes('MARK-root'), JSON.stringify(old));
  const result = await f.service.switchManual('switcher', { ...f.target, carry: 'handoff' });
  assert.deepEqual([result.ok, result.carried], [true, 'handoff']);
  const back = await readBack(f.newSession());
  assert.equal(back.some(message => old.some(row => message.text.includes(row.text))), false);
  assert.ok(back[0].text.includes(f.marker), back[0].text);
});

test('an unknown carry value is refused before anything is prepared', async t => {
  const f = fixture(t);
  const before = fs.readFileSync(f.agentsFile, 'utf8');
  const result = await f.service.switchManual('switcher', { ...f.target, carry: 'teleport' });
  assert.deepEqual([result.ok, result.status, result.reason], [false, 400, 'invalid_carry']);
  assert.equal(fs.readFileSync(f.agentsFile, 'utf8'), before);
  assert.equal(f.manager.runtime('switcher').cfg.runner, 'claude');
  assert.equal(f.received().length, 0);
});

test('carry never lands in the roster row, nor in what prepare is handed', async t => {
  const f = fixture(t);
  await f.service.switchManual('switcher', { ...f.target, carry: 'transcribe' });
  assert.equal(Object.hasOwn(f.persistedRow(), 'carry'), false);
  assert.equal(Object.hasOwn(f.manager.get('switcher'), 'carry'), false);
  assert.ok(f.prepareBodies.length > 0, 'the switch really asked prepare');
  for (const body of f.prepareBodies) assert.equal(Object.hasOwn(body, 'carry'), false, JSON.stringify(body));
});

test('continue-on-the-same-brain ignores transcribe and sends no work', async t => {
  const f = fixture(t, { runner: 'pi' });
  const before = f.runtime.sessionId;
  const result = await f.service.switchManual('switcher',
    { runner: 'pi', pi: { provider: 'provider-b', model: 'model-b' }, carry: 'transcribe' });
  assert.deepEqual([result.ok, result.carried], [true, 'continued']);
  assert.equal(f.manager.runtime('switcher').sessionId, before);
  assert.equal(f.received().length, 0);
});

test('an empty old window ignores transcribe and stays empty', async t => {
  const f = fixture(t, { content: false });
  const result = await f.service.switchManual('switcher', { ...f.target, carry: 'transcribe' });
  assert.deepEqual([result.ok, result.carried], [true, 'empty']);
  assert.equal(f.received().length, 0);
});

test('a forge failure on the transcript path keeps the seat, roster and old session', async t => {
  const f = fixture(t, { forge() { throw new Error('fake forge failed'); } });
  const before = fs.readFileSync(f.agentsFile, 'utf8');
  const result = await f.service.switchManual('switcher', { ...f.target, carry: 'transcribe' });
  assert.deepEqual([result.ok, result.status, result.reason], [false, 500, 'forge_failed']);
  assert.equal(f.manager.runtime('switcher').cfg.runner, 'claude');
  assert.equal(fs.readFileSync(f.agentsFile, 'utf8'), before);
});

for (const method of ['adoptSession', 'switchSession']) {
  test(`transcribe: a post-seat ${method} failure reports none and leaves the new current session empty`, async t => {
    const f = fixture(t);
    const original = AgentRuntime.prototype[method];
    t.mock.method(AgentRuntime.prototype, method, function (...args) {
      if (this.cfg.runner === f.target.runner) {
        return method === 'adoptSession' ? false : { ok: false, reason: 'fixture' };
      }
      return original.apply(this, args);
    });
    const result = await f.service.switchManual('switcher', { ...f.target, carry: 'transcribe' });
    assert.deepEqual([result.ok, result.carried, result.reason],
      [true, 'none', method === 'adoptSession' ? 'adopt_failed' : 'switch_failed']);
    assert.equal(f.manager.runtime('switcher').sessionId, null);
  });
}

for (const [label, remove, windowSize] of [
  ['an old session that has gone', true, () => 200000],
  ['a target size nobody can read', false, async () => null],
]) {
  test(`a refusal for ${label} leaves the window, roster, old session and handoff untouched`, async t => {
    const f = fixture(t, { windowSize });
    const before = sha256(f.oldFile);
    const roster = fs.readFileSync(f.agentsFile, 'utf8');
    if (remove) fs.unlinkSync(f.oldFile);
    const result = await f.service.switchManual('switcher', { ...f.target, carry: 'transcribe' });
    assert.deepEqual([result.ok, result.status, result.reason],
      [false, 409, remove ? 'transcribe_unreadable' : 'transcribe_size_unknown']);
    assert.equal(f.manager.runtime('switcher').cfg.runner, 'claude');
    assert.equal(fs.readFileSync(f.agentsFile, 'utf8'), roster);
    if (!remove) assert.equal(sha256(f.oldFile), before);
    assert.equal(f.received().length, 0);
    const handoffDir = washDirectories(f.dir, 'switcher').handoff;
    assert.equal(fs.existsSync(handoffDir) ? fs.readdirSync(handoffDir).length : 0, 0);
  });
}

test('claude to another account transcribes instead of opening a fresh session', async t => {
  const f = fixture(t, { accounts: true });
  const old = (await readClaudeCodeConversation(f.oldFile)).messages;
  const result = await f.service.switchManual('switcher',
    { runner: 'claude', claudeHome: f.accountB, carry: 'transcribe' });
  assert.deepEqual([result.ok, result.carried], [true, 'transcript'], JSON.stringify(result));
  const session = f.newSession();
  assert.equal(session.file.includes('acc-b'), true, session.file);
  assert.deepEqual((await readBack(session)).map(message => message.text), old.map(message => message.text));
});

function settle(work, made) {
  return Promise.race([
    work,
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(
        `did not settle: ${JSON.stringify(made.rt.status())}`,
      )), 2000);
      timer.unref?.();
    }),
  ]);
}

async function stoppedPiWithHeldMessage(t, windowSize) {
  const made = makeRuntime({ runner: 'pi' });
  t.after(() => cleanup(made));
  const { SessionManager } = require(PI_PACKAGE);
  const session = SessionManager.create(made.dir, made.rt.cfg.pi.sessionDir, { id: 'pi-session' });
  session.appendMessage({ role: 'user', content: [{ type: 'text', text: 'USER-ONE' }] });
  session.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'ASSISTANT-ONE' }] });
  assert.equal(made.rt.adoptSession('pi-session', null, 'pi'), true);
  const entry = made.rt.listSessions().sessions.find(item => item.sessionId === 'pi-session');
  assert.equal(made.rt.switchSession(entry.localSessionId, 'switch').ok, true);
  const first = made.rt.send('FIRST', { source: 'dm', caller: 'dm' });
  readyPi(made.procs[0], 'pi-session');
  assert.equal(made.rt.armWashStop('step'), true);
  stopPiAtStep(made.procs[0]);
  const held = made.rt.send('HELD', { source: 'dm', caller: 'dm' });
  held.catch(() => {});
  finishPi(made.procs[0]);
  await settle(first, made);
  assert.equal(made.rt.washStopPending(), true);
  assert.deepEqual(prompts(made.procs[0]), ['FIRST']);
  const switchPrepareCalls = [];
  const current = { cfg: made.rt.cfg };
  const manager = {
    deps: { store: null },
    instances: new Map([['tester', made.rt]]),
    get: () => current.cfg,
    canReplace: () => true,
    companionActive: () => null,
    prepareReplace: () => { switchPrepareCalls.push('prepareReplace'); return true; },
    on() {},
    off() {},
    _say() {},
    emit() {},
  };
  const target = () => normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: made.dir,
    claudeHome: path.join(made.dir, 'new-home'), permissions: 'ask', idleTimeoutMs: 60_000,
  });
  const service = createBrainSwitch({
    manager,
    prepare: () => ({ ok: true, id: 'tester', nextRoster: [], nextWorkspaces: [] }),
    validate: () => ({ ok: true, id: 'tester', config: target() }),
    commit() {},
    afterReplace() {},
  }, { windowSize });
  return { made, service, sessionFile: session.sessionFile, switchPrepareCalls, held, current };
}

test('a refused transcribe leaves the Pi wash stop in place and the held message queued', async t => {
  const { made, service, sessionFile, switchPrepareCalls } = await stoppedPiWithHeldMessage(t, async () => null);
  const before = sha256(sessionFile);
  const result = await service.switchManual('tester', { runner: 'claude', carry: 'transcribe' }, { timeoutMs: 1000 });
  assert.deepEqual([result.ok, result.status, result.reason], [false, 409, 'transcribe_size_unknown']);
  assert.deepEqual(switchPrepareCalls, [], 'a refusal takes no session change');
  assert.equal(made.rt.sessionChangeActive, false);
  assert.equal(made.rt.washStopPending(), true);
  assert.deepEqual(prompts(made.procs[0]), ['FIRST']);
  assert.equal(sha256(sessionFile), before);

  fs.unlinkSync(sessionFile);
  const gone = await service.switchManual('tester', { runner: 'claude', carry: 'transcribe' }, { timeoutMs: 1000 });
  assert.deepEqual([gone.ok, gone.status, gone.reason], [false, 409, 'transcribe_unreadable']);
  assert.deepEqual(switchPrepareCalls, [], 'a refusal takes no session change');
  assert.equal(made.rt.washStopPending(), true);
  assert.deepEqual(prompts(made.procs[0]), ['FIRST']);
});

const baseInput = (over = {}) => ({
  fsImpl: fs, config: { runner: 'claude', id: 'switcher' }, prepared: { config: { runner: 'pi' } },
  runtime: { currentSessionFile: () => '/nonexistent/old.jsonl' },
  windowSize: async () => 200000, manager: {}, now: () => Date.now(), appRoot: '/tmp', id: 'switcher',
  token: {}, timeoutMs: 1000, startedAt: 0, crossedAccount: false, isClosed: () => false, ...over,
});

test('a target without a session file is refused as unsupported before anything is read', async () => {
  const refused = await transcribeStage(baseInput({ prepared: { config: { runner: 'acp' } } }));
  assert.deepEqual(refused, { refusal: { status: 409, reason: 'transcribe_unsupported' } });
  const source = await transcribeStage(baseInput({ config: { runner: 'exec', id: 'switcher' } }));
  assert.deepEqual(source, { refusal: { status: 409, reason: 'transcribe_unsupported' } });
});

test('an unreadable old session is refused instead of forging an empty one', async () => {
  const missing = await transcribeStage(baseInput());
  assert.deepEqual(missing, { refusal: { status: 409, reason: 'transcribe_unreadable' } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-transcribe-empty-'));
  try {
    const emptyFile = path.join(dir, 'empty.jsonl');
    fs.writeFileSync(emptyFile, '');
    const nothing = await transcribeStage(baseInput({ runtime: { currentSessionFile: () => emptyFile } }));
    assert.deepEqual(nothing, { refusal: { status: 409, reason: 'transcribe_unreadable' } });
    const brokenFile = path.join(dir, 'broken.jsonl');
    fs.writeFileSync(brokenFile, 'not json at all\n');
    const broken = await transcribeStage(baseInput({ runtime: { currentSessionFile: () => brokenFile } }));
    assert.deepEqual(broken, { refusal: { status: 409, reason: 'transcribe_unreadable' } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unknown target size is refused before anything is written', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-transcribe-size-'));
  try {
    const oldFile = path.join(dir, 'old.jsonl');
    fs.writeFileSync(oldFile, `${JSON.stringify({
      type: 'user', uuid: 'u1', parentUuid: null, sessionId: 's1',
      message: { role: 'user', content: 'USER-ONE' },
    })}\n`);
    for (const windowSize of [async () => null, async () => 0, async () => 1.5,
      async () => { throw new Error('pi is not running'); }]) {
      const result = await transcribeStage(baseInput({
        windowSize, runtime: { currentSessionFile: () => oldFile },
      }));
      assert.deepEqual(result, { refusal: { status: 409, reason: 'transcribe_size_unknown' } });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('every runner with a session file has both a reader and a writer', () => {
  const missing = runnerNames()
    .filter(name => capabilitiesFor(name).sessionFile)
    .filter((name) => {
      const profile = washProfileFor({ runner: name, pi: { provider: 'p', model: 'm' } });
      return typeof profile.readConversation !== 'function' || typeof profile.forge !== 'function';
    });
  assert.deepEqual(missing, []);
  assert.deepEqual(runnerNames().filter(name => capabilitiesFor(name).sessionFile).sort(),
    ['claude', 'pi']);
});

test('a registered window whose runtime was never loaded answers the same with and without transcribe', async t => {
  const answers = [];
  for (const carry of [undefined, 'transcribe']) {
    const f = fixture(t, { content: false });
    f.manager.instances.delete('switcher');
    const result = await f.service.switchManual('switcher', { ...f.target, ...(carry ? { carry } : {}) });
    answers.push([result.ok, result.carried ?? result.reason, result.status]);
  }
  assert.deepEqual(answers[0], answers[1], JSON.stringify(answers));
  assert.deepEqual(answers[1], [true, 'empty', 200], JSON.stringify(answers));
});

test('a cold window with a session on disk refuses an unknown target size before the session change', async t => {
  const f = fixture(t, { content: true, windowSize: async () => null });
  const before = sha256(f.oldFile);
  const row = f.persistedRow();
  const localSessionId = f.runtime.localSessionId;
  const done = [];
  f.manager.on('brain-switch:done', outcome => done.push(outcome));
  assert.equal(f.manager.replace('switcher', f.manager.get('switcher')), true);
  assert.equal(f.manager.instances.has('switcher'), false);
  const result = await f.service.switchManual('switcher', { ...f.target, carry: 'transcribe' });
  assert.deepEqual([result.ok, result.status, result.reason],
    [false, 409, 'transcribe_size_unknown'], JSON.stringify(result));
  assert.deepEqual(done, [], 'a refusal publishes no outcome');
  assert.equal(f.manager.instances.get('switcher').sessionChangeActive, false,
    'a refusal takes no session change');
  assert.equal(sha256(f.oldFile), before);
  assert.deepEqual(f.persistedRow(), row);
  assert.equal(f.manager.instances.get('switcher').localSessionId, localSessionId);
});

test('a transcribe plan checked before a competing switch does not switch the window a second time', async t => {
  const done = [];
  let calls = 0;
  let release;
  const parked = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { windowSize: () => (++calls === 1 ? parked : 200000) });
  f.manager.on('brain-switch:done', outcome => done.push(outcome));
  const before = sha256(f.oldFile);
  const stale = f.service.switchManual('switcher', { ...f.target, carry: 'transcribe' });
  await until(() => calls === 1);
  const winner = await f.service.switchManual('switcher', { ...f.target, carry: 'transcribe' });
  assert.deepEqual([winner.ok, winner.carried], [true, 'transcript'], JSON.stringify(winner));
  release(200000);
  const lost = await stale;
  assert.deepEqual([lost.ok, lost.reason], [false, 'agent_busy'], JSON.stringify(lost));
  assert.equal(sha256(f.oldFile), before);
  assert.deepEqual(done.filter(outcome => outcome.ok).map(outcome => outcome.carried), ['transcript'], JSON.stringify(done));
  assert.equal(fs.readdirSync(f.pi.sessionDir).filter(name => name.endsWith('.jsonl')).length, 1);
});

test('a plan gone stale during the check takes no session change and leaves the wash stop in place', async t => {
  let calls = 0;
  let release;
  const parked = new Promise(resolve => { release = resolve; });
  const { made, service, sessionFile, switchPrepareCalls, current } = await stoppedPiWithHeldMessage(
    t, () => (++calls === 1 ? parked : 200000));
  const before = sha256(sessionFile);
  const stale = service.switchManual('tester', { runner: 'claude', carry: 'transcribe' }, { timeoutMs: 1000 });
  await until(() => calls === 1);
  current.cfg = { ...made.rt.cfg, runner: 'claude' };
  release(200000);
  const lost = await stale;
  assert.deepEqual([lost.ok, lost.status, lost.reason], [false, 409, 'agent_busy'], JSON.stringify(lost));
  assert.deepEqual(switchPrepareCalls, [], 'a refusal takes no session change');
  assert.equal(made.rt.sessionChangeActive, false);
  assert.equal(made.rt.washStopPending(), true);
  assert.deepEqual(prompts(made.procs[0]), ['FIRST']);
  assert.equal(sha256(sessionFile), before);
});
