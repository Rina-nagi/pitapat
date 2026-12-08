const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { EventEmitter } = require('node:events');
const { boot } = require('./routes-helpers.cjs');
const { normalizeAgent } = require('../src/config');
const { AgentManager } = require('../src/lib/agent-manager');
const CompanionActive = require('../src/lib/companion-active');
const { selectMouseWindow } = require('../src/lib/mouse-window-target');
const ConversationRepository = require('../src/lib/ConversationRepository');
const HomeHeartbeat = require('../src/lib/HomeHeartbeat');
const { createFakeProcess, piRpc } = require('./fixtures/pi-fixture');
const { createOwnerWake } = require('../src/lib/order-hold');
const { buildIdentity } = require('../src/lib/identity');
const homePresence = require('../src/lib/homePresence');
const toPiSession = require('../kit/import/toPiSession');
const findPiSessionFile = require('../src/lib/pi-session-file');

async function until(check, description) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `waiting for ${description}`);
    await delay(5);
  }
}

async function rig(t, { clock, deps = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-active-'));
  const workspaces = [{ id: 'companion', displayName: 'Companion', workDir: root, companion: true,
    homeIdentity: { id: 'companion', aliases: ['Companion'] } },
  { id: 'desk', displayName: 'Desk', workDir: path.join(root, 'desk') }];
  fs.mkdirSync(path.join(root, 'desk'));
  const raw = ['a', 'b', 'c', 'side', 'desk'].map(id => ({
    id, displayName: id.toUpperCase(), workspace: id === 'desk' ? 'desk' : 'companion',
    transport: 'local', runner: 'pi', permissions: 'never', localMcp: false, kimiCu: false,
    autoCompact: false, lifetick: true, wakeMessage: 'wake', idleShutdown: false,
    pi: { command: [`fixture-${id}`], provider: 'fixture', model: 'fixture', extensions: [], args: [] },
    ...(id === 'side' ? { side: { parent: 'a', branch: 'topic', parentThread: 'topic', collected: false } } : {}),
  }));
  const processes = new Map(), prompts = [], flows = [], samples = [];
  const spawn = (command, args) => {
    const proc = createFakeProcess({ input: 'json' });
    if (args.includes('auth') && args.includes('check')) {
      queueMicrotask(() => { proc.say({ status: 'ready', authType: 'api_key' }); proc.closeNow(0); });
      return proc;
    }
    const id = command.slice('fixture-'.length);
    processes.set(id, proc);
    const cfg = manager.get(id);
    const sessionId = args.includes('--session') ? args[args.indexOf('--session') + 1] : null;
    const session = sessionId ? { sessionId, path: findPiSessionFile(fs, cfg.pi.sessionDir, sessionId) }
      : toPiSession([], { sessionDir: cfg.pi.sessionDir, cwd: cfg.workDir, provider: cfg.pi.provider, model: cfg.pi.model });
    proc.on('stdin-message', request => {
      if (request.type === 'get_state') {
        queueMicrotask(() => proc.say(piRpc.getState({ sessionId: session.sessionId, sessionFile: session.path })));
      }
      if (request.type === 'get_commands') queueMicrotask(() => proc.say({ type: 'response', command: 'get_commands',
        id: request.id, success: true, data: { commands: [{ name: 'usage', source: 'extension' }] } }));
      if (request.type === 'prompt') {
        prompts.push({ id, text: request.message, behavior: request.streamingBehavior, sessionId: session.sessionId });
        queueMicrotask(() => proc.say({ type: 'response', command: 'prompt', id: request.id, success: true }));
      }
    });
    return proc;
  };
  const runtime = AgentManager.prototype.runtime;
  t.mock.method(AgentManager.prototype, 'runtime', function (id) {
    this.deps.spawn = spawn;
    return runtime.call(this, id);
  });
  const h = await boot(t, raw.map(row => normalizeAgent(row, workspaces)), {}, { workspaces, agents: raw },
    { ...(clock ? { lifetickClock: clock } : {}), ...deps });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manager = h.ctx.manager;
  manager.on('flow', event => flows.push(event));
  manager.on('state', () => samples.push(manager.list().filter(window => !window.side
    && window.workspace === 'companion' && manager.instances.get(window.id)?.state === 'busy').map(window => window.id)));
  const choose = () => selectMouseWindow(manager.list().filter(window => window.workspace === 'companion'), manager)?.id;
  const chat = (id, message) => {
    const work = h.call('POST', `/api/agent/${id}/chat`, { message });
    work.catch(() => {});
    return work;
  };
  const reply = async (id, text = `${id}-reply`) => {
    const proc = processes.get(id);
    assert.ok(proc, `process for ${id}`);
    const job = manager.instances.get(id).currentJob;
    proc.say(piRpc.messageEnd(text));
    proc.say(piRpc.agentSettled());
    await until(() => manager.instances.get(id).currentJob !== job, `${id} turn finished`);
  };
  const complete = async (id, text) => {
    assert.equal((await chat(id, text)).status, 200);
    await until(() => prompts.some(item => item.id === id && item.text === text), text);
    await reply(id);
  };
  const recordFile = path.join(h.dir, 'companion-active.json');
  return { ...h, root, raw, workspaces, manager, processes, prompts, flows, samples, choose, chat, reply, complete, recordFile };
}

function queued(h, id, text) {
  return h.ctx.store.db.prepare('SELECT 1 FROM messages WHERE channel = ? AND role = ? AND content = ?')
    .get(`dm-${id}`, 'user', text);
}

function reload(h, rows = h.manager.list()) {
  const manager = new AgentManager(rows, { dataDir: h.dir });
  new CompanionActive({ manager, workspace: h.ctx.workspace, directory: h.dir, logbook: h.ctx.logbook });
  return { manager, selected: () => selectMouseWindow(rows.filter(row => row.workspace === 'companion'), manager)?.id };
}

test('active main delivers synchronously without stopping or persisting a switch', async t => {
  const h = await rig(t);
  await h.complete('a', 'same-main');
  assert.equal(h.choose(), 'a');
  assert.equal(fs.existsSync(h.recordFile), false);
  assert.deepEqual(h.prompts.map(item => [item.id, item.text]), [['a', 'same-main']]);
});

test('idle switch stops the old runtime and delivers exactly once to the new main', async t => {
  const h = await rig(t);
  await h.complete('a', 'first');
  await h.complete('b', 'second');
  assert.equal(h.manager.instances.get('a').proc, null, 'old process stood down');
  assert.equal(h.manager.status(['a']).a.state, 'stopped');
  assert.equal(h.choose(), 'b');
  assert.equal(JSON.parse(fs.readFileSync(h.recordFile, 'utf8')).workspaces.companion, 'b');
  assert.deepEqual(h.prompts.map(item => [item.id, item.text]), [['a', 'first'], ['b', 'second']]);
  assert.ok(h.samples.every(sample => sample.length <= 1), 'only one main runs a turn');
});

test('busy main and its queued speech finish before switching; waiting is a non-archive system notice', async t => {
  const h = await rig(t);
  await h.chat('a', 'running');
  await until(() => h.prompts.some(item => item.text === 'running'), 'A prompt');
  const following = h.manager.runtime('a').send('queued speech', { source: 'dm', caller: 'dm' });
  const pending = h.chat('b', 'waiting');
  await until(() => queued(h, 'b', 'waiting'), 'B stored');
  await delay(5);
  assert.equal(h.choose(), 'a');
  assert.ok(h.manager.instances.get('a').proc, 'busy A must not be stopped');
  assert.equal(h.prompts.some(item => item.id === 'b'), false, 'B must wait for A');
  await until(() => h.flows.some(item => item.text === '等 A 这一轮跑完就换过来'), 'wait notice');
  assert.equal(h.flows.find(item => item.text === '等 A 这一轮跑完就换过来').agent, 'b');
  await h.reply('a');
  await until(() => h.prompts.some(item => item.text === 'queued speech'), 'queued speech');
  assert.equal(h.choose(), 'a');
  await h.reply('a');
  await following;
  assert.equal((await pending).status, 200);
  await until(() => h.prompts.some(item => item.id === 'b'), 'B prompt');
  assert.deepEqual(h.prompts.map(item => item.text), ['running', 'queued speech', 'waiting']);
  await h.reply('b');
  const original = new ConversationRepository(h.ctx.store).entries({ workspaceId: 'companion', partition: '' });
  assert.ok(original.some(item => item.content === 'waiting'), 'positive control: original speech is readable');
  assert.equal(original.some(item => item.content.includes('这一轮跑完就换过来')), false);
});

test('background-only old main is stopped with task count while the new main receives once', async t => {
  const h = await rig(t);
  await h.complete('a', 'with-background');
  h.processes.get('a').say(piRpc.extensionUiRequest({ id: 'task-notice', method: 'notify',
    message: `mousecrew-background:${JSON.stringify({ type: 'started', task: {
      id: crypto.randomUUID(), label: 'task', startedAt: new Date().toISOString(), status: 'running',
    } })}` }));
  assert.equal(h.manager.runtime('a').backgroundTaskCount(), 1);
  const switching = h.chat('b', 'stop-background');
  await until(() => h.prompts.some(item => item.id === 'b' && item.text === 'stop-background'), 'B receives background-stop message');
  assert.equal((await switching).status, 200);
  await h.reply('b');
  assert.equal(h.manager.runtime('a').proc, null);
  assert.equal(h.manager.runtime('a').backgroundTaskCount(), 0);
  assert.ok(h.flows.some(event => event.agent === 'a' && event.text === '换到 B 了，停了 1 个后台任务'));
  assert.equal(h.prompts.filter(item => item.text === 'stop-background').length, 1);
});

test('default canReplace still refuses a background task; companion override keeps other busy checks', async t => {
  const h = await rig(t);
  const rt = h.manager.runtime('a');
  rt.backgroundLedger.update(rt.localSessionId, { type: 'background:started', taskType: 'pi', taskId: 'task' });
  assert.equal(h.manager.canReplace('a'), false, 'default keeps background tasks busy');
  assert.equal(h.manager.canReplace('a', { backgroundTasks: false }), true);
  rt.state = 'starting';
  assert.equal(h.manager.canReplace('a', { backgroundTasks: false }), false);
  rt.state = 'stopped';
});

test('overlapping switch requests are serialized in human arrival order without overlapping turns', async t => {
  const h = await rig(t);
  await h.complete('a', 'A-running');
  let releaseB, cPrepared = false;
  const preparation = new Promise(resolve => { releaseB = resolve; });
  const index = require('../src/lib/memory-vector-index').indexFor(h.ctx.store);
  t.mock.method(index, 'beginRecall', () => ({
    async embed(text) {
      if (text === 'B-next') await preparation;
      if (text === 'C-last') cPrepared = true;
      return [[1]];
    },
    vectors: () => [], rerank: async () => [],
  }));
  const b = h.chat('b', 'B-next');
  await until(() => queued(h, 'b', 'B-next'), 'B saved');
  const c = h.chat('c', 'C-last');
  await until(() => queued(h, 'c', 'C-last') && cPrepared, 'C prepared before B');
  await h.call('GET', '/api/agents/status');
  assert.equal(h.choose(), 'a', 'faster C preparation must not overtake pending B');
  assert.equal(h.prompts.some(item => ['b', 'c'].includes(item.id)), false);
  releaseB();
  assert.equal((await b).status, 200);
  await until(() => h.prompts.some(item => item.id === 'b'), 'B running');
  assert.equal(h.choose(), 'b');
  assert.equal(h.prompts.some(item => item.id === 'c'), false, 'C cannot overtake B');
  await h.reply('b');
  assert.equal((await c).status, 200);
  await until(() => h.prompts.some(item => item.id === 'c'), 'C running');
  await h.reply('c');
  assert.deepEqual(h.prompts.map(item => [item.id, item.text]), [['a', 'A-running'], ['b', 'B-next'], ['c', 'C-last']]);
  assert.ok(h.samples.every(sample => sample.length <= 1), 'only one main runs a turn');
});

test('group delivery during an awaited switch still goes to the old main and delays replacement again', async t => {
  const h = await rig(t);
  await h.chat('a', 'A-wait');
  await until(() => h.prompts.length === 1, 'A started');
  const b = h.chat('b', 'B-wait');
  await until(() => queued(h, 'b', 'B-wait'), 'B saved');
  assert.equal(h.choose(), 'a');
  const group = await h.call('POST', '/api/group/chat', { message: '@Companion old-group', to: ['companion'] });
  assert.equal(group.status, 200);
  await until(() => h.manager.runtime('a').queue.some(job => job.message.includes('old-group')), 'group queued for A');
  assert.equal(h.choose(), 'a');
  await h.reply('a');
  await until(() => h.prompts.some(item => item.id === 'a' && item.text.includes('old-group')), 'group reached A');
  assert.equal(h.choose(), 'a');
  assert.equal(h.prompts.some(item => item.id === 'b'), false);
  await h.reply('a');
  assert.equal((await b).status, 200);
  await until(() => h.prompts.some(item => item.id === 'b'), 'B delivered');
  await h.reply('b');
});

test('backend exit while waiting retains the old selection and the already stored unsent words', async t => {
  const h = await rig(t);
  await h.complete('b', 'select-B');
  await h.chat('b', 'B-still-running');
  await until(() => h.prompts.some(item => item.text === 'B-still-running'), 'B busy');
  const pending = h.chat('c', 'not-yet-delivered');
  await until(() => queued(h, 'c', 'not-yet-delivered'), 'saved before exit');
  const following = h.chat('a', 'also-not-delivered');
  await until(() => queued(h, 'a', 'also-not-delivered'), 'following saved before exit');
  h.manager.destroyAll();
  await Promise.all([pending, following]);
  const restarted = reload(h);
  t.after(() => restarted.manager.destroyAll());
  assert.equal(restarted.selected(), 'b');
  assert.ok(queued(h, 'c', 'not-yet-delivered'));
  assert.ok(queued(h, 'a', 'also-not-delivered'));
  assert.equal(h.prompts.some(item => ['a', 'c'].includes(item.id)), false);
});

test('persistence write failure warns but still switches and delivers the exact message', async t => {
  const h = await rig(t);
  await h.complete('a', 'old-write');
  fs.mkdirSync(h.recordFile);
  await h.complete('b', 'deliver-despite-write-error');
  assert.equal(h.choose(), 'b');
  assert.equal(h.prompts.filter(item => item.text === 'deliver-despite-write-error').length, 1);
  assert.ok(fs.statSync(h.recordFile).isDirectory());
  assert.ok(h.ctx.logbook.query({}).entries.some(entry => entry.level === 'warn' && entry.kind === 'companion-active'));
});

test('stop failure warns but does not swallow the new message', async t => {
  const h = await rig(t);
  await h.complete('a', 'old-stop');
  const rt = h.manager.runtime('a');
  const stop = t.mock.method(rt, 'stop', () => { throw new Error('stop failure'); });
  await h.complete('b', 'deliver-despite-stop-error');
  stop.mock.restore();
  assert.equal(h.choose(), 'b');
  assert.equal(h.prompts.filter(item => item.text === 'deliver-despite-stop-error').length, 1);
  assert.ok(h.ctx.logbook.query({}).entries.some(entry => entry.level === 'warn' && entry.text.includes('停止失败')));
});

for (const broken of ['missing', 'broken', 'unreadable']) test(`startup ${broken} record falls back without deleting it`, async t => {
  const h = await rig(t);
  if (broken === 'broken') fs.writeFileSync(h.recordFile, '{private-invalid-json');
  if (broken === 'unreadable') fs.mkdirSync(h.recordFile);
  const restarted = reload(h);
  t.after(() => restarted.manager.destroyAll());
  assert.equal(restarted.selected(), 'a');
  if (broken === 'broken') assert.equal(fs.readFileSync(h.recordFile, 'utf8'), '{private-invalid-json');
  if (broken === 'unreadable') assert.ok(fs.statSync(h.recordFile).isDirectory());
});

for (const invalid of ['deleted', 'side', 'remote']) test(`recorded main becoming ${invalid} falls back to the first main`, async t => {
  const h = await rig(t);
  await h.complete('b', 'record-B');
  const valid = reload(h);
  assert.equal(valid.selected(), 'b', 'positive control: valid recorded B is selected');
  valid.manager.destroyAll();
  const rows = h.manager.list().flatMap(row => row.id !== 'b' ? [row] : invalid === 'deleted' ? []
    : [{ ...row, ...(invalid === 'side' ? { side: { parent: 'a' } } : { transport: 'remote' }) }]);
  const restarted = reload(h, rows);
  t.after(() => restarted.manager.destroyAll());
  assert.equal(restarted.selected(), 'a');
});

test('DM to a companion side does not activate it or stop the current main', async t => {
  const h = await rig(t);
  await h.complete('b', 'main-before-side');
  await h.complete('side', 'side-only');
  assert.equal(h.choose(), 'b');
  assert.ok(h.manager.runtime('b').proc);
});

test('DM in another workspace leaves companion main and process unchanged', async t => {
  const h = await rig(t);
  await h.complete('b', 'main-before-desk');
  await h.complete('desk', 'desk-only');
  assert.equal(h.choose(), 'b');
  assert.ok(h.manager.runtime('b').proc);
});

test('canReplace alone decides whether a switch must keep waiting', async t => {
  const h = await rig(t);
  await h.complete('a', 'before-gate');
  const original = h.manager.canReplace.bind(h.manager);
  let blocked = true;
  t.mock.method(h.manager, 'canReplace', (id, options) => id === 'a' && blocked ? false : original(id, options));
  const pending = h.chat('b', 'after-gate');
  await until(() => h.flows.some(item => item.text.includes('等 A')), 'wait on authoritative gate');
  assert.equal(h.choose(), 'a');
  assert.ok(h.manager.runtime('a').proc);
  blocked = false;
  assert.equal((await pending).status, 200);
  await until(() => h.prompts.some(item => item.text === 'after-gate'), 'gate opened');
  await h.reply('b');
});

test('group mention selects the active companion main after switching; reply and meeting ignore newer sessions, window names stay exact', async t => {
  const h = await rig(t);
  await h.complete('b', 'choose-for-group');
  for (const [id, lastActiveAt] of [['a', '2026-11-25T18:00:00.000Z'], ['b', '2026-11-25T12:00:00.000Z']]) {
    t.mock.method(h.manager.runtime(id), 'listSessions', () => ({ sessions: [{ lastActiveAt }] }));
  }
  const response = await h.call('POST', '/api/group/chat', { message: '@Companion new-group' });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.mentions, ['b']);
  await until(() => h.prompts.some(item => item.id === 'b' && item.text.includes('new-group')), 'group reached B');
  await h.reply('b');
  const reply = '@Companion reply-wake';
  assert.equal((await h.call('POST', '/api/group/post', { sender: 'desk', content: reply })).status, 200);
  const row = h.ctx.store.db.prepare('SELECT metadata FROM messages WHERE content = ? AND role = ? ORDER BY id DESC LIMIT 1').get(reply, 'assistant');
  assert.deepEqual(JSON.parse(row.metadata).mentions, [{ id: 'b', mouseTarget: true }]);
  await until(() => h.prompts.some(item => item.id === 'b' && item.text.includes('reply-wake')), 'reply reached B');
  await h.reply('b');
  const created = await h.call('POST', '/api/meetings', { topic: 'mention routing', members: ['b', 'a'] });
  assert.equal(created.status, 201);
  const room = created.body.meeting.id;
  assert.equal((await h.call('POST', `/api/meetings/${room}/chat`, { message: '@Companion meeting-wake' })).status, 200);
  await until(() => h.prompts.some(item => item.id === 'b' && item.text.includes('meeting-wake')), 'meeting reached B');
  assert.equal(h.manager.runtime('a').proc, null, 'mouse-name calls never wake inactive A');
  assert.equal((await h.call('POST', `/api/meetings/${room}/pause`, {})).status, 200);
  await h.reply('b', '没有补充');
  assert.equal((await h.call('POST', '/api/group/post', { sender: 'b', content: '@Companion self-wake' })).status, 200);
  const self = h.ctx.store.db.prepare('SELECT metadata FROM messages WHERE content = ? ORDER BY id DESC LIMIT 1').get('@Companion self-wake');
  assert.deepEqual(JSON.parse(self.metadata).mentions, [], 'a self mention cannot redirect to another main');
  const exact = await h.call('POST', '/api/group/chat', { message: '@A exact-window' });
  assert.deepEqual(exact.body.mentions, ['a']);
  await until(() => h.prompts.some(item => item.id === 'a' && item.text.includes('exact-window')), 'exact window reached A');
  await h.reply('a');
  assert.equal(h.choose(), 'b');
});

for (const operation of ['retract', 'abort']) test(`a pending switch cancelled by ${operation} keeps A and allows a later fresh B message`, async t => {
  const h = await rig(t);
  h.ctx.conversationArchive.ready = true;
  await h.complete('b', 'B previous turn');
  const previous = h.ctx.store.msg.all.all('dm-b').find(row => row.content === 'B previous turn');
  await h.chat('a', 'A remains busy');
  await until(() => h.prompts.some(item => item.text === 'A remains busy'), 'A running');
  const originalProcess = h.manager.runtime('a').proc;
  const activate = CompanionActive.prototype.activate;
  let pendingActivation;
  t.mock.method(CompanionActive.prototype, 'activate', function (...args) {
    const result = activate.apply(this, args);
    if (args[0] === 'b') pendingActivation = result;
    return result;
  });
  const pending = h.chat('b', 'cancelled B message');
  await until(() => h.flows.some(item => item.agent === 'b' && item.text.includes('等 A')), 'B waiting');
  const waiting = h.ctx.store.msg.all.all('dm-b').find(row => row.content === 'cancelled B message');
  assert.ok(waiting);
  if (operation === 'retract') {
    const removed = await h.call('POST', '/api/agent/b/rounds/retract', { messageId: previous.id });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.ok(removed.body.removed.messageIds.includes(waiting.id));
  } else {
    assert.equal((await h.call('POST', '/api/agent/b/abort', {})).status, 200);
  }
  await h.reply('a');
  await pendingActivation;
  await pending;
  assert.equal(h.choose(), 'a', 'a cancelled pending message cannot commit a switch');
  assert.equal(JSON.parse(fs.readFileSync(h.recordFile, 'utf8')).workspaces.companion, 'a');
  assert.equal(h.manager.runtime('a').proc, originalProcess);
  assert.equal(h.manager.runtime('b').proc, null);
  await h.complete('b', 'fresh B after cancellation');
  assert.equal(h.choose(), 'b');
  assert.equal(h.manager.runtime('a').proc, null, 'positive control: a fresh message does stop A');
  assert.equal(h.prompts.some(item => item.text === 'cancelled B message'), false);
});

for (const outcome of ['success', 'failure']) test(`in-flight B retraction ${outcome} settles before A is replaced`, async t => {
  const h = await rig(t);
  h.ctx.conversationArchive.ready = true;
  await h.complete('b', 'B turn before in-flight retraction');
  const previous = h.ctx.store.msg.all.all('dm-b').find(row => row.content === 'B turn before in-flight retraction');
  await h.chat('a', 'A working during B retraction');
  await until(() => h.prompts.some(item => item.text === 'A working during B retraction'), 'A busy');
  const originalA = h.manager.runtime('a').proc;
  const target = h.manager.runtime('b');
  target.start();
  await until(() => target.proc && target.state === 'idle', 'manually awakened idle B');
  const oldB = target.proc;
  t.mock.method(oldB, 'kill', () => {});
  const listeners = target.listenerCount('session-change:end');
  if (outcome === 'failure') {
    const SessionFile = require('../src/lib/retract-session-file');
    t.mock.method(SessionFile.prototype, 'apply', () => { throw new Error('cut failed'); });
  }
  const pending = h.chat('b', 'B message awaiting in-flight retraction');
  await until(() => h.flows.some(item => item.agent === 'b' && item.text.includes('等 A')), 'B switch waiting');
  const retracting = h.call('POST', '/api/agent/b/rounds/retract', { messageId: previous.id });
  try {
    await until(() => target.retractionActive() && !target.proc, 'B waiting for old process close');
    await h.reply('a');
    await until(() => target.listenerCount('session-change:end') > listeners || h.choose() !== 'a', 'switch reaches retraction boundary');
    t.diagnostic(JSON.stringify({ outcome, active: h.choose(), aAlive: !!h.manager.runtime('a').proc,
      bWaitingForClose: oldB.exitCode === null, bRetraction: target.retractionActive() }));
    assert.equal(h.choose(), 'a', 'in-flight retraction must settle before changing the active main');
    assert.equal(h.manager.runtime('a').proc, originalA);
  } finally {
    oldB.closeNow(0);
  }
  const result = await retracting;
  assert.equal(result.status, outcome === 'success' ? 200 : 500, JSON.stringify(result.body));
  await pending;
  const delivered = () => h.prompts.filter(item => item.text === 'B message awaiting in-flight retraction');
  if (outcome === 'success') {
    assert.equal(h.choose(), 'a');
    assert.equal(JSON.parse(fs.readFileSync(h.recordFile, 'utf8')).workspaces.companion, 'a');
    assert.equal(h.manager.runtime('a').proc, originalA);
    assert.equal(target.proc, null);
    assert.equal(delivered().length, 0);
    assert.equal(queued(h, 'b', 'B message awaiting in-flight retraction'), undefined);
  } else {
    await until(() => delivered().length === 1, 'failed retraction retains and sends B message');
    assert.equal(h.choose(), 'b');
    assert.equal(JSON.parse(fs.readFileSync(h.recordFile, 'utf8')).workspaces.companion, 'b');
    assert.equal(h.manager.runtime('a').proc, null);
    await h.reply('b');
    assert.equal(delivered().length, 1);
  }
});

test('queued home heartbeat with old window ownership is skipped rather than retargeted', async t => {
  const h = await rig(t);
  const now = new Date(2026, 10, 25, 10, 1);
  const heartbeat = new HomeHeartbeat({ manager: h.manager, directory: h.dir,
    config: { enabled: true, schedule: { companion: [10] }, template: '{id}', stateFile: path.join(h.dir, 'hb.json') },
    delivery: { hasPending: () => true }, now: () => now });
  t.after(() => heartbeat.destroy());
  heartbeat.start();
  const item = heartbeat.state.pending.companion;
  assert.equal(item.windowId, 'a');
  assert.equal(heartbeat._fresh('companion', item).reason, 'heartbeat_window_busy', 'positive control: old owner still matches');
  await h.complete('b', 'choose-for-heartbeat');
  assert.equal(heartbeat._claimed('companion').id, 'b');
  assert.equal(heartbeat._fresh('companion', item).reason, 'heartbeat_claim_changed');
  heartbeat.tick();
  assert.equal(h.prompts.some(entry => entry.text.includes('[心跳]')), false);
});

test('switch cancels old lifetick and only the active main wakes at its deadline', async t => {
  const timers = new Set();
  const clock = { setTimeout(fn) { const entry = { fn }; timers.add(entry); return entry; }, clearTimeout(entry) { timers.delete(entry); } };
  const h = await rig(t, { clock });
  await h.complete('a', 'timer-A');
  assert.equal(timers.size, 1);
  const stale = [...timers][0];
  await h.complete('b', 'timer-B');
  assert.equal(timers.size, 1, 'A timer was cancelled during switching');
  await stale.fn();
  assert.equal(h.prompts.some(entry => entry.text === 'wake'), false, 'cancelled A cannot wake');
  const current = [...timers][0];
  const firing = current.fn();
  await until(() => h.prompts.some(entry => entry.id === 'b' && entry.text === 'wake'), 'active B lifetick');
  await h.reply('b');
  await firing;
  assert.deepEqual(h.prompts.filter(entry => entry.text === 'wake').map(entry => entry.id), ['b']);
});

test('opening extra companion mains and reading history neither activates nor starts processes; other workspaces still reject', async t => {
  const h = await rig(t);
  const extra = await h.call('POST', '/api/workspaces/companion/windows', {
    displayName: 'Extra', runner: 'pi', pi: { provider: 'fixture', model: 'fixture' },
  });
  assert.equal(extra.status, 201, JSON.stringify(extra.body));
  assert.equal((await h.call('GET', `/api/agent/${extra.body.id}/history`)).status, 200);
  assert.equal(h.manager.status([extra.body.id])[extra.body.id].processAlive, false);
  assert.equal(h.choose(), 'a');
  assert.equal(h.prompts.length, 0);
  const other = await h.call('POST', '/api/workspaces/desk/windows', { displayName: 'Denied', runner: 'claude' });
  assert.equal(other.status, 409);
  assert.equal(other.body.code, 'main_window_exists');
});

test('companion with a home identity opens a second main with its own derived window identity', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-identified-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeIdentity = { id: 'companion', aliases: ['Companion'] };
  const workspaces = [{ id: 'companion', displayName: 'Companion', workDir: root, homeIdentity, companion: true }];
  const raw = [{ id: 'a', displayName: 'A', workspace: 'companion', homeIdentity,
    transport: 'local', runner: 'pi', permissions: 'never', localMcp: false, kimiCu: false,
    pi: { provider: 'fixture', model: 'fixture', extensions: [], args: [] } }];
  const h = await boot(t, raw.map(row => normalizeAgent(row, workspaces)), {}, { workspaces, agents: raw });
  const second = await h.call('POST', '/api/workspaces/companion/windows', {
    displayName: 'B', runner: 'pi', pi: { provider: 'fixture', model: 'fixture' },
  });
  assert.equal(second.status, 201);
  assert.equal(h.ctx.manager.list().length, 2);
  assert.deepEqual(h.ctx.manager.get('a').homeIdentity, homeIdentity);
  const derived = h.ctx.manager.get(second.body.id).homeIdentity;
  assert.notEqual(derived.id, homeIdentity.id);
  assert.match(derived.id, /^companion-m[0-9a-f]{8}$/);
  assert.deepEqual(derived.aliases, []);
  const listed = await h.call('GET', '/api/roster');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.roster.map(row => row.id), ['companion', derived.id]);
});

test('slash command activation uses the same serial preparation as direct messages', async t => {
  const h = await rig(t);
  await h.complete('a', 'before-command');
  const rt = h.manager.runtime('b');
  t.mock.method(rt, 'readCommands', async () => ({ known: true, commands: [{ name: 'usage' }] }));
  const response = await h.call('POST', '/api/agent/b/command', { command: '/usage' });
  assert.equal(response.status, 200);
  await until(() => h.prompts.some(item => item.id === 'b' && item.text === '/usage'), 'command delivered');
  assert.equal(h.choose(), 'b');
  assert.equal(h.manager.runtime('a').proc, null);
  await h.reply('b');
});

test('order-less work addressed to the Companion workspace reaches the live main window', async t => {
  const h = await rig(t);
  await h.complete('b', 'B-alive');
  const live = h.manager.activeCompanionWindow(h.manager.list().filter(window => window.workspace === 'companion' && !window.side));
  assert.equal(live?.id, 'b', 'precondition: the live main window is B');
  let failure = null;
  const delivered = h.ctx.dispatcher.dispatchTo('companion', 'order-less work', 'system', { caller: 'wake' })
    .catch((error) => { failure = error; });
  await until(() => failure || h.prompts.some(item => item.id === 'b' && item.text.includes('order-less work')),
    'B got the work');
  if (failure) throw failure;
  assert.equal(h.prompts.some(item => item.id === 'a'), false, 'the sleeping main window gets nothing');
  assert.equal(h.manager.runtime('a').proc, null);
  await h.reply('b');
});

test('waking the Companion mouse by name reaches the live main window', async t => {
  const h = await rig(t);
  await h.complete('b', 'B-here');
  const wake = createOwnerWake(buildIdentity(h.manager.list(), h.workspaces));
  wake('Companion', 'woken by name', 'title', 'system');
  await until(() => h.prompts.some(item => item.id === 'b' && item.text.includes('woken by name')), 'B got the wake');
  assert.equal(h.prompts.some(item => item.id === 'a'), false);
  assert.equal(h.manager.runtime('a').proc, null);
  await h.reply('b');
});

test('a side window hands its message to the live main window', async t => {
  const h = await rig(t);
  await h.complete('b', 'B-alive');
  const res = await h.call('POST', '/api/side-windows/main-message', { text: '给主窗的话' },
    { token: h.ctx.scopedTokens.create('side'), agent: 'side' });
  assert.ok([200, 202].includes(res.status), JSON.stringify(res.body));
  await until(() => h.prompts.some(item => item.id === 'b' && item.text.includes('给主窗的话')), 'hand-off reached B');
  assert.equal(h.prompts.some(item => item.id === 'a'), false);
  assert.equal(h.manager.runtime('a').proc, null);
  await h.reply('b');
});

test('a Telegram message to the sleeping main window lands in the live one and replies from that window bot', async t => {
  const telegram = new EventEmitter();
  telegram.available = true;
  telegram.status = id => ({ available: true, state: 'connected', username: `bot-${id}`, bound: id === 'a' });
  const sent = [];
  telegram.send = async (id, text) => { sent.push({ id, text }); return true; };
  telegram.disconnect = () => ({ available: true, state: 'disconnected' });
  const h = await rig(t, { deps: { telegram } });
  await h.complete('b', 'B-alive');
  telegram.emit('message', { agent: 'a', text: 'from phone', attachments: [], updateId: 1, chatId: 7 });
  await until(() => h.prompts.some(item => item.id === 'b' && item.text === 'from phone'), 'B got the phone message');
  assert.ok(queued(h, 'b', 'from phone'), 'stored in dm-B');
  assert.equal(queued(h, 'a', 'from phone'), undefined, 'not stored in dm-A');
  assert.equal(h.prompts.some(item => item.id === 'a'), false);
  assert.equal(h.manager.runtime('a').proc, null);
  await h.reply('b', 'reply from B');
  await until(() => sent.some(item => item.text === 'reply from B'), 'reply sent');
  assert.equal(sent.find(item => item.text === 'reply from B').id, 'a', 'sent from the bot configured on A');
  assert.equal(sent.some(item => item.text === 'reply from B' && item.id === 'b'), false);
});

test('a reply from another workspace keeps its own window bot', async t => {
  const telegram = new EventEmitter();
  telegram.available = true;
  telegram.status = id => ({ available: true, state: 'connected', username: `bot-${id}`, bound: id === 'a' });
  const sent = [];
  telegram.send = async (id, text) => { sent.push({ id, text }); return true; };
  telegram.disconnect = () => ({ available: true, state: 'disconnected' });
  const h = await rig(t, { deps: { telegram } });
  await h.complete('desk', 'desk work');
  await until(() => sent.some(item => item.text === 'desk-reply'), 'desk reply sent');
  assert.equal(sent.find(item => item.text === 'desk-reply').id, 'desk', 'its own bot, not the companion one');
});

test('a reply with no remembered Telegram window goes out from the first bound companion bot', async t => {
  const telegram = new EventEmitter();
  telegram.available = true;
  telegram.status = id => ({ available: true, state: 'connected', username: `bot-${id}`, bound: true });
  const sent = [];
  telegram.send = async (id, text) => { sent.push({ id, text }); return true; };
  telegram.disconnect = () => ({ available: true, state: 'disconnected' });
  const h = await rig(t, { deps: { telegram } });
  await h.complete('b', 'B-alive');
  await until(() => sent.some(item => item.text === 'b-reply'), 'reply sent');
  assert.equal(sent.find(item => item.text === 'b-reply').id, 'a', 'first bound companion window, roster order');
  const service = h.manager.companionActive();
  service.tgInbox('c');
  h.manager.prepareRemove('c');
  h.manager.remove('c');
  assert.equal(service.tgOutbox('b'), 'a', 'a remembered window that no longer exists is forgotten');
});

test('a remembered Telegram window is forgotten once it is unbound and does not come back when rebinding', async t => {
  const telegram = new EventEmitter();
  telegram.available = true;
  const binding = { a: true, b: true };
  telegram.status = id => ({ available: true, state: 'connected', username: `bot-${id}`, bound: binding[id] === true });
  const sent = [];
  telegram.send = async (id, text) => { sent.push({ id, text }); return true; };
  telegram.disconnect = () => ({ available: true, state: 'disconnected' });
  const h = await rig(t, { deps: { telegram } });
  await h.complete('b', 'B-alive');
  telegram.emit('message', { agent: 'b', text: 'from phone', attachments: [], updateId: 11, chatId: 9 });
  await until(() => h.prompts.some(item => item.text === 'from phone'), 'B got the phone message');
  await h.reply('b', 'reply after phone');
  await until(() => sent.some(item => item.text === 'reply after phone'), 'reply sent');
  assert.equal(sent.find(item => item.text === 'reply after phone').id, 'b', 'the bot that took her last message');
  binding.b = false;
  await h.chat('b', 'after-unbind');
  await h.reply('b', 'reply while B is unbound');
  await until(() => sent.some(item => item.text === 'reply while B is unbound'), 'reply sent');
  assert.equal(sent.find(item => item.text === 'reply while B is unbound').id, 'a', 'falls back to the first bound bot');
  binding.b = true;
  await h.chat('b', 'after-rebind');
  await h.reply('b', 'reply after rebind');
  await until(() => sent.some(item => item.text === 'reply after rebind'), 'reply sent');
  assert.equal(sent.find(item => item.text === 'reply after rebind').id, 'a',
    'the record was known dead, so rebinding without a new incoming message does not revive it');
});

test('a reply goes out from the companion bot that last received her Telegram message', async t => {
  const telegram = new EventEmitter();
  telegram.available = true;
  telegram.status = id => ({ available: true, state: 'connected', username: `bot-${id}`, bound: true });
  const sent = [];
  telegram.send = async (id, text) => { sent.push({ id, text }); return true; };
  telegram.disconnect = () => ({ available: true, state: 'disconnected' });
  const h = await rig(t, { deps: { telegram } });
  await h.complete('b', 'B-alive');
  telegram.emit('message', { agent: 'b', text: 'from phone', attachments: [], updateId: 2, chatId: 9 });
  await until(() => h.prompts.some(item => item.text === 'from phone'), 'B got the phone message');
  await h.reply('b', 'reply after phone');
  await until(() => sent.some(item => item.text === 'reply after phone'), 'reply sent');
  assert.equal(sent.find(item => item.text === 'reply after phone').id, 'b', 'the bot that took her last message');
});

test('a reply does not follow a rebound Telegram chat that she did not write from', async t => {
  const telegram = new EventEmitter();
  telegram.available = true;
  const binding = { a: true, b: true };
  const chats = { a: 5, b: 9 };
  telegram.status = id => ({ available: true, state: 'connected', username: `bot-${id}`, bound: binding[id] === true });
  telegram.boundChat = id => (binding[id] === true ? chats[id] : null);
  const sent = [];
  telegram.send = async (id, text) => { sent.push({ id, text }); return true; };
  telegram.disconnect = () => ({ available: true, state: 'disconnected' });
  const h = await rig(t, { deps: { telegram } });
  await h.complete('b', 'B-alive');
  telegram.emit('message', { agent: 'b', text: 'from phone', attachments: [], updateId: 31, chatId: 9 });
  await until(() => h.prompts.some(item => item.text === 'from phone'), 'B got the phone message');
  binding.b = false;
  chats.b = null;
  binding.b = true;
  chats.b = 42;
  await h.reply('b', 'reply after rebinding another chat');
  await until(() => sent.some(item => item.text === 'reply after rebinding another chat'), 'reply sent');
  assert.equal(sent.find(item => item.text === 'reply after rebinding another chat').id, 'a',
    'the reply goes to the chat she wrote from, not to the one B is bound to now');
});

test('rebinding the same Telegram chat keeps replies on that window bot', async t => {
  const telegram = new EventEmitter();
  telegram.available = true;
  const binding = { a: true, b: true };
  const chats = { a: 5, b: 9 };
  telegram.status = id => ({ available: true, state: 'connected', username: `bot-${id}`, bound: binding[id] === true });
  telegram.boundChat = id => (binding[id] === true ? chats[id] : null);
  const sent = [];
  telegram.send = async (id, text) => { sent.push({ id, text }); return true; };
  telegram.disconnect = () => ({ available: true, state: 'disconnected' });
  const h = await rig(t, { deps: { telegram } });
  await h.complete('b', 'B-alive');
  telegram.emit('message', { agent: 'b', text: 'from phone', attachments: [], updateId: 32, chatId: 9 });
  await until(() => h.prompts.some(item => item.text === 'from phone'), 'B got the phone message');
  binding.b = false;
  chats.b = null;
  binding.b = true;
  chats.b = 9;
  await h.reply('b', 'reply after rebinding the same chat');
  await until(() => sent.some(item => item.text === 'reply after rebinding the same chat'), 'reply sent');
  assert.equal(sent.find(item => item.text === 'reply after rebinding the same chat').id, 'b',
    'the same chat is the chat she wrote from');
});

for (const state of ['stopped', 'error']) test(`session change in ${state} queues a group call without starting the old session, then starts the new one`, async t => {
  const h = await rig(t), rt = h.manager.runtime('b'), cfg = h.manager.get('b');
  const write = text => toPiSession([{ role: 'user', text, timestamp: new Date().toISOString(), estimatedTokens: 5 }],
    { sessionDir: cfg.pi.sessionDir, cwd: cfg.workDir, provider: cfg.pi.provider, model: cfg.pi.model });
  const old = write('OLD-LOCKED-SESSION');
  assert.equal(rt.adoptImportedSession(old.sessionId, null, 'pi').ok, true);
  const oldBytes = fs.readFileSync(old.path);
  if (state === 'error') rt._setState('error');
  assert.equal(rt.proc, null);
  assert.ok(!rt._restartTimer, 'this error has no scheduled retry');
  const token = rt.beginSessionChange();
  assert.ok(token);
  t.after(() => rt.endSessionChange(token));
  const pending = rt.send('GROUP-WHILE-READING', { source: 'group', caller: 'group:chat' });
  pending.catch(() => {});
  assert.equal(h.processes.has('b'), false, 'zero target processes before the session has changed');
  assert.equal(rt.queue.length, 1);
  const next = write('NEW-LOCKED-SESSION');
  assert.equal(rt.adoptSession(next.sessionId, null, 'pi'), true);
  const adopted = rt.listSessions().sessions.find(row => row.sessionId === next.sessionId);
  assert.equal(rt.switchSession(adopted.localSessionId, 'wash', token).ok, true);
  assert.equal(rt.state, state, 'the error-state release branch must really run');
  assert.equal(rt.endSessionChange(token), true);
  assert.equal(h.processes.has('b'), true, 'positive control: release really starts a target process');
  await until(() => h.prompts.some(row => row.text === 'GROUP-WHILE-READING'), 'lock release starts and dispatches');
  assert.equal(h.prompts.find(row => row.text === 'GROUP-WHILE-READING').sessionId, next.sessionId);
  await h.reply('b');
  await pending;
  assert.deepEqual(fs.readFileSync(old.path), oldBytes);
  assert.equal(rt.sessionChangeActive, false);
});

test('an unowned arrival wakes an already queued lock owner and delivers the owner greeting first', async t => {
  let locked = true;
  const h = await rig(t, { deps: { loginExpiry: { register: () => ({
    locked: () => locked, required: () => false, status: () => null,
    retry: job => job, updateConfig() {}, close() {},
  }) } } });
  const rt = h.manager.runtime('b'), token = rt.beginSessionChange();
  assert.ok(token);
  t.after(() => rt.endSessionChange(token));
  const greeting = rt.send('OWNER-GREETING', { source: 'background', sessionChangeToken: token });
  greeting.catch(() => {});
  assert.equal(rt.queue.length, 1);
  assert.equal(h.processes.has('b'), false, 'login gate really kept the lock owner queued');
  locked = false;
  const wake = rt.send('UNOWNED-WAKE', { source: 'dm', caller: 'dm' });
  wake.catch(() => {});
  await until(() => h.prompts.length === 1, 'the lock owner starts');
  assert.equal(h.prompts[0].text, 'OWNER-GREETING', 'the greeting delivered first');
  assert.equal(rt.sessionChangeActive, true);
  await h.reply('b');
  await greeting;
  assert.equal(rt.queue.length, 1, 'the unowned arrival stays queued while the lock is held');
  assert.equal(h.prompts.length, 1);
  assert.equal(rt.endSessionChange(token), true);
  await until(() => h.prompts.length === 2, 'the unowned arrival starts after lock release');
  assert.equal(h.prompts[1].text, 'UNOWNED-WAKE');
  await h.reply('b');
  await wake;
});
