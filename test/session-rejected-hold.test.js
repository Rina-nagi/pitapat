'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { EventEmitter } = require('node:events');
const createSessionRejectedHold = require('../src/lib/session-rejected-hold');
const { createAgentsRouter } = require('./routes-helpers.cjs');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { buildIdentity } = require('../src/lib/identity');
const { createMainAgent } = require('../src/lib/main-agent');
const { open } = require('../src/db');

const REJECTED = '{"detail":"Bad Request"}';
const BACKGROUND_REJECTED = `background completion turn failed: ${REJECTED}`;
const RISK = 'Codex error: This content was flagged for possible cybersecurity risk.';
const flush = () => new Promise(resolve => setImmediate(resolve));
async function many(count = 6) { for (let index = 0; index < count; index++) await flush(); }

function turnEnd(manager, agent, outcome, message = '') {
  manager.emit('log', { kind: 'turn-end', agent, outcome, source: 'dm', message });
}

function makeStub({ side = false, runner = 'pi', transport = 'local' } = {}) {
  const manager = new EventEmitter();
  const reports = [];
  const logs = [];
  const releases = [];
  const holds = [];
  const cfg = {
    id: 'worker', displayName: '工鼠 @ 一号', transport, runner, workspace: 'ws',
    model: 'fixture-model', pi: { provider: 'fixture', model: 'fixture-model' },
    ...(side ? { side: { parent: 'main', branch: '分支', parentThread: '主线', collected: false } } : {}),
  };
  const runtime = {
    _humanReviewHold: false,
    holdForHumanReview(details) {
      if (this._humanReviewHold) return false;
      this._humanReviewHold = details;
      holds.push(details);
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
  createSessionRejectedHold({
    manager,
    report: (agent, message, options) => reports.push({ agent, message, options }),
  });
  return { manager, reports, logs, releases, runtime, holds };
}

test('a rejected conversation stops the window once and the report says the session has to be replaced', () => {
  const ordinary = makeStub();
  turnEnd(ordinary.manager, 'worker', 'failed', REJECTED);
  turnEnd(ordinary.manager, 'worker', 'failed', REJECTED);
  assert.equal(ordinary.holds.length, 1);
  assert.deepEqual(ordinary.holds[0], { reason: 'session_rejected' });
  assert.equal(ordinary.reports.length, 1);
  const { message, options, agent } = ordinary.reports[0];
  assert.equal(agent, 'worker');
  assert.match(message, /^【壳子报的，不是 工鼠 ＠ 一号 自己说的】/);
  assert.ok(message.includes('会话被模型拒了（fixture / fixture-model）'));
  assert.ok(message.includes(REJECTED));
  assert.match(message, /这份会话坏了：同一份上下文再发，只会一样被拒/);
  assert.match(message, /换空会话.*写交接.*「新会话」.*排着的话/);
  assert.match(message, /还在跑的后台任务跟着停了，写交接时把要重跑的写进去/);
  assert.doesNotMatch(message, /下一轮正常跑完才消掉|亲手发一句/);
  assert.ok(!message.includes('@'));
  assert.equal(options.caller, 'session-rejected-hold');
  assert.equal(options.eventName, '会话被模型拒了');
  assert.equal(ordinary.logs.filter(row => row.message.includes('会话被模型拒了停窗：窗口=工鼠 ＠ 一号')).length, 1);

  const background = makeStub();
  turnEnd(background.manager, 'worker', 'failed', BACKGROUND_REJECTED);
  assert.equal(background.holds.length, 1);
  assert.equal(background.reports.length, 1);
});

test('other failures never enter the session-rejected hold', () => {
  const made = makeStub();
  for (const message of ['fetch failed', 'Request timed out.',
    '400: {"message":"The API does not exist or has not been published"}',
    'Internal server error', RISK]) {
    turnEnd(made.manager, 'worker', 'failed', message);
    turnEnd(made.manager, 'worker', 'finished', message);
  }
  assert.equal(made.holds.length, 0);
  assert.equal(made.reports.length, 0);

  for (const options of [
    { runner: 'exec', transport: 'local' },
    { runner: 'pi', transport: 'remote' },
    { runner: 'pi', transport: 'terminal' },
  ]) {
    const skipped = makeStub(options);
    turnEnd(skipped.manager, 'worker', 'failed', REJECTED);
    assert.equal(skipped.holds.length, 0);
    assert.equal(skipped.reports.length, 0);
  }
});

test('a session change resumes queued work and collecting a side only drops its hold record', () => {
  const changed = makeStub();
  turnEnd(changed.manager, 'worker', 'failed', REJECTED);
  changed.manager.emit('session:change', { agent: 'worker' });
  assert.deepEqual(changed.releases, [{ resume: true }]);
  turnEnd(changed.manager, 'worker', 'failed', REJECTED);
  assert.equal(changed.holds.length, 2);
  assert.equal(changed.reports.length, 2, 'a later stopped session reports its own incident');

  const collected = makeStub({ side: true });
  turnEnd(collected.manager, 'worker', 'failed', REJECTED);
  collected.manager.emit('side:collect', { agent: 'worker', phase: 'end' });
  assert.deepEqual(collected.releases, [{ resume: false }]);
  assert.equal(collected.reports.length, 1, 'collecting does not fabricate another report');
});

function writeFakePi(file, marker) {
  fs.writeFileSync(file, `const fs = require('node:fs');
const readline = require('node:readline');
const marker = ${JSON.stringify(marker)};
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
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  fs.appendFileSync(marker, process.pid + '\\t' + line + '\\n');
  if (line.includes('"get_state"')) {
    say({ type: 'response', command: 'get_state', success: true, data: { sessionId: session, sessionFile: sessionFile, isStreaming: false } });
    return;
  }
  if (!line.includes('"prompt"')) return;
  if (line.includes('REJECTED-')) {
    settled({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: ${JSON.stringify(REJECTED)}, content: [], usage: {} } });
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

async function makeE2E(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-rejected-'));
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
  writeFakePi(executable, marker);

  const workspaces = [{ id: 'ws', name: 'WS', homeIdentity: { id: 'mouse-a', aliases: [] } }];
  const raw = [{
    id: 'pi-one', displayName: '皮皮', workspace: 'ws', transport: 'local', runner: 'pi',
    workDir: work, permissions: 'never', localMcp: false, kimiCu: false,
    idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'fixture', model: 'fixture-model', command: [process.execPath, executable], extensions: [], args: [] },
  }];
  const cfg = normalizeAgent(raw[0], workspaces);
  manager = new AgentManager([cfg], { dataDir: root });
  const groupPosts = [];
  const homeBridge = {
    config: { mainAgentMention: 'planner' },
    reportGroup: async (sender, content) => { groupPosts.push({ sender, content }); },
    setSideRouter() {},
  };
  store = open(path.join(root, 'test.db'));
  const identity = buildIdentity([cfg], () => workspaces);
  const mainAgent = createMainAgent({
    dataDir: root, roster: () => manager.list(), workspaces: () => workspaces, manager,
  });
  const router = createAgentsRouter({
    manager, identity, workspace: 'ws', store,
    requireToken: (req, res, next) => next(),
    config: { workspaces, dbPath: path.join(root, 'test.db'), tokenFile: path.join(root, 'auth.json') },
    roster: raw, agentsFile: path.join(root, 'agents.json'),
    meetings: null, telegram: { on() {}, setOrderRouter() {}, async send() {} },
    phonePush: null, lifetick: null,
    serverStartedAt: new Date().toISOString(), conversationArchive: { record() {} },
    pi: null, homeBridge, logbook: null, mainAgent, projects: null, dispatcher: null,
  });
  const app = express();
  app.use(express.json());
  app.use(router);
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    manager, runtime: manager.runtime('pi-one'), groupPosts, marker,
    base: `http://127.0.0.1:${server.address().port}`,
  };
}

test('end-to-end: the rejection stops the real window and the empty session leaves the queue out', async t => {
  const made = await makeE2E(t);
  const rejected = made.runtime.send('REJECTED-ONE', { source: 'dm', caller: 'dm' });
  await assert.rejects(rejected, /Bad Request/);
  await until(() => made.runtime.humanReviewHeld()
    && made.runtime.status().humanReviewHold?.reason === 'session_rejected'
    && made.runtime.state === 'stopped'
    && !made.runtime._dyingProc, 'the rejection stopped the old process');
  await until(() => made.groupPosts.length === 1, 'main-agent report');
  const oldLocal = made.runtime.localSessionId;
  const post = made.groupPosts[0].content;
  assert.match(post, /^@planner /);
  assert.match(post, /皮皮 的会话被模型拒了（fixture \/ fixture-model）/);
  assert.ok(post.includes(REJECTED));
  assert.doesNotMatch(post, /模型请求失败|下一轮正常跑完才消掉|亲手发一句/);

  await many();
  assert.equal(made.groupPosts.length, 1, 'one report for the whole held window');

  const queued = made.manager.sendBackgroundMessage('pi-one', 'QUEUED-IN-HOLD', { showReply: true });
  const dropped = assert.rejects(queued, /作废/);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(markerRows(made.marker).filter(row => row.event.message === 'QUEUED-IN-HOLD').length, 0);

  const blocked = await fetch(`${made.base}/api/agents/pi-one/session/rotate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(blocked.status, 409);
  const held = await blocked.json();
  assert.equal(held.code, 'session_rejected_hold');
  assert.match(held.error, /会话被模型拒了.*「新会话」.*换空会话/);
  assert.doesNotMatch(held.error, /网安|安全|额度/);
  assert.equal(made.runtime.localSessionId, oldLocal);

  const opened = await fetch(`${made.base}/api/agents/pi-one/session/new`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(opened.status, 200);
  assert.equal((await opened.json()).rotating, true);
  await dropped;
  assert.notEqual(made.runtime.localSessionId, oldLocal);
  await many();
  assert.equal(markerRows(made.marker).filter(row => row.event.message === 'QUEUED-IN-HOLD').length, 0,
    'the queued turn stays out of the empty session');
  assert.equal(made.runtime.humanReviewHeld(), false);
});