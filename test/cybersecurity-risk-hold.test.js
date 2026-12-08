'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { EventEmitter } = require('node:events');
const createCybersecurityRiskHold = require('../src/lib/cybersecurity-risk-hold');
const { createSideRotateGreeting } = require('../src/lib/side-rotate-greeting');
const { createAgentsRouter } = require('./routes-helpers.cjs');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { WorkspaceRules } = require('../src/lib/workspace');
const { buildIdentity } = require('../src/lib/identity');
const { createMainAgent } = require('../src/lib/main-agent');
const AutoWashScheduler = require('../src/lib/auto-wash-scheduler');
const WashFailure = require('../src/lib/wash-failure');
const washSession = require('../src/lib/session-wash');
const { open } = require('../src/db');
const {
  cleanup, fakeProcess, finishClaude, makeRuntime, prompts,
} = require('./fixtures/runtime-contract-harness');

const RISK = 'Codex error: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.';
const BACKGROUND_RISK = `background completion turn failed: ${RISK}`;
const flush = () => new Promise(resolve => setImmediate(resolve));
async function many(count = 6) { for (let index = 0; index < count; index++) await flush(); }

async function cleanupAll(...steps) {
  let firstError = null;
  for (const step of steps) {
    try { await step(); }
    catch (error) { firstError ||= error; }
  }
  if (firstError) throw firstError;
}

function closeServer(server) {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections?.();
  });
}

async function destroyE2EManager(manager) {
  const processes = new Set();
  for (const runtime of manager.instances.values()) {
    if (runtime.proc) processes.add(runtime.proc);
    if (runtime._dyingProc) processes.add(runtime._dyingProc);
  }
  const closed = [...processes].map(proc => (
    proc.exitCode != null || proc.signalCode != null
      ? Promise.resolve()
      : new Promise(resolve => proc.once('close', resolve))
  ));
  manager.destroyAll();
  await Promise.all(closed);
}

function turnEnd(manager, agent, outcome, message = '') {
  manager.emit('log', { kind: 'turn-end', agent, outcome, source: 'dm', message });
}

function makeStub({ side = false, runner = 'pi', transport = 'local' } = {}) {
  const manager = new EventEmitter();
  const reports = [];
  const logs = [];
  const releases = [];
  const cfg = {
    id: 'worker', displayName: '工鼠 @ 一号', transport, runner, workspace: 'ws',
    model: 'fixture-model', pi: { provider: 'fixture', model: 'fixture-model' },
    ...(side ? { side: { parent: 'main', branch: '分支', parentThread: '主线', collected: false } } : {}),
  };
  let holds = 0;
  const runtime = {
    _humanReviewHold: false,
    holdForHumanReview() {
      if (this._humanReviewHold) return false;
      this._humanReviewHold = true;
      holds++;
      return true;
    },
    releaseHumanReviewHold(options) {
      if (!this._humanReviewHold) return false;
      this._humanReviewHold = false;
      releases.push(options);
      return true;
    },
  };
  manager.get = id => id === 'worker' ? cfg : null;
  manager.runtime = id => id === 'worker' && transport === 'local' ? runtime : null;
  manager.on('log', event => { if (event.kind === 'log') logs.push(event); });
  createCybersecurityRiskHold({
    manager,
    report: (agent, message, options) => reports.push({ agent, message, options }),
  });
  return { manager, reports, logs, releases, runtime, holds: () => holds };
}

test('the shared safety report stops a window, including a background failure, and one hold reports once', () => {
  const otherErrors = makeStub();
  for (let index = 0; index < 10; index++) turnEnd(otherErrors.manager, 'worker', 'failed', 'fetch failed');
  turnEnd(otherErrors.manager, 'worker', 'failed', 'possible cybersecurity concern');
  assert.equal(otherErrors.holds(), 0);

  const ordinary = makeStub();
  turnEnd(ordinary.manager, 'worker', 'failed', RISK);
  turnEnd(ordinary.manager, 'worker', 'failed', RISK);
  assert.equal(ordinary.holds(), 1);
  assert.equal(ordinary.reports.length, 1);
  assert.match(ordinary.reports[0].message, /窗口被模型那头的安全检查拦了/);
  assert.match(ordinary.reports[0].message, /fixture \/ fixture-model/);
  assert.ok(ordinary.reports[0].message.includes(RISK));
  assert.match(ordinary.reports[0].message, /排着的话都留着/);
  assert.match(ordinary.reports[0].message, /亲手发一句/);
  assert.ok(!ordinary.reports[0].message.includes('@'));
  assert.equal(ordinary.reports[0].options.caller, 'cybersecurity-risk-hold');
  assert.equal(ordinary.logs.filter(row => row.message.includes('安全检查停窗：窗口=工鼠 ＠ 一号')).length, 1);
  ordinary.runtime.releaseHumanReviewHold();
  turnEnd(ordinary.manager, 'worker', 'failed', RISK);
  assert.equal(ordinary.holds(), 2, 'a human-released turn can be stopped again');
  assert.equal(ordinary.reports.length, 2);

  const background = makeStub();
  turnEnd(background.manager, 'worker', 'failed', BACKGROUND_RISK);
  assert.equal(background.holds(), 1);
  assert.equal(background.reports.length, 1);
});

test('session changes resume queued work; collecting a side only drops its hold record', () => {
  const changed = makeStub();
  turnEnd(changed.manager, 'worker', 'failed', RISK);
  changed.manager.emit('session:change', { agent: 'worker' });
  assert.deepEqual(changed.releases, [{ resume: true }]);
  turnEnd(changed.manager, 'worker', 'failed', RISK);
  assert.equal(changed.holds(), 2);
  assert.equal(changed.reports.length, 2, 'a later stopped session reports its own incident');

  const collected = makeStub({ side: true });
  turnEnd(collected.manager, 'worker', 'failed', RISK);
  collected.manager.emit('side:collect', { agent: 'worker', phase: 'start' });
  assert.deepEqual(collected.releases, [{ resume: false }]);
  assert.equal(collected.reports.length, 1, 'collecting does not fabricate another report');
});

test('a risk during side collection is cleared at collection end so resume can start', async t => {
  const made = makeRuntime({ config: {
    id: 'side', side: { parent: 'main', branch: '分支', parentThread: '主线', collected: false },
  } });
  t.after(() => cleanup(made));
  const { cfg, rt, procs } = made;
  const manager = new EventEmitter();
  manager.get = id => id === cfg.id ? cfg : null;
  manager.runtime = id => id === cfg.id ? rt : null;
  manager.list = () => [cfg];
  const reports = [];
  createCybersecurityRiskHold({ manager, report: (...args) => reports.push(args) });

  rt.start();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'collect-session' });
  await many();
  manager.emit('side:collect', { agent: cfg.id, phase: 'start' });
  turnEnd(manager, cfg.id, 'failed', RISK);
  await many();
  assert.equal(rt.humanReviewHeld(), true);
  assert.equal(reports.length, 1, 'the risk during collection is still reported');
  procs[0].kill();
  await many();

  manager.emit('side:collect', { agent: cfg.id, phase: 'end' });
  assert.equal(rt.humanReviewHeld(), false, 'collection completion drops the new hold');
  const resumed = rt.send('RESUME-AFTER-COLLECT', { source: 'background', caller: 'side-window' });
  await until(() => procs.length === 2, 'resumed side process');
  procs[1].say({ type: 'system', subtype: 'init', session_id: 'collect-session' });
  await many();
  assert.deepEqual(prompts(procs[1]), ['RESUME-AFTER-COLLECT']);
  procs[1].say({ type: 'result', result: 'resumed', session_id: 'collect-session' });
  assert.equal((await resumed).text, 'resumed');
});

test('human-review hold blocks only non-force session-change lock acquisition', t => {
  const made = makeRuntime();
  t.after(() => cleanup(made));
  assert.equal(made.rt.holdForHumanReview(), true);
  assert.equal(made.rt.beginSessionChange(), null);
  const token = made.rt.beginSessionChange({ force: true });
  assert.ok(token);
  made.rt.endSessionChange(token);
});

test('deleting and rebuilding a window drops the in-memory hold with the old runtime', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-hold-rebuild-'));
  let manager;
  t.after(() => cleanupAll(
    () => manager?.destroyAll(),
    () => fs.rmSync(root, { recursive: true, force: true }),
  ));
  const cfg = normalizeAgent({
    id: 'worker', displayName: 'Worker', transport: 'local', runner: 'claude',
    workDir: root, claudeHome: path.join(root, 'claude-home'),
  });
  manager = new AgentManager([cfg], {
    dataDir: root, spawn: () => fakeProcess(),
  });
  createCybersecurityRiskHold({ manager, report: () => {} });

  const first = manager.runtime('worker');
  assert.equal(first.holdForHumanReview(), true);
  await many();
  assert.equal(manager.remove('worker'), true);
  assert.equal(manager.add(cfg), true);
  const replacement = manager.runtime('worker');
  assert.notEqual(replacement, first);
  assert.equal(replacement._humanReviewHold, false);
});

test('a successful session change clears the hold before session:new listeners run', () => {
  const made = makeStub();
  const releasedAt = [];
  const release = made.runtime.releaseHumanReviewHold.bind(made.runtime);
  let phase = 'before';
  made.runtime.releaseHumanReviewHold = (options) => {
    releasedAt.push(phase);
    return release(options);
  };
  turnEnd(made.manager, 'worker', 'failed', RISK);
  phase = 'session:change';
  made.manager.emit('session:change', { agent: 'worker' });
  phase = 'session:new';
  made.manager.emit('session:new', { agent: 'worker' });
  assert.deepEqual(releasedAt, ['session:change']);
});

test('exec, remote, and terminal windows never enter the cybersecurity hold', () => {
  for (const options of [
    { runner: 'exec', transport: 'local' },
    { runner: 'pi', transport: 'remote' },
    { runner: 'pi', transport: 'terminal' },
  ]) {
    const made = makeStub(options);
    turnEnd(made.manager, 'worker', 'failed', RISK);
    assert.equal(made.holds(), 0);
    assert.equal(made.reports.length, 0);
  }
});

test('a human-review hold keeps automatic work queued and only an App DM resumes the same session first', async t => {
  const made = makeRuntime();
  t.after(() => cleanup(made));
  const { rt, procs } = made;
  rt.start();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'held-session' });
  await many();
  const localSessionId = rt.localSessionId;
  const ignoreStopSignals = () => {};
  procs[0].kill = ignoreStopSignals;

  assert.equal(rt.holdForHumanReview(), true);
  await many();
  assert.equal(rt.state, 'stopped');

  const telegram = rt.send('TELEGRAM-WAITS', { source: 'dm', caller: 'dm:telegram' });
  const group = rt.send('GROUP-WAITS', { source: 'background', caller: 'group:bridge' });
  await many();
  assert.equal(procs.length, 1, 'automatic and Telegram work do not pull up a held window');

  const human = rt.send('HUMAN-FIRST', { source: 'dm', caller: 'dm' });
  assert.equal(procs.length, 1, 'the old process must close before the resumed process starts');
  procs[0].closeNow(143, 'SIGTERM');
  await until(() => procs.length === 2, 'human-resumed process');
  procs[1].say({ type: 'system', subtype: 'init', session_id: 'held-session' });
  await many();
  assert.equal(rt.localSessionId, localSessionId, 'a human reply resumes the original local session');
  assert.deepEqual(prompts(procs[1]), ['HUMAN-FIRST']);

  procs[1].say({ type: 'result', result: 'human done', session_id: 'held-session' });
  assert.equal((await human).text, 'human done');
  await many();
  assert.deepEqual(prompts(procs[1]), ['HUMAN-FIRST', 'TELEGRAM-WAITS']);
  procs[1].say({ type: 'result', result: 'telegram done', session_id: 'held-session' });
  await telegram;
  await many();
  assert.deepEqual(prompts(procs[1]), ['HUMAN-FIRST', 'TELEGRAM-WAITS', 'GROUP-WAITS']);
  procs[1].say({ type: 'result', result: 'group done', session_id: 'held-session' });
  await group;
});

function writeFakePi(file, marker, handoffMode = 'done') {
  fs.writeFileSync(file, `const fs = require('node:fs');
const readline = require('node:readline');
const marker = ${JSON.stringify(marker)};
const handoffMode = ${JSON.stringify(handoffMode)};
const args = process.argv.slice(2);
let session = '';
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--session') { session = args[index + 1] || ''; index += 1; }
}
if (!session) session = 'fixture-' + process.pid;
const sessionFile = marker + '.' + session + '.jsonl';
if (!fs.existsSync(sessionFile)) {
  fs.writeFileSync(sessionFile, JSON.stringify({ type: 'session', id: session, version: 3 }) + '\\n');
}
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const settled = (message) => { say(message); say({ type: 'agent_settled' }); };
const risk = () => settled({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'Codex error: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.', content: [], usage: {} } });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(marker, process.pid + '\\t' + line + '\\n');
  if (line.includes('"get_state"')) {
    say({ type: 'response', command: 'get_state', success: true, data: { sessionId: session, sessionFile: sessionFile, isStreaming: false } });
    return;
  }
  if (!line.includes('"prompt"')) return;
  if (line.includes('HANG-RISK-')) { setTimeout(risk, 1000); return; }
  if (line.includes('RISK-')) { risk(); return; }
  if (line.includes('要换新会话了') && handoffMode !== 'done') {
    setTimeout(() => {
      if (handoffMode === 'risk') risk();
      else if (handoffMode === 'error') settled({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'ordinary handoff failure', content: [], usage: {} } });
      else settled({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }], usage: {} } });
    }, 150);
    return;
  }
  settled({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }], usage: {} } });
});
`, { mode: 0o644 });
}

async function until(check, message, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`timed out after ${timeoutMs}ms: ${message}`);
}

function markerRows(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((row) => {
    const tab = row.indexOf('\t');
    return { pid: row.slice(0, tab), event: JSON.parse(row.slice(tab + 1)) };
  });
}

function handoffPromptRows(file) {
  return markerRows(file).filter(row => row.event.type === 'prompt'
    && row.event.message.includes('要换新会话了'));
}

function dmMetadataOf(made, content) {
  const row = made.store.db.prepare(`SELECT metadata FROM messages
    WHERE channel = ? AND role = 'user' AND content = ? ORDER BY id DESC`).get(`dm-${made.id}`, content);
  return row ? JSON.parse(row.metadata) : null;
}

async function feedEvent(made, match, timeoutMs = 2_000) {
  const response = await fetch(`${made.base}/api/agents/events?since=0`
    + `&server=${encodeURIComponent(made.serverStartedAt)}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let buffer = '';
  try {
    while (Date.now() < deadline) {
      const reading = reader.read();
      const chunk = await Promise.race([reading,
        new Promise((resolve) => { setTimeout(() => resolve({ done: true }), Math.max(0, deadline - Date.now())).unref?.(); })]);
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      for (let at; (at = buffer.indexOf('\n\n')) !== -1;) {
        const frame = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const line = frame.split('\n').find(item => item.startsWith('data: '));
        if (!line) continue;
        const event = JSON.parse(line.slice(6));
        if (event.type === 'hello') continue;
        if (match(event)) return event;
      }
    }
    return null;
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function makeE2E(t, { handoffMode = 'done', runner = 'pi' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-hold-e2e-'));
  let manager;
  let store;
  let server;
  t.after(() => cleanupAll(
    () => manager ? destroyE2EManager(manager) : undefined,
    () => closeServer(server),
    () => store?.close(),
    () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  ));
  const work = path.join(root, 'work');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(work); fs.mkdirSync(bin);
  const marker = path.join(root, 'pi-input.jsonl');
  const executable = path.join(bin, 'fake-pi.js');
  writeFakePi(executable, marker, handoffMode);

  const workspaces = [{ id: 'ws', name: 'WS', homeIdentity: { id: 'mouse-a', aliases: [] } }];
  const claude = runner === 'claude';
  const raw = [claude ? {
    id: 'claude-one', displayName: '皮皮', workspace: 'ws', transport: 'local', runner: 'claude',
    workDir: work, claudeHome: path.join(root, 'claude-home'),
    permissions: 'never', localMcp: false, kimiCu: false,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    model: 'claude-fixture',
  } : {
    id: 'pi-one', displayName: '皮皮', workspace: 'ws', transport: 'local', runner: 'pi',
    workDir: work, permissions: 'never', localMcp: false, kimiCu: false,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'fixture', model: 'fixture', command: [process.execPath, executable], extensions: [], args: [] },
  }];
  fs.mkdirSync(path.join(root, 'claude-home'), { recursive: true });
  const cfg = normalizeAgent(raw[0], workspaces);
  const procs = [];
  manager = new AgentManager([cfg], {
    dataDir: root,
    ...(claude ? { spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; } } : {}),
  });
  const groupPosts = [];
  const homeBridge = {
    config: { mainAgentMention: 'planner' },
    reportGroup: async (sender, content) => { groupPosts.push({ sender, content }); },
    setSideRouter() {},
  };
  const serverStartedAt = new Date().toISOString();
  store = open(path.join(root, 'test.db'));
  const identity = buildIdentity([cfg], () => workspaces);
  const mainAgent = createMainAgent({
    dataDir: root, roster: () => manager.list(), workspaces: () => workspaces, manager,
  });
  new WashFailure({ manager, mainAgent, homeBridge });
  const router = createAgentsRouter({
    manager, identity, workspace: new WorkspaceRules([cfg], workspaces), store,
    requireToken: (req, res, next) => next(),
    config: { workspaces, dbPath: path.join(root, 'test.db'), tokenFile: path.join(root, 'auth.json') },
    roster: raw, agentsFile: path.join(root, 'agents.json'),
    meetings: null, telegram: { on() {}, setOrderRouter() {}, async send() {} },
    phonePush: null, lifetick: null,
    serverStartedAt, conversationArchive: { record() {} },
    pi: null, homeBridge, logbook: null, mainAgent, projects: null, dispatcher: null,
  });
  const app = express();
  app.use(express.json());
  app.use(router);
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    manager, id: raw[0].id, procs, runtime: manager.runtime(raw[0].id), groupPosts, marker, store,
    serverStartedAt,
    base: `http://127.0.0.1:${server.address().port}`,
  };
}

async function riskAndWaitForHold(made) {
  const risk = made.runtime.send('RISK-ONE', { source: 'dm', caller: 'dm' });
  await assert.rejects(risk, /flagged for possible cybersecurity risk/);
  await until(() => made.runtime._humanReviewHold
    && made.runtime.state === 'stopped'
    && !made.runtime._dyingProc, 'risk hold stopped the old process');
  await until(() => made.groupPosts.length === 1, 'main-agent report');
}

test('end-to-end: the emergency force route on a held window drops the queue instead of moving it (C-003)', async t => {
  const made = await makeE2E(t);
  const logs = [];
  made.manager.on('log', event => { if (event.kind === 'log') logs.push(event); });
  await riskAndWaitForHold(made);
  const oldLocal = made.runtime.localSessionId;
  assert.match(made.groupPosts[0].content, /^@planner /);
  assert.match(made.groupPosts[0].content, /皮皮/);
  assert.match(made.groupPosts[0].content, /排着的话都留着/);

  const queued = made.runtime.send('GROUP-AFTER', { source: 'background', caller: 'group:bridge' });
  const dropped = assert.rejects(queued, /作废/);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(markerRows(made.marker).filter(row => row.event.message === 'GROUP-AFTER').length, 0);
  assert.equal(made.runtime.localSessionId, oldLocal);

  const response = await fetch(`${made.base}/api/agents/pi-one/session/rotate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).rotating, true);
  await dropped;
  assert.notEqual(made.runtime.localSessionId, oldLocal);
  await many();
  assert.equal(markerRows(made.marker).filter(row => row.event.message === 'GROUP-AFTER').length, 0,
    'the queued turn never enters the fresh session');
  assert.equal(logs.filter(row => /dropped 1 queued item/.test(row.message)).length, 1);
});

async function contentThenRiskAndWaitForHold(made) {
  const initial = made.runtime.send('SAFE-BEFORE-HOLD', { source: 'dm', caller: 'dm' });
  assert.equal((await initial).text, 'done');
  await riskAndWaitForHold(made);
}

test('session/new on a held window opens an empty session, drops the queue, and later messages land in it', async t => {
  const made = await makeE2E(t);
  const logs = [];
  made.manager.on('log', event => { if (event.kind === 'log') logs.push(event); });
  await contentThenRiskAndWaitForHold(made);
  const oldLocal = made.runtime.localSessionId;
  const oldPid = markerRows(made.marker).find(row => row.event.message === 'RISK-ONE').pid;
  const queued = made.runtime.send('GROUP-AFTER-HELD-NEW', {
    source: 'background', caller: 'group:bridge',
  });
  const dropped = assert.rejects(queued, /作废/);
  await many();
  assert.equal(markerRows(made.marker)
    .filter(row => row.event.message === 'GROUP-AFTER-HELD-NEW').length, 0);

  const response = await fetch(`${made.base}/api/agents/pi-one/session/new`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).rotating, true);
  await dropped;
  assert.notEqual(made.runtime.localSessionId, oldLocal);
  assert.equal(made.runtime.humanReviewHeld(), false);
  assert.equal(markerRows(made.marker)
    .filter(row => row.event.message === 'GROUP-AFTER-HELD-NEW').length, 0,
  'the queued turn stays out of the fresh session');
  assert.equal(logs.filter(row => /dropped 1 queued item/.test(row.message)).length, 1);

  const fresh = made.runtime.send('NEW-AFTER-SWITCH', { source: 'background', caller: 'group:bridge' });
  const landed = await until(() => markerRows(made.marker)
    .find(row => row.event.message === 'NEW-AFTER-SWITCH'), 'a message sent after the switch lands');
  assert.notEqual(landed.pid, oldPid, 'it runs in the fresh process');
  assert.equal((await fresh).text, 'done');
});

test('claude: session/new on a held window opens an empty session and keeps the queued turn out', async t => {
  const made = await makeE2E(t, { runner: 'claude' });
  const runtime = made.runtime;
  runtime.start();
  made.procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-claude' });
  await many();
  turnEnd(made.manager, 'claude-one', 'failed', RISK);
  await until(() => runtime.humanReviewHeld() && runtime.state === 'stopped'
    && !runtime._dyingProc, 'the risk hold stopped the claude window');
  const oldLocal = runtime.localSessionId;
  const queued = runtime.send('QUEUED-AFTER-CLAUDE-HOLD', {
    source: 'background', caller: 'group:bridge',
  });
  const dropped = assert.rejects(queued, /作废/);
  await many();
  assert.equal(made.procs.length, 1);
  assert.equal(prompts(made.procs[0]).filter(text => text.includes('QUEUED-AFTER-CLAUDE-HOLD')).length, 0);

  const response = await fetch(`${made.base}/api/agents/claude-one/session/new`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(response.status, 200);
  assert.equal(runtime.humanReviewHeld(), false);
  assert.equal(runtime.status().humanReviewHold, null);
  assert.notEqual(runtime.localSessionId, oldLocal);
  await dropped;
  await many();
  assert.equal(made.procs.length, 1, 'dropping the queue starts no process of its own');
  assert.equal(prompts(made.procs[0]).filter(text => text.includes('QUEUED-AFTER-CLAUDE-HOLD')).length, 0,
    'the queued turn never reaches either session');

  const fresh = runtime.send('NEW-AFTER-CLAUDE-SWITCH', { source: 'background', caller: 'group:bridge' });
  await until(() => made.procs.length === 2, 'the fresh claude process');
  made.procs[1].say({ type: 'system', subtype: 'init', session_id: 'fresh-claude' });
  await until(() => prompts(made.procs[1]).includes('NEW-AFTER-CLAUDE-SWITCH'),
    'a message sent after the switch lands in the empty session');
  finishClaude(made.procs[1], 'fresh done', 'fresh-claude');
  assert.equal((await fresh).text, 'fresh done');
});

test('end-to-end: her own DM waiting on a held window comes back as 没送到 when the empty session opens (C-002)', async t => {
  const made = await makeE2E(t);
  const clientMessageId = '6f0f0c1e-2a1a-4a3e-9a4f-1e2b3c4d5e6f';
  const risk = made.runtime.send('HANG-RISK-ONE', { source: 'dm', caller: 'dm' });
  await until(() => markerRows(made.marker).some(row => row.event.message === 'HANG-RISK-ONE'),
    'the hanging turn started');
  const chat = await fetch(`${made.base}/api/agent/pi-one/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'HER-WAITING-DM', clientMessageId }),
  });
  assert.equal(chat.status, 200);
  await assert.rejects(risk, /flagged for possible cybersecurity risk/);
  await until(() => made.runtime.humanReviewHeld()
    && made.runtime.state === 'stopped'
    && !made.runtime._dyingProc, 'the risk hold stopped the window');
  await until(() => made.runtime.queue.some(job => job.message === 'HER-WAITING-DM'),
    'her message waits in the queue');

  const response = await fetch(`${made.base}/api/agents/pi-one/session/new`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(response.status, 200);
  const metadata = await until(() => {
    const value = dmMetadataOf(made, 'HER-WAITING-DM');
    return value?.interjection === 'undelivered' ? value : null;
  }, 'her waiting message is marked undelivered');
  assert.equal(metadata.clientMessageId, clientMessageId, 'the row still points at what she typed');
  const event = await feedEvent(made, candidate => candidate.type === 'interjection'
    && candidate.status === 'undelivered' && candidate.text === 'HER-WAITING-DM');
  assert.ok(event, 'the window is told to put her words back in the input box');
  assert.equal(event.clientMessageId, clientMessageId);
  assert.equal(markerRows(made.marker).filter(row => row.event.message === 'HER-WAITING-DM').length, 0,
    'her waiting words never reach the empty session');
});

test('a held force rotation leaves the old unfinished todos behind (C-005)', async t => {
  const made = await makeE2E(t);
  const initial = made.runtime.send('SAFE-BEFORE-TODO', { source: 'dm', caller: 'dm' });
  assert.equal((await initial).text, 'done');
  const oldLocal = made.runtime.localSessionId;
  made.runtime.replaceTodo([{ title: 'OLD-TODO', status: 'in_progress' }, { title: 'OLD-DONE', status: 'done' }]);
  await riskAndWaitForHold(made);

  const response = await fetch(`${made.base}/api/agents/pi-one/session/rotate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(response.status, 200);
  assert.notEqual(made.runtime.localSessionId, oldLocal);
  assert.deepEqual(made.runtime.readTodo().items, [], 'the fresh session starts with an empty todo list');
  assert.deepEqual(made.runtime.todoState.read(oldLocal).items.map(item => item.title), ['OLD-TODO', 'OLD-DONE'],
    'the old session keeps its own todos');

  const later = made.runtime.send('AFTER-EMPTY-SESSION', { source: 'dm', caller: 'dm' });
  assert.equal((await later).text, 'done');
  const promptRows = markerRows(made.marker).filter(row => row.event.type === 'prompt');
  assert.ok(promptRows.length >= 1);
  for (const row of promptRows) {
    assert.ok(!row.event.message.includes('Todo list'), 'nothing from the old todo list reaches the model');
    assert.ok(!row.event.message.includes('OLD-TODO'));
  }
});

test('a force rotation on a window that is not held still carries its queue (C-003)', async t => {
  const made = await makeE2E(t);
  const initial = made.runtime.send('SAFE-BEFORE-FORCE', { source: 'dm', caller: 'dm' });
  assert.equal((await initial).text, 'done');
  const oldPid = markerRows(made.marker).find(row => row.event.message === 'SAFE-BEFORE-FORCE').pid;
  assert.equal(made.runtime.holdForHumanReview(), true);
  await until(() => made.runtime.state === 'stopped' && !made.runtime._dyingProc, 'the window stopped');
  made.runtime.replaceTodo([{ title: 'CARRY-TODO', status: 'pending' }]);
  const queued = made.runtime.send('WAITS-FOR-FORCE', { source: 'background', caller: 'group:bridge' });
  await many();
  made.runtime.releaseHumanReviewHold({ resume: false });
  assert.equal(made.runtime.humanReviewHeld(), false);

  const response = await fetch(`${made.base}/api/agents/pi-one/session/rotate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(response.status, 200);
  assert.ok(made.runtime.queue.some(job => job.message === 'WAITS-FOR-FORCE'),
    'a window that is not held keeps what was waiting');

  const wake = made.runtime.send('WAKE-AFTER-FORCE', { source: 'background', caller: 'group:bridge' });
  const row = await until(() => markerRows(made.marker)
    .find(item => item.event.type === 'prompt'
      && item.event.message.includes('WAITS-FOR-FORCE')), 'the kept queue runs in the fresh session');
  assert.notEqual(row.pid, oldPid);
  assert.equal((await queued).text, 'done');
  assert.equal((await wake).text, 'done');
  assert.deepEqual(made.runtime.readTodo().items.map(item => item.title), ['上一窗留下的，先核：CARRY-TODO'],
    'a window that is not held still carries its todos into the fresh session');
  assert.ok(markerRows(made.marker).some(item => item.event.type === 'prompt'
    && item.event.message.includes('上一窗留下的，先核：CARRY-TODO')), 'the model sees the carried todo list');
});

test('a held window still refuses the ordinary rotate and names the button on screen', async t => {
  const made = await makeE2E(t);
  await contentThenRiskAndWaitForHold(made);
  const oldLocal = made.runtime.localSessionId;

  const blocked = await fetch(`${made.base}/api/agents/pi-one/session/rotate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(blocked.status, 409);
  const body = await blocked.json();
  assert.equal(body.code, 'cybersecurity_hold');
  assert.match(body.error, /窗口被判停着.*「新会话」.*亲手发一句/);
  assert.equal(made.runtime.localSessionId, oldLocal);
  assert.equal(made.runtime.sessionChangeActive, false);
  assert.equal(made.runtime.rotationPerforming(), false);
});

async function heldAfterChoiceShown(t, reason) {
  const made = await makeE2E(t);
  assert.equal((await made.runtime.send('SAFE-BEFORE-CHOICE', { source: 'dm', caller: 'dm' })).text, 'done');
  made.runtime.replaceTodo([{ title: 'KEEP-TODO', status: 'pending' }]);
  assert.equal(made.runtime.holdForHumanReview({ reason }), true);
  await until(() => made.runtime.state === 'stopped' && !made.runtime._dyingProc, 'the window stopped');
  const queued = made.runtime.send('WAITS-THROUGH-CHOICE', { source: 'background', caller: 'group:bridge' });
  queued.catch(() => {});
  await many();
  return made;
}

const choiceRequests = [['rotate', { force: true, ifUnheld: true }], ['new', { ifUnheld: true }]];
for (const reason of ['cybersecurity', 'session_rejected']) for (const [action, body] of choiceRequests) {
  test(`${action} sent from the two-choice dialog refuses a window held by ${reason} since, keeping session, queue and todos`, async t => {
    const made = await heldAfterChoiceShown(t, reason);
    const oldLocal = made.runtime.localSessionId;
    const response = await fetch(`${made.base}/api/agents/pi-one/session/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, reason === 'session_rejected' ? 'session_rejected_hold' : 'cybersecurity_hold');
    await many();
    assert.equal(made.runtime.localSessionId, oldLocal);
    assert.ok(made.runtime.queue.some(job => job.message === 'WAITS-THROUGH-CHOICE'));
    assert.deepEqual(made.runtime.readTodo().items.map(item => item.title), ['KEEP-TODO']);
    assert.equal(made.runtime.humanReviewHeld(), true);
    assert.equal(made.runtime.sessionChangeActive, false);
  });
}

test('a quota hold does not stop 开空白会话 from the two-choice dialog: it still opens and carries the queue', async t => {
  const made = await heldAfterChoiceShown(t, 'quota');
  const oldLocal = made.runtime.localSessionId;
  const response = await fetch(`${made.base}/api/agents/pi-one/session/rotate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force: true, ifUnheld: true }),
  });
  assert.equal(response.status, 200);
  assert.notEqual(made.runtime.localSessionId, oldLocal);
  assert.ok(made.runtime.queue.some(job => job.message === 'WAITS-THROUGH-CHOICE'), 'a quota-held window keeps what was waiting');
});

test('a manual wash whose handoff hits the risk hold opens an empty session in the same request', async t => {
  const made = await makeE2E(t, { handoffMode: 'risk' });
  const initial = made.runtime.send('SAFE-BEFORE-WASH', { source: 'dm', caller: 'dm' });
  assert.equal((await initial).text, 'done');
  const oldLocal = made.runtime.localSessionId;

  const wash = fetch(`${made.base}/api/agents/pi-one/session/new`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  await until(() => handoffPromptRows(made.marker).length === 1, 'manual handoff prompt');
  const queued = made.runtime.send('AUTOMATIC-WAITING-MANUAL', {
    source: 'background', caller: 'group:bridge',
  });
  const dropped = assert.rejects(queued, /作废/);

  const response = await wash;
  assert.equal(response.status, 200);
  await until(() => !made.runtime.humanReviewHeld(), 'the same request cleared the hold');
  assert.notEqual(made.runtime.localSessionId, oldLocal);
  await dropped;
  await until(() => made.groupPosts.length === 1, 'one manual handoff risk report');
  assert.equal(made.runtime.washFailure(), null, 'the risk does not count as a wash failure');
  assert.match(made.groupPosts[0].content, /窗口被模型那头的安全检查拦了/);
  await many();
  assert.equal(markerRows(made.marker)
    .filter(row => row.event.message === 'AUTOMATIC-WAITING-MANUAL').length, 0,
  'the queued turn stays out of the empty session');
});

test('a wash-locked automatic handoff risk records fallback failure without a second report', async t => {
  const made = await makeE2E(t, { handoffMode: 'risk' });
  const initial = made.runtime.send('SAFE-BEFORE-LOCKED-WASH', { source: 'dm', caller: 'dm' });
  assert.equal((await initial).text, 'done');
  const oldLocal = made.runtime.localSessionId;
  assert.equal(made.runtime.markWashFailure({
    reason: 'prewrite_failed', detail: null, at: '2026-11-04T00:00:00.000Z',
    current: 10, limit: 20, by: 'tokens',
  }), true);

  const result = await washSession(made.manager, 'pi-one', {
    auto: true, onProgress() {},
  });
  assert.equal(result.status, 'cybersecurity_hold');
  await until(() => made.runtime.humanReviewHeld()
    && made.runtime.state === 'stopped'
    && !made.runtime._dyingProc
    && !made.runtime.sessionChangeActive, 'locked automatic handoff risk settled');
  await until(() => made.groupPosts.length >= 1, 'one locked automatic handoff risk report');
  await many();
  assert.equal(made.runtime.localSessionId, oldLocal);
  assert.equal(made.runtime.washFailure()?.stage, 'fallback_failed');
  assert.equal(made.groupPosts.length, 1);
  assert.match(made.groupPosts[0].content, /窗口被模型那头的安全检查拦了/);
  assert.doesNotMatch(made.groupPosts[0].content, /自己写交接也没成/);

  const human = await fetch(`${made.base}/api/agent/pi-one/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'HUMAN-RELEASES-LOCKED-WASH' }),
  });
  assert.equal(human.status, 200);
  await until(() => !made.runtime.humanReviewHeld() && made.runtime.canArchive(),
    'human release makes the locked session retryable');

  made.manager.retryHandoffPrewrite = (_id, runtime) => runtime.prepareWashRetry();
  made.manager.takeHandoffPrewrite = () => null;
  made.manager.sendBackgroundMessage = async (_id, message) => {
    const target = message.match(/存到 (.+?)。/);
    if (target) {
      fs.writeFileSync(target[1], 'locked wash retry handoff');
      const future = new Date(Date.now() + 1_000);
      fs.utimesSync(target[1], future, future);
    }
    return { text: 'done' };
  };
  const retry = await fetch(`${made.base}/api/agents/pi-one/session/new`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  const retryBody = await retry.json();
  assert.equal(retry.status, 200, JSON.stringify(retryBody));
  assert.equal(retryBody.washed, true);
  assert.notEqual(made.runtime.localSessionId, oldLocal);
  assert.equal(made.runtime.washFailure(), null);
});

test('an ordinary rotation whose handoff hits the risk hold is cancelled without retrying', async t => {
  const made = await makeE2E(t, { handoffMode: 'risk' });
  const initial = made.runtime.send('SAFE-BEFORE-ROTATE', { source: 'dm', caller: 'dm' });
  assert.equal((await initial).text, 'done');
  const oldLocal = made.runtime.localSessionId;
  const oldPid = markerRows(made.marker).find(row => row.event.message === 'SAFE-BEFORE-ROTATE').pid;

  const rotate = await fetch(`${made.base}/api/agents/pi-one/session/rotate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(rotate.status, 200);
  assert.equal((await rotate.json()).rotating, true);
  await until(() => handoffPromptRows(made.marker).length === 1, 'rotation handoff prompt');
  const queued = made.runtime.send('AUTOMATIC-WAITING-ROTATE', {
    source: 'background', caller: 'group:bridge',
  });
  const dropped = assert.rejects(queued, /作废/);

  await until(() => made.runtime.humanReviewHeld()
    && made.runtime.state === 'stopped'
    && !made.runtime._dyingProc
    && !made.runtime.sessionChangeActive
    && !made.runtime.rotationPerforming(), 'rotation handoff risk settled without fallback');
  await until(() => made.groupPosts.length === 1, 'one rotation handoff risk report');
  assert.equal(made.runtime.localSessionId, oldLocal);
  assert.equal(made.runtime.status().rotateQueued, false, 'the failed ordinary rotation is discarded');
  assert.equal(made.runtime.washFailure(), null, 'the risk does not count as a wash failure');
  assert.equal(made.groupPosts.length, 1);
  assert.match(made.groupPosts[0].content, /窗口被模型那头的安全检查拦了/);
  assert.equal(markerRows(made.marker)
    .filter(row => row.event.message === 'AUTOMATIC-WAITING-ROTATE').length, 0);

  const emergency = await fetch(`${made.base}/api/agents/pi-one/session/rotate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(emergency.status, 200);
  await dropped;
  assert.notEqual(made.runtime.localSessionId, oldLocal);
  await many();
  assert.equal(markerRows(made.marker)
    .filter(row => row.event.message === 'AUTOMATIC-WAITING-ROTATE').length, 0,
  'the queued turn stays out of the emergency session');
});

test('an ordinary handoff failure still falls back to a fresh session', async t => {
  const made = await makeE2E(t, { handoffMode: 'error' });
  const initial = made.runtime.send('SAFE-BEFORE-ORDINARY-FAILURE', { source: 'dm', caller: 'dm' });
  assert.equal((await initial).text, 'done');
  const oldLocal = made.runtime.localSessionId;

  const response = await fetch(`${made.base}/api/agents/pi-one/session/new`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.washed, false);
  assert.equal(body.reason, 'wash_failed');
  assert.notEqual(made.runtime.localSessionId, oldLocal);
  assert.equal(made.runtime.humanReviewHeld(), false);
  assert.equal(made.runtime.washFailure(), null);
  assert.equal(made.groupPosts.length, 1);
  assert.match(made.groupPosts[0].content, /模型请求失败.*ordinary handoff failure/);
  assert.equal(handoffPromptRows(made.marker).length, 1);
});

test('work queued before the risk settles stays held and is dropped with the emergency session', async t => {
  const made = await makeE2E(t);
  const risk = made.runtime.send('RISK-ONE', { source: 'dm', caller: 'dm' });
  assert.deepEqual(made.runtime.rotate(), { queued: true },
    'the ordinary rotation was already queued before the hold');
  const queued = made.runtime.send('GROUP-QUEUED-BEFORE-HOLD', {
    source: 'background', caller: 'group:bridge',
  });
  const dropped = assert.rejects(queued, /作废/);
  await assert.rejects(risk, /flagged for possible cybersecurity risk/);
  await until(() => made.runtime.humanReviewHeld()
    && made.runtime.state === 'stopped'
    && !made.runtime._dyingProc, 'risk hold stopped with earlier queue retained');
  await until(() => made.groupPosts.length === 1, 'one main-agent report');
  assert.equal(markerRows(made.marker)
    .filter(row => row.event.message === 'GROUP-QUEUED-BEFORE-HOLD').length, 0);
  assert.ok(made.runtime.queue.some(job => job.message === 'GROUP-QUEUED-BEFORE-HOLD'));

  const emergency = await fetch(`${made.base}/api/agents/pi-one/session/rotate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(emergency.status, 200);
  await dropped;
  assert.equal(made.runtime.status().rotateQueued, false,
    'the emergency session change cancels the older ordinary rotation');
  assert.equal(made.runtime.queue.length, 0, 'the older queue is gone with the switch');
  await many();
  assert.equal(markerRows(made.marker)
    .filter(row => row.event.message === 'GROUP-QUEUED-BEFORE-HOLD').length, 0);
});

test('a human release runs an older ordinary rotation after the human turn', async t => {
  const made = await makeE2E(t, { handoffMode: 'success' });
  const risk = made.runtime.send('RISK-BEFORE-HUMAN-ROTATE', { source: 'dm', caller: 'dm' });
  assert.deepEqual(made.runtime.rotate(), { queued: true });
  await assert.rejects(risk, /flagged for possible cybersecurity risk/);
  await until(() => made.runtime.humanReviewHeld()
    && made.runtime.state === 'stopped'
    && !made.runtime._dyingProc, 'risk hold kept the older rotation queued');
  const oldLocal = made.runtime.localSessionId;
  assert.equal(handoffPromptRows(made.marker).length, 0,
    'the ordinary rotation does not start while held');

  const responsePromise = fetch(`${made.base}/api/agent/pi-one/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'HUMAN-RELEASES-ROTATE' }),
  });
  const handoffPrompt = await until(() => handoffPromptRows(made.marker)[0],
    'the older ordinary rotation starts after the human turn');
  const target = handoffPrompt.event.message.match(/存到 (.+?)。/);
  assert.ok(target);
  fs.writeFileSync(target[1], 'queued ordinary rotation handoff');
  const future = new Date(Date.now() + 1_000);
  fs.utimesSync(target[1], future, future);
  const response = await responsePromise;
  assert.equal(response.status, 200);

  await until(() => made.runtime.localSessionId !== oldLocal
    && !made.runtime.rotationPerforming(), 'the older ordinary rotation completed');
  assert.equal(made.runtime.status().rotateQueued, false);
  const rows = markerRows(made.marker);
  const humanIndex = rows.findIndex(row => row.event.message === 'HUMAN-RELEASES-ROTATE');
  const handoffIndex = rows.findIndex(row => row.event.message?.includes('要换新会话了'));
  assert.ok(humanIndex >= 0 && humanIndex < handoffIndex,
    'the human turn opens first, then the queued rotation writes its handoff');
  assert.equal(handoffPrompt.pid, rows[humanIndex].pid,
    'the handoff runs in the human-resumed old session');
});

test('automatic wash scheduling does nothing while human review holds the window', async () => {
  let beginCalls = 0;
  const events = [];
  const runtime = {
    cfg: {
      transport: 'local', runner: 'pi', pi: { provider: 'fixture' },
      autoWash: { enabled: true, by: 'tokens', limit: 10 },
    },
    state: 'idle', sessions: [], localSessionId: 'held-session', sessionId: 'held-session',
    humanReviewHeld: () => true,
    rotationPerforming: () => false,
    currentSessionHasContent: () => true,
    status: () => ({ context: { tokens: 20 }, compactions: 0 }),
    washLocked: () => false,
    washStopPending: () => false,
    canArchive: () => true,
    beginSessionChange: () => { beginCalls++; return null; },
  };
  const manager = {
    instances: new Map([['held', runtime]]), _handoffPrewrites: new Map(),
    get: id => id === 'held' ? runtime.cfg : null,
    runtime: id => id === 'held' ? runtime : null,
    emit: (...args) => events.push(args),
  };
  new AutoWashScheduler(manager).schedule('held', runtime);
  await many();
  assert.equal(beginCalls, 0, 'the automatic wash never starts');
  assert.equal(events.filter(([, event]) => event?.kind === 'process-error').length, 0,
    'the hold does not publish an automatic wash failure');
});

test('end-to-end: an App chat resumes the held original session before older queued work', async t => {
  const made = await makeE2E(t);
  await riskAndWaitForHold(made);
  const oldLocal = made.runtime.localSessionId;
  const oldSession = made.runtime.sessionId;
  const queued = made.runtime.send('GROUP-WAITS', { source: 'background', caller: 'group:bridge' });

  const response = await fetch(`${made.base}/api/agent/pi-one/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'HUMAN-RESUME' }),
  });
  assert.equal(response.status, 200);
  await queued;
  assert.equal(made.runtime.localSessionId, oldLocal);
  assert.equal(made.runtime.sessionId, oldSession);
  const messages = markerRows(made.marker)
    .filter(row => ['HUMAN-RESUME', 'GROUP-WAITS'].includes(row.event.message))
    .map(row => row.event.message);
  assert.deepEqual(messages, ['HUMAN-RESUME', 'GROUP-WAITS']);
});

function makeSideRig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-hold-side-'));
  let manager;
  t.after(() => cleanupAll(
    () => manager?.destroyAll(),
    () => fs.rmSync(root, { recursive: true, force: true }),
  ));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'side', displayName: '副窗 · 分支', transport: 'local', runner: 'claude',
    workDir: root, claudeHome: path.join(root, 'claude-home'), workspace: 'ws',
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    side: { parent: 'main', parentThread: '主线', branch: '分支', collected: false },
  });
  manager = new AgentManager([cfg], {
    dataDir: root, spawn: () => { const proc = fakeProcess(); procs.push(proc); return proc; },
  });
  const delivered = [];
  const send = manager.sendBackgroundMessage.bind(manager);
  manager.sendBackgroundMessage = (id, message, options) => {
    delivered.push({ id, message, options });
    return send(id, message, options);
  };
  createSideRotateGreeting({
    manager,
    workspaces: [{ id: 'ws', name: '工作区' }],
    threads: {
      getThread: async name => ({ name, status: 'building', goal: `${name}目标` }),
      threadOrders: async () => [{ id: 'APP-123', status: 'in_progress', title: '继续施工' }],
    },
  });
  createCybersecurityRiskHold({ manager, report: () => {} });
  return { root, manager, procs, delivered, runtime: manager.runtime('side') };
}

const HELD_SIDE_LAST_LINE = '这扇窗刚被模型的安全检查拦停，她换了新会话。⛔ 自己接着做线上、单上的事，等她发话；她让你接着做，再用 thread_show、order_show 自己读。';

test('a held side opens on the short opening and the old queue stays out (C-004)', async t => {
  const { manager, procs, delivered, runtime } = makeSideRig(t);
  runtime.start();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-side' });
  await many();
  turnEnd(manager, 'side', 'failed', RISK);
  await until(() => runtime.state === 'stopped' && !runtime._dyingProc, 'held side stopped');
  const queued = runtime.send('OLD-WORK', { source: 'background', caller: 'group:bridge' });
  const dropped = assert.rejects(queued, /作废/);
  await many();
  assert.equal(procs.length, 1);
  assert.equal(runtime.rotate({ force: true }).rotating, true);
  await until(() => procs.length === 2, 'replacement side process');
  procs[1].say({ type: 'system', subtype: 'init', session_id: 'fresh-side' });
  await many();

  await dropped;
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].options.caller, 'side-window');
  const opening = delivered[0].message;
  assert.match(opening, /^你是「副窗 · 分支」——「ws」在「主线」这条主线下拿着分支「分支」的副窗。/);
  assert.match(opening, /身份：\n- 你叫「副窗 · 分支」/);
  assert.match(opening, /规矩：\n- 交审（order_advance）/);
  assert.ok(!opening.includes('APP-123'), 'no order list');
  assert.ok(!opening.includes('分支目标'), 'no thread next step or logs');
  assert.ok(!opening.includes('往下做'), 'the old call to keep working is gone');
  assert.ok(opening.endsWith(HELD_SIDE_LAST_LINE), 'the C-004 line closes the opening word for word');
  assert.deepEqual(prompts(procs[1]), [opening]);
  procs[1].say({ type: 'result', result: 'opening done', session_id: 'fresh-side' });
  await many();
  assert.deepEqual(prompts(procs[1]), [opening], 'the dropped old work never follows the opening');
});

test('a side that is not held keeps the whole opening and its queue (C-004)', async t => {
  const { procs, delivered, runtime } = makeSideRig(t);
  runtime.start();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-side' });
  await many();
  assert.equal(runtime.holdForHumanReview(), true);
  await until(() => runtime.state === 'stopped' && !runtime._dyingProc, 'the side stopped');
  const queued = runtime.send('OLD-WORK', { source: 'background', caller: 'group:bridge' });
  await many();
  runtime.releaseHumanReviewHold({ resume: false });
  assert.equal(runtime.humanReviewHeld(), false);

  assert.equal(runtime.rotate({ force: true }).rotating, true);
  await until(() => procs.length === 2, 'replacement side process');
  procs[1].say({ type: 'system', subtype: 'init', session_id: 'fresh-side' });
  await many();

  assert.equal(delivered.length, 1);
  const opening = delivered[0].message;
  assert.match(opening, /APP-123/);
  assert.match(opening, /分支目标/);
  assert.match(opening, /接着你这条分支线和派给你的单往下做/);
  assert.deepEqual(prompts(procs[1]), [opening]);
  procs[1].say({ type: 'result', result: 'opening done', session_id: 'fresh-side' });
  await many();
  assert.deepEqual(prompts(procs[1]), [opening, 'OLD-WORK']);
  procs[1].say({ type: 'result', result: 'old work done', session_id: 'fresh-side' });
  assert.equal((await queued).text, 'old work done');
});

test('a quota hold keeps the old behaviour: force carries the queue and the whole opening (C-006)', async t => {
  const { procs, delivered, runtime } = makeSideRig(t);
  runtime.start();
  procs[0].say({ type: 'system', subtype: 'init', session_id: 'old-side' });
  await many();
  assert.equal(runtime.holdForHumanReview({ reason: 'quota' }), true);
  await until(() => runtime.state === 'stopped' && !runtime._dyingProc, 'the side stopped');
  const queued = runtime.send('OLD-WORK', { source: 'background', caller: 'group:bridge' });
  await many();

  assert.equal(runtime.rotate({ force: true }).rotating, true);
  await until(() => procs.length === 2, 'replacement side process');
  procs[1].say({ type: 'system', subtype: 'init', session_id: 'fresh-side' });
  await many();

  assert.equal(delivered.length, 1);
  const opening = delivered[0].message;
  assert.match(opening, /APP-123/, 'a quota hold sends the whole opening');
  assert.match(opening, /分支目标/);
  assert.match(opening, /接着你这条分支线和派给你的单往下做/);
  assert.ok(!opening.includes(HELD_SIDE_LAST_LINE), 'the held short opening is for the safety verdicts only');
  assert.deepEqual(prompts(procs[1]), [opening]);
  procs[1].say({ type: 'result', result: 'opening done', session_id: 'fresh-side' });
  await many();
  assert.deepEqual(prompts(procs[1]), [opening, 'OLD-WORK'], 'the queue still follows a quota-held window');
  procs[1].say({ type: 'result', result: 'old work done', session_id: 'fresh-side' });
  assert.equal((await queued).text, 'old work done');
});

for (const [label, quota] of [['kimi', { provider: 'kimi' }], ['codex', { provider: 'codex' }], ['no quota', null], ['missing provider', {}]]) test(`quota-held session routes preserve the hold and report ${label} reset`, async t => {
  const made = await makeE2E(t), provider = quota?.provider;
  made.runtime.quotaStore = { forWindow: () => quota };
  const releaseAt = new Date(Date.now() + 86_400_000).toISOString();
  const reset = new Date(releaseAt).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  assert.equal(made.runtime.holdForHumanReview({ reason: 'quota', releaseAt }), true);
  await until(() => made.runtime.state === 'stopped', 'quota-held window stopped');
  for (const action of ['new', 'rotate']) {
    const response = await fetch(`${made.base}/api/agents/pi-one/session/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.code, 'quota_hold');
    assert.ok(body.error.includes(reset));
    assert.match(body.error, /额度用完了.*到点自己接着跑.*换个有额度的模型/);
    if (provider) assert.ok(body.error.startsWith(`${provider === 'kimi' ? 'Kimi' : 'Codex'} 额度用完了`));
    else assert.ok(body.error.startsWith('额度用完了'));
    assert.doesNotMatch(body.error, /网安|急救口|undefined/);
    assert.equal(made.runtime.humanReviewHeld(), true);
    assert.equal(made.runtime.status().humanReviewHold.releaseAt, releaseAt);
    assert.equal(made.runtime.sessionChangeActive, false);
  }
});
