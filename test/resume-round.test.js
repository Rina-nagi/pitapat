'use strict';

// The chat door is where a collected side is woken by the sentence itself. A
// fresh-session resume opens on its own turn and her words are the next one; a
// same-session resume carries the opening and her words as one turn. Either way
// one stored row is her words, and a refusal stores nothing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const { savedSessionLedger } = require('./fixtures/runtime-contract-harness');
const { open } = require('../src/db');
const { buildIdentity } = require('../src/lib/identity');
const { createAgentsRouter } = require('./routes-helpers.cjs');
const { createDispatcher } = require('../src/lib/dispatch');
const { WorkspaceRules } = require('../src/lib/workspace');
const { EventEmitter } = require('node:events');
const HomeDelivery = require('../src/lib/HomeDelivery');
const HomeGroupSettings = require('../src/lib/HomeGroupSettings');
const QuotaStore = require('../src/lib/QuotaStore');

const cleanupDirs = [];
test.after(() => {
  for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function flush(times = 1) {
  for (let i = 0; i < times; i += 1) await new Promise(resolve => setImmediate(resolve));
}

function windowRow(id, extra = {}) {
  const row = {
    id, displayName: id, workspace: 'control', transport: 'local', runner: 'pi',
    workDir: null, permissions: 'never', localMcp: false, kimiCu: false,
    pi: { provider: 'fixture', model: 'fixture', sessionDir: null, extensions: [], args: [] },
    ...extra,
  };
  if (row.runner === 'claude') { delete row.pi; row.model = 'fixture'; }
  return row;
}

function runtimeStub(sent, calls) {
  return {
    state: 'idle', currentJob: null, proc: { kill() {} },
    backgroundTaskCount: () => 0, retractionActive: () => false, _claudeFollowupsPending: [],
    send(message, opts) { sent.push({ message, opts }); return Promise.resolve({ text: '好' }); },
    interject() { return null; },
    beginSessionChange() { calls.push('beginSessionChange'); return 'token'; },
    newSession() { calls.push('newSession'); },
    endSessionChange() { calls.push('endSessionChange'); },
    _sessionLedger: { ...savedSessionLedger(), prepareOrderResume() {} },
    destroy() { return true; }, on() {}, emit() {}, stop() {},
  };
}

async function chatRig(t, { sideLimit = 3, resume = 'fresh', collected = true, extraAwake = null, runner = 'pi', throwOnRecord = false, live = false, quota = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-resume-chat-'));
  cleanupDirs.push(dir);
  const workspaces = [{ id: 'control', displayName: '控制', workDir: dir, sideLimit }];
  const raw = [
    windowRow('main-window', { displayName: '主 agent', workDir: dir }),
    windowRow('side-1', { displayName: '主 agent · 主线', workDir: dir, runner,
      side: { parent: 'main-window', branch: '主 agent · 主线', parentThread: '主线',
        collected, resume } }),
    ...(extraAwake ? [windowRow('side-2', { displayName: '主 agent · 另一条', workDir: dir,
      side: { parent: 'main-window', branch: '主 agent · 另一条', parentThread: '另一条',
        collected: false, resume: 'session' } })] : []),
  ];
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ workspaces, agents: raw }));
  const configs = raw.map(row => normalizeAgent(row, workspaces));
  // quota: the App's own window admission reads the quota table, as the real server hands it over.
  const manager = new AgentManager(configs, { dataDir: dir, spawn: () => assert.fail('this test drives the runtime stub'),
    ...(quota ? { quotaStore: new QuotaStore(dir) } : {}) });
  t.after(() => manager.destroyAll());
  const sent = [], calls = [];
  // live: the side keeps the real window the manager builds, so what it takes in
  // is counted where it is taken in; the other windows stay stubs.
  for (const cfg of configs) if (!(live && cfg.id === 'side-1')) manager.instances.set(cfg.id, runtimeStub(sent, calls));
  const telegramHandlers = {};
  let sideRouter = null;
  const store = open(path.join(dir, 'test.db'));
  t.after(() => store.close());

  const router = createAgentsRouter({
    manager, identity: buildIdentity(configs, () => workspaces), workspace: new WorkspaceRules(configs, workspaces), store,
    requireToken: (_req, _res, next) => next(),
    config: { workspaces, dbPath: path.join(dir, 'test.db'), tokenFile: path.join(dir, 'auth.json') },
    roster: raw, agentsFile: path.join(dir, 'agents.json'), meetings: null,
    telegram: { on(event, handler) { telegramHandlers[event] = handler; }, setOrderRouter() {}, send: async () => {}, status: () => null },
    phonePush: { notify: async () => ({ targets: 0 }) },
    lifetick: null, serverStartedAt: new Date().toISOString(),
    conversationArchive: { record() { if (throwOnRecord) throw new Error('fixture archive write failed'); } },
    pi: null, homeBridge: null, logbook: null, projects: null,
    mainAgent: { resolve: () => ({ window: 'main-window', workspace: 'control', problem: null, agent: configs[0] }) },
    dispatcher: { setSideRouter(router) { sideRouter = router; }, deliverDirect() { return Promise.resolve(); } },
  });
  const app = express();
  app.use(express.json());
  app.use(router);
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  async function chat(id, body) {
    const response = await fetch(`${base}/api/agent/${id}/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  const rows = channel => store.db.prepare(
    'SELECT role, content FROM messages WHERE channel = ? ORDER BY id').all(channel);
  const isCollected = () => manager.get('side-1')?.side?.collected === true;
  return { chat, sent, calls, rows, isCollected, dir, manager, store, base, telegramHandlers,
    sideRouter: () => sideRouter };
}

function writeHandoff(rig, text) {
  const handoffDir = path.join(rig.dir, '.mousecrew', 'handoff', 'side-1');
  fs.mkdirSync(handoffDir, { recursive: true });
  fs.writeFileSync(path.join(handoffDir, '2026-11-14T20-00-00-000Z.md'), text);
}

function assertOpeningTurn(item, label) {
  assert.equal(item.opts.caller, 'side-window', `${label}：开场是接回自己发的那一轮`);
  assert.equal(item.opts.resumeTrigger, true, `${label}：开场不算窗口收下过的别的话`);
}

test('a collected side is woken by her sentence: the fresh session opens on its own turn, her sentence is the next, one stored row that is her words', async t => {
  const rig = await chatRig(t);
  const answer = await rig.chat('side-1', { message: '她那句' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  await flush(4);

  assert.equal(rig.sent.length, 2, '开场一轮，她那句一轮');
  assertOpeningTurn(rig.sent[0], '第一条');
  assert.ok(!rig.sent[0].message.includes('她那句'), '开场里没有她那句');
  assert.ok(!rig.sent[0].message.includes('— 以上是上一份交接 —'), '交接没读到：开场照旧是不带交接的那份');
  assert.equal(rig.sent[1].message, '她那句', '她那句原样自成一轮');
  assert.equal(rig.sent[1].opts.caller, 'dm', '她那句走私聊那条路');
  assert.equal(rig.isCollected(), false, '副窗回到醒着');

  const rows = rig.rows('dm-side-1');
  const users = rows.filter(row => row.role === 'user');
  assert.equal(users.length, 1, '库里她的话只一条');
  assert.equal(users[0].content, '她那句', '落库的正文就是她打的');
  assert.ok(!rows.some(row => row.content.includes('— 以上是上一份交接 —')), '开场没有拼进落库的那条');
});

test('a fresh-session resume sends 交接 → 开场 as one turn, then her sentence as the next', async t => {
  const rig = await chatRig(t, { resume: 'fresh' });
  writeHandoff(rig, 'HANDOFF_OLDER\n旧话。\n');
  const answer = await rig.chat('side-1', { message: '她那句' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  await flush(4);
  assert.equal(rig.sent.length, 2, '开场一轮，她那句一轮');
  const opening = rig.sent[0].message;
  assertOpeningTurn(rig.sent[0], '第一条');
  assert.ok(opening.includes('HANDOFF_OLDER'), '开场里有交接');
  assert.ok(opening.includes('— 以上是上一份交接 —'), '交接带着它自己的分隔行');
  assert.ok(opening.indexOf('HANDOFF_OLDER') < opening.indexOf('— 以上是上一份交接 —'), '交接在开场前');
  assert.ok(!opening.includes('她那句'), '她那句不拼进开场');
  assert.equal(rig.sent[1].message, '她那句', '她那句原样排在开场后面');
  assert.deepEqual(rig.rows('dm-side-1').filter(row => row.role === 'user').map(row => row.content), ['她那句']);
});

for (const runner of ['pi', 'claude']) {
  test(`a collected ${runner} side resumed on a fresh session opens on its own turn too`, async t => {
    const rig = await chatRig(t, { runner, resume: 'fresh' });
    const answer = await rig.chat('side-1', { message: '她那句' });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    await flush(4);
    assert.equal(rig.sent.length, 2, '开场一轮，她那句一轮');
    assertOpeningTurn(rig.sent[0], '第一条');
    assert.equal(rig.sent[1].message, '她那句');
    assert.deepEqual(rig.rows('dm-side-1').filter(row => row.role === 'user').map(row => row.content), ['她那句']);
  });

  test(`a collected ${runner} side resumed on its own session is woken by her sentence in one turn`, async t => {
    const rig = await chatRig(t, { runner, resume: 'session' });
    const answer = await rig.chat('side-1', { message: '她那句' });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    await flush(4);
    assert.equal(rig.sent.length, 1, '原会话接回：只起一轮');
    assert.ok(rig.sent[0].message.trimEnd().endsWith('她那句'), '她那句在最后');
    assert.notEqual(rig.sent[0].message, '她那句', '这一轮里还有接回开场');
    assert.equal(rig.sent[0].opts.caller, 'dm');
    assert.deepEqual(rig.rows('dm-side-1').filter(row => row.role === 'user').map(row => row.content), ['她那句']);
  });
}

test('two messages racing into one collected side: the opening goes once, ahead of both, which keep their order', async t => {
  const rig = await chatRig(t, { resume: 'fresh' });
  writeHandoff(rig, 'HANDOFF_ONCE\n旧话。\n');
  const answers = await Promise.all([
    rig.chat('side-1', { message: '第一句' }),
    rig.chat('side-1', { message: '第二句' }),
  ]);
  await flush(4);
  for (const answer of answers) assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(rig.sent.length, 3, '开场一轮，两句各一轮');
  assert.equal(rig.sent.filter(item => item.message.includes('HANDOFF_ONCE')).length, 1, '开场只发一次');
  assertOpeningTurn(rig.sent[0], '第一条');
  assert.ok(rig.sent[0].message.includes('HANDOFF_ONCE'), '开场排在两句前面');
  const stored = rig.rows('dm-side-1').filter(row => row.role === 'user').map(row => row.content);
  assert.deepEqual([...stored].sort(), ['第一句', '第二句'], '库里各一条，正文是她打的');
  assert.deepEqual(rig.sent.slice(1).map(item => item.message), stored, '两句原样、按进来的先后');
});

test('an opening that cannot be queued rides with her sentence as one turn', async t => {
  const rig = await chatRig(t, { resume: 'fresh' });
  writeHandoff(rig, 'HANDOFF_FALLBACK\n旧话。\n');
  const real = rig.manager.sendBackgroundMessage.bind(rig.manager);
  rig.manager.sendBackgroundMessage = (id, message, options) => {
    if (options.caller === 'side-window') throw new TypeError('fixture: the opening is refused before any queue sees it');
    return real(id, message, options);
  };
  const answer = await rig.chat('side-1', { message: '她那句' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  await flush(4);
  assert.equal(rig.sent.length, 1, '开场进不了队：退回拼成一轮');
  assert.ok(rig.sent[0].message.includes('HANDOFF_FALLBACK'), '开场还在');
  assert.ok(rig.sent[0].message.trimEnd().endsWith('她那句'), '她那句照发不丢');
  assert.equal(rig.isCollected(), false);
});

test('a full workspace refuses the sentence: nothing stored, side stays collected, reason is the existing one', async t => {
  const rig = await chatRig(t, { sideLimit: 1, extraAwake: true });
  const answer = await rig.chat('side-1', { message: '这句不该落库' });
  assert.equal(answer.status, 409);
  assert.equal(answer.body.code, 'side_limit');
  assert.match(answer.body.error, /这个工作区的副窗满了（1）/);
  await flush(4);
  assert.equal(rig.sent.length, 0, '没有发出去');
  assert.deepEqual(rig.rows('dm-side-1'), [], '库里没有这句');
  assert.equal(rig.isCollected(), true, '副窗还是收着');
});

test('an awake side is never resumed by a sentence', async t => {
  const rig = await chatRig(t, { collected: false });
  const answer = await rig.chat('side-1', { message: '照常一句' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  await flush(4);
  assert.equal(rig.sent.length, 1);
  assert.equal(rig.sent[0].message, '照常一句', '照旧发话，一点不走接回');
  assert.equal(rig.calls.length, 0, '没有换会话');
});
test('a second sentence accepted on the way keeps the side awake when the first turn fails', async t => {
  // A real window: whether the side is in use is counted where the window takes a message in.
  const rig = await chatRig(t, { live: true });
  const rt = rig.manager.runtime('side-1');
  rt.start = () => {};
  rt._drain = () => {};
  const send = rt.send.bind(rt);
  let failFirst = null;
  rt.send = (message, opts) => {
    if (!failFirst) return new Promise((_done, reject) => { failFirst = reject; });
    return send(message, opts);
  };
  const first = await rig.chat('side-1', { message: '第一句' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await rig.chat('side-1', { message: '第二句' });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  await flush(4);
  assert.deepEqual(rig.rows('dm-side-1').filter(row => row.role === 'user').map(row => row.content),
    ['第一句', '第二句'], '第二句已经递进这扇窗');
  failFirst(new Error('fixture send failure'));
  await flush(8);
  assert.equal(rig.isCollected(), false, '另一条正在用这扇窗，首条失败也不许收回去');
  assert.equal(rt.queue.filter(job => job.message === '第二句').length, 1);
});

test('a sentence for a side that is being collected is refused before anything else happens', async () => {
  const { resumeForMessage } = require('../src/lib/resume-round');
  const refusals = [];
  const refused = await resumeForMessage(
    { prepare: async () => ({ ok: false, status: 409, error: 'collecting', code: 'collect_in_flight' }) },
    { side: { collected: false, resume: 'session' }, id: 'side-1', onRefused: () => refusals.push('refused') },
  );
  assert.deepEqual(refused, { ok: false, status: 409, error: 'collecting', code: 'collect_in_flight' },
    '正在收的副窗不能被这句接回，原因原样交回');
  assert.deepEqual(refusals, ['refused'], '被挡下的这句走拒绝那一手：不落不发');
});

test('a failed turn puts the side back to collected and keeps her stored sentence', async t => {
  const rig = await chatRig(t);
  const rt = rig.manager.instances.get('side-1');
  rt.send = () => Promise.reject(new Error('fixture send failure'));
  const answer = await rig.chat('side-1', { message: '这句发了没回' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  await flush(8);
  assert.equal(rig.isCollected(), true, '那一轮没发出去：副窗回到收着，下次再接');
  assert.deepEqual(rig.rows('dm-side-1').filter(row => row.role === 'user').map(row => row.content),
    ['这句发了没回'], '她那句已经落了，跟着窗口走');
});

test('a synchronous store failure leaves the side collected too, and the opening still waiting is dropped', async t => {
  const rig = await chatRig(t, { throwOnRecord: true });
  const answer = await rig.chat('side-1', { message: '这句没进库' });
  assert.equal(answer.status, 500, JSON.stringify(answer.body));
  await flush(6);
  assert.equal(rig.sent.length, 1, '窗口只收到接回自己发的开场');
  assertOpeningTurn(rig.sent[0], '那一条');
  assert.equal(rig.isCollected(), true, '同步抛错也收回，窗口下次还能接');
  assert.deepEqual(rig.sent[0].opts.freshness(), { skip: true, reason: 'side window collected' },
    '收回以后开场出队就跳过');
});

// A real window under the side: the process half is faked (what it takes in stays
// queued, the resume turn fails on cue), everything from the route down to the
// collected flag is the production path.
async function liveRig(t, { runner = 'pi', resume = 'session', quota = false } = {}) {
  const rig = await chatRig(t, { resume, runner, live: true, quota });
  const rt = rig.manager.runtime('side-1');
  rt.start = () => {};
  rt._drain = () => {};
  rt.readCommands = async () => ({ known: true, commands: [{ name: 'help' }] });
  rt.startShell = command => ({ id: 'fixture-shell', command, startedAt: new Date().toISOString() });
  const cfg = rig.manager.get('side-1');
  rig.store.db.prepare('INSERT INTO threads (name, owner) VALUES (?, ?)').run(cfg.side.branch, 'control');
  const holder = () => rig.store.db.prepare('SELECT holder FROM threads WHERE name = ?').get(cfg.side.branch).holder;
  const queued = text => rt.queue.find(job => String(job.message).includes(text));
  function failTurn(text) {
    const job = queued(text);
    assert.ok(job, `${text} is waiting in the window`);
    rt.queue.splice(rt.queue.indexOf(job), 1);
    job.reject(new Error('fixture: the resume turn never started'));
  }
  function takeInterjections(interject = () => 'fixture-interjection') {
    rt._interjectionEligible = () => true;
    rt.runner.interject = interject;
  }
  const command = async text => {
    const response = await fetch(`${rig.base}/api/agent/side-1/command`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command: text }),
    });
    return { status: response.status, body: await response.json() };
  };
  const shell = async text => {
    const response = await fetch(`${rig.base}/api/agent/side-1/shell`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command: text }),
    });
    return { status: response.status, body: await response.json() };
  };
  const dispatcher = () => {
    const crew = [...rig.manager.registry.values()];
    const workspaces = [{ id: 'control', workDir: rig.dir, sideLimit: 3 }];
    const made = createDispatcher({ manager: rig.manager, identity: buildIdentity(crew, workspaces),
      hub: { post() {}, broadcast() {} }, workspace: new WorkspaceRules(crew, workspaces), config: { workspaces } });
    t.after(() => made.detach());
    return made;
  };
  function homeDelivery() {
    const status = { 'side-1': { state: 'busy', runner, processAlive: true, queueLength: 0,
      turn: { startedAt: new Date().toISOString() } } };
    const manager = Object.assign(new EventEmitter(), {
      get: id => ({ ...rig.manager.get(id), homeIdentity: { id: 'kimi', aliases: [] },
        workspaceIdentity: { id: 'kimi', aliases: ['潮'] } }),
      status: () => status,
      runtime: id => rig.manager.runtime(id),
      recordOrder() {},
      sendBackgroundMessage: (...args) => rig.manager.sendBackgroundMessage(...args),
    });
    const groupSettings = new HomeGroupSettings(rig.dir);
    groupSettings.update('home', { senders: ['listed-sender'], fallbackMinutes: 10 });
    const delivery = new HomeDelivery({ manager, directory: rig.dir, groupSettings,
      connected: () => true, get: async () => ({}), post: async () => ({}),
      download: async () => Buffer.from(''), say: () => {} });
    delivery.start();
    t.after(() => delivery.destroy());
    return delivery;
  }
  return { ...rig, rt, holder, displayName: cfg.displayName, queued, failTurn, takeInterjections,
    command, shell, dispatcher, homeDelivery };
}

async function wokenBySentence(rig, body = { message: 'FIRST_IN_FLIGHT' }) {
  const first = await rig.chat('side-1', body);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  await flush(4);
  assert.equal(rig.isCollected(), false, '她那句已经把它接回、醒着');
  assert.equal(rig.holder(), rig.displayName, '接回写了 holder');
}

const settle = promise => { if (promise && typeof promise.catch === 'function') promise.catch(() => {}); };

// 叫回那一轮还没起来时窗口收下过别的话：那一轮随后失败，副窗醒着、holder 不动。
const takenIn = [
  ['a second sentence through the chat door', 'pi', async rig => {
    const second = await rig.chat('side-1', { message: 'SECOND_SENTENCE' });
    assert.equal(second.status, 200, JSON.stringify(second.body));
  }],
  ['a Claude /command, queued behind the resume turn', 'claude', async rig => {
    const answer = await rig.command('/help');
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.ok(rig.queued('/help'), 'the command waits in the window');
  }],
  ['a pi /command interjected into the running turn', 'pi', async rig => {
    rig.takeInterjections();
    const answer = await rig.command('/help');
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.interjected, true, 'the command went into the running turn');
  }],
  ['a Telegram message', 'pi', async rig => {
    rig.telegramHandlers.message({ agent: 'side-1', text: 'TELEGRAM_LINE', updateId: 7, chatId: 1 });
    await flush(2);
    assert.ok(rig.queued('TELEGRAM_LINE'));
  }],
  ['a home-group interjection', 'claude', async rig => {
    rig.takeInterjections();
    const delivery = rig.homeDelivery();
    delivery.receive({ kind: 'group', targets: ['side-1'], windowTargets: ['side-1'], mouseTargets: [],
      message: { sender: 'listed-sender', content: 'HOME_GROUP_LINE', room: 'group-dev', attachments: [] } });
    delivery.tick();
    for (let i = 0; i < 200 && !rig.rt._interjections.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(rig.rt._interjections.length, 1, 'the home-group line joined the running turn');
    assert.ok(rig.rt._interjections[0].message.includes('HOME_GROUP_LINE'));
  }],
  ['a deliverDirect message (main-window reply)', 'pi', async rig => {
    settle(rig.dispatcher().deliverDirect('side-1', 'MAIN_REPLY', { showReply: false, caller: 'main-window-reply' }));
    await flush(4);
    assert.ok(rig.queued('MAIN_REPLY'));
  }],
  ['an App group @', 'pi', async rig => {
    settle(rig.dispatcher().dispatchTo('side-1', 'APP_GROUP_LINE', 'system', { sender: 'system' }));
    await flush(6);
    assert.ok(rig.queued('APP_GROUP_LINE'));
  }],
  ['a background message (heartbeat, merge notice)', 'pi', async rig => {
    settle(rig.manager.sendBackgroundMessage('side-1', 'HEARTBEAT_LINE', { showReply: false, caller: 'heartbeat:home' }));
    await flush(2);
    assert.ok(rig.queued('HEARTBEAT_LINE'));
  }],
  ['a new route that hands the window a message directly', 'pi', async rig => {
    settle(rig.manager.runtime('side-1').send('NEW_ROUTE_LINE', { source: 'fixture-new-route' }));
    await flush(2);
    assert.ok(rig.queued('NEW_ROUTE_LINE'));
  }],
];
for (const [what, runner, deliver] of takenIn) for (const resume of ['session', 'fresh']) {
  test(`${what} keeps the side awake and its holder when the resume turn fails (${runner}, ${resume})`, async t => {
    const rig = await liveRig(t, { runner, resume });
    await wokenBySentence(rig);
    await deliver(rig);
    rig.failTurn('FIRST_IN_FLIGHT');
    await flush(12);
    assert.deepEqual({ collected: rig.isCollected(), holder: rig.holder() },
      { collected: false, holder: rig.displayName }, '窗口收下过别的话：这扇窗正在用，不收回');
  });
}

// 窗口没收下别的话（什么都没来、被拒、只跑了 /shell）：叫回那一轮失败就收回、holder 清空。
const notTakenIn = [
  ['nothing else', 'pi', async () => {}],
  ['a background message the window refuses', 'pi', async rig => {
    const refused = rig.manager.sendBackgroundMessage('side-1', 'STALE_LINE',
      { showReply: false, sessionChangeToken: 'not-the-current-change' });
    await assert.rejects(refused, /session change ended/);
    assert.equal(rig.queued('STALE_LINE'), undefined);
  }],
  ['a /command whose interjection throws', 'pi', async rig => {
    rig.takeInterjections(() => { throw new Error('fixture: the runner refused the interjection'); });
    const answer = await rig.command('/help');
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    await flush(4);
    assert.equal(rig.rt._interjections.length, 0);
  }],
  ['a second sentence through the chat door whose interjection throws', 'pi', async rig => {
    rig.takeInterjections(() => { throw new Error('fixture: the runner refused the second sentence'); });
    const second = await rig.chat('side-1', { message: 'SECOND_REFUSED' });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    await flush(8);
    assert.equal(rig.queued('SECOND_REFUSED'), undefined, 'the second sentence never reached the queue');
    assert.equal(rig.rt._interjections.length, 0, 'nor the running turn');
  }],
  ['a /shell command', 'pi', async rig => {
    const answer = await rig.shell('ls');
    assert.equal(answer.status, 202, JSON.stringify(answer.body));
  }],
];
for (const [what, runner, deliver] of notTakenIn) for (const resume of ['session', 'fresh']) {
  test(`${what} leaves the side to be collected when the resume turn fails (${runner}, ${resume})`, async t => {
    const rig = await liveRig(t, { runner, resume });
    await wokenBySentence(rig);
    await deliver(rig);
    rig.failTurn('FIRST_IN_FLIGHT');
    await flush(12);
    assert.deepEqual({ collected: rig.isCollected(), holder: rig.holder() },
      { collected: true, holder: '' }, '没有别的话在用这扇窗：叫回那一轮失败就收回');
  });
}

// 收着之前收下过的话不算：只数这次接回以后窗口收下的。
for (const resume of ['session', 'fresh']) {
  test(`messages the side took in before it was collected do not keep it awake when the resume turn fails (${resume})`, async t => {
    const rig = await liveRig(t, { resume });
    settle(rig.manager.runtime('side-1').send('EARLIER_LINE', { source: 'fixture-earlier' }));
    await flush(2);
    assert.ok(rig.queued('EARLIER_LINE'), 'the window took a message in before this resume');
    await wokenBySentence(rig);
    rig.failTurn('FIRST_IN_FLIGHT');
    await flush(12);
    assert.deepEqual({ collected: rig.isCollected(), holder: rig.holder() },
      { collected: true, holder: '' }, '这次接回以后什么都没来：收回');
  });

  // 家桥带 delivery 递进来的那一条也是叫回它的那一条：它自己失败，不算别人搭上。
  test(`a bridged delivery that woke the side and then failed leaves it collected (${resume})`, async t => {
    const rig = await liveRig(t, { resume });
    await wokenBySentence(rig, { message: 'BRIDGED_LINE', delivery: 'group' });
    rig.failTurn('BRIDGED_LINE');
    await flush(12);
    assert.deepEqual({ collected: rig.isCollected(), holder: rig.holder() }, { collected: true, holder: '' });
  });

  test(`a bridged delivery that woke the side and threw before the window took it leaves it collected (${resume})`, async t => {
    const rig = await liveRig(t, { resume });
    const real = rig.manager.sendBackgroundMessage.bind(rig.manager);
    // The real door refuses an option it cannot read, synchronously, before any window sees it.
    rig.manager.sendBackgroundMessage = (id, message, options) => real(id, message,
      options.delivery === 'group' ? { ...options, showReply: undefined } : options);
    const answer = await rig.chat('side-1', { message: 'BRIDGED_THROW', delivery: 'group' });
    assert.equal(answer.status, 500, JSON.stringify(answer.body));
    await flush(12);
    assert.deepEqual({ collected: rig.isCollected(), holder: rig.holder() }, { collected: true, holder: '' });
    if (resume === 'fresh') assert.deepEqual(await droppedAtDequeue(rig), { text: '', skipped: 'stale', reason: 'side window collected' });
  });
}

// 新会话接回的开场是窗口队里自己的一条：出队时副窗已经收回就跳过，一轮不起。
async function droppedAtDequeue(rig) {
  const opening = rig.rt.queue.find(job => job.opts.caller === 'side-window');
  assert.ok(opening, 'the opening still waits in the window');
  const settled = new Promise(resolve => {
    const resolveJob = opening.resolve;
    opening.resolve = value => { resolveJob(value); resolve(value); };
  });
  assert.equal(rig.rt._takeFreshJob(), null, 'nothing is left to start');
  return settled;
}

test('a fresh resume queues its opening ahead of her sentence; when her sentence fails the side is collected and the opening never starts', async t => {
  const rig = await liveRig(t, { resume: 'fresh' });
  writeHandoff(rig, 'HANDOFF_LIVE\n旧话。\n');
  await wokenBySentence(rig);
  assert.equal(rig.rt.queue.length, 2, '开场和她那句各占一条');
  assert.ok(rig.rt.queue[0].message.includes('HANDOFF_LIVE'), '开场排在前面');
  assert.ok(!rig.rt.queue[0].message.includes('FIRST_IN_FLIGHT'));
  assert.equal(rig.rt.queue[1].message, 'FIRST_IN_FLIGHT', '她那句原样排在后面');
  rig.failTurn('FIRST_IN_FLIGHT');
  await flush(12);
  assert.deepEqual({ collected: rig.isCollected(), holder: rig.holder() }, { collected: true, holder: '' },
    '开场不算这次接回以后收下的别的话：收回');
  assert.deepEqual(await droppedAtDequeue(rig), { text: '', skipped: 'stale', reason: 'side window collected' });
});

// 开场那一轮在她那句进窗口之前就被判停：那句是叫回它的那一条，不是她看了判停亲手发的。
test('a fresh opening held for review before her sentence reaches the window keeps the hold; only a later sentence by hand lifts it', async t => {
  const rig = await liveRig(t, { resume: 'fresh' });
  const send = rig.rt.send.bind(rig.rt);
  rig.rt.send = (message, opts = {}) => {
    const work = send(message, opts);
    if (opts.caller === 'side-window') assert.equal(rig.rt.holdForHumanReview(), true, '开场那一轮被判停');
    return work;
  };
  const first = await rig.chat('side-1', { message: 'FIRST_IN_FLIGHT' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  await flush(4);
  assert.equal(rig.rt.humanReviewHeld(), true, '叫回它的那句不放开判停');
  assert.deepEqual(rig.rt.queue.map(job => (job.message === 'FIRST_IN_FLIGHT' ? 'sentence' : job.opts.caller)),
    ['side-window', 'sentence'], '那句照排队留在开场后面');
  const byHand = await rig.chat('side-1', { message: 'BY_HAND' });
  assert.equal(byHand.status, 200, JSON.stringify(byHand.body));
  await flush(4);
  assert.equal(rig.rt.humanReviewHeld(), false, '她之后亲手发的那句照旧放开');
  assert.equal(rig.rt.queue[0].message, 'BY_HAND', '亲手发的那句排到最前');
});

test('an App group @ that wakes a fresh side goes in after the opening, worded as it is for an awake side', async t => {
  const rig = await liveRig(t, { resume: 'fresh', quota: true });
  writeHandoff(rig, 'HANDOFF_GROUP\n旧话。\n');
  rig.store.thread.create.run('主线', 'control', 'building', 'public', 'main', '', '', null, '', '', null, '');
  const dispatcher = rig.dispatcher();
  dispatcher.setSideRouter(rig.sideRouter());
  settle(dispatcher.dispatchTo('side-1', 'APP_GROUP_LINE', 'system', { sender: 'system' }));
  for (let i = 0; i < 200 && rig.rt.queue.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(rig.isCollected(), false, '群里叫到它：接回');
  assert.equal(rig.rt.queue.length, 2, '开场一条，群消息一条');
  assert.equal(rig.rt.queue[0].opts.caller, 'side-window');
  assert.ok(rig.rt.queue[0].message.includes('HANDOFF_GROUP'), '开场在前');
  assert.ok(!rig.rt.queue[0].message.includes('APP_GROUP_LINE'));
  settle(dispatcher.dispatchTo('side-1', 'APP_GROUP_LINE', 'system', { sender: 'system' }));
  for (let i = 0; i < 200 && rig.rt.queue.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(rig.rt.queue.length, 3);
  assert.equal(rig.rt.queue[1].message, rig.rt.queue[2].message, '叫醒它的那条和醒着时收到的同一句一字不差');
  assert.ok(rig.rt.queue[1].message.includes('APP_GROUP_LINE'));
});
