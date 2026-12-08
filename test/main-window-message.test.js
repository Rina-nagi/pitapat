'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');
const { createFakeProcess } = require('./fixtures/pi-fixture');
const express = require('express');
const { open } = require('../src/db');
const { normalizeAgent } = require('../src/config');
const { AgentManager } = require('../src/lib/agent-manager');
const { buildIdentity } = require('../src/lib/identity');
const { WorkspaceRules } = require('../src/lib/workspace');
const { createRosterStore } = require('../src/lib/roster-store');
const { createDispatcher } = require('../src/lib/dispatch');
const { createSideWindows } = require('../src/lib/side-window');
const { createWindowOpening } = require('../src/lib/window-opening');
const { createSideQueue } = require('../src/lib/side-queue');
const { createSideDispatch } = require('../src/lib/side-dispatch');
const { LogBook } = require('../src/lib/logbook');
const { createAgentDoneHandler } = require('../src/lib/agent-done');
const { createHomeReply } = require('../src/lib/home-reply');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const { createSideWindowsRouter } = require('../src/routes/side-windows');

const MESSAGE_PATH = '/api/side-windows/main-message';
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(read, label = 'condition') {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`timed out: ${label}`);
}
const relayRows = (h, agent) => h.flows.filter(e => e.agent === agent && e.mainWindowMessage).map(e => e.mainWindowMessage);
const ends = rows => rows.filter(row => row.phase === 'done' || row.phase === 'failed');
const undelivered = h => h.inputs('main').filter(text => text.startsWith('【壳子报的，不是 Mouse side 自己说的】'));
async function reportedOnce(h, why, answer = 'UNIQUE_ANSWER') {
  await until(() => undelivered(h).length, 'undelivered report in the main');
  await tick(); await tick();
  const [report, ...more] = undelivered(h);
  assert.deepEqual(more, [], 'one report per relay');
  assert.match(report, /你回副窗「Mouse side」（线「Delivery」）的话没送进去：/);
  assert.match(report, why);
  assert.match(report, /\n这次递话：\d\d:\d\d:\d\d 收到的「UNIQUE_QUESTION」\n/);
  assert.ok(report.endsWith(`\n你回的原话：\n${answer}`), report);
  return report;
}
function fakeProcess() {
  const proc = createFakeProcess({ input: 'json' });
  proc.on('stdin-message', prompt => {
    if (prompt.type === 'prompt' && !proc.holdPromptAck) {
      queueMicrotask(() => proc.say({ type: 'response', command: 'prompt', id: prompt.id, success: true }));
    }
  });
  return proc;
}

async function harness(t, { dir = null, withMain = true, mainTransport = 'local', collected = false } = {}) {
  const owned = !dir;
  dir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'main-window-message-'));
  const store = open(path.join(dir, 'state.db'));
  const book = new LogBook(dir);
  const procs = new Map(), outward = [], started = [], apiCalls = [];
  const flows = [], deliveries = [], turns = [];
  const workspaces = [{ id: 'seat', displayName: 'Mouse', workDir: dir, sideLimit: 1 }];
  const window = (id, extra = {}) => ({ id, workspace: 'seat', displayName: id === 'main' ? 'Mouse main' : 'Mouse side',
    transport: 'local', runner: 'pi', workDir: dir,
    idleTimeoutMs: 60000, turnIdleMs: 60000, turnHardMs: 120000,
    pi: { provider: 'kimi-coding', model: 'fixture-model', sessionDir: path.join(dir, `${id}-sessions`), extensions: [], args: [] },
    ...extra });
  const raw = [window('side', { side: { parent: 'main', parentThread: 'Delivery', branch: 'Mouse · Delivery', collected, resume: 'session' } })];
  if (withMain) raw.unshift(window('main', { transport: mainTransport }));
  const manager = new AgentManager(raw.map(row => normalizeAgent(row, workspaces)), {
    dataDir: dir, logbook: book, kimiQuota: { get: async () => null },
    spawn: (_command, args) => {
      const proc = fakeProcess();
      if (args.includes('auth') && args.includes('check')) {
        process.nextTick(() => { proc.say({ status: 'ready', provider: 'kimi-coding', authType: 'api_key' }); proc.emit('close', 0); });
      } else {
        const sessionDir = args[args.indexOf('--session-dir') + 1];
        const id = path.basename(sessionDir).replace(/-sessions$/, '');
        procs.set(id, proc);
        process.nextTick(() => proc.say({ type: 'response', command: 'get_state', success: true,
          data: { sessionId: `fixture-${id}`, isStreaming: false } }));
      }
      return proc;
    },
  });
  manager.on('log', event => book.recordAgentLog(event));
  manager.on('done', event => started.push(event));
  manager.on('flow', event => flows.push(event));
  manager.on('delivery', event => deliveries.push(event));
  manager.on('flow:turn', event => turns.push(event));
  const identity = buildIdentity(manager.list(), workspaces);
  const workspace = new WorkspaceRules(manager.list());
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: raw }));
  const rosterStore = createRosterStore({ manager, identity, workspace, config: { workspaces }, roster: raw, agentsFile });
  for (const [name, kind, parent] of [['Delivery', 'main', ''], ['Mouse · Delivery', 'branch', 'Delivery']]) {
    if (!store.thread.get.get(name)) store.thread.create.run(name, 'seat', 'building', 'public', kind, '', '', null, '', parent, null, '');
  }
  let queue, sideDispatch;
  const sides = createSideWindows({ manager, rosterStore, store, logbook: book,
    onCollect: (id, ws) => queue?.onCollected(id, ws) });
  const openings = createWindowOpening({ manager, rosterStore, sides, homeBridge: null, validateConfig: () => null });
  const say = text => book.append({ level: 'info', kind: 'side-dispatch', text });
  queue = createSideQueue({ sides, openings, rosterStore, say,
    failMessage: (message, failure) => sideDispatch.failMessage(message, failure) });
  openings.setQueue(queue);
  sideDispatch = createSideDispatch({ openings, rosterStore, threads: sides.threads, queue, say });
  manager.on('state', sides.onState);
  const dispatcher = createDispatcher({ manager, identity, workspace, config: { workspaces },
    hub: { post: event => outward.push(['group', event]), broadcast: event => outward.push(['group-broadcast', event]) } });
  dispatcher.setSideRouter(sideDispatch);
  const homeReply = createHomeReply({ manager, homeBridge: { config: { kind: 'mousecrew' }, delivery: {},
    reportGroup: (...args) => outward.push(['home-group', args]), reportDm: (...args) => outward.push(['home-dm', args]) } });
  manager.on('done', createAgentDoneHandler({ manager, homeReply, backgroundPrefixes: new Map(),
    agentBroadcast: (...args) => outward.push(['ui', args]), insertDirectMessage: (...args) => outward.push(['dm', args]),
    dmMetadata: () => ({}), postAgentReply: (...args) => outward.push(['private', args]),
    replyPush: { afterTurn: (...args) => outward.push(['push', args]) },
    telegram: { send: (...args) => outward.push(['tg', args]) }, isSilentGroupReply: () => false }));
  const scopedTokens = new ScopedTokenRegistry();
  const tokens = { side: scopedTokens.create('side'), main: scopedTokens.create('main') };
  const guard = createRequireToken({ loadToken: () => 'fixture-server', scopedTokens,
    phoneKeys: { authenticate: token => token === 'fixture-phone' ? { id: 'phone', name: 'Fixture phone' } : null, trackConnection() {} },
    logbook: book });
  const requireToken = (req, res, next) => guard(req, res, req.path) && next();
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { apiCalls.push({ method: req.method, path: req.path }); next(); });
  app.use(requireToken);
  app.use(createSideWindowsRouter({ manager, sides, openings, dispatcher, queue }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const inputs = id => (procs.get(id)?.written || []).filter(row => row.type === 'prompt').map(row => row.message);
  async function call(text = 'UNIQUE_QUESTION', { id = 'side', token = tokens[id], claim = id, method = 'POST', body = { text } } = {}) {
    const res = await fetch(base + MESSAGE_PATH, { method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Mousecrew-Agent': claim },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
    const raw = await res.text();
    let data; try { data = JSON.parse(raw); } catch { data = raw; }
    return { status: res.status, data };
  }
  async function finish(id, text = 'fixture reply', stopReason = 'stop') {
    const proc = await until(() => procs.get(id), `${id} process`);
    proc.say({ type: 'message_end', message: { role: 'assistant', stopReason,
      provider: 'kimi-coding', model: 'fixture-model', content: [{ type: 'text', text }],
      usage: { input: 1, output: 1, cost: { total: 0 } } } });
    proc.say({ type: 'agent_settled' });
    await tick(); await tick();
  }
  async function prime(id = 'main') {
    const before = inputs(id).length;
    const pending = manager.sendBackgroundMessage(id, 'PRIME', { showReply: false });
    await until(() => inputs(id).length > before, `${id} primed`);
    await finish(id); await pending;
  }
  async function collect() {
    await prime('side');
    const before = inputs('side').length;
    const pending = sides.collect('side');
    await until(() => inputs('side').length > before, 'collect briefing');
    await finish('side', 'noted'); await pending;
    assert.equal(manager.get('side').side.collected, true);
  }
  const leaked = () => outward.filter(([channel]) => ['tg', 'push', 'private'].includes(channel));
  async function returned(text = 'UNIQUE_ANSWER', openingReply = null) {
    await until(() => inputs('side').at(-1)?.includes('【主窗回话】'), 'return prompt');
    assert.match(inputs('side').at(-1), new RegExp(text));
    await finish('side', 'SIDE_SHOULD_NOT_FORWARD');
    await tick();
    // 主窗 / 副窗之间递话那一轮：回话留在窗口里、这一轮收成完成，但不当回她的话
    // （⛔ 推手机、⛔ 进 Telegram、⛔ 进原话库；也无附件）。
    const channels = outward.map(([channel]) => channel);
    assert.equal(channels.includes('tg'), false, 'not forwarded to Telegram');
    assert.equal(channels.includes('push'), false, 'not pushed to her phone');
    assert.equal(channels.includes('private'), false, 'not filed as her conversation');
    assert.ok(outward.some(([channel, args]) => channel === 'dm' && args[1] === 'assistant'),
      'the side reply stays in its window');
    assert.ok(outward.some(([channel, args]) => channel === 'ui'
      && args[1]?.type === 'reply'), 'the side turn closes as done');
  }
  async function cleanup() {
    dispatcher.detach();
    for (const row of manager.list()) {
      const rt = manager.runtime(row.id);
      if (rt) { rt.stop(); manager.remove(row.id); }
    }
    manager.destroyAll();
    await tick(); await tick();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    manager.removeAllListeners(); book.close(); store.close();
    if (owned) fs.rmSync(dir, { recursive: true, force: true });
  }
  t.after(cleanup);
  return { manager, book, store, procs, outward, inputs, call, finish, prime, collect, returned, flows, deliveries, turns, leaked, dispatcher,
    sides, queue, openings, rosterStore, server, base, started, app, requireToken, scopedTokens, tokens, apiCalls };
}

if (process.argv[2] === '--restart-fixture') {
  (async () => {
    const h = await harness({ after() {} }, { dir: process.argv[3] });
    process.on('message', async message => {
      if (message === 'inspect') process.send({ inputs: { main: h.inputs('main'), side: h.inputs('side') } });
      if (message.start) {
        const response = await h.call(message.start);
        await until(() => h.inputs('main').length === 1);
        process.send({ accepted: response, main: h.inputs('main') });
      }
      if (message === 'finish') {
        await h.finish('main', 'NEW_ANSWER'); await h.returned('NEW_ANSWER');
        process.send({ finished: true, inputs: { main: h.inputs('main'), side: h.inputs('side') } });
      }
    });
    process.send({ ready: h.base });
  })().catch(error => { console.error(error); process.exit(1); });
} else if (require.main === module) {
  test('idle main starts immediately and the tool returns before the main answers', async t => {
    const h = await harness(t); await h.prime();
    const response = await h.call();
    assert.equal(response.status, 202);
    assert.deepEqual(response.data, { ok: true, status: 202, queued: false, hint: '主窗已开始' });
    await until(() => h.inputs('main').length === 2, 'main question');
    assert.match(h.inputs('main')[1], /Mouse side.*Delivery.*不是她|不是她说的话.*Mouse side.*Delivery/s);
    assert.match(h.inputs('main')[1], /这一轮的回复会自动送回这扇副窗/);
    assert.equal(h.inputs('side').length, 0, 'still no main answer while HTTP already returned');
    await h.finish('main', 'UNIQUE_ANSWER'); await h.returned();
  });
  test('busy main queues behind the actual running turn', async t => {
    const h = await harness(t); await h.prime();
    const busy = h.manager.sendBackgroundMessage('main', 'BUSY', { showReply: false });
    await until(() => h.inputs('main').at(-1) === 'BUSY');
    const response = await h.call(); assert.equal(response.data.queued, true);
    assert.equal(response.data.hint, '已排在主窗手上的活后面');
    assert.equal(h.inputs('main').some(text => text.includes('UNIQUE_QUESTION')), false);
    await h.finish('main'); await busy;
    await until(() => h.inputs('main').at(-1).includes('UNIQUE_QUESTION'));
    await h.finish('main', 'UNIQUE_ANSWER'); await h.returned();
  });
  test('main session change lock queues until the original lock releases', async t => {
    const h = await harness(t); await h.prime();
    const rt = h.manager.runtime('main'), lock = rt.beginSessionChange(); assert.ok(lock);
    const response = await h.call(); assert.equal(response.data.queued, true);
    assert.equal(h.inputs('main').length, 1);
    rt.endSessionChange(lock);
    await until(() => h.inputs('main').length === 2);
    await h.finish('main', 'UNIQUE_ANSWER'); await h.returned();
  });
  test('unspawned and stopped mains start through the existing background queue', async t => {
    const h = await harness(t);
    assert.equal(h.manager.status().main.state, 'unspawned');
    assert.equal((await h.call()).status, 202);
    await until(() => h.inputs('main').length === 1);
    await h.finish('main', 'UNIQUE_ANSWER'); await h.returned();
    h.manager.runtime('main').stop(); assert.equal(h.manager.status().main.state, 'stopped');
    assert.equal((await h.call('AFTER_STOP')).status, 202);
    await until(() => h.inputs('main').at(-1)?.includes('AFTER_STOP'));
    await h.finish('main', 'UNIQUE_ANSWER'); await h.returned();
  });
  test('missing or non-local main refuses without starting any turn', async t => {
    for (const options of [{ withMain: false }, { mainTransport: 'remote' }, { mainTransport: 'terminal' }]) {
      const h = await harness(t, options);
      const response = await h.call(); assert.equal(response.status, 409);
      assert.match(response.data.error, options.withMain === false ? /没有主窗/ : /不在这台/);
      assert.equal(h.procs.size, 0); assert.deepEqual(h.outward, []);
    }
  });
  test('a main caller refuses without starting any turn', async t => {
    const h = await harness(t);
    const response = await h.call('no', { id: 'main' });
    assert.equal(response.status, 400); assert.match(response.data.error, /这个工具只给副窗用/);
    assert.equal(h.procs.size, 0);
  });
  test('a completed main answer returns with both names and thread and cannot loop', async t => {
    const h = await harness(t);
    await h.call(); await until(() => h.inputs('main').length === 1);
    await h.finish('main', 'UNIQUE_ANSWER'); await h.returned();
    assert.match(h.inputs('side')[0], /主窗「Mouse main」回给副窗「Mouse side」（线「Delivery」）/);
    assert.match(h.inputs('side')[0], /要是你是主窗、读到这段，说明它没送进那扇副窗/);
    assert.equal(h.inputs('main').length, 1);
    const logs = h.book.query({}).entries.filter(row => row.kind === 'main-window-message');
    assert.equal(logs.length, 2);
    assert.equal(logs.every(row => !/UNIQUE_QUESTION|UNIQUE_ANSWER/.test(row.text)), true);
    assert.equal(logs.every(row => row.text.includes('副窗=side 主窗=main 字数=')), true);
  });
  test('a silent main returns the explicit no-reply notice', async t => {
    const h = await harness(t); await h.call(); await until(() => h.inputs('main').length);
    await h.finish('main', ''); await h.returned('主窗这一轮没有回话');
  });
  test('failed, stopped and stale-skipped main turns each return once without resending', async t => {
    for (const outcome of ['failed', 'stopped', 'stale']) {
      const h = await harness(t);
      if (outcome === 'stale') {
        await h.prime(); const rt = h.manager.runtime('main'), lock = rt.beginSessionChange();
        await h.call();
        rt.queue.at(-1).opts.freshness = () => ({ skip: true, reason: 'fixture expiry' });
        rt.endSessionChange(lock);
      } else {
        await h.call(); await until(() => h.inputs('main').length);
        if (outcome === 'failed') h.procs.get('main').say({ type: 'message_end', message: {
          role: 'assistant', stopReason: 'error', errorMessage: 'PRIVATE_STACK_SHOULD_NOT_FORWARD', content: [] } });
        else h.manager.runtime('main').stop();
        if (outcome === 'failed') h.procs.get('main').say({ type: 'agent_settled' });
      }
      await h.returned(outcome === 'stale' ? '被跳过' : '出错或被停|被停了');
      assert.equal(h.inputs('main').length, 1);
      assert.equal(h.inputs('side')[0].includes('PRIVATE_STACK'), false);
    }
  });
  test('an awake busy side queues the answer behind its own turn', async t => {
    const h = await harness(t); await h.prime('side');
    const busy = h.manager.sendBackgroundMessage('side', 'SIDE_BUSY', { showReply: false });
    await h.call(); await until(() => h.inputs('main').length);
    await h.finish('main', 'UNIQUE_ANSWER');
    await until(() => h.manager.status().side.queueLength === 1);
    assert.equal(h.inputs('side').some(text => text.includes('UNIQUE_ANSWER')), false);
    assert.deepEqual(ends(relayRows(h, 'main')).map(row => [row.phase, row.answer]), [['done', 'UNIQUE_ANSWER']],
      'the main line says sent without waiting for the busy side');
    await h.finish('side'); await busy; await h.returned();
    assert.deepEqual(undelivered(h), []);
  });
  test('a genuinely collected side resumes through the real opener and dispatcher', async t => {
    const h = await harness(t); await h.collect();
    await h.call(); await until(() => h.inputs('main').length);
    await h.finish('main', 'UNIQUE_ANSWER');
    await until(() => h.manager.get('side').side.collected === false);
    await until(() => h.inputs('side').length >= 1);
    assert.match(h.inputs('side')[0], /你回来了/, 'the first turn carries the resume opening');
    assert.match(h.inputs('side')[0], /UNIQUE_ANSWER/, 'and the returned words, in the same turn');
    await h.finish('side', 'resume complete'); await h.returned('UNIQUE_ANSWER');
  });
  test('full capacity keeps one return queued then resumes without dropping it', async t => {
    const h = await harness(t, { collected: true }); h.sides.setLimit('seat', 0);
    await h.call(); await until(() => h.inputs('main').length);
    await h.finish('main', 'UNIQUE_ANSWER');
    await until(() => h.queue.queued().length === 1);
    assert.equal(h.queue.queued()[0].count, 1); assert.equal(h.inputs('side').length, 0);
    await tick();
    assert.deepEqual(ends(relayRows(h, 'main')).map(row => [row.phase, row.answer]), [['done', 'UNIQUE_ANSWER']],
      'the main line says sent while the side still waits for a seat');
    h.sides.setLimit('seat', 1); await h.queue.drain('seat');
    await until(() => h.inputs('side').length);
    assert.match(h.inputs('side')[0], /你回来了/);
    assert.match(h.inputs('side')[0], /UNIQUE_ANSWER/);
    assert.deepEqual(relayRows(h, 'side').map(row => row.phase), ['answer']);
    await h.finish('side', 'resume complete'); await h.returned('UNIQUE_ANSWER');
    await tick();
    assert.deepEqual(ends(relayRows(h, 'main')).map(row => [row.phase, row.answer]), [['done', 'UNIQUE_ANSWER']]);
    assert.deepEqual(relayRows(h, 'side').map(row => row.phase), ['answer', 'closed']);
    assert.deepEqual(undelivered(h), []);
  });
  test('a queued return whose resumed side fails to start is reported to the main once', async t => {
    const h = await harness(t, { collected: true }); h.sides.setLimit('seat', 0);
    await h.call(); await until(() => h.inputs('main').length);
    await h.finish('main', 'UNIQUE_ANSWER');
    await until(() => h.queue.queued().length === 1);
    const open = h.openings.openSide;
    h.openings.openSide = async (...args) => {
      const out = await open(...args);
      if (out.ok) h.manager.runtime(out.id).buildSpawnArgs = () => { throw new Error('fixture start failure'); };
      return out;
    };
    h.sides.setLimit('seat', 1); await h.queue.drain('seat');
    await reportedOnce(h, /接回副窗没成，哪扇窗口都没进/);
    assert.deepEqual(ends(relayRows(h, 'main')).map(row => [row.phase, row.reason, row.answer]), [['done', undefined, 'UNIQUE_ANSWER']]);
    assert.equal(h.queue.queued().length, 0);
    assert.equal(h.inputs('side').length, 0);
    assert.deepEqual(relayRows(h, 'side').map(row => row.phase), ['answer']);
  });
  test('a queued return whose side is archived while it resumes falls back to main once, with no second report (B3)', async t => {
    const h = await harness(t, { collected: true }); h.sides.setLimit('seat', 0);
    await h.call(); await until(() => h.inputs('main').length);
    await h.finish('main', 'UNIQUE_ANSWER');
    await until(() => h.queue.queued().length === 1);
    const open = h.openings.openSide;
    h.openings.openSide = async (...args) => {
      const out = await open(...args);
      if (out.ok && out.id === 'side') {
        assert.equal(h.manager.prepareRemove('side').ok, true);
        assert.equal(h.manager.remove('side'), true);
      }
      return out;
    };
    h.sides.setLimit('seat', 1); await h.queue.drain('seat');
    await until(() => h.inputs('main').length === 2, 'fallback main input');
    assert.match(h.inputs('main')[1], /【主窗回话】.*Mouse side.*Delivery/s);
    assert.match(h.inputs('main')[1], /UNIQUE_ANSWER/);
    await h.finish('main', 'MUST_NOT_LOOP'); await tick(); await tick();
    assert.equal(h.queue.queued().length, 0);
    assert.equal(h.manager.get('side'), null);
    assert.deepEqual(ends(relayRows(h, 'main')).map(row => [row.phase, row.reason, row.answer]), [['done', undefined, 'UNIQUE_ANSWER']]);
    assert.equal(h.inputs('main').length, 2, 'the returned words are the notice');
    assert.deepEqual(undelivered(h), []);
  });
  for (const queued of [false, true]) test(`resume refused ${queued ? 'after queueing' : 'immediately'} falls back once to main without a loop`, async t => {
    const h = await harness(t, { collected: true });
    if (queued) h.sides.setLimit('seat', 0); else h.store.thread.archive.run('Delivery');
    await h.call(); await until(() => h.inputs('main').length);
    await h.finish('main', 'UNIQUE_ANSWER');
    if (queued) {
      await until(() => h.queue.queued().length === 1);
      h.store.thread.archive.run('Delivery'); h.sides.setLimit('seat', 1); await h.queue.drain('seat');
    }
    await until(() => h.inputs('main').length === 2, 'fallback main input');
    assert.match(h.inputs('main')[1], /【主窗回话】.*Mouse side.*Delivery/s);
    assert.match(h.inputs('main')[1], /UNIQUE_ANSWER/);
    assert.equal(h.inputs('side').length, 0);
    await h.finish('main', 'MUST_NOT_LOOP'); await tick(); await tick();
    assert.equal(h.leaked().length, 0);
    const end = ends(relayRows(h, 'main'));
    assert.deepEqual(end.map(row => [row.phase, row.reason, row.answer]), [['done', undefined, 'UNIQUE_ANSWER']]);
    assert.equal(h.inputs('main').length, 2, 'the returned words are the notice');
    assert.deepEqual(undelivered(h), []);
    assert.deepEqual(relayRows(h, 'side').map(row => row.phase), ['answer']);
    assert.deepEqual(h.turns.map(e => [e.agent, e.id]), [['main', `${end[0].id}:received`]]);
  });
  for (const queued of [false, true]) for (const ack of ['accept', 'reject']) test(`resume refused ${queued ? 'after queueing' : 'immediately'} behind a busy main: only a real write into the main counts as received (${ack})`, async t => {
    const h = await harness(t, { collected: true });
    if (queued) h.sides.setLimit('seat', 0); else h.store.thread.archive.run('Delivery');
    await h.call(); await until(() => h.inputs('main').length === 1);
    const busy = h.manager.sendBackgroundMessage('main', 'BUSY', { showReply: false });
    await h.finish('main', 'UNIQUE_ANSWER');
    await until(() => h.inputs('main').length === 2, 'busy turn started');
    if (queued) {
      await until(() => h.queue.queued().length === 1);
      h.store.thread.archive.run('Delivery'); h.sides.setLimit('seat', 1); await h.queue.drain('seat');
    }
    await until(() => h.manager.runtime('main').queue.length === 1, 'fallback waits behind the busy turn');
    const main = h.procs.get('main'); main.holdPromptAck = true;
    await h.finish('main', 'BUSY_DONE'); await busy;
    await until(() => h.inputs('main').length === 3, 'fallback main input');
    assert.match(h.inputs('main')[2], /【主窗回话】.*Mouse side.*Delivery/s);
    assert.match(h.inputs('main')[2], /UNIQUE_ANSWER/);
    await tick(); await tick();
    assert.deepEqual(undelivered(h), [], 'queued into the main is not yet received, and not yet missed');
    main.holdPromptAck = false;
    main.say({ type: 'response', command: 'prompt', id: main.written.filter(p => p.type === 'prompt').at(-1).id, success: ack === 'accept' });
    if (ack === 'accept') {
      await h.finish('main', 'MUST_NOT_LOOP'); await tick(); await tick();
      assert.deepEqual(undelivered(h), []);
    } else await reportedOnce(h, /副窗没接回来，退回主窗时也没写进去/);
    assert.deepEqual(ends(relayRows(h, 'main')).map(row => [row.phase, row.reason, row.answer]), [['done', undefined, 'UNIQUE_ANSWER']]);
    assert.equal(h.inputs('side').length, 0);
    assert.equal(h.leaked().length, 0);
  });
  test('a deleted source is logged and never re-created for the answer', async t => {
    const h = await harness(t); await h.call(); await until(() => h.inputs('main').length);
    assert.equal(h.manager.prepareRemove('side').ok, true);
    assert.equal(h.manager.remove('side'), true);
    await h.finish('main', 'UNIQUE_ANSWER'); await tick();
    assert.equal(h.inputs('side').length, 0);
    assert.ok(h.book.query({}).entries.some(row => row.text.includes('回话时副窗已不在')));
    await reportedOnce(h, /回话时副窗已经不在了/);
    assert.deepEqual(h.leaked(), []);
  });
  test('two calls from one side make two independent main turns and two replies', async t => {
    const h = await harness(t);
    await h.call('FIRST'); await h.call('SECOND');
    await until(() => h.inputs('main').length === 1); await h.finish('main', 'ANSWER_ONE');
    await until(() => h.inputs('main').length === 2); await h.finish('main', 'ANSWER_TWO');
    await until(() => h.inputs('side').length === 1); await h.finish('side', 'ignore one');
    await until(() => h.inputs('side').length === 2); await h.finish('side', 'ignore two');
    assert.match(h.inputs('main')[0], /FIRST/); assert.match(h.inputs('main')[1], /SECOND/);
    assert.match(h.inputs('side')[0], /ANSWER_ONE/); assert.match(h.inputs('side')[1], /ANSWER_TWO/);
    assert.deepEqual(h.leaked(), []);
  });
  test('a relayed message reads like a group turn: opening line, its own progress, closing line', async t => {
    const h = await harness(t); await h.prime();
    const primed = h.deliveries.length;
    await h.call('UNIQUE_QUESTION');
    await until(() => h.inputs('main').length === 2, 'main question');
    const opening = h.flows.find(e => e.agent === 'main' && String(e.text).startsWith('收到一条副窗递话'));
    assert.ok(opening, '1a: opening system line in the main window');
    assert.equal(opening.showInConversation, true);
    assert.equal(opening.turn, false);
    assert.match(opening.text, /Mouse side/); assert.match(opening.text, /Delivery/);
    assert.match(opening.text, /UNIQUE_QUESTION/);
    await h.finish('main', 'UNIQUE_ANSWER'); await h.returned();
    const mainTurn = h.started.filter(e => e.agent === 'main').at(-1);
    assert.equal(mainTurn.showReply, true, '1b: a visible background turn, so its progress is drawn');
    assert.equal(mainTurn.caller, 'main-window-message');
    assert.ok(h.outward.some(([channel, args]) => channel === 'dm'
      && args[0] === 'main' && args[2] === 'UNIQUE_ANSWER'), '1c: the answer stays in the main window');
    assert.ok(h.flows.some(e => e.agent === 'main' && e.text === '已发给副窗「Mouse side」'),
      '1c: closing line says the words were sent');
    assert.ok(h.flows.some(e => e.agent === 'side' && String(e.text).startsWith('主窗回话')),
      '2: the side window opens with a system line saying it is a main-window reply');
    assert.ok(h.flows.some(e => e.agent === 'side' && e.text === '这一轮的回话不转送'),
      '2: the side window closes by saying this turn is not forwarded');
    assert.deepEqual(h.leaked(), [], '1d: never pushed to her phone, Telegram or her own conversation');
    assert.deepEqual(h.deliveries.slice(primed).filter(e => e.delivery === 'background'), [],
      'a relay opens with its own line, never also with 收到后台消息');
  });
  test('every line of one relay carries its id: main received, started, done; side answer, closed', async t => {
    const h = await harness(t); await h.prime();
    await h.call(); await until(() => h.inputs('main').length === 2, 'main question');
    await h.finish('main', 'UNIQUE_ANSWER'); await h.returned();
    await until(() => ends(relayRows(h, 'main')).length, 'main end line');
    const main = relayRows(h, 'main'), side = relayRows(h, 'side');
    assert.deepEqual(main.map(row => row.phase), ['received', 'started', 'done']);
    assert.deepEqual(side.map(row => row.phase), ['answer', 'closed']);
    assert.equal(new Set([...main, ...side].map(row => row.id)).size, 1);
    const mainTurnId = h.started.filter(e => e.agent === 'main').at(-1).turn.id;
    assert.deepEqual([...main, ...side].map(row => row.mainTurnId), [undefined, mainTurnId, mainTurnId, undefined, undefined]);
    assert.ok([...main, ...side].every(row => row.side === 'side' && row.main === 'main' && !('reason' in row)));
    assert.deepEqual([...main, ...side].map(row => row.answer), [undefined, undefined, 'UNIQUE_ANSWER', undefined, undefined]);
    assert.ok(h.flows.some(e => e.agent === 'main' && e.text === '正在回复副窗「Mouse side」'));
    const sideTurnId = h.started.filter(e => e.agent === 'side').at(-1).turn.id;
    assert.deepEqual(h.flows.filter(e => e.mainWindowMessage).map(e => [e.agent, e.mainWindowMessage.phase, e.turnId]),
      [['main', 'received', undefined], ['main', 'started', undefined], ['main', 'done', undefined],
        ['side', 'answer', undefined], ['side', 'closed', sideTurnId]]);
    const relayId = main[0].id;
    assert.deepEqual(h.flows.filter(e => e.mainWindowMessage).map(e => [e.mainWindowMessage.phase, e.id, e.awaitsTurn]),
      [['received', `${relayId}:received`, true], ['started', undefined, undefined], ['done', undefined, undefined],
        ['answer', `${relayId}:answer`, true], ['closed', undefined, undefined]]);
    assert.deepEqual(h.turns, [{ agent: 'main', id: `${relayId}:received`, turnId: mainTurnId },
      { agent: 'side', id: `${relayId}:answer`, turnId: sideTurnId }]);
  });
  test('a relay waiting behind a running turn and a queued one is owned by the turn that takes it up, not either of those', async t => {
    const h = await harness(t); await h.prime();
    const busy = h.manager.sendBackgroundMessage('main', 'BUSY', { showReply: false });
    await until(() => h.inputs('main').length === 2, 'busy turn');
    const queued = h.manager.sendBackgroundMessage('main', 'QUEUED_X', { showReply: false });
    await h.call('UNIQUE_QUESTION');
    assert.deepEqual(relayRows(h, 'main').map(row => row.phase), ['received']);
    assert.deepEqual(h.turns, []);
    await h.finish('main', 'busy done'); await busy;
    await until(() => h.inputs('main').length === 3, 'queued turn');
    assert.match(h.inputs('main')[2], /QUEUED_X/);
    assert.deepEqual(h.turns, []);
    await h.finish('main', 'queued done'); await queued;
    await until(() => h.inputs('main').length === 4, 'relay turn');
    assert.match(h.inputs('main')[3], /UNIQUE_QUESTION/);
    const [busyTurn, queuedTurn] = h.started.filter(e => e.agent === 'main').slice(-2).map(e => e.turn.id);
    const relayId = relayRows(h, 'main')[0].id;
    const relayTurn = relayRows(h, 'main').find(row => row.phase === 'started').mainTurnId;
    assert.ok(relayTurn && relayTurn !== busyTurn && relayTurn !== queuedTurn);
    assert.deepEqual(h.turns, [{ agent: 'main', id: `${relayId}:received`, turnId: relayTurn }]);
    await h.finish('main', 'UNIQUE_ANSWER'); await h.returned();
    const sideTurn = h.started.filter(e => e.agent === 'side').at(-1).turn.id;
    assert.deepEqual(h.turns.slice(1), [{ agent: 'side', id: `${relayId}:answer`, turnId: sideTurn }]);
  });
  test('a main turn that did not answer ends once as failed with its reason, never done', async t => {
    for (const [outcome, reason] of [['silent', 'empty'], ['failed', 'error'], ['stopped', 'error'], ['aborted', 'interrupted'],
      ['stale', 'skipped']]) {
      const h = await harness(t);
      if (outcome === 'stale') {
        await h.prime(); const rt = h.manager.runtime('main'), lock = rt.beginSessionChange();
        await h.call();
        rt.queue.at(-1).opts.freshness = () => ({ skip: true, reason: 'fixture expiry' });
        rt.endSessionChange(lock);
      } else {
        await h.call(); await until(() => h.inputs('main').length);
        if (outcome === 'silent') await h.finish('main', '');
        if (outcome === 'failed') {
          h.procs.get('main').say({ type: 'message_end', message: {
            role: 'assistant', stopReason: 'error', errorMessage: 'PRIVATE_STACK_SHOULD_NOT_FORWARD', content: [] } });
          h.procs.get('main').say({ type: 'agent_settled' });
        }
        if (outcome === 'stopped') h.manager.runtime('main').stop();
        if (outcome === 'aborted') {
          assert.equal(h.manager.runtime('main').abort().ok, true);
          await h.finish('main', 'PARTIAL_ANSWER');
        }
      }
      await until(() => h.inputs('side').at(-1)?.includes('【主窗回话】'), `${outcome} return prompt`);
      assert.equal(ends(relayRows(h, 'main')).length, 1, `${outcome}: ends before the side takes the notice`);
      await h.finish('side', 'noted');
      await tick();
      const end = ends(relayRows(h, 'main'));
      assert.equal(end.length, 1, `${outcome}: exactly one end line`);
      assert.deepEqual([end[0].phase, end[0].reason], ['failed', reason], outcome);
      assert.equal('answer' in end[0], false, `${outcome}: no answer to carry`);
      assert.equal(h.flows.some(e => e.agent === 'main' && /已发给副窗/.test(e.text)), false, `${outcome}: never says sent`);
      assert.ok(h.flows.some(e => e.agent === 'main' && /^没回成副窗「Mouse side」：.+$/.test(e.text)), outcome);
      assert.deepEqual(undelivered(h), [], `${outcome}: nothing to resend, no report`);
    }
  });
  test('a side gone before the answer: the line says whether the main answered, and only a real answer is reported', async t => {
    for (const [reply, end] of [['UNIQUE_ANSWER', ['done', undefined, 'UNIQUE_ANSWER']], ['', ['failed', 'empty', undefined]]]) {
      const h = await harness(t); await h.call(); await until(() => h.inputs('main').length);
      assert.equal(h.manager.prepareRemove('side').ok, true); assert.equal(h.manager.remove('side'), true);
      await h.finish('main', reply);
      await until(() => ends(relayRows(h, 'main')).length, 'end line');
      assert.deepEqual(ends(relayRows(h, 'main')).map(row => [row.phase, row.reason, row.answer]), [end]);
      assert.deepEqual(relayRows(h, 'side'), []);
      if (reply) await reportedOnce(h, /回话时副窗已经不在了/);
      else { await tick(); await tick(); assert.deepEqual(undelivered(h), []); }
    }
  });
  for (const outcome of ['accept', 'reject', 'throw']) test(`main return uses real prompt receipt: ${outcome}`, async t => {
    const h = await harness(t);
    await h.prime('side');
    const side = h.procs.get('side');
    side.holdPromptAck = true;
    if (outcome === 'throw') h.manager.runtime('side').runner.write = () => { throw new Error('prompt write failed'); };
    await h.call(); await until(() => h.inputs('main').length);
    await h.finish('main', 'UNIQUE_ANSWER');
    if (outcome !== 'throw') {
      await until(() => h.inputs('side').length === 2, 'side prompt');
      const id = side.written.filter(p => p.type === 'prompt').at(-1).id;
      side.say({ type: 'response', command: 'prompt', id: 'unrelated-id', success: true });
      await tick();
      assert.deepEqual(ends(relayRows(h, 'main')).map(row => row.phase), ['done'], 'sent before the side confirms');
      const ack = { type: 'response', command: 'prompt', id, success: outcome === 'accept' };
      side.say(ack);
      if (outcome === 'accept') side.say(ack);
    }
    await until(() => ends(relayRows(h, 'main')).length === 1);
    const terminal = () => ends(relayRows(h, 'main')).map(row => [row.phase, row.reason]);
    assert.deepEqual(terminal(), [['done', undefined]]);
    if (outcome === 'accept') {
      await h.returned();
      assert.deepEqual(terminal(), [['done', undefined]]);
      assert.deepEqual(relayRows(h, 'side').map(row => row.phase), ['answer', 'closed']);
      assert.deepEqual(undelivered(h), []);
    } else {
      await reportedOnce(h, outcome === 'reject' ? /副窗那一轮出错了/ : /交给副窗时出错/);
      assert.deepEqual(relayRows(h, 'side').map(row => row.phase), ['answer']);
      if (outcome === 'throw') assert.equal(h.inputs('side').length, 1);
    }
  });
  test('a failed delivery into the side reaches the main as one background message that is not relayed back', async t => {
    const h = await harness(t); await h.call(); await until(() => h.inputs('main').length);
    const real = h.dispatcher.deliverDirect;
    h.dispatcher.deliverDirect = (id, ...rest) => (id === 'side'
      ? Promise.reject(new Error('fixture delivery failure')) : real.call(h.dispatcher, id, ...rest));
    await h.finish('main', 'UNIQUE_ANSWER');
    const report = await reportedOnce(h, /交给副窗时出错/);
    assert.deepEqual(ends(relayRows(h, 'main')).map(row => [row.phase, row.reason, row.answer]),
      [['done', undefined, 'UNIQUE_ANSWER']]);
    assert.deepEqual(relayRows(h, 'side').map(row => row.phase), ['answer']);
    assert.deepEqual(h.deliveries.filter(e => e.agent === 'main').map(({ delivery, content }) => ({ delivery, content })),
      [{ delivery: 'background', content: report }], 'opens with 收到后台消息 carrying the report');
    const rows = h.flows.filter(e => e.mainWindowMessage).length;
    await h.finish('main', 'REPORT_REPLY'); await tick(); await tick();
    const turn = h.started.filter(e => e.agent === 'main').at(-1);
    assert.equal(turn.caller, 'main-window-reply-undelivered');
    assert.equal(turn.showReply, false, 'like the relay turns, its reply is not hers');
    assert.ok(h.outward.some(([channel, args]) => channel === 'dm' && args[0] === 'main'
      && args[1] === 'assistant' && args[2] === 'REPORT_REPLY'), 'the reply to the report stays in the main window');
    assert.equal(h.flows.filter(e => e.mainWindowMessage).length, rows, 'the reply to the report is not relayed');
    assert.equal(h.inputs('side').length, 0);
    assert.deepEqual(h.leaked(), []);
  });
  test('a return the awake side skips is reported to the main', async t => {
    const h = await harness(t); await h.prime('side');
    const rt = h.manager.runtime('side'), lock = rt.beginSessionChange();
    await h.call(); await until(() => h.inputs('main').length);
    await h.finish('main', 'UNIQUE_ANSWER');
    await until(() => rt.queue.length === 1, 'return queued in the side');
    rt.queue.at(-1).opts.freshness = () => ({ skip: true, reason: 'fixture expiry' });
    rt.endSessionChange(lock);
    await reportedOnce(h, /副窗没接这一轮/);
    assert.deepEqual(ends(relayRows(h, 'main')).map(row => [row.phase, row.reason, row.answer]),
      [['done', undefined, 'UNIQUE_ANSWER']]);
    assert.equal(h.inputs('side').some(text => text.includes('UNIQUE_ANSWER')), false);
    assert.deepEqual(relayRows(h, 'side').map(row => row.phase), ['answer']);
  });
  test('a queued return that no window could take is reported to the main once', async t => {
    const h = await harness(t); await h.call(); await until(() => h.inputs('main').length);
    const real = h.dispatcher.deliverDirect;
    h.dispatcher.deliverDirect = (id, text, options) => {
      if (id !== 'side') return real.call(h.dispatcher, id, text, options);
      setImmediate(() => { options.reportFailure({ type: 'fail' }); options.reportFailure({ type: 'fail' }); });
      return Promise.resolve({ skipped: 'queued' });
    };
    await h.finish('main', 'UNIQUE_ANSWER');
    await reportedOnce(h, /接回副窗没成，哪扇窗口都没进/);
    assert.deepEqual(ends(relayRows(h, 'main')).map(row => [row.phase, row.reason, row.answer]), [['done', undefined, 'UNIQUE_ANSWER']]);
  });
  test('two relays at once keep separate ids and each ends on its own', async t => {
    const h = await harness(t);
    await h.call('FIRST'); await h.call('SECOND');
    await until(() => h.inputs('main').length === 1); await h.finish('main', 'ANSWER_ONE');
    await until(() => h.inputs('main').length === 2); await h.finish('main', 'ANSWER_TWO');
    await until(() => h.inputs('side').length === 1); await h.finish('side', 'ignore one');
    await until(() => h.inputs('side').length === 2); await h.finish('side', 'ignore two');
    await until(() => ends(relayRows(h, 'main')).length === 2, 'two end lines');
    const byId = new Map();
    for (const row of [...relayRows(h, 'main'), ...relayRows(h, 'side')]) byId.set(row.id, [...(byId.get(row.id) || []), row.phase]);
    assert.equal(byId.size, 2);
    const asked = new Map(h.flows.filter(e => e.mainWindowMessage?.phase === 'received')
      .map(e => [e.mainWindowMessage.id, e.text.endsWith('FIRST') ? 'ANSWER_ONE' : 'ANSWER_TWO']));
    assert.deepEqual(ends(relayRows(h, 'main')).map(row => row.answer === asked.get(row.id)), [true, true]);
    assert.deepEqual([...new Set(asked.values())].sort(), ['ANSWER_ONE', 'ANSWER_TWO']);
    for (const phases of byId.values()) {
      assert.deepEqual(phases.filter(p => ['received', 'started', 'done'].includes(p)), ['received', 'started', 'done']);
      assert.deepEqual(phases.filter(p => ['answer', 'closed'].includes(p)), ['answer', 'closed']);
    }
  });
  test('a queued relay shows only received until the main turn really starts', async t => {
    const h = await harness(t); await h.prime();
    const busy = h.manager.sendBackgroundMessage('main', 'BUSY', { showReply: false });
    await until(() => h.inputs('main').at(-1) === 'BUSY');
    assert.equal((await h.call()).data.queued, true); await tick();
    assert.deepEqual(relayRows(h, 'main').map(row => row.phase), ['received']);
    await h.finish('main'); await busy;
    await until(() => relayRows(h, 'main').some(row => row.phase === 'started'), 'started after the busy turn');
    await h.finish('main', 'UNIQUE_ANSWER'); await h.returned();
    await until(() => ends(relayRows(h, 'main')).length, 'end line');
    assert.deepEqual(relayRows(h, 'main').map(row => row.phase), ['received', 'started', 'done']);
  });
  test('a background turn whose reply is not hers opens with 收到后台消息 and keeps its reply in the window (handoff, ask-dm, wash)', async t => {
    const h = await harness(t); await h.prime();
    const primed = h.deliveries.length;
    const pending = h.manager.sendBackgroundMessage('main', 'HANDOFF_BODY', { showReply: false, caller: 'wash' });
    await until(() => h.inputs('main').at(-1) === 'HANDOFF_BODY', 'background turn');
    await h.finish('main', 'HIDDEN_ANSWER'); await pending; await tick();
    const turn = h.started.filter(e => e.agent === 'main').at(-1);
    assert.equal(turn.showReply, false, '3: the reply still does not go to her');
    assert.deepEqual(h.deliveries.slice(primed).map(({ delivery, content }) => ({ delivery, content })),
      [{ delivery: 'background', content: 'HANDOFF_BODY' }], '3: the turn opens with 收到后台消息 carrying the prompt');
    assert.ok(h.outward.some(([channel, args]) => channel === 'dm' && args[0] === 'main'
      && args[1] === 'assistant' && args[2] === 'HIDDEN_ANSWER'), '3: the reply stays in the window');
    assert.deepEqual(h.leaked(), [], '3: never pushed to her phone, Telegram or her own conversation');
  });
  test('backend OS process death loses the old in-memory return and does not replay on restart', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-message-restart-'));
    const children = [];
    t.after(async () => {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await new Promise(resolve => child.once('exit', resolve)); }
      fs.rmSync(dir, { recursive: true, force: true });
    });
    async function launch() {
      const child = fork(__filename, ['--restart-fixture', dir], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      children.push(child); const messages = []; child.on('message', m => messages.push(m));
      let errors = ''; child.stderr.on('data', bytes => { errors += bytes; });
      const ready = await until(() => messages.find(m => m.ready) || (child.exitCode !== null && assert.fail(errors)), 'worker ready');
      return { child, messages, base: ready.ready };
    }
    const first = await launch();
    const request = await fetch(first.base + MESSAGE_PATH, { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: 'Bearer fixture-server', 'X-Mousecrew-Agent': 'side' }, body: JSON.stringify({ text: 'OLD_QUESTION' }) });
    assert.equal(request.status, 403, 'server token still cannot impersonate the source');
    first.child.send({ start: 'OLD_QUESTION' });
    await until(() => first.messages.some(m => m.accepted));
    assert.equal(first.messages.find(m => m.accepted).accepted.status, 202);
    assert.match(first.messages.find(m => m.accepted).main[0], /OLD_QUESTION/);
    first.child.kill('SIGKILL'); await new Promise(resolve => first.child.once('exit', resolve));
    const second = await launch(); second.child.send('inspect');
    await until(() => second.messages.some(m => m.inputs));
    assert.deepEqual(second.messages.find(m => m.inputs).inputs, { main: [], side: [] });
    second.child.send({ start: 'NEW_QUESTION' });
    await until(() => second.messages.some(m => m.accepted));
    second.child.send('finish'); await until(() => second.messages.some(m => m.finished));
    const after = second.messages.find(m => m.finished).inputs;
    assert.equal(after.main.length, 1); assert.match(after.main[0], /NEW_QUESTION/);
    assert.equal(after.side.length, 1); assert.match(after.side[0], /NEW_ANSWER/);
    assert.equal(JSON.stringify(after).includes('OLD_QUESTION'), false);
  });
}

module.exports = { harness };
