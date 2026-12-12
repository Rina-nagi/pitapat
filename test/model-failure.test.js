'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { createAgentsRouter } = require('./routes-helpers.cjs');
const { buildIdentity } = require('../src/lib/identity');
const { createMainAgent } = require('../src/lib/main-agent');
const { open } = require('../src/db');
const createModelFailure = require('../src/lib/model-failure');
const { failureForRuntime } = createModelFailure;
const { LogBook } = require('../src/lib/logbook');
const { WorkspaceRules } = require('../src/lib/workspace');
const { fakeProcess } = require('./fixtures/runtime-contract-harness');
const createFakePiAuth = require('./fixtures/pi-auth-recovery-fake.cjs');
const {
  rig: replayRig, begin: beginReplay, tick: replayTick, prompts: replayPrompts,
  finish: finishReplay, piRpc,
} = require('./fixtures/interrupted-replay.cjs');

const flush = () => new Promise(resolve => setImmediate(resolve));
const REVOKED = 'Your authentication token has expired. Please try refreshing it.';

function expiringToken(seconds, marker) {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds, marker }))
    .toString('base64url');
  return `header.${payload}.signature`;
}

function fakePiAuth(options = {}) {
  return createFakePiAuth({
    tokenFor: marker => expiringToken(6 * 86400, marker),
    storedOffsetMs: 700,
    ...options,
  });
}

function appManagedLogin(h, directory = '/tmp/pi-login-app') {
  h.rt.cfg.pi.env = {
    ...h.rt.cfg.pi.env,
    PI_CODING_AGENT_DIR: directory,
    ELECTRON_RUN_AS_NODE: '1',
  };
}

async function waitForReplay(h, count = 2) {
  for (let i = 0; i < 20 && replayPrompts(h.procs[0]).length < count; i += 1) await replayTick();
  assert.equal(replayPrompts(h.procs[0]).length, count);
}

function failPiTurn(h, message = REVOKED) {
  const proc = h.procs[h.procs.length - 1];
  proc.say(piRpc.messageEnd('', { stopReason: 'error', errorMessage: message }));
  proc.say(piRpc.agentSettled());
}

async function harness(t, runner = 'pi') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-failure-'));
  const workspaces = [{ id: 'ws', name: 'WS', workDir: root, homeIdentity: { id: 'mouse-a', aliases: [] } }];
  const cfg = normalizeAgent({ id: 'worker', displayName: '工鼠 @ 一号', workspace: 'ws',
    transport: 'local', runner, ...(runner === 'claude' ? { model: 'fixture-old' } : {}),
    workDir: root, claudeHome: path.join(root, 'claude'), permissions: 'never', localMcp: false,
    kimiCu: false, idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    pi: { provider: 'fixture', model: 'fixture-model', command: ['fixture-pi'], extensions: [], args: [] } }, workspaces);
  fs.writeFileSync(path.join(root, 'agents.json'), JSON.stringify({ workspaces, agents: [cfg] }));
  const procs = [], posts = [];
  const manager = new AgentManager([cfg], { dataDir: root, spawn: () => {
    const proc = fakeProcess(); procs.push(proc); return proc;
  } });
  const store = open(path.join(root, 'test.db'));
  const homeBridge = { config: { mainAgentMention: 'planner' }, setSideRouter() {},
    reportGroup: async (sender, content) => { posts.push({ sender, content }); } };
  const mainAgent = createMainAgent({ dataDir: root, roster: () => manager.list(), workspaces: () => workspaces, manager });
  const router = createAgentsRouter({ manager, identity: buildIdentity([cfg], () => workspaces), workspace: new WorkspaceRules([cfg], workspaces), store,
    requireToken: (_req, _res, next) => next(), config: { workspaces, dbPath: path.join(root, 'test.db'), tokenFile: path.join(root, 'auth.json') },
    roster: [cfg], agentsFile: path.join(root, 'agents.json'), meetings: null,
    telegram: { on() {}, setOrderRouter() {}, async send() {} }, phonePush: null, lifetick: null,
    serverStartedAt: new Date().toISOString(), conversationArchive: { record() {} },
    pi: null, homeBridge, logbook: null, mainAgent, projects: null, dispatcher: null });
  const app = express(); app.use(express.json()); app.use(router);
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    manager.destroyAll(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close(); fs.rmSync(root, { recursive: true, force: true });
  });
  const runtime = manager.runtime('worker');
  return { manager, runtime, cfg, procs, posts, base: `http://127.0.0.1:${server.address().port}`,
    end: (outcome, message = '', extra = {}) => manager.emit('log', { kind: 'turn-end', agent: 'worker', outcome, message, ...extra }),
    async status() {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/agents/status`);
      assert.equal(res.status, 200); return (await res.json()).worker;
    } };
}

test('real status route and reporter retain the first failure, clear only on success, and report a later failure again', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const h = await harness(t);
  assert.equal((await h.status()).modelFailure, null);
  const raw = '400: InferHub.APIG.0101.404 The API does not exist or has not been published';
  h.end('failed', raw); await flush();
  const first = (await h.status()).modelFailure;
  assert.equal(first.message, raw); assert.ok(Number.isFinite(Date.parse(first.at)));
  assert.equal(h.posts.length, 1);
  assert.match(h.posts[0].content, /【壳子报的，不是 工鼠 ＠ 一号 自己说的】/);
  assert.match(h.posts[0].content, /fixture \/ fixture-model/);
  h.end('failed', 'Internal server error'); h.end('failed', 'fetch failed'); await flush();
  assert.equal(h.posts.length, 1); assert.deepEqual((await h.status()).modelFailure, first);
  h.end('finished'); assert.equal((await h.status()).modelFailure, null);
  t.mock.timers.tick(30 * 60_000);
  h.end('failed', 'API Error: Server error mid-response'); await flush();
  assert.equal(h.posts.length, 2);
  assert.equal((await h.status()).modelFailure.message, 'API Error: Server error mid-response');
  assert.equal(h.runtime.humanReviewHeld(), false);
});

test('network and abort prefixes, known usage limits and risk do not produce a second model report', async t => {
  const h = await harness(t);
  for (const message of ['fetch failed', 'terminated', 'Request timed out.', 'Connection error.',
    'upstream connect error or disconnect/reset before headers. reset reason: connection termination',
    'Codex SSE response headers timed out after 500ms', 'This operation was aborted after incomplete output',
    'Request was aborted', 'Request aborted', 'fetch failed after incomplete output',
    'API Error: Connection lost mid-response', 'API Error: Connection dropped (ECONNRESET)',
    'API Error: Unable to connect to API (certificate)', 'API Error: No response from API',
    'API Error: The response stopped arriving', 'Provider finish_reason: network_error', "You've reached your weekly (7-day) usage limit",
    'You have hit your ChatGPT usage limit (pro plan)']) {
    h.end('failed', message); await flush();
    assert.equal((await h.status()).modelFailure, null, message);
    assert.equal(h.posts.length, 0, message);
  }
  h.end('failed', 'Codex error: This content was flagged for possible cybersecurity risk'); await flush();
  assert.equal((await h.status()).modelFailure, null);
  assert.equal(h.posts.length, 1); assert.match(h.posts[0].content, /安全检查/);
  assert.equal(h.runtime.humanReviewHeld(), true);
});

test('all declared safety failures stop through the original hold and report once without a model-failure record', async t => {
  const h = await harness(t);
  for (const [outcome, message, extra] of [
    ['failed', 'API Error: safeguards flagged this session (https://www.anthropic.com/legal/aup)'],
    ['failed', 'Provider finish_reason: content_filter'],
    ['failed', 'Response incomplete: content_filter'],
    ['failed', 'Provider stopped with: sensitive'],
    ['failed', 'The model refused to complete the request'],
    ['failed', 'request considered high risk sk-fixture-secret Bearer fixture-bearer\nsecond private line'],
    ['finished', 'Claude refusal', { refused: true }],
  ]) {
    const count = h.posts.length;
    h.end(outcome, message, extra); h.end(outcome, message, extra); await flush();
    assert.equal(h.runtime.humanReviewHeld(), true, message);
    assert.equal(h.posts.length, count + 1, message);
    assert.equal((await h.status()).modelFailure, null);
    assert.match(h.posts.at(-1).content, /被模型那头的安全检查拦了.*fixture \/ fixture-model/);
    assert.doesNotMatch(h.posts.at(-1).content, /fixture-secret|fixture-bearer|second private line/);
    h.manager.emit('session:change', { agent: 'worker' });
    assert.equal(h.runtime.humanReviewHeld(), false);
  }
});

test('watchdog, truncation, partial failure, risk controls and service errors remain reportable', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const h = await harness(t);
  for (const [outcome, message, extra] of [
    ['process-lost', 'no output for 4min'],
    ['finished', '', { truncated: true }],
    ['failed', '400 invalid model after incomplete output'],
    ['failed', 'API Error: safeguards flagged this session'],
    ['failed', 'Login expired · Please run /login'],
    ['failed', 'devin upstream error (resource_exhausted): Reached request rate limit'],
    ['failed', 'Server error: fetch failed is only the explanation'],
  ]) {
    h.end(outcome, message, extra); await flush();
    assert.ok((await h.status()).modelFailure);
    h.end('finished');
    t.mock.timers.tick(30 * 60_000);
  }
  assert.equal(h.posts.length, 7);
  for (const message of ['process stopped mid-turn', 'process exited (1) mid-turn']) h.end('process-lost', message);
  h.end('interrupted', 'stopped after incomplete output');
  assert.equal((await h.status()).modelFailure, null);
});

test('status and reports redact keys before clipping; session, collection and replacement clear state', async t => {
  const h = await harness(t);
  h.end('failed', '400 sk-fixture-secret Bearer fixture-bearer\nprivate second line'); await flush();
  const snapshot = JSON.stringify((await h.status()).modelFailure);
  assert.doesNotMatch(snapshot + h.posts[0].content, /fixture-secret|fixture-bearer|private second line/);
  assert.match(snapshot, /已遮盖/);
  for (const [event, detail] of [['session:change', {}], ['side:collect', { phase: 'start' }], ['side:collect', { phase: 'end' }]]) {
    h.manager.emit(event, { agent: 'worker', ...detail });
    assert.equal((await h.status()).modelFailure, null);
    h.end('failed', '400 failure'); await flush();
  }
  assert.equal(h.manager.replace('worker', { ...h.cfg, model: 'next' }), true);
  assert.equal((await h.status()).modelFailure, null);
  h.end('failed', '400 ' + 'x'.repeat(400));
  assert.equal((await h.status()).modelFailure.message.length, 240);
});

for (const runner of ['pi', 'claude']) test(`${runner} settings model changes clear the old failure on the same runtime and re-arm its first report`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const h = await harness(t, runner);
  h.end('failed', '400 old model failure'); await flush();
  const original = (await h.status()).modelFailure;
  const patch = async body => {
    const response = await fetch(`${h.base}/api/agents/worker/settings`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.text());
  };
  await patch({ permissions: 'ask' });
  await patch({ effort: 'high' });
  assert.deepEqual((await h.status()).modelFailure, original);
  const oldModel = runner === 'pi' ? h.cfg.pi.model : h.cfg.model;
  await patch({ model: 'fixture-new' });
  await patch({ model: oldModel });
  assert.equal(h.manager.runtime('worker'), h.runtime);
  assert.equal((await h.status()).modelFailure, null);
  t.mock.timers.tick(30 * 60_000);
  h.end('failed', '500 first failure after changing model'); await flush();
  assert.equal(h.posts.length, 2);
  assert.equal((await h.status()).modelFailure.message, '500 first failure after changing model');
  await patch({ model: 'fixture-new' });
  assert.equal((await h.status()).modelFailure, null);
  h.end('failed', '500 new model failure'); await flush();
  assert.equal(h.posts.length, 3);
});

test('a local Claude command cannot clear a model failure but a real model slash turn can', async t => {
  const h = await harness(t, 'claude');
  h.end('failed', '400 model failure before local command'); await flush();
  const original = (await h.status()).modelFailure;
  h.runtime.start();
  const command = await fetch(`${h.base}/api/agent/worker/command`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command: '/context' }),
  });
  assert.equal(command.status, 200);
  h.procs[0].say({ type: 'system', subtype: 'init', session_id: 'fixture-session' }); await flush();
  h.procs[0].say({ type: 'assistant', local_command_run: { command: 'context' },
    message: { model: '<synthetic>', content: [{ type: 'text', text: 'local context only' }] } });
  h.procs[0].say({ type: 'result', num_turns: 0, result: 'local context only', session_id: 'fixture-session' });
  await flush(); await flush();
  assert.deepEqual((await h.status()).modelFailure, original);
  const fallback = h.runtime.send('/context', { source: 'dm' });
  h.procs[0].say({ type: 'assistant', local_command_run: { command: 'context' },
    message: { model: '<synthetic>', content: [{ type: 'text', text: 'local fallback only' }] } });
  h.procs[0].say({ type: 'result', num_turns: 0, result: 'local fallback only', session_id: 'fixture-session' });
  await fallback;
  assert.deepEqual((await h.status()).modelFailure, original);
  const skill = await fetch(`${h.base}/api/agent/worker/command`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command: '/skill:fixture' }),
  });
  assert.equal(skill.status, 200);
  h.procs[0].say({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'model recovered' }] } });
  h.procs[0].say({ type: 'result', result: 'model recovered', session_id: 'fixture-session' });
  await flush(); await flush();
  assert.equal((await h.status()).modelFailure, null);
  assert.equal(h.posts.length, 1);
});

test('one model failing in several windows reaches the main agent once per 30 minutes; login failures are their own kind', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-10T00:00:00Z') });
  const { createHomeFailureReporter } = require('../src/lib/wash-failure');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-report-once-'));
  const pi = model => ({ provider: 'fixture', model, command: ['fixture-pi'] });
  const cfgs = [['a', 'shared'], ['b', 'shared'], ['c', 'other'], ['d', 'shared']]
    .map(([id, model]) => normalizeAgent({ id, transport: 'local', runner: 'pi', workDir: root, pi: pi(model) }));
  const manager = new AgentManager(cfgs, { dataDir: root });
  const delivered = [];
  const report = createHomeFailureReporter({ manager, mainAgent: { resolve: () => ({ window: 'main', workspace: 'main-seat' }) },
    dispatcher: { deliverDirect: async (window, message) => { delivered.push(message); } } });
  const service = createModelFailure({ manager, report });
  t.after(() => { service.stop(); manager.destroyAll(); fs.rmSync(root, { recursive: true, force: true }); });
  const end = (agent, outcome, extra = {}) => manager.emit('log', { kind: 'turn-end', agent, outcome, message: '400 bad request', ...extra });
  const settle = async () => { await flush(); await flush(); };
  end('a', 'failed'); end('b', 'failed'); await settle();
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /30 分钟内同一个模型别的窗口再失败，不再一条条报。$/);
  for (const id of ['a', 'b']) assert.equal(failureForRuntime(manager.runtime(id)).message, '400 bad request');
  end('c', 'failed'); await settle();
  assert.equal(delivered.length, 2, 'another model is another report');
  end('d', 'failed', { loginRecovery: 'failed', message: 'Login expired. Run /login again.' }); await settle();
  assert.equal(delivered.length, 3, 'a login failure on the same model is not swallowed by the request failure');
  end('a', 'finished');
  t.mock.timers.tick(30 * 60_000 - 1);
  end('a', 'failed'); await settle();
  assert.equal(delivered.length, 3, 'the same model inside 30 minutes stays quiet');
  end('a', 'finished');
  t.mock.timers.tick(1);
  end('a', 'failed'); await settle();
  assert.equal(delivered.length, 4, 'after 30 minutes the same model is reported again');
});

test('failed report delivery is logged once without leaking credentials', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-report-'));
  const cfg = normalizeAgent({ id: 'worker', transport: 'local', runner: 'pi', workDir: root,
    pi: { provider: 'fixture', model: 'fixture', command: ['fixture-pi'] } });
  const manager = new AgentManager([cfg], { dataDir: root });
  const events = [], logbook = new LogBook(root);
  manager.on('log', event => { events.push(event); logbook.recordAgentLog(event); });
  const service = createModelFailure({ manager, report() { throw Error('Bearer fixture-report-secret'); } });
  t.after(() => { service.stop(); manager.destroyAll(); logbook.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const event = { kind: 'turn-end', agent: 'worker', outcome: 'failed', message: '400 bad request' };
  manager.emit('log', event); manager.emit('log', event);
  await flush(); await flush();
  const lines = events.filter(item => item.kind === 'log' && item.message.startsWith('模型失败报告没送到'));
  assert.equal(lines.length, 1);
  assert.match(lines[0].message, /Bearer \[已遮盖\]/);
  assert.doesNotMatch(JSON.stringify(lines), /fixture-report-secret/);
  const persisted = fs.readFileSync(path.join(root, 'server-log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(row => row.text.startsWith('模型失败报告没送到'));
  assert.equal(persisted.length, 1);
  assert.match(persisted[0].text, /Bearer \[已遮盖\]/);
  assert.doesNotMatch(JSON.stringify(persisted), /fixture-report-secret/);
});

test('real Claude refusal signal stops the process and preserves queued messages for a human release', async t => {
  const h = await harness(t, 'claude'), rt = h.runtime;
  rt.start();
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  const next = rt.send('next', { source: 'background', caller: 'group:bridge' });
  next.catch(() => {});
  h.procs[0].say({ type: 'system', subtype: 'init', session_id: 'fixture-session' });
  await flush();
  assert.ok(h.procs[0].written.some(line => line.includes('first')));
  h.procs[0].say({ type: 'assistant', message: { stop_reason: 'refusal', content: [{ type: 'text', text: 'I cannot help with this request.' }] } });
  h.procs[0].say({ type: 'result', result: 'I cannot help with this request.', session_id: 'fixture-session' });
  assert.equal((await first).text, 'I cannot help with this request.'); await flush();
  assert.equal(rt.humanReviewHeld(), true);
  assert.equal(rt.state, 'stopped');
  assert.equal(h.procs[0].stdin.writableEnded, true);
  h.procs[0].kill(); await flush();
  assert.equal(h.posts.length, 1); assert.match(h.posts[0].content, /原话：I cannot help with this request/);
  assert.equal((await h.status()).modelFailure, null);
  assert.equal(h.procs[0].written.some(line => line.includes('next')), false);
  const human = rt.send('human release', { source: 'dm', caller: 'dm' });
  await flush();
  assert.equal(rt.humanReviewHeld(), false);
  h.procs[1].say({ type: 'system', subtype: 'init', session_id: 'fixture-session' }); await flush();
  h.procs[1].say({ type: 'result', result: 'released', session_id: 'fixture-session' });
  assert.equal((await human).text, 'released'); await flush();
  h.procs[1].say({ type: 'result', result: 'queued', session_id: 'fixture-session' });
  assert.equal((await next).text, 'queued');
});

test('real runner and runtime signals mark truncation without blocking the next queued turn', async t => {
  const h = await harness(t), rt = h.runtime;
  rt.start();
  h.procs[0].say({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'fixture-session', isStreaming: false } });
  await flush();
  const first = rt.send('first', { source: 'dm', caller: 'dm' });
  const next = rt.send('next', { source: 'dm', caller: 'dm' });
  await flush();
  h.procs[0].say({ type: 'message_end', message: { role: 'assistant', stopReason: 'length', content: [{ type: 'text', text: 'partial' }], usage: {} } });
  h.procs[0].say({ type: 'agent_settled' });
  assert.equal((await first).text, 'partial'); await flush();
  assert.equal((await h.status()).modelFailure.message, 'stopReason: length');
  assert.equal(h.procs[0].killed, undefined);
  assert.ok(h.procs[0].written.some(line => line.includes('"message":"next"')));
  h.procs[0].say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }], usage: {} } });
  h.procs[0].say({ type: 'agent_settled' });
  assert.equal((await next).text, 'done');
  assert.equal((await h.status()).modelFailure, null);
});

test('a rejected conversation hands over to the session-rejected hold without a model-failure report', async t => {
  const h = await harness(t);
  h.end('failed', '{"detail":"Bad Request"}'); await flush(); await flush();
  assert.equal((await h.status()).modelFailure, null);
  assert.equal(h.runtime.humanReviewHeld(), true);
  assert.equal(h.runtime.status().humanReviewHold.reason, 'session_rejected');
  assert.equal(h.posts.length, 1);
  assert.match(h.posts[0].content, /会话被模型拒了/);
  assert.doesNotMatch(h.posts[0].content, /模型请求失败/);
});

test('a pi login revoked before its printed expiry refreshes once and replays the same turn without a report', async t => {
  const h = replayRig(t);
  h.rt.cfg.pi.provider = 'openai-codex';
  const reports = [];
  const flows = [];
  const fake = fakePiAuth();
  const service = createModelFailure({
    manager: h.manager,
    runCommand: fake.runCommand,
    readCredential: fake.readCredential,
    report: async (agent, content, meta) => { reports.push({ agent, content, meta }); },
  });
  t.after(() => service.stop());
  h.manager.on('flow', event => flows.push(event));
  const first = await beginReplay(h, '原话\n  不要丢 🐭');
  failPiTurn(h);
  await waitForReplay(h);
  assert.equal(fake.forceCount, 1);
  assert.equal(fake.refreshed, true, 'OAuth stored expiry must drive the refresh, not the JWT exp');
  assert.deepEqual(replayPrompts(h.procs[0]), [first.prompt, first.prompt]);
  assert.equal(reports.length, 0);
  assert.equal(flows.filter(event => event.kind === 'error' && event.text === REVOKED).length, 0);
  await finishReplay(h);
  assert.equal((await first.work).text, '真回话');
  assert.equal(reports.length, 0);
});

test('recovery holds the revoked error while later process flows pass through', async t => {
  const h = replayRig(t);
  h.rt.cfg.pi.provider = 'openai-codex';
  appManagedLogin(h);
  const reports = [];
  const flows = [];
  const fake = fakePiAuth();
  let entered;
  let release;
  const reachedRefresh = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const runCommand = async (...args) => {
    entered();
    await gate;
    return fake.runCommand(...args);
  };
  const service = createModelFailure({
    manager: h.manager,
    runCommand,
    readCredential: fake.readCredential,
    report: async (agent, content, meta) => { reports.push({ agent, content, meta }); },
  });
  t.after(() => service.stop());
  h.manager.on('flow', event => flows.push(event));
  const first = await beginReplay(h, '刷新时还有过程行');
  failPiTurn(h);
  await reachedRefresh;
  h.procs[0].say({
    type: 'extension_error', extensionPath: '/tmp/extension.js', event: 'turn', error: 'boom',
  });
  await replayTick();
  assert.ok(flows.some(event => event.kind === 'process' && /extension error/.test(event.text)));
  const errorsDuringRecovery = flows.filter(
    event => event.kind === 'error' && event.text === REVOKED,
  ).length;
  release();
  await waitForReplay(h);
  assert.equal(errorsDuringRecovery, 0);
  assert.equal(flows.filter(event => event.kind === 'error' && event.text === REVOKED).length, 0);
  assert.equal(reports.length, 0);
  await finishReplay(h);
  assert.equal((await first.work).text, '真回话');
});

test('a failed login refresh does not replay and reports where to sign in again', async t => {
  const h = replayRig(t);
  h.rt.cfg.pi.provider = 'openai-codex';
  appManagedLogin(h);
  const reports = [];
  const fake = fakePiAuth({ fail: true });
  const service = createModelFailure({
    manager: h.manager,
    runCommand: fake.runCommand,
    readCredential: fake.readCredential,
    report: async (agent, content, meta) => { reports.push({ agent, content, meta }); },
  });
  t.after(() => service.stop());
  const first = await beginReplay(h, '登录刷新失败也不要丢');
  failPiTurn(h);
  await assert.rejects(first.work, /登录失效了.*重新登录/);
  await replayTick();
  assert.equal(fake.forceCount, 1);
  assert.equal(replayPrompts(h.procs[0]).length, 1);
  assert.equal(reports.length, 1);
  assert.match(reports[0].content, /登录失效了.*模型登录/);
});

test('a system pi login failure points to its own terminal login', async t => {
  const h = replayRig(t);
  h.rt.cfg.pi.provider = 'openai-codex';
  h.rt.cfg.pi.env = {};
  const reports = [];
  const fake = fakePiAuth({ fail: true });
  const service = createModelFailure({
    manager: h.manager,
    runCommand: fake.runCommand,
    readCredential: fake.readCredential,
    report: async (agent, content, meta) => { reports.push({ agent, content, meta }); },
  });
  t.after(() => service.stop());
  const first = await beginReplay(h, '系统 pi 自己的票');
  failPiTurn(h);
  await assert.rejects(first.work, /登录失效了.*终端/);
  await replayTick();
  assert.equal(reports.length, 1);
  assert.match(reports[0].content, /登录失效了.*终端.*pi/);
  assert.doesNotMatch(reports[0].content, /模型登录/);
});

test('a refreshed replay that fails with the same sentence reports once without refreshing again', async t => {
  const h = replayRig(t);
  h.rt.cfg.pi.provider = 'openai-codex';
  appManagedLogin(h);
  const reports = [];
  const fake = fakePiAuth();
  const service = createModelFailure({
    manager: h.manager,
    runCommand: fake.runCommand,
    readCredential: fake.readCredential,
    report: async (agent, content, meta) => { reports.push({ agent, content, meta }); },
  });
  t.after(() => service.stop());
  const first = await beginReplay(h, '重递以后还是同一句');
  failPiTurn(h);
  await waitForReplay(h);
  failPiTurn(h);
  await assert.rejects(first.work, /登录失效了.*模型登录/);
  await replayTick();
  assert.equal(fake.forceCount, 1);
  assert.equal(reports.length, 1);
  assert.match(reports[0].content, /登录失效了.*模型登录/);
});

test('a refreshed replay that fails on the network keeps the network failure, not a login report', async t => {
  const h = replayRig(t);
  h.rt.cfg.pi.provider = 'openai-codex';
  const reports = [];
  const fake = fakePiAuth();
  const service = createModelFailure({
    manager: h.manager,
    runCommand: fake.runCommand,
    readCredential: fake.readCredential,
    report: async (agent, content, meta) => { reports.push({ agent, content, meta }); },
  });
  t.after(() => service.stop());
  const first = await beginReplay(h, '重递以后断网');
  failPiTurn(h);
  await waitForReplay(h);
  failPiTurn(h, 'fetch failed');
  await assert.rejects(first.work, /fetch failed/);
  await replayTick();
  assert.equal(fake.forceCount, 1);
  assert.equal(reports.length, 0);
});

test('recovery handlers only attach to supported pi windows and are released by stop', async t => {
  const h = replayRig(t);
  const reports = [];
  const fake = fakePiAuth();
  const service = createModelFailure({
    manager: h.manager,
    runCommand: fake.runCommand,
    readCredential: fake.readCredential,
    report: async (agent, content, meta) => { reports.push({ agent, content, meta }); },
  });
  const first = await beginReplay(h, '先走普通 pi');
  assert.equal(h.rt._loginFailureRecovery, undefined);
  await finishReplay(h);
  await first.work;
  h.rt.cfg.pi.provider = 'openai-codex';
  const second = h.rt.send('再走支持的那家', { source: 'dm' });
  second.catch(() => {});
  await replayTick();
  assert.equal(typeof h.rt._loginFailureRecovery, 'function');
  service.stop();
  assert.equal(h.rt._loginFailureRecovery, undefined);
});
