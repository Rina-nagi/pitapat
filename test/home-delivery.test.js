// BASE_PARKED_MOUSE_ROW was emitted by f0ab68448e464a5612b1acfe14a70842a4198ff9 through HomeInbox → HomeDelivery while its APP-1 lookup stayed pending.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { PassThrough } = require('node:stream');
const HomeBridge = require('../src/lib/HomeBridge');
const HomeInbox = require('../src/lib/HomeInbox');
const HomeDelivery = require('../src/lib/HomeDelivery');
const HomeDmSent = require('../src/lib/HomeDmSent');
const HomeQueue = require('../src/lib/HomeQueue');
const HomeGroupSettings = require('../src/lib/HomeGroupSettings');
const HomeEnvelope = require('../src/lib/HomeEnvelope');
const HomeAttachments = require('../src/lib/HomeAttachments');
const WashFailure = require('../src/lib/wash-failure');
const { createSideDispatch } = require('../src/lib/side-dispatch');
const { createDispatcher } = require('../src/lib/dispatch');
const sendBackgroundMessage = require('../src/lib/background-message');
const { buildIdentity } = require('../src/lib/identity');
const homeOrderReference = require('../src/lib/homeOrderReference');
const homePresence = require('../src/lib/homePresence');
const homeRoster = require('../src/lib/homeRoster');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent, validateAgents } = require('../src/config');
const { LogBook } = require('../src/lib/logbook');
const { migrateWorkspaceIdentity } = require('../src/lib/workspace-identity-migration');
const fixtures = require('./fixtures/home-envelope-inputs');
const expectedEnvelopes = require('./fixtures/home-envelopes.json').expected;
const assertPrivateFile = require('./assert-private-file');

const BASE_PARKED_MOUSE_ROW = {
  sender: 'human',
  content: 'must route by APP-1',
  room: 'group-dev',
  orderRef: { id: 'APP-1', revision: null, kind: null, mentions: ['APP-1'] },
  role: null,
  displayName: null,
  ts: null,
  homeMessageId: null,
  kind: 'group',
  windowId: 'recent',
  target: 'mouse-a-s2',
  queuedAt: '2026-10-27T12:17:18.924Z',
  id: '7f822572-60fd-4395-ac02-ecd05391839d',
  diverting: true,
};
const token = 'home-fixture-not-a-real-token';
function homeWindow(id = 'one', address = 'kimi', mouse = 'kimi', extra = {}) {
  return { id, workspace: 'seat', transport: 'local', homeIdentity: { id: address, aliases: [] },
    workspaceIdentity: { id: mouse, aliases: mouse === 'kimi' ? ['潮'] : [] }, ...extra };
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 1000; i++) { if (check()) return; await sleep(10); }
  assert.fail('home delivery did not settle');
}
function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-delivery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function writeBaseParkedMouseRow(dir) {
  const saved = JSON.parse(JSON.stringify(BASE_PARKED_MOUSE_ROW));
  fs.writeFileSync(path.join(dir, 'home-pending.json'), JSON.stringify({ pending: [saved], receipts: [] }));
  return saved;
}

async function rejectedRetargetFixture(t, legacy) {
  const dir = directory(t), logs = [], reports = [], retargetResults = [];
  if (legacy) writeBaseParkedMouseRow(dir);
  const workspaces = [{ id: 'seat', displayName: 'Fixture Mouse', workDir: dir,
    homeIdentity: { id: 'mouse-a', aliases: [] } }];
  const raw = [
    { id: 'main', displayName: 'Main' },
    { id: 'recent', displayName: 'Side', homeIdentity: { id: 'mouse-a-s2', aliases: [] },
      side: { parentThread: 'topic', branch: 'topic-side', collected: !legacy } },
  ].map(row => ({ transport: 'local', runner: 'exec', exec: { command: '/bin/true' },
    workspace: 'seat', workDir: dir, ...row }));
  assert.deepEqual(validateAgents(raw, workspaces).errors, []);
  const windows = raw.map(row => normalizeAgent(row, workspaces));
  const manager = { list: () => windows, get: id => windows.find(row => row.id === id) || null,
    runtime: () => null, status: () => ({}) };
  const delivery = new HomeDelivery({ manager, directory: dir, connected: () => false,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''),
    say: (...args) => logs.push(args) });
  const retarget = delivery._retarget.bind(delivery);
  delivery._retarget = (...args) => {
    const result = retarget(...args);
    retargetResults.push(result);
    return result;
  };
  delivery.sideRouter = createSideDispatch({
    rosterStore: { roster: windows, workspaces }, homeBridge: {}, threads: {},
    openings: { fallbackWindow: () => 'main', open: async () => ({ ok: false, status: 409,
      code: 'thread_archived' }) },
    queue: { onCollected() {}, queued: () => [] }, say: text => logs.push(text),
    reportGroup: async (...args) => reports.push(args),
  });
  delivery.start();
  t.after(() => delivery.destroy());
  if (!legacy) {
    const inbox = new HomeInbox({ getWindows: manager.list, observe: record => delivery.receive(record),
      baselineMessage: () => {} });
    inbox.group({ type: 'message', sender: 'fixture-human', room: 'group-dev',
      content: 'new row failure control', to: ['mouse-a-s2'] });
  }
  await until(() => reports.length === 1);
  return { pending: JSON.parse(fs.readFileSync(path.join(dir, 'home-pending.json'), 'utf8')).pending,
    logs, reports, retargetResults };
}

function processFixture() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough();
  proc.written = '';
  proc.stdin.on('data', bytes => { proc.written += bytes.toString(); });
  proc.finish = () => { if (!proc.finished) { proc.finished = true; proc.emit('close', 0); } };
  proc.kill = proc.finish;
  return proc;
}
function manager(t, dir, extraCfgs = []) {
  const procs = [];
  const workspace = { id: 'seat', displayName: '潮', workDir: dir,
    homeIdentity: { id: 'kimi', aliases: ['潮'] } };
  const cfg = normalizeAgent({ id: 'one', workspace: 'seat', transport: 'local', runner: 'exec', exec: { command: 'fixture' }, workDir: dir,
    homeIdentity: { id: 'kimi', aliases: ['潮'] } }, [workspace]);
  const instance = new AgentManager([cfg, ...extraCfgs.map((raw) => normalizeAgent({ workspace: 'seat', ...raw }, [workspace]))], { dataDir: dir, spawn: () => {
    const proc = processFixture(); procs.push(proc); return proc;
  } });
  t.after(() => { instance.destroyAll(); for (const proc of procs) proc.finish(); });
  return { instance, procs };
}
async function home(t) {
  const streams = new Map(), requests = [], history = [], pending = [], acknowledgements = [], presence = [];
  const fake = { streams, requests, history, pending, acknowledgements, presence, failAck: false,
    orderStatus: 'assigned', orderThread: null, threadRow: null, branchRows: [] };
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const part of req) body += part;
    const request = { method: req.method, path: req.url, body: body ? JSON.parse(body) : null, authorized: req.headers.authorization === `Bearer ${token}` };
    requests.push(request);
    if (fake.offline) { res.writeHead(503); res.end('{}'); return; }
    if (!request.authorized) { res.writeHead(401); res.end(); return; }
    if (req.url.includes('/events')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': connected\n\n');
      const clients = streams.get(req.url) || new Set(); clients.add(res); streams.set(req.url, clients);
      res.on('close', () => clients.delete(res)); return;
    }
    if (fake.groupAttachment && req.url.startsWith('/api/group/attachment?')) { res.end(fake.groupAttachment); return; }
    if (req.url.startsWith('/uploads/')) {
      if (req.url === '/uploads/missing.png') { res.writeHead(404); res.end(); }
      else res.end(Buffer.from('fixture-image'));
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/api/group/history')) {
      // Shape rule: only `paged=1` reads number rows; an un-paged pull strips id.
      const query = new URL(req.url, 'http://fake-home').searchParams;
      const paged = query.get('paged') === '1';
      const rows = (query.has('before') && fake.olderRows ? fake.olderRows : history).map(row => ({ ...row }));
      if (!paged) rows.forEach(row => delete row.id);
      res.end(JSON.stringify({ messages: rows, ...(fake.olderRows ? { older: null } : {}) }));
    }
    else if (req.url === '/api/dm/pending') res.end(JSON.stringify({ pending }));
    else if (req.url.endsWith('/ack')) {
      if (fake.holdAck) return;
      if (fake.failAck) { res.writeHead(503); res.end('{}'); return; }
      acknowledgements.push(request.body);
      res.end('{"ok":true}');
    } else if (req.url === '/api/agents/presence') { presence.push(request.body); res.end('{"ok":true}'); }
    else if (req.url.endsWith('/audit-state')) res.end(JSON.stringify({ audit_revision: 2, snapshot: { commit_hash: 'fixture-head' } }));
    else if (req.url.startsWith('/api/orders/')) res.end(JSON.stringify({ status: fake.orderStatus, frozen: 1,
      audit_revision: 2, updated_at: 'fixture-update', ...(fake.orderThread ? { thread: fake.orderThread } : {}) }));
    else if (req.url.startsWith('/api/threads?')) res.end(JSON.stringify(fake.branchRows));
    else if (req.url.startsWith('/api/threads/')) res.end(JSON.stringify(fake.threadRow || { name: 'fixture-main-thread' }));
    else { res.writeHead(404); res.end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  fake.url = `http://127.0.0.1:${server.address().port}`;
  fake.send = event => {
    const channel = event.type === 'dm' ? '/api/dm/events' : '/api/group/events?rooms=all';
    for (const response of streams.get(channel) || []) response.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  return fake;
}
function group(content, extra = {}) { return { type: 'message', sender: 'fixture-sender', room: 'group-dev', content: '@潮 ' + content, ...extra }; }
function dm(dmId = 'private-one', content = 'private fixture') { return { type: 'dm', sender: 'fixture-sender', target: 'kimi', dmId, content }; }
function targetFields(targets, kind = 'mouse') {
  return { targets, windowTargets: kind === 'window' ? targets : [], mouseTargets: kind === 'mouse' ? targets : [] };
}
async function bridge(t, dir, fake, m, config = {}) {
  const { heartbeatConfig = null, timing = {}, ...homeConfig } = config;
  const tokenFile = path.join(dir, 'home-token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const logbook = new LogBook(dir);
  const instance = new HomeBridge({ config: { privateUrl: fake.url, publicUrl: fake.url, tokenFile, ...homeConfig }, heartbeatConfig,
    manager: m.instance, directory: dir, logbook,
    timing: { poll: 30, retry: 20, cap: 60, probe: 100, request: 300, delivery: 10, presence: 30, ...timing } });
  t.after(() => { instance.destroy(); logbook.close(); });
  instance.start(); await until(() => instance.status().connected);
  return { instance, logbook, pending: () => new HomeQueue(dir).pending('one') };
}

function interjectionFixture(t, settings, overrides = {}) {
  const dir = directory(t), calls = [], logs = [];
  const status = {
    one: { state: 'busy', runner: 'claude', processAlive: true, queueLength: 0,
      turn: { startedAt: '2026-10-19T12:00:00.000Z' } },
  };
  const runtime = {
    interject(message, options) {
      calls.push({ message, options });
      if (overrides.interject) return overrides.interject(message, options);
      options.onInterjectionStatus('delivered');
      return Promise.resolve({ text: '', interjected: true, delivered: true });
    },
  };
  const manager = Object.assign(new EventEmitter(), {
    get: () => homeWindow(),
    list: () => [manager.get('one')],
    status: () => status,
    runtime: () => runtime,
  });
  const groupSettings = new HomeGroupSettings(dir);
  groupSettings.update('home', settings);
  const delivery = new HomeDelivery({ manager, directory: dir, groupSettings,
    connected: () => true, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: (_level, text, meta) => logs.push({ text, meta }),
    kind: overrides.kind, getMemoryRecall: overrides.getMemoryRecall, dmSent: new HomeDmSent(dir, () => {}),
    ...(overrides.onGroupStart ? { onGroupStart: overrides.onGroupStart } : {}) });
  delivery.start();
  t.after(() => delivery.destroy());
  return { delivery, status, calls, logs, manager };
}

for (const fixture of fixtures.cases) {
  test(`home envelope matches extracted sidecar output: ${fixture.name}`, async t => {
    const dir = directory(t);
    t.mock.method(Date.prototype, 'toISOString', () => fixtures.capturedAt);
    const attachments = new HomeAttachments(dir, () => { throw new Error('no download in formatting fixture'); });
    attachments.prefetch = async rows => rows;
    const envelope = new HomeEnvelope({ directory: dir, attachments,
      dmReplyHint: 'sample-reply --name {name} --as {as}', get: () => { throw new Error('no order in snapshot fixture'); } });
    const batch = fixture.batch ? fixture.batch.map(item => ({ ...item, windowId: 'one', target: 'fixture-mouse',
      orderRef: { ...homeOrderReference({ ...item, kind: undefined }), mentions: [] } }))
      : [{ ...fixture, kind: 'dm', windowId: 'one' }];
    const actual = await envelope.render(batch);
    let expected = expectedEnvelopes[fixture.name];
    if (fixture.bodyFile) {
      const file = actual.match(/回复前必须先读全文：([^）]+)）/)[1];
      expected = expected.replace(fixture.bodyFile, file);
      assert.ok(fs.readFileSync(file, 'utf8').includes(fixture.content || fixture.batch[0].content));
      assertPrivateFile(file, () => assert.equal(fs.statSync(file).mode & 0o777, 0o600));
    }
    assert.equal(actual, expected);
    if (!fixture.batch) {
      const withoutHint = new HomeEnvelope({ directory: dir, attachments, get: () => {} });
      const plain = await withoutHint.render(batch);
      const normalized = fixture.bodyFile ? plain.replace(/回复前必须先读全文：[^）]+）/, `回复前必须先读全文：${actual.match(/回复前必须先读全文：([^）]+)）/)[1]}）`) : plain;
      assert.equal(normalized, expected.replace(/  ——回复：[^\n]+\n/, '\n'));
    }
  });
}

test('副窗收私聊：配置提示分别使用窗口名字和原收件身份，没配不带回复句', async t => {
  const dir = directory(t);
  const attachments = new HomeAttachments(dir, () => { throw new Error('no download in formatting test'); });
  attachments.prefetch = async rows => rows;
  const envelope = new HomeEnvelope({ directory: dir, attachments,
    dmReplyHint: 'sample-reply --name {name} --as {as} {name} {as} {other} $&', get: () => { throw new Error('no order in dm'); } });
  const batch = [{ kind: 'dm', windowId: 'side', target: 'mouse-a-s2', receiptTarget: 'mouse-a',
    sender: 'human', content: 'side fixture', queuedAt: '2026-11-15T10:00:00.000Z' }];
  const actual = await envelope.render(batch);
  assert.ok(actual.includes('——回复：sample-reply --name mouse-a-s2 --as mouse-a mouse-a-s2 mouse-a {other} $&'));
  const plain = await new HomeEnvelope({ directory: dir, attachments, get: () => {} }).render(batch);
  assert.equal(plain, '[私聊] human\n──────── 以下是 human 说的话 ────────\nside fixture');
});

test('prepareWindow: 心跳 / 拍醒叫回收着的副窗时，开场和它那句拼成同一轮（C-001）', async t => {
  const dir = directory(t);
  const workspaces = [{ id: 'seat', displayName: 'Fixture Mouse', workDir: dir,
    homeIdentity: { id: 'mouse-a', aliases: [] } }];
  const raw = [
    { id: 'main', displayName: 'Main' },
    { id: 'side', displayName: 'Side', homeIdentity: { id: 'mouse-a-s2', aliases: [] },
      side: { parent: 'main', parentThread: 'topic', branch: 'topic-side', collected: true } },
    { id: 'awake', displayName: 'Awake', homeIdentity: { id: 'mouse-a-s3', aliases: [] },
      side: { parent: 'main', parentThread: 'awake-topic', branch: 'topic-awake', collected: false } },
  ].map(row => ({ transport: 'local', runner: 'exec', exec: { command: '/bin/true' },
    workspace: 'seat', workDir: dir, ...row }));
  assert.deepEqual(validateAgents(raw, workspaces).errors, []);
  const windows = raw.map(row => normalizeAgent(row, workspaces));
  const { sendResumeRound } = require('../src/lib/resume-round');
  const { createSideResume } = require('../src/lib/side-resume');
  const { createWindowOpening } = require('../src/lib/window-opening');
  const { createSideQueue } = require('../src/lib/side-queue');
  const sent = [], resumed = [];
  const manager = { get: id => windows.find(row => row.id === id) || null, list: () => windows,
    async sendBackgroundMessage(id, text, options) { sent.push({ id, text }); options.onStart?.(); } };
  const rosterStore = { roster: windows, workspaces };
  const threads = {
    async getThread(name) { return { name, kind: 'main', project: 'fixture' }; },
    async branchFor() { return { name: 'topic-side' }; },
    async writeHolder() {},
  };
  t.mock.method(require('../src/lib/side-briefing'), 'resumeOrdersMessage', () => '你回来了。');
  const sides = { threads, ...createSideResume({ manager, rosterStore, threads, collecting: new Set(),
    sideCfgOf: manager.get, commitSide: (id, mutate) => {
      resumed.push(id);
      const index = windows.findIndex(row => row.id === id);
      windows[index] = mutate(windows[index]);
    }, briefingContext: async () => ({ orders: [] }), sendFirst: () => assert.fail('no standalone opening'),
    isIdleNow: () => false, armIdle: () => {}, say: () => {},
  }) };
  const openings = createWindowOpening({ manager, rosterStore, sides, homeBridge: {} });
  const queue = createSideQueue({ sides, openings, rosterStore });
  openings.setQueue(queue);
  const delivery = new HomeDelivery({ manager, directory: dir, kind: 'mousecrew', connected: () => true, say() {} });
  delivery.sideRouter = createSideDispatch({ openings, rosterStore, threads, queue });
  const signal = { kind: 'heartbeat', read: () => ({ now: 0, expiresAt: 1000 }) };
  const prepared = await delivery.prepareWindow('side', '[心跳] 该干活了', signal);
  assert.deepEqual(resumed, ['side'], '收着的那扇先接回');
  assert.equal(prepared.id, 'side');
  assert.equal(prepared.text, '[心跳] 该干活了');
  await sendResumeRound(manager, manager.get(prepared.id), prepared.text, { showReply: true });
  assert.deepEqual(sent, [{ id: 'side', text: '你回来了。\n\n[心跳] 该干活了' }]);
  assert.deepEqual(await delivery.prepareWindow('awake', '[拍醒·她] 起来', { ...signal, kind: 'wake' }), { id: 'awake', text: '[拍醒·她] 起来' },
    '醒着的窗口照旧，一句话不看接回');
  assert.deepEqual(resumed, ['side']);
});

test('home receives through HTTP, batches only consecutive room groups, keeps DM order and settles on runtime start', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  const busy = m.instance.runtime('one').send('busy fixture');
  const h = await bridge(t, dir, fake, m);
  const deliveries = []; m.instance.on('delivery', event => deliveries.push(event));
  for (const content of ['group-first', 'group-second', 'group-third']) fake.send(group(content));
  await until(() => h.pending().length === 3);
  fake.send(dm()); await until(() => h.pending().length === 4);
  fake.send(group('after-private')); fake.send(group('lounge-last', { room: 'group-lounge' }));
  await until(() => h.pending().length === 6);
  assert.equal(m.procs.length, 1); assert.equal(fake.acknowledgements.length, 0);
  assertPrivateFile(path.join(dir, 'home-pending.json'), () => assert.equal(fs.statSync(path.join(dir, 'home-pending.json')).mode & 0o777, 0o600));
  m.procs[0].finish(); await busy;
  await until(() => m.procs.length === 2);
  const batch = m.procs[1].written;
  assert.ok(batch.startsWith('[工单群] 【idle 合批：3 条待投消息 → 1 次注入】'));
  assert.ok(batch.indexOf('group-first') < batch.indexOf('group-third'));
  assert.ok(!batch.includes('private fixture')); assert.equal(h.pending().length, 3);
  assert.equal(fake.acknowledgements.length, 0); assert.equal(deliveries.length, 1);
  m.procs[1].finish(); await until(() => m.procs.length === 3 && fake.acknowledgements.length === 1);
  assert.ok(m.procs[2].written.startsWith('[私聊]'));
  assert.deepEqual(fake.acknowledgements, [{ dmId: 'private-one', status: 'delivered' }]);
  assert.equal(deliveries.length, 1);
  m.procs[2].finish(); await until(() => m.procs.length === 4);
  assert.ok(m.procs[3].written.includes('after-private')); assert.ok(!m.procs[3].written.includes('lounge-last'));
  m.procs[3].finish(); await until(() => m.procs.length === 5);
  assert.ok(m.procs[4].written.startsWith('[闲聊群]'));
  assert.equal(h.pending().length, 0);
  const exposed = JSON.stringify([h.logbook.query({ limit: 200 }), h.instance.status()]);
  assert.ok(!exposed.includes('group-first')); assert.ok(!exposed.includes('private fixture')); assert.ok(!exposed.includes(token));
  assert.ok(fake.requests.every(request => request.authorized));
  assert.ok(fake.presence.every(report => Object.keys(report.agents).join() === 'kimi'));
});

test('a mousecrew home tells the mouse its private reply goes home by itself, and the group heading stays 工单群', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  const h = await bridge(t, dir, fake, m, { kind: 'mousecrew', replyHints: { dm: 'sample-reply --as {as}' } });
  fake.send(dm());
  await until(() => m.procs.length === 1 && m.procs[0].written.includes('private fixture'));
  const written = m.procs[0].written;
  assert.ok(written.startsWith('[私聊] fixture-sender'));
  assert.ok(written.includes('——回复：你这一轮最后的回复会自动回到家里这段私聊，不用另外发'));
  assert.ok(!written.includes('sample-reply')); assert.ok(!written.includes('/tmp/reply-'));
  m.procs[0].finish();
  await until(() => h.pending().length === 0);
  fake.send(group('group-after-home'));
  await until(() => m.procs.length === 2 && m.procs[1].written.includes('group-after-home'));
  assert.ok(m.procs[1].written.startsWith('[工单群] 【idle 合批：1 条待投消息 → 1 次注入】'));
  for (const hint of [undefined, 'sample-reply --name {name} --as {as}']) {
    const externalDir = directory(t), externalHome = await home(t), externalMouse = manager(t, externalDir);
    await bridge(t, externalDir, externalHome, externalMouse, { replyHints: hint ? { dm: hint } : {} });
    externalHome.send(dm());
    await until(() => externalMouse.procs.length === 1 && externalMouse.procs[0].written.includes('private fixture'));
    const message = externalMouse.procs[0].written;
    if (hint) assert.ok(message.includes('——回复：sample-reply --name kimi --as kimi'));
    else assert.ok(message.includes('[私聊] fixture-sender\n──────── 以下是 fixture-sender 说的话'));
    externalMouse.procs[0].finish();
  }
});

test('receive requires the Inbox role split instead of treating legacy targets as mouse targets', t => {
  const dir = directory(t);
  const delivery = new HomeDelivery({ manager: {
      get: id => id === 'one' ? homeWindow() : null, runtime: () => null, status: () => ({}),
    }, directory: dir, connected: () => false, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  t.after(() => delivery.destroy());
  assert.throws(() => delivery.receive({ kind: 'group', targets: ['one'], message: {
    sender: 'human', content: 'legacy', room: 'group-dev', attachments: [],
  } }), TypeError);
  assert.deepEqual(delivery.queue.state.pending, []);
});

test('a listed home-group sender interjects with the reminder and settles only after delivery', async t => {
  const h = interjectionFixture(t, { senders: ['listed-sender'], fallbackMinutes: 10 });
  h.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: 'change this now', room: 'group-dev', attachments: [],
  } });
  h.delivery.tick();
  await until(() => h.calls.length === 1 && h.delivery.queue.pending('one').length === 0);
  assert.ok(h.calls[0].message.startsWith('【插进来的群消息】看完接着做你手上的事；'));
  assert.ok(h.calls[0].message.includes('change this now'));
  assert.equal(h.calls[0].options.source, 'home-group');
  assert.equal(h.logs.filter(row => row.meta.kind === 'home-interjection').length, 1);
  assert.equal(JSON.parse(h.logs.at(-1).text).mode, 'sender-list');
});

test('a listed sender is not blocked by an earlier unready message from the same room', async t => {
  const h = interjectionFixture(t, { senders: ['listed-sender'], fallbackMinutes: 10 });
  h.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'system', content: 'earlier system message', room: 'group-dev', attachments: [],
  } });
  h.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: 'listed message', room: 'group-dev', attachments: [],
  } });
  h.delivery.tick();
  await until(() => h.calls.length === 1 && h.delivery.queue.pending('one').length === 0);
  assert.ok(h.calls[0].message.indexOf('earlier system message') < h.calls[0].message.indexOf('listed message'));
  assert.equal(JSON.parse(h.logs.at(-1).text).count, 2);
});

test('a pending ordinary delivery does not block a later listed group interjection', async t => {
  const dir = directory(t), calls = [], logs = [];
  const status = {
    one: { state: 'busy', runner: 'pi', processAlive: true, queueLength: 0,
      turn: { startedAt: '2026-10-19T12:00:00.000Z' } },
  };
  let backgroundOptions = null;
  let releaseBackground;
  const background = new Promise(resolve => { releaseBackground = resolve; });
  const runtime = {
    canInterject: () => true,
    interject(message, options) {
      calls.push({ message, options });
      options.onInterjectionStatus('delivered');
      return Promise.resolve({ delivered: true });
    },
  };
  const manager = Object.assign(new EventEmitter(), {
    get: () => homeWindow(),
    list: () => [manager.get('one')],
    status: () => status,
    runtime: () => runtime,
    sendBackgroundMessage: (_windowId, _message, options) => {
      backgroundOptions = options;
      return background;
    },
  });
  const groupSettings = new HomeGroupSettings(dir);
  groupSettings.update('home', { senders: ['listed-sender'], fallbackMinutes: 10 });
  const delivery = new HomeDelivery({ manager, directory: dir, groupSettings,
    dmSent: new HomeDmSent(dir, () => {}),
    connected: () => true, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: (_level, text, meta) => logs.push({ text, meta }) });
  delivery.start();
  t.after(() => { delivery.destroy(); releaseBackground({ skipped: true }); });

  delivery.receive({ kind: 'dm', ...targetFields(['one']), message: {
    sender: 'private-sender', content: 'ordinary work', dmId: 'ordinary-one', attachments: [],
  } });
  delivery.queue.pending('one')[0].queuedAt = new Date(Date.now() - 10 * 60 * 1000 - 1).toISOString();
  delivery.tick();
  await until(() => backgroundOptions !== null);

  delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: 'interrupt now', room: 'group-dev', attachments: [],
  } });
  delivery.tick();
  await until(() => calls.length === 1);
  assert.ok(calls[0].message.includes('interrupt now'));
  assert.equal(delivery.queue.pending('one').length, 1, 'the ordinary reservation stays pending until onStart');
  assert.equal(logs.filter(row => row.meta.kind === 'home-interjection').length, 1);

  backgroundOptions.onStart();
  releaseBackground({});
  await until(() => delivery.queue.pending('one').length === 0);
});

test('an unlisted home-group sender uses queued age across visible rounds', async t => {
  const waiting = interjectionFixture(t, { senders: [], fallbackMinutes: 1 });
  waiting.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'system', content: 'not due yet', room: 'group-dev', attachments: [],
  } });
  waiting.delivery.tick();
  await sleep(20);
  assert.equal(waiting.calls.length, 0);
  assert.equal(waiting.delivery.queue.pending('one').length, 1);

  const h = interjectionFixture(t, { senders: [], fallbackMinutes: 1 });
  h.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'system', content: 'fallback message', room: 'group-dev', attachments: [],
  } });
  const item = h.delivery.queue.pending('one')[0];
  assert.equal(Object.hasOwn(item, 'round'), false);
  item.queuedAt = new Date(Date.now() - 60_001).toISOString();
  h.status.one.turn.startedAt = '2026-10-19T12:01:00.000Z';
  h.delivery.tick();
  await until(() => h.calls.length === 1 && h.delivery.queue.pending('one').length === 0);
  assert.equal(JSON.parse(h.logs.at(-1).text).mode, 'fallback');
});

test('a refused home-group interjection keeps the durable item pending', async t => {
  const h = interjectionFixture(t, { senders: ['listed-sender'], fallbackMinutes: null }, {
    interject: () => null,
  });
  h.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: 'keep pending', room: 'group-dev', attachments: [],
  } });
  h.delivery.tick();
  await sleep(20);
  assert.equal(h.calls.length, 1);
  assert.equal(h.delivery.queue.pending('one').length, 1);
});

test('a delivered home-group interjection files one delivery event per batch', async t => {
  const h = interjectionFixture(t, { senders: ['listed-sender'], fallbackMinutes: 10 });
  const deliveries = [];
  h.manager.on('delivery', event => deliveries.push(event));
  h.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: 'first in batch', room: 'group-dev', attachments: [],
  } });
  h.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: 'second in batch', room: 'group-dev', attachments: [],
  } });
  h.delivery.tick();
  await until(() => h.calls.length === 1 && h.delivery.queue.pending('one').length === 0);
  assert.equal(deliveries.length, 1, 'a batch of interjected group messages files one row');
  assert.equal(deliveries[0].agent, 'one');
  assert.equal(deliveries[0].delivery, 'group');
});

test('an undelivered home-group interjection files no delivery event', async t => {
  const h = interjectionFixture(t, { senders: ['listed-sender'], fallbackMinutes: 10 }, {
    interject(message, options) {
      options.onInterjectionStatus('undelivered');
      return Promise.resolve({ text: '', interjected: true, delivered: false, status: 'undelivered' });
    },
  });
  const deliveries = [];
  h.manager.on('delivery', event => deliveries.push(event));
  h.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: 'never arrived', room: 'group-dev', attachments: [],
  } });
  h.delivery.tick();
  await sleep(20);
  assert.equal(h.calls.length, 1);
  assert.equal(deliveries.length, 0);
  assert.equal(h.delivery.queue.pending('one').length, 1);
});

test('a delivered interjection reports its local session to the delivery event', async t => {
  const h = interjectionFixture(t, { senders: ['listed-sender'], fallbackMinutes: 10 }, {
    interject(message, options) {
      options.onInterjectionStart('session-interjected');
      options.onInterjectionStatus('delivered', 'session-interjected');
      return Promise.resolve({ text: '', interjected: true, delivered: true, localSessionId: 'session-interjected' });
    },
  });
  const deliveries = [];
  h.manager.on('delivery', event => deliveries.push(event));
  h.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: 'session check', room: 'group-dev', attachments: [],
  } });
  h.delivery.tick();
  await until(() => deliveries.length === 1);
  assert.equal(deliveries[0].localSessionId, 'session-interjected');
});

test('a disappeared home-group process leaves the durable item pending', async t => {
  const h = interjectionFixture(t, { senders: ['listed-sender'], fallbackMinutes: null });
  h.status.one.processAlive = false;
  h.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: 'process disappeared', room: 'group-dev', attachments: [],
  } });
  h.delivery.tick();
  await sleep(20);
  assert.equal(h.calls.length, 0);
  assert.equal(h.delivery.queue.pending('one').length, 1);
});

// Delivery into a busy window: a group batch interjects (claude or pi); a DM
// from home always waits the turn out and rides the background dm:home round
// after — the running turn's reply follows its own caller and could never
// reach home (C-005).
function homeDeliveryFixture(t, { runner = 'claude', canInterject = true,
  interject = null } = {}) {
  const dir = directory(t);
  const calls = [], posts = [], dmStarts = [], groupInterjects = [], deliveries = [], logs = [];
  const status = {
    one: { state: 'busy', runner, processAlive: true, queueLength: 0,
      turn: { startedAt: '2026-10-19T12:00:00.000Z' } },
  };
  const runtime = {
    canInterject: opts => {
      calls.push({ canInterject: opts });
      return canInterject;
    },
    interject: interject || ((message, options) => {
      calls.push({ message, options });
      options.onInterjectionStatus('delivered');
      return Promise.resolve({ delivered: true });
    }),
  };
  const manager = Object.assign(new EventEmitter(), {
    get: () => homeWindow('one', 'kimi', 'kimi', { runner }),
    list: () => [manager.get('one')],
    status: () => status,
    runtime: () => runtime,
    sendBackgroundMessage: (id, message, options) => {
      calls.push({ background: { id, message, options } });
      options.onStart?.();
      return Promise.resolve({ text: '后台那轮的回话' });
    },
  });
  const delivery = new HomeDelivery({ manager, directory: dir,
    dmSent: new HomeDmSent(dir, () => {}), groupSettings: new HomeGroupSettings(dir),
    connected: () => true, get: async () => ({}), download: async () => Buffer.from(''),
    post: async (endpoint, body) => { posts.push({ endpoint, body }); return {}; },
    say: (_level, text, meta) => logs.push({ text, meta }),
    onDmStart: target => dmStarts.push(target),
    onGroupInterject: (windowId, roles) => groupInterjects.push({ windowId, roles }) });
  delivery.start();
  t.after(() => delivery.destroy());
  manager.on('delivery', event => deliveries.push(event));
  return { delivery, calls, posts, dmStarts, groupInterjects, deliveries, logs, status };
}

test('a group interjection hands its batch roles to its own followup turn only, Claude or Pi; one taken mid-turn hands nothing', async t => {
  // 续轮里收下的（runtime 递 followup 旗）⇒ 这批 role 交给回话那块排队
  const followupCalls = [];
  const claude = homeDeliveryFixture(t, { runner: 'claude', interject(message, options) {
    followupCalls.push({ message, options });
    options.onInterjectionStatus('delivered', undefined, true);
    return Promise.resolve({ delivered: true, followup: true });
  } });
  claude.delivery.decision.groupSettings.update('home', { senders: ['listed-sender'], fallbackMinutes: 10 });
  claude.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: '插一句', room: 'group-dev', attachments: [], role: 'user' } });
  claude.delivery.tick();
  await until(() => followupCalls.length === 1);
  assert.deepEqual(claude.groupInterjects, [{ windowId: 'one', roles: ['user'] }],
    'claude 续轮的记号按插进来那批的 role');
  assert.equal(followupCalls[0].options.caller, 'group:bridge', '群那批照旧');
  assert.ok(followupCalls[0].message.startsWith('【插进来的群消息】'));

  // 当轮中途收下的（不带旗）⇒ 不起续轮，什么记号也不留（留了会被下一批的续轮拿错）
  const midTurn = homeDeliveryFixture(t, { runner: 'claude' });
  midTurn.delivery.decision.groupSettings.update('home', { senders: ['listed-sender'], fallbackMinutes: 10 });
  midTurn.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: '当轮就收下的一句', room: 'group-dev', attachments: [], role: 'assistant' } });
  midTurn.delivery.tick();
  await until(() => midTurn.deliveries.length === 1, '中途收下也算开始');
  assert.ok(midTurn.calls.some(call => call.options), '插话本身发生了');
  assert.deepEqual(midTurn.groupInterjects, [], '中途收下不交 role');

  const pi = homeDeliveryFixture(t, { runner: 'pi' });
  pi.delivery.decision.groupSettings.update('home', { senders: ['listed-sender'], fallbackMinutes: 10 });
  pi.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: '插一句', room: 'group-dev', attachments: [], role: 'user' } });
  pi.delivery.tick();
  await until(() => pi.calls.some(call => call.options));
  assert.deepEqual(pi.groupInterjects, [], 'pi 当轮收下的，不交 role');

  // pi 收尾以后才收下、后台给它开了自己那一轮（runtime 递 followup 旗）⇒ 跟 Claude 续轮一样交 role
  const piFollowupCalls = [];
  const piLate = homeDeliveryFixture(t, { runner: 'pi', interject(message, options) {
    piFollowupCalls.push({ message, options });
    options.onInterjectionStatus('delivered', undefined, true);
    return Promise.resolve({ delivered: true, followup: true });
  } });
  piLate.delivery.decision.groupSettings.update('home', { senders: ['listed-sender'], fallbackMinutes: 10 });
  piLate.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: '轮尾插一句', room: 'group-dev', attachments: [], role: 'assistant' } });
  piLate.delivery.tick();
  await until(() => piFollowupCalls.length === 1);
  assert.deepEqual(piLate.groupInterjects, [{ windowId: 'one', roles: ['assistant'] }],
    'pi 自己那一轮的记号按插进来那批的 role');
});

test('a followup that lands after the window became remote with an outside brain name hands nothing and does not fail', async t => {
  // 插话发出去以后、回调到之前，这一行被改成了远端、脑子名字不在表里（配置门放行的合法输入）：
  // 回调重新取 cfg 时先认 local，不拿这个名字去问本机能力表
  let fixture = null;
  const followupCalls = [];
  fixture = homeDeliveryFixture(t, { runner: 'claude', interject(message, options) {
    followupCalls.push({ message, options });
    const local = fixture.delivery.manager.get('one');
    fixture.delivery.manager.get = () => ({ ...local, transport: 'remote', runner: 'outside-brain' });
    options.onInterjectionStatus('delivered', undefined, true);
    return Promise.resolve({ delivered: true, followup: true });
  } });
  fixture.delivery.decision.groupSettings.update('home', { senders: ['listed-sender'], fallbackMinutes: 10 });
  fixture.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: '插一句', room: 'group-dev', attachments: [], role: 'user' } });
  fixture.delivery.tick();
  await until(() => fixture.deliveries.length === 1);
  assert.equal(followupCalls.length, 1);
  assert.deepEqual(fixture.groupInterjects, [], '远端那一行不交 role');
  assert.deepEqual(fixture.logs.filter(entry => String(entry.text).includes('失败')), [], '回调不报失败');
});

test('a home DM waits out a busy turn whatever the runner, then rides the background dm:home round with one start receipt', async t => {
  // C-005：家来的私聊在鼠忙时一律等这一轮完（claude、pi 一样）——插进在跑的
  // 一轮会被中途收下、不起续轮，回话跟原轮的 caller 走，家里永远等不到。
  for (const runner of ['claude', 'pi']) {
    const h = homeDeliveryFixture(t, { runner });
    h.delivery.receive({ kind: 'dm', ...targetFields(['one']), message: {
      dmId: `dm-${runner}-waits`, sender: 'human', content: `${runner} 忙时等这轮完` } });
    h.delivery.tick();
    await sleep(20);
    assert.equal(h.calls.filter(call => call.options).length, 0,
      `${runner} 忙时私聊不当场插`);
    assert.equal(h.calls.filter(call => call.canInterject).length, 0,
      `${runner} 私聊不问插话就绪`);
    assert.equal(h.delivery.queue.pending('one').length, 1, '待递保留');

    h.status.one = { state: 'idle', runner, processAlive: true, queueLength: 0 };
    h.delivery.tick();
    await until(() => h.calls.some(call => call.background), `${runner} 这轮完以后起后台轮`);
    const round = h.calls.find(call => call.background).background;
    assert.equal(round.options.caller, 'dm:home', '后台那轮照 dm:home 起');
    assert.deepEqual(h.dmStarts, ['kimi'], '开始时回执一次');
    await until(() => h.posts.length === 1, 'ack 送回家');
    assert.deepEqual(h.posts[0], { endpoint: '/api/dm/kimi/ack',
      body: { dmId: `dm-${runner}-waits`, status: 'delivered' } });
  }
});

test('HomeDelivery records a real DM onStart through the HomeBridge heartbeat owner', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  const busy = m.instance.runtime('one').send('busy fixture');
  const stateFile = path.join(dir, 'home-heartbeat-state.json');
  const h = await bridge(t, dir, fake, m, {
    heartbeatConfig: {
      enabled: true, schedule: { kimi: [] }, template: '{sinceDm}', stateFile,
    },
  });
  fake.send(dm('dm-heartbeat')); await until(() => h.pending().length === 1);
  assert.equal(fs.existsSync(stateFile), false);
  m.procs[0].finish(); await busy;
  await until(() => fs.existsSync(stateFile)
    && JSON.parse(fs.readFileSync(stateFile, 'utf8')).lastDm.kimi);
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).lastDm.kimi !== undefined, true);
});

test('home DM names use configured names, event display names, raw ids and an unknown marker without guessing a person', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  await bridge(t, dir, fake, m, { senderNames: { 'fixture-sender': 'Configured Name' } });
  const cases = [
    { sender: 'fixture-sender', displayName: 'Ignored Event Name', expected: 'Configured Name' },
    { sender: 'other-sender', displayName: 'Event Name', expected: 'Event Name' },
    { sender: 'raw-sender', expected: 'raw-sender' },
    { sender: '', expected: '?' },
    { sender: 'constructor', expected: 'constructor' },
  ];
  for (const [index, value] of cases.entries()) {
    fake.send({ ...dm(`name-${index}`), ...value });
    await until(() => m.procs.length === index + 1);
    assert.ok(m.procs[index].written.startsWith(`[私聊] ${value.expected}\n──────── 以下是 ${value.expected} 说的话 ────────\n`));
    m.procs[index].finish();
  }
});

test('home backlog survives restart after runtime enqueue but before onStart, and started DM never returns', async t => {
  const dir = directory(t), fake = await home(t), first = manager(t, dir);
  const hold = first.instance.runtime('one').send('busy fixture').catch(() => {});
  const h = await bridge(t, dir, fake, first);
  fake.pending.push(dm()); fake.send(dm()); await until(() => h.pending().length === 1);
  const later = Date.now() + 600001; t.mock.method(Date, 'now', () => later);
  await until(() => first.instance.status().one.queueLength === 1);
  assert.equal(h.pending().length, 1); assert.equal(fake.acknowledgements.length, 0);
  h.instance.destroy(); first.instance.destroyAll(); first.procs[0].finish(); await hold;
  const second = manager(t, dir), resumed = await bridge(t, dir, fake, second);
  await until(() => second.procs.length === 1 && fake.acknowledgements.length === 1);
  assert.ok(second.procs[0].written.includes('private fixture'));
  assert.equal(resumed.pending().length, 0);
  resumed.instance.destroy(); second.procs[0].finish(); second.instance.destroyAll();
  const third = manager(t, dir), restarted = await bridge(t, dir, fake, third);
  const reads = fake.requests.filter(req => req.path === '/api/dm/pending').length;
  await until(() => fake.requests.filter(req => req.path === '/api/dm/pending').length > reads + 1);
  assert.equal(third.procs.length, 0); assert.equal(restarted.pending().length, 0);
});

test('a failed background onStart backs off only that window until it starts successfully', async t => {
  const dir = directory(t);
  const windows = ['one', 'two'].map(id => homeWindow(id, id));
  const status = Object.fromEntries(windows.map(({ id }) => [id, { state: 'idle', queueLength: 0 }]));
  const attempts = [];
  let elapsed = 0, fail = true;
  const epoch = Date.now();
  t.mock.method(Date, 'now', () => epoch + elapsed);
  const delivery = new HomeDelivery({ directory: dir, connected: () => true, say: () => {},
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''),
    manager: {
      get: id => windows.find(window => window.id === id), status: () => status,
      async sendBackgroundMessage(id, _message, options) {
        attempts.push([id, elapsed]);
        options.onStart();
      },
    } });
  t.after(() => delivery.destroy());
  const started = delivery.queue.started.bind(delivery.queue);
  t.mock.method(delivery.queue, 'started', ids => {
    if (fail && delivery.queue.pending('one').some(item => ids.includes(item.id))) throw new Error('home_queue_write_failed');
    started(ids);
  });
  const receive = (id, content) => delivery.receive({ kind: 'group', message: { room: 'group-dev', content }, windowTargets: [id] });
  const tick = async ms => {
    elapsed = ms;
    delivery.tick();
    await new Promise(resolve => setImmediate(resolve));
  };
  delivery.start();
  receive('one', 'retry me');
  receive('two', 'deliver now');
  for (let ms = 0; ms <= 181000; ms += 1000) await tick(ms);
  assert.deepEqual(attempts.filter(([id]) => id === 'two'), [['two', 0]]);
  assert.deepEqual(attempts.filter(([id]) => id === 'one').map(([, ms]) => ms), [0, 2000, 6000, 14000, 30000, 62000, 122000]);
  assert.equal(delivery.queue.pending('one').length, 1);
  fail = false;
  await tick(182000);
  assert.deepEqual(attempts.at(-1), ['one', 182000]);
  assert.equal(delivery.queue.pending('one').length, 0);
  fail = true;
  receive('one', 'new failure');
  await tick(183000);
  await tick(184000);
  await tick(185000);
  assert.deepEqual(attempts.slice(-2), [['one', 183000], ['one', 185000]]);
});

test('home capacity expires an already queued DM and runtime freshness prevents its later delivery', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  const starts = [];
  m.instance.on('log', event => { if (event.kind === 'turn-start' && event.source === 'background') starts.push(event); });
  const busy = m.instance.runtime('one').send('busy fixture');
  const h = await bridge(t, dir, fake, m);
  fake.send(dm('evicted-private', 'must-not-deliver')); await until(() => h.pending().length === 1);
  const later = Date.now() + 600001; t.mock.method(Date, 'now', () => later);
  await until(() => m.instance.status().one.queueLength === 1);
  for (let i = 0; i < 200; i++) fake.send(group(`capacity-${i}`));
  await until(() => h.instance.status().received === 201 && fake.acknowledgements.length === 1);
  assert.equal(h.pending().length, 200);
  assert.deepEqual(fake.acknowledgements, [{ dmId: 'evicted-private', status: 'expired' }]);
  m.procs[0].finish(); await busy;
  await until(() => m.procs.length === 2);
  assert.ok(!m.procs[1].written.includes('must-not-deliver'));
  assert.ok(m.procs[1].written.startsWith('[工单群]'));
  assert.equal(m.procs.length, 2);
  assert.equal(starts.length, 1, 'expired work must not create a phantom started turn');
});

test('home stale group batch is wholly skipped and remaining entries regroup in original order', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  const busy = m.instance.runtime('one').send('busy fixture');
  const h = await bridge(t, dir, fake, m);
  fake.send(group('drop-me')); fake.send(group('keep-me'));
  await until(() => h.pending().length === 2);
  const later = Date.now() + 600001; t.mock.method(Date, 'now', () => later);
  await until(() => m.instance.status().one.queueLength === 1);
  for (let i = 0; i < 199; i++) fake.send(group(`new-${i}`));
  await until(() => h.instance.status().received === 201);
  m.procs[0].finish(); await busy; await until(() => m.procs.length === 2);
  assert.ok(!m.procs[1].written.includes('drop-me'));
  assert.ok(m.procs[1].written.includes('keep-me'));
});

test('home acknowledgements retry without repeating a started turn or leaking private body', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  fake.failAck = true;
  const h = await bridge(t, dir, fake, m);
  fake.pending.push(dm()); fake.send(dm());
  await until(() => fake.requests.filter(req => req.path.endsWith('/ack')).length >= 3);
  assert.equal(m.procs.length, 1); assert.equal(h.pending().length, 0);
  assert.equal(new HomeQueue(dir).receipts().length, 1);
  assert.equal(h.logbook.query({ q: '私聊回执失败' }).entries.length, 1);
  h.instance.destroy(); m.procs[0].finish(); m.instance.destroyAll();
  fake.failAck = false;
  const next = manager(t, dir); await bridge(t, dir, fake, next);
  await until(() => fake.acknowledgements.length >= 1 && new HomeQueue(dir).receipts().length === 0);
  assert.ok(fake.acknowledgements.every(receipt => receipt.dmId === 'private-one' && receipt.status === 'delivered'));
  assert.equal(next.procs.length, 0); assert.equal(new HomeQueue(dir).receipts().length, 0);
});

test('home shutdown cancels an in-flight receipt without logging after the logbook closes', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  fake.holdAck = true;
  const h = await bridge(t, dir, fake, m);
  fake.send(dm());
  await until(() => fake.requests.some(request => request.path.endsWith('/ack')));
  h.instance.destroy(); h.logbook.close();
  await until(() => !h.instance.delivery.acking);
  assert.equal(new HomeQueue(dir).receipts().length, 1);
});

test('home error, unknown, missing and unclaimed windows retain pending; busy states wait and idle empty delivers', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  let status = { state: 'error', queueLength: 0 };
  t.mock.method(m.instance, 'status', () => ({ one: status }));
  const h = await bridge(t, dir, fake, m);
  fake.send(group('state fixture')); await until(() => h.pending().length === 1);
  for (const state of ['error', 'unknown', 'busy', 'starting', 'waiting_approval', 'idle']) {
    status = { state, queueLength: state === 'idle' ? 1 : 0 };
    h.instance.delivery.tick(); await sleep(15);
    assert.equal(m.procs.length, 0); assert.equal(h.pending().length, 1);
  }
  const realGet = m.instance.get.bind(m.instance);
  t.mock.method(m.instance, 'get', () => null);
  status = undefined; h.instance.delivery.tick(); await sleep(15);
  assert.equal(h.pending().length, 1);
  t.mock.method(m.instance, 'get', id => ({ ...realGet(id), homeIdentity: undefined }));
  status = { state: 'idle', queueLength: 0 }; h.instance.delivery.tick(); await sleep(15);
  assert.equal(m.procs.length, 0);
  t.mock.method(m.instance, 'get', realGet);
  h.instance.delivery.tick(); await until(() => m.procs.length === 1);
  assert.equal(h.pending().length, 0);
});

test('home revoking ownership skips runtime-queued work and freshness lookup errors fail closed', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  const busy = m.instance.runtime('one').send('busy fixture');
  const h = await bridge(t, dir, fake, m);
  fake.send(dm()); await until(() => h.pending().length === 1);
  const later = Date.now() + 600001; t.mock.method(Date, 'now', () => later);
  await until(() => m.instance.status().one.queueLength === 1);
  const original = m.instance.get.bind(m.instance);
  t.mock.method(m.instance, 'get', () => { throw new Error('fixture-read-error'); });
  assert.deepEqual(m.instance.runtime('one').queue[0].opts.freshness(), { skip: true, reason: 'home_batch_invalid' });
  t.mock.method(m.instance, 'get', id => ({ ...original(id), homeIdentity: undefined }));
  m.procs[0].finish(); await busy;
  assert.equal(m.procs.length, 1); assert.equal(h.pending().length, 1); assert.equal(fake.acknowledgements.length, 0);
  t.mock.method(m.instance, 'get', original);
});

test('home disconnection keeps pending until reconnect and never delivers or acknowledges while offline', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  const busy = m.instance.runtime('one').send('busy fixture');
  const h = await bridge(t, dir, fake, m);
  fake.send(dm()); await until(() => h.pending().length === 1);
  fake.offline = true;
  for (const clients of fake.streams.values()) for (const response of clients) response.end();
  await until(() => !h.instance.status().connected);
  m.procs[0].finish(); await busy;
  const reads = fake.requests.length;
  await until(() => fake.requests.length >= reads + 2);
  assert.equal(m.procs.length, 1); assert.equal(h.pending().length, 1); assert.equal(fake.acknowledgements.length, 0);
  fake.offline = false;
  await until(() => h.instance.status().connected && fake.acknowledgements.length === 1);
  assert.equal(m.procs.length, 2); assert.equal(h.pending().length, 0);
});

test('native group attachments follow baseline, reconnect, live pairing and older-page delivery boundaries', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  const bytes = Buffer.from('history and live group attachment');
  fake.groupAttachment = bytes;
  const file = { name: 'proof.txt', type: 'text/plain', path: '/home/group/proof.txt', size: bytes.length };
  const row = (id, text) => ({ id, room: 'group-dev', ts: `fixture-${id}`, content: `@潮 ${text}`,
    metadata: JSON.stringify({ sender: 'fixture-sender', attachments: [file] }) });
  fake.history.push(row(1, 'baseline'));
  fake.olderRows = [row(2, 'older page')];
  const h = await bridge(t, dir, fake, m, { kind: 'mousecrew', group: { room: 'group-dev', name: 'Fixture', members: [] }, timing: { probe: 3000, request: 3000 } });
  await until(() => h.instance.inbox.baselineCount !== null);
  assert.equal(m.procs.length, 0, 'baseline attachment is not delivered');
  assert.equal(h.pending().length, 0);

  fake.offline = true;
  for (const clients of fake.streams.values()) for (const response of clients) response.end();
  await until(() => !h.instance.status().connected);
  fake.history.push(row(3, 'missed while offline'));
  fake.offline = false;
  await until(() => m.procs.length === 1 && m.procs[0].written.includes('本地 '));
  const local = m.procs[0].written.match(/→ 本地 (.+)（用 Read 工具读它）/)[1];
  assert.equal(createHash('sha256').update(fs.readFileSync(local)).digest('hex'), createHash('sha256').update(bytes).digest('hex'));
  assert.equal((m.procs[0].written.match(/missed while offline/g) || []).length, 1);
  const recoveryReads = fake.requests.filter(request => request.path.startsWith('/api/group/history')).length;
  await until(() => fake.requests.filter(request => request.path.startsWith('/api/group/history')).length >= recoveryReads + 2);
  assert.equal(h.pending().length, 0, 'reconnect history is delivered once');
  m.procs[0].finish();

  fake.send(group('both live and history', { attachments: [file] }));
  fake.history.push(row(4, 'both live and history'));
  await until(() => m.procs.length === 2 && m.procs[1].written.includes('本地 '));
  const liveLocal = m.procs[1].written.match(/→ 本地 (.+)（用 Read 工具读它）/)[1];
  assert.equal(createHash('sha256').update(fs.readFileSync(liveLocal)).digest('hex'), createHash('sha256').update(bytes).digest('hex'));
  const reads = fake.requests.filter(request => request.path.startsWith('/api/group/history')).length;
  await until(() => fake.requests.filter(request => request.path.startsWith('/api/group/history')).length >= reads + 2);
  assert.equal(m.procs.length, 2, 'live and history deliver once');
  assert.equal((m.procs[1].written.match(/both live and history/g) || []).length, 1);
  assert.equal(h.pending().length, 0);
  for (let i = 0; i < 300 && !h.instance.status().connected; i++) await sleep(10);
  assert.equal(h.instance.status().connected, true, '桥没连上');
  const page = await h.instance.group.pageOlder('fixturecursor1234');
  assert.equal(page.messages[0].content, '@潮 older page');
  assert.equal(page.messages[0].attachments[0].name, 'proof.txt');
  assert.equal(m.procs.length, 2, 'older page is not delivered');
  assert.equal(h.pending().length, 0);
});

test('home snapshot is fetched at flush, supports configured order families and preserves frozen audit details', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  const busy = m.instance.runtime('one').send('busy fixture');
  const h = await bridge(t, dir, fake, m, { orderPrefixes: fixtures.orderPrefixes });
  const ids = fixtures.orderPrefixes.map(prefix => `${prefix}-900001`);
  fake.send(group(ids.join(' '))); await until(() => h.pending().length === 1);
  assert.equal(fake.requests.filter(req => req.path.startsWith('/api/orders/')).length, 0);
  fake.orderStatus = 'auditing'; m.procs[0].finish(); await busy;
  await until(() => m.procs.length === 2);
  for (const id of ids) assert.ok(m.procs[1].written.includes(`${id}｜auditing｜updated fixture-update｜rev2｜frozen_head fixture-head`));
  assert.equal(fake.requests.filter(req => req.path.startsWith('/api/orders/')).length, 10);
});

test('home with no configured prefixes recognizes no order and performs no order GET', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  await bridge(t, dir, fake, m);
  fake.send(group(`${fixtures.orderPrefixes[0]}-900001`));
  await until(() => m.procs.length === 1);
  assert.ok(m.procs[0].written.includes('未引用可识别工单'));
  assert.equal(fake.requests.filter(request => request.path.startsWith('/api/orders/')).length, 0);
});

test('home configured mechanical notices match the complete transformed source envelope and settle every original entry', async t => {
  t.mock.method(Date, 'now', () => Date.parse(fixtures.capturedAt));
  t.mock.method(Date.prototype, 'toISOString', () => fixtures.capturedAt);
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  const busy = m.instance.runtime('one').send('busy fixture');
  const h = await bridge(t, dir, fake, m, { orderPrefixes: fixtures.orderPrefixes });
  fake.orderStatus = fixtures.mechanical.order.status;
  for (const item of fixtures.mechanical.batch) {
    fake.send({ ...item, type: 'message', order_id: item.orderId, kind: item.orderKind });
  }
  await until(() => h.pending().length === 6);
  m.procs[0].finish(); await busy; await until(() => m.procs.length === 2);
  assert.equal(m.procs[1].written, expectedEnvelopes['group-configured-collapse']);
  assert.equal(h.pending().length, 0);
});

test('home attachment downloads stay authenticated on home, expose local paths, reject external URLs and prune only their directory', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir), h = await bridge(t, dir, fake, m);
  fake.send(dm('images', 'attachment fixture'));
  await until(() => m.procs.length === 1); m.procs[0].finish();
  fake.send({ ...dm('images-two'), attachments: [
    { url: '/uploads/image.png', name: '../evil;cmd.png', mime: 'image/png', size: 13 },
    { url: '/uploads/missing.png', name: 'missing.png' },
    { url: 'https://other.example/image.png', name: 'external.png' },
  ] });
  await until(() => m.procs.length === 2);
  const text = m.procs[1].written;
  const local = text.match(/→ 本地 (.+)（用 Read 工具读它）/)[1];
  assert.equal(fs.readFileSync(local, 'utf8'), 'fixture-image');
  assertPrivateFile(local, () => assert.equal(fs.statSync(local).mode & 0o777, 0o600));
  assert.ok(text.includes('取件失败（HTTP 404）')); assert.ok(text.includes('附件被拒绝（external-url'));
  assert.ok(fake.requests.filter(req => req.path.startsWith('/uploads/')).every(req => req.authorized));
  assert.equal(fake.requests.filter(req => req.path.includes('other.example')).length, 0);
  const attachmentsDir = path.join(dir, 'home-attachments');
  const outside = path.join(dir, 'outside.txt'); fs.writeFileSync(outside, 'keep');
  fs.symlinkSync(outside, path.join(attachmentsDir, 'not-owned-link'));
  fs.utimesSync(local, new Date(0), new Date(0));
  for (let i = 0; i < 201; i++) fs.writeFileSync(path.join(attachmentsDir, `fixture-${i}.png`), 'x');
  h.instance.delivery.attachments.prune();
  assert.ok(!fs.existsSync(local)); assert.equal(fs.readFileSync(outside, 'utf8'), 'keep');
  assert.equal(fs.readdirSync(attachmentsDir).filter(name => fs.lstatSync(path.join(attachmentsDir, name)).isFile()).length, 200);
});

test('home persistence failure does not mark a received message seen before history can recover it', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  t.mock.method(m.instance, 'status', () => ({ one: { state: 'error', queueLength: 0 } }));
  const h = await bridge(t, dir, fake, m);
  const original = fs.renameSync;
  let failed = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!failed && to === path.join(dir, 'home-pending.json')) { failed = true; throw new Error('fixture disk failure'); }
    return original(from, to);
  });
  fake.send(group('recover-after-disk-failure')); await until(() => failed);
  fake.history.push({ ts: 'upstream-unparsed-time', content: '@潮 recover-after-disk-failure', room: 'group-dev', metadata: JSON.stringify({ sender: 'fixture-sender' }) });
  await until(() => h.pending().length === 1);
  assert.equal(h.instance.status().received, 1); assert.equal(m.procs.length, 0);
});

test('a structured to routes like a mention: orderRef still diverts to the side, plain to lands on the front window', async t => {
  const dir = directory(t), fake = await home(t);
  const side = { id: 'two', transport: 'local', runner: 'exec', exec: { command: 'fixture' }, workDir: dir,
    displayName: '潮 · 线',
    homeIdentity: { id: 'kimi-s00000001', aliases: ['潮 · 线'] },
    side: { parent: 'one', branch: 'branch-for-line', parentThread: 'fixture-main-thread', collected: false } };
  const m = manager(t, dir, [side]);
  const h = await bridge(t, dir, fake, m, { orderPrefixes: fixtures.orderPrefixes });
  const { createSideDispatch } = require('../src/lib/side-dispatch');
  const sides = { list: () => m.instance.list().filter((cfg) => cfg.side),
    open: async () => ({ ok: true, id: 'two' }), resume: async () => ({ ok: true }) };
  const rosterStore = { roster: m.instance.list(), workspaces: [{ id: 'seat', homeIdentity: { id: 'kimi' } }] };
  const threads = { orderRow: async () => ({ thread: fake.orderThread }) };
  const queue = { onCollected() {}, queued: () => [] };
  const openings = { open: async () => ({ ok: true, id: 'two' }) };
  h.instance.setSideRouter(createSideDispatch({ openings, rosterStore,
    homeBridge: h.instance, threads, queue }));
  // the server answers: the order hangs on a main thread whose branch is the side's
  fake.orderThread = 'fixture-main-thread';
  fake.threadRow = { name: 'fixture-main-thread' };
  fake.branchRows = [{ name: 'branch-for-line', owner: 'kimi', parent: 'fixture-main-thread' }];
  const delivered = [];
  t.mock.method(m.instance, 'sendBackgroundMessage', (id, message, options) => {
    delivered.push({ id, message });
    options.onStart?.(`fixture-session-${id}`);
    return Promise.resolve({ text: '' });
  });

  fake.send(group('order-with-to', { to: ['kimi'], order_id: 'ABC-1' }));
  await until(() => delivered.some((row) => row.message.includes('order-with-to')));
  assert.equal(delivered.find((row) => row.message.includes('order-with-to')).id, 'two',
    'to: [main identity] + orderRef still diverts onto the side window');

  fake.send(group('plain-to-no-order', { to: ['kimi'] }));
  await until(() => delivered.some((row) => row.message.includes('plain-to-no-order')));
  assert.equal(delivered.find((row) => row.message.includes('plain-to-no-order')).id, 'one',
    'a published main address without orderRef lands on the front window');

  fake.send(group('explicit-side-address', { to: ['kimi-s00000001'] }));
  await until(() => delivered.some((row) => row.message.includes('explicit-side-address')));
  assert.equal(delivered.find((row) => row.message.includes('explicit-side-address')).id, 'two',
    'a published side address stays on that side even while its main exists');
});

test('a diverting message that fails to persist still comes back through history (C-004)', async t => {
  const dir = directory(t), fake = await home(t), m = manager(t, dir);
  t.mock.method(m.instance, 'status', () => ({ one: { state: 'error', queueLength: 0 } }));
  const h = await bridge(t, dir, fake, m);
  // The first live occurrence parks and hits the disk failure; the historical
  // recovery then takes the plain path, proving the failed write was not marked seen.
  let routes = 0;
  h.instance.setSideRouter({ divertMouse: (_record, _id, prepare) => {
    routes += 1;
    if (routes > 1) return false;
    prepare();
    return true;
  } });
  const original = fs.renameSync;
  let failed = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!failed && to === path.join(dir, 'home-pending.json')) { failed = true; throw new Error('fixture disk failure'); }
    return original(from, to);
  });
  fake.send(group('recover-order-message', { order_id: 'APP-1' })); await until(() => failed);
  fake.history.push({ ts: 'upstream-unparsed-time', content: '@潮 recover-order-message', room: 'group-dev',
    metadata: JSON.stringify({ sender: 'fixture-sender', order_id: 'APP-1' }) });
  await until(() => h.pending().length === 1);
  assert.equal(h.instance.status().received, 1); assert.equal(m.procs.length, 0);
});

test('a wash lock keeps an old group pending while a later home DM passes once', async t => {
  const dir = directory(t);
  const calls = [];
  let locked = true;
  const manager = {
    get: () => homeWindow('one', 'mouse-a', 'mouse-a'),
    status: () => ({ one: { state: 'idle', runner: 'pi', processAlive: false,
      queueLength: 0, washLocked: locked } }),
    sendBackgroundMessage: async (id, message, options) => {
      calls.push({ id, message, options });
      options.onStart?.('local-1');
      return { text: '' };
    },
    runtime: () => null,
  };
  const delivery = new HomeDelivery({ manager, directory: dir,
    connected: () => true, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  delivery.envelope = { render: async batch => batch.map(item => item.content).join(' | ') };
  delivery.start();
  t.after(() => delivery.destroy());
  const queuedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  delivery.queue.enqueue([
    { id: 'group-old', kind: 'group', room: 'board', sender: 'system',
      content: 'GROUP FIRST', windowId: 'one', target: 'mouse-a', queuedAt },
    { id: 'dm-later', kind: 'dm', dmId: 'dm-1', sender: 'human',
      content: 'HUMAN DM', windowId: 'one', target: 'mouse-a', queuedAt },
  ]);

  delivery.tick();
  await until(() => calls.length === 1);
  assert.equal(calls[0].message, 'HUMAN DM');
  assert.equal(calls[0].options.caller, 'dm:home');
  assert.deepEqual(delivery.queue.pending('one').map(item => item.id), ['group-old']);

  locked = false;
  delivery.tick();
  await until(() => calls.length === 2);
  assert.equal(calls[1].message, 'GROUP FIRST');
  assert.equal(calls[1].options.caller, 'group:bridge');
  assert.deepEqual(delivery.queue.pending('one'), []);
});

test("a parked diverting item does not block the front window normal messages (C-004)", async t => {
  const dir = directory(t);
  const seen = [];
  const manager = {
    get: (id) => homeWindow(id, 'mouse-a', 'mouse-a'),
    list: () => [manager.get('one')],
    status: () => ({ one: { state: 'idle', queueLength: 0 } }),
    sendBackgroundMessage: (id, message, options) => {
      seen.push(message);
      options.onStart?.('local-1');
      return Promise.resolve({ text: '' });
    },
    runtime: () => null,
  };
  const delivery = new HomeDelivery({ manager, directory: dir,
    connected: () => true, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  // takes order-bearing messages and never resolves; plain ones pass through
  delivery.sideRouter = { divertMouse: (record, _id, prepare) =>
    record.message?.orderRef?.id ? (prepare(), true) : false };
  delivery.envelope = { render: async (batch) => batch.map((i) => i.content).join(' | ') };
  delivery.start();
  t.after(() => delivery.destroy());
  delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'server-bot', content: '@梅鼠 派单', room: 'board-room', orderRef: { id: 'APP-1' }, attachments: [] } });
  delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'human', content: '@梅鼠 人在喊', room: 'board-room', attachments: [] } });
  delivery.tick();
  await until(() => seen.length === 1);
  assert.ok(seen[0].includes('人在喊'), 'the plain message delivers while the order message is parked');
});

// 收到的一批里真有活的几张（orderRef 有 id、kind 不是 dispatcher-*）
// 记进会话索引；派单人看到的那种（dispatcher-）和只是留言的 kind 不记。
test('a batch records work orders and skips dispatcher notices', async t => {
  const dir = directory(t);
  const seen = [];
  const manager = {
    get: (id) => homeWindow(id, 'mouse-a', 'mouse-a'),
    list: () => [manager.get('one')],
    status: () => ({ one: { state: 'idle', queueLength: 0 } }),
    sendBackgroundMessage: (id, message, options) => {
      seen.push(options);
      options.onStart?.('local-1');
      return Promise.resolve({ text: '' });
    },
    runtime: () => null,
    recordOrder: (id, orderId) => seen.push({ recorded: [id, orderId] }),
  };
  const delivery = new HomeDelivery({ manager, directory: dir,
    connected: () => true, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  delivery.sideRouter = { divertMouse: () => false };
  delivery.envelope = { render: async (batch) => batch.map((i) => i.content).join(' | ') };
  delivery.start();
  t.after(() => delivery.destroy());
  delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'server-bot', content: '派下来了', room: 'board-room',
    orderRef: { id: 'APP-1', kind: 'assigned' }, attachments: [] } });
  delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'server-bot', content: '合了你的单', room: 'board-room',
    orderRef: { id: 'APP-2', kind: 'dispatcher-merged' }, attachments: [] } });
  delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'server-bot', content: '进审了', room: 'board-room',
    orderRef: { id: 'APP-3', kind: 'submitted' }, attachments: [] } });
  delivery.tick();
  await until(() => seen.length === 1);
  assert.deepEqual(seen[0].orderRecordIds, ['APP-1', 'APP-3'],
    'assigned/submitted 记、dispatcher-merged 不记');
});

test('receive persists a diverting item on disk while the real router looks it up (C-004)', async t => {
  const dir = directory(t);
  const { createSideDispatch } = require('../src/lib/side-dispatch');
  const roster = [{ ...homeWindow('one', 'mouse-a', 'mouse-a'), displayName: '梅鼠', workspace: 'ws' }];
  let release;
  const gate = new Promise((r) => { release = r; });
  const homeBridge = {};
  const threads = { async orderRow() { await gate; return { thread: null }; } };
  const queue = { onCollected() {}, queued: () => [] };
  const openings = { open: async () => ({ ok: true, id: 's1' }) };
  const router = createSideDispatch({ openings, rosterStore: {
    roster, workspaces: [{ id: 'ws', homeIdentity: { id: 'mouse-a' } }],
  }, homeBridge,
    threads, queue, timeoutMs: 5000, say: () => {} });
  const manager = {
    get: (id) => roster.find((a) => a.id === id),
    list: () => roster,
    status: () => ({ one: { state: 'idle', queueLength: 0 } }),
    sendBackgroundMessage: () => Promise.resolve({ text: '' }),
    runtime: () => null,
  };
  const delivery = new HomeDelivery({ manager, directory: dir,
    connected: () => true, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  delivery.sideRouter = router;
  delivery.start();
  t.after(() => delivery.destroy());
  delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'server-bot', content: '@梅鼠 派单', room: 'board-room', orderRef: { id: 'APP-1' }, attachments: [] } });
  // the row is on disk, parked, while the (gated) lookup is still running
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'home-pending.json'), 'utf8'));
  assert.equal(onDisk.pending.length, 1);
  assert.equal(onDisk.pending[0].diverting, true, 'the parked row carries the flag on disk');
  assert.equal(delivery.queue.pending('one').length, 0, 'parked rows never batch');
  // resolving retargets the parked row: threadless order → settles on 'one'
  release({ id: 'APP-1' });
  await until(() => delivery.queue.pending('one').length === 1);
  assert.equal(delivery.queue.pending('one')[0].diverting, undefined);
  const after = JSON.parse(fs.readFileSync(path.join(dir, 'home-pending.json'), 'utf8'));
  assert.equal(after.pending.length, 1, 'resolution rewrites the parked row, never a second row');
});

test('diverting rows hide from batching, retarget moves them, and a queue reload preserves the park', async t => {
  const dir = directory(t);
  const queue = new HomeQueue(dir);
  const item = { kind: 'group', room: 'board-room', windowId: 'main', target: 'mouse-a',
    sender: 'server-bot', content: '派单', queuedAt: '2026-10-27T10:00:00.000Z', id: 'parked-1', diverting: true };
  queue.enqueue([item, { ...item, id: 'parked-0', queuedAt: '2026-10-27T09:00:00.000Z' }]);
  assert.equal(queue.pending('main').length, 0, 'parked items do not deliver');
  assert.equal(queue.windows().length, 0);
  // the raw file shows the flag — a queued message is inspectable on disk
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'home-pending.json'), 'utf8'));
  assert.equal(onDisk.pending[0].diverting, true);
  const q2 = new HomeQueue(dir);
  assert.equal(q2.pending('main').length, 0, 'a queue reload keeps unresolved rows parked');
  assert.deepEqual(q2.diverting().map(row => row.id), ['parked-0', 'parked-1']);
  assert.equal(q2.diverting()[0].diverting, true);
  assert.equal(queue.retarget('parked-1', 'side-1', 'mouse-a-s1'), true);
  assert.equal(queue.pending('side-1').length, 1);
  assert.equal(queue.pending('side-1')[0].target, 'mouse-a-s1');
});

test('an upgrade-era side DM pending row loads, delivers, and settles to its original server target', async t => {
  const dir = directory(t);
  const file = path.join(dir, 'home-pending.json');
  fs.writeFileSync(file, JSON.stringify({ pending: [{
    id: 'legacy-dm', kind: 'dm', dmId: 'legacy-dm', sender: 'human', content: 'from before upgrade',
    attachments: [], windowId: 'side', target: 'mouse-a-s12345678', queuedAt: new Date().toISOString(),
  }], receipts: [] }));
  const side = homeWindow('side', 'mouse-a-s12345678', 'mouse-a', { side: { collected: false } });
  const sends = [], posts = [];
  const manager = {
    get: id => id === 'side' ? side : null,
    runtime: () => null,
    status: () => ({ side: { state: 'idle', queueLength: 0 } }),
    sendBackgroundMessage(id, message, options) {
      sends.push({ id, message });
      options.onStart();
      return Promise.resolve({});
    },
  };
  const delivery = new HomeDelivery({ manager, directory: dir,
    connected: () => true, get: async () => ({}), post: async route => { posts.push(route); },
    download: async () => Buffer.from(''), say: () => {} });
  delivery.start();
  t.after(() => delivery.destroy());

  delivery.tick();
  await until(() => sends.length === 1 && posts.length === 1);
  assert.equal(sends[0].id, 'side');
  assert.ok(sends[0].message.includes('from before upgrade'));
  assert.equal(posts[0], '/api/dm/mouse-a-s12345678/ack');
});

test('a DM to a mouse with only a collected side resumes it before delivery', async t => {
  const dir = directory(t);
  const { createSideDispatch } = require('../src/lib/side-dispatch');
  const side = homeWindow('side', 'mouse-a-s12345678', 'mouse-a', {
    displayName: '梅鼠 · 线', side: { parent: null, branch: '梅鼠 · 线', parentThread: '线', collected: true },
  });
  const sends = [], posts = [];
  const manager = {
    get: id => id === 'side' ? side : null,
    list: () => [side],
    runtime: () => null,
    status: () => ({ side: { state: 'idle', queueLength: 0 } }),
    sendBackgroundMessage(id, _message, options) {
      sends.push({ id, collected: side.side.collected });
      options.onStart();
      return Promise.resolve({});
    },
  };
  let resumes = 0;
  const router = createSideDispatch({
    openings: { fallbackWindow: () => null, async open() {
      resumes++;
      side.side.collected = false;
      return { ok: true, id: 'side' };
    } },
    rosterStore: { roster: [side], workspaces: [{ id: 'seat', homeIdentity: { id: 'mouse-a' } }] },
    homeBridge: {}, threads: {}, queue: { onCollected() {}, queued: () => [] }, say: () => {},
  });
  const delivery = new HomeDelivery({ manager, directory: dir, dmSent: new HomeDmSent(dir, () => {}),
    connected: () => true, get: async () => ({}), post: async (route) => { posts.push(route); },
    download: async () => Buffer.from(''), say: () => {} });
  delivery.sideRouter = router;
  delivery.start();
  t.after(() => delivery.destroy());

  delivery.receive({ kind: 'dm', ...targetFields(['side']), message: {
    sender: 'human', target: 'mouse-a', dmId: 'dm-collected', content: 'hi', attachments: [],
  } });
  await until(() => delivery.queue.pending('side').length === 1);
  delivery.tick();
  await until(() => sends.length === 1);
  assert.equal(resumes, 1);
  assert.deepEqual(sends, [{ id: 'side', collected: false }]);
  await until(() => posts.length === 1);
  assert.equal(posts[0], '/api/dm/mouse-a/ack');
});

test('real Inbox DM to a collected side preserves mouse receipt and heartbeat identity', async t => {
  const dir = directory(t);
  const { createSideDispatch } = require('../src/lib/side-dispatch');
  const side = homeWindow('side', 'mouse-a-s12345678', 'mouse-a', {
    displayName: '梅鼠 · 线', side: { parent: null, branch: '梅鼠 · 线', parentThread: '线', collected: true },
  });
  const sends = [], posts = [], records = [], dmStarts = [];
  const manager = {
    list: () => [side],
    get: id => id === 'side' ? side : null,
    runtime: () => null,
    status: () => ({ side: { state: 'idle', queueLength: 0 } }),
    sendBackgroundMessage(id, _message, options) {
      sends.push({ id, collected: side.side.collected });
      options.onStart();
      return Promise.resolve({});
    },
  };
  let resumes = 0;
  const router = createSideDispatch({
    openings: { fallbackWindow: () => null, async open() {
      resumes++;
      side.side.collected = false;
      return { ok: true, id: 'side' };
    } },
    rosterStore: { roster: [side], workspaces: [{ id: 'seat', homeIdentity: { id: 'mouse-a' } }] },
    homeBridge: {}, threads: {}, queue: { onCollected() {}, queued: () => [] }, say: () => {},
  });
  const delivery = new HomeDelivery({ manager, directory: dir, dmSent: new HomeDmSent(dir, () => {}),
    connected: () => true, get: async () => ({}), post: async route => { posts.push(route); },
    download: async () => Buffer.from(''), say: () => {}, onDmStart: target => dmStarts.push(target) });
  delivery.sideRouter = router;
  delivery.start();
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: manager.list,
    observe: record => { records.push(record); delivery.receive(record); }, baselineMessage: () => {} });

  inbox.dm({ type: 'dm', sender: 'human', target: 'mouse-a', dmId: 'dm-inbox', content: 'hi', attachments: [] });
  await until(() => delivery.queue.pending('side').length === 1);
  const pending = JSON.parse(fs.readFileSync(path.join(dir, 'home-pending.json'), 'utf8')).pending;
  assert.equal(records[0].message.target, 'mouse-a');
  assert.equal(pending[0].target, 'mouse-a-s12345678');
  assert.equal(pending[0].receiptTarget, 'mouse-a');

  delivery.tick();
  await until(() => sends.length === 1 && posts.length === 1);
  assert.equal(resumes, 1);
  assert.deepEqual(sends, [{ id: 'side', collected: false }]);
  assert.deepEqual(posts, ['/api/dm/mouse-a/ack']);
  assert.deepEqual(dmStarts, ['mouse-a']);
});

test('the group batch that starts a turn hands its roles to onGroupStart; dm and interjected batches never do', async t => {
  const dir = directory(t), starts = [], sends = [];
  const manager = {
    list: () => [homeWindow()],
    get: id => (id === 'one' ? homeWindow() : null),
    runtime: () => null,
    status: () => ({ one: { state: 'idle', queueLength: 0 } }),
    sendBackgroundMessage(id, _msg, options) {
      sends.push({ id, caller: options.caller });
      options.onStart();
      return Promise.resolve({});
    },
  };
  const delivery = new HomeDelivery({ manager, directory: dir, dmSent: new HomeDmSent(dir, () => {}),
    connected: () => true, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {},
    onGroupStart: (windowId, roles) => starts.push({ windowId, roles }) });
  delivery.start();
  t.after(() => delivery.destroy());
  delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'othermouse', content: '第一句', room: 'group-dev', attachments: [], role: 'assistant' } });
  delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'visitor', content: '第二句', room: 'group-dev', attachments: [] } });
  delivery.tick();
  await until(() => sends.length === 1);
  assert.deepEqual(sends, [{ id: 'one', caller: 'group:bridge' }]);
  assert.deepEqual(starts, [{ windowId: 'one', roles: ['assistant', null] }],
    '真开轮的那一批每条的 role 交出去，没带 role 的算 null');
  delivery.receive({ kind: 'dm', ...targetFields(['one']), message: {
    dmId: 'dm-x', sender: 'visitor', content: '私聊一句' } });
  delivery.tick();
  await until(() => sends.length === 2);
  assert.equal(starts.length, 1, '私聊那批走 onDmStart，不交 role');

  const h = interjectionFixture(t, { senders: ['listed-sender'], fallbackMinutes: 10 }, {
    onGroupStart: (windowId, roles) => starts.push({ windowId, roles }) });
  h.delivery.receive({ kind: 'group', ...targetFields(['one']), message: {
    sender: 'listed-sender', content: '插一句', room: 'group-dev', attachments: [], role: 'assistant' } });
  h.delivery.tick();
  await until(() => h.calls.length === 1);
  assert.equal(starts.length, 1, '插进正在跑的一轮的那批不改当轮记号');
});

test('real Inbox preserves every explicitly addressed window in one workspace', t => {
  const dir = directory(t);
  const windows = [
    homeWindow('main', 'mouse-a', 'mouse-a'),
    homeWindow('side', 'mouse-a-s12345678', 'mouse-a', { side: { parent: 'main', collected: false } }),
  ];
  const manager = {
    list: () => windows,
    get: id => windows.find(row => row.id === id) || null,
    runtime: () => null,
    status: () => ({}),
  };
  const delivery = new HomeDelivery({ manager, directory: dir,
    connected: () => false, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: manager.list,
    observe: record => delivery.receive(record), baselineMessage: () => {} });

  inbox.group({ type: 'message', sender: 'human', room: 'group-dev', content: 'explicit both',
    to: homeRoster(windows).map(row => row.id) });
  assert.deepEqual(delivery.queue.state.pending.map(row => row.windowId), ['main', 'side']);
});

test('real Inbox explicit side with an order id is not rerouted by side dispatch', async t => {
  const dir = directory(t);
  const { createSideDispatch } = require('../src/lib/side-dispatch');
  const windows = [
    homeWindow('chosen', 'mouse-a-s11111111', 'mouse-a', { side: { parentThread: 'chosen', collected: false } }),
    homeWindow('other', 'mouse-a-s22222222', 'mouse-a', { side: { parentThread: 'other', collected: false } }),
  ];
  const manager = {
    list: () => windows,
    get: id => windows.find(row => row.id === id) || null,
    runtime: () => null,
    status: () => ({}),
  };
  let lookups = 0;
  const delivery = new HomeDelivery({ manager, directory: dir,
    connected: () => false, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  delivery.sideRouter = createSideDispatch({
    openings: { fallbackWindow: () => null, async open() { return { ok: true, id: 'other' }; } },
    rosterStore: { roster: windows, workspaces: [{ id: 'seat', homeIdentity: { id: 'mouse-a' } }] },
    homeBridge: {}, threads: { async orderRow() { lookups++; return { thread: 'other' }; } },
    queue: { onCollected() {}, queued: () => [] }, say: () => {},
  });
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: manager.list,
    observe: record => delivery.receive(record), baselineMessage: () => {}, orderPrefixes: ['APP'] });

  inbox.group({ type: 'message', sender: 'human', room: 'group-dev', content: 'APP-7 notification',
    order_id: 'APP-7', to: ['mouse-a-s11111111'] });
  await Promise.resolve();
  assert.equal(lookups, 0);
  assert.deepEqual(delivery.queue.state.pending.map(row => row.windowId), ['chosen']);
});

test('an explicit collected side with another thread\'s order resumes the named side without an order lookup', async t => {
  const dir = directory(t);
  const { createSideDispatch } = require('../src/lib/side-dispatch');
  const windows = [
    homeWindow('chosen', 'mouse-a-s11111111', 'mouse-a', {
      displayName: '梅鼠 · 点名线',
      side: { parent: null, parentThread: '点名线', branch: '梅鼠 · 点名线', collected: true },
    }),
    homeWindow('other', 'mouse-a-s22222222', 'mouse-a', {
      displayName: '梅鼠 · 外线',
      side: { parent: null, parentThread: '外线', branch: '梅鼠 · 外线', collected: false },
    }),
  ];
  const manager = {
    list: () => windows,
    get: id => windows.find(row => row.id === id) || null,
    runtime: () => null,
    status: () => ({}),
  };
  let lookups = 0;
  const opened = [];
  const delivery = new HomeDelivery({ manager, directory: dir,
    connected: () => false, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  delivery.sideRouter = createSideDispatch({
    openings: { fallbackWindow: () => null, async open({ topic }) {
      opened.push(topic);
      const target = topic === '点名线' ? windows[0] : windows[1];
      target.side.collected = false;
      return { ok: true, id: target.id };
    } },
    rosterStore: { roster: windows, workspaces: [{ id: 'seat', homeIdentity: { id: 'mouse-a' } }] },
    homeBridge: {}, threads: { async orderRow() { lookups++; return { thread: '外线' }; } },
    queue: { onCollected() {}, queued: () => [] }, say: () => {},
  });
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: manager.list,
    observe: record => delivery.receive(record), baselineMessage: () => {}, orderPrefixes: ['APP'] });

  inbox.group({ type: 'message', sender: 'human', room: 'group-dev', content: 'APP-7 notification',
    order_id: 'APP-7', to: ['mouse-a-s11111111'] });
  await until(() => delivery.queue.pending('chosen').length === 1);
  assert.equal(lookups, 0, 'an explicit window never consults the foreign order thread');
  assert.deepEqual(opened, ['点名线']);
  assert.equal(windows[0].side.collected, false);
  assert.deepEqual(delivery.queue.state.pending.map(row => row.windowId), ['chosen']);
});

test('an explicitly addressed collected side falls back instead of sending while still collected', async t => {
  const dir = directory(t);
  const { createSideDispatch } = require('../src/lib/side-dispatch');
  const windows = [
    homeWindow('main', 'mouse-a', 'mouse-a'),
    homeWindow('chosen', 'mouse-a-s11111111', 'mouse-a', {
      side: { parent: 'main', parentThread: 'chosen', branch: 'chosen-side', collected: true },
    }),
  ];
  const sends = [], reports = [], logs = [];
  const manager = {
    list: () => windows,
    get: id => windows.find(row => row.id === id) || null,
    runtime: () => null,
    status: () => ({ main: { state: 'idle', queueLength: 0 }, chosen: { state: 'stopped', queueLength: 0 } }),
    sendBackgroundMessage(id, _message, options) {
      sends.push({ id, collected: manager.get(id).side?.collected ?? null });
      options.onStart();
      return Promise.resolve({});
    },
  };
  const delivery = new HomeDelivery({ manager, directory: dir,
    connected: () => true, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  delivery.sideRouter = createSideDispatch({
    openings: { fallbackWindow: () => 'main', async open() {
      return { ok: false, status: 409, code: 'thread_archived', error: 'archived' };
    } },
    rosterStore: { roster: windows, workspaces: [{ id: 'seat', homeIdentity: { id: 'mouse-a' } }] },
    homeBridge: {}, threads: {}, queue: { onCollected() {}, queued: () => [] },
    say: text => logs.push(text),
    reportGroup: async (sender, content, reDispatch) => reports.push({ sender, content, reDispatch }),
  });
  delivery.start();
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: manager.list,
    observe: record => delivery.receive(record), baselineMessage: () => {}, orderPrefixes: ['APP'] });

  const original = 'APP-7 notification';
  inbox.group({ type: 'message', sender: 'human', room: 'group-dev', content: original,
    order_id: 'APP-7', to: ['mouse-a-s11111111'] });
  await until(() => delivery.queue.pending('main').length === 1);
  assert.deepEqual(delivery.queue.state.pending.map(row => row.windowId), ['main']);
  const item = delivery.queue.pending('main')[0];
  assert.equal(item.content, original);
  assert.equal(item.deliveryFailure.attempts, 1);
  assert.match(await delivery.envelope.render([item]), /⚠️ 这条没送进/);
  assert.equal(logs.some(line => line.includes('分窗重试')), false);
  assert.deepEqual(reports.map(({ sender, reDispatch }) => ({ sender, reDispatch })),
    [{ sender: 'mouse-a', reDispatch: false }]);
  assert.equal(reports[0].content.includes('@'), false);
  delivery.tick();
  await until(() => sends.length === 1);
  assert.deepEqual(sends, [{ id: 'main', collected: null }]);
});

test('retarget never unlocks a still-collected window', t => {
  const dir = directory(t);
  const chosen = homeWindow('chosen', 'mouse-a-s11111111', 'mouse-a', {
    side: { parent: null, collected: true },
  });
  const delivery = new HomeDelivery({ manager: {
      get: id => id === 'chosen' ? chosen : null, runtime: () => null, status: () => ({}),
    }, directory: dir, connected: () => false, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  t.after(() => delivery.destroy());
  const itemId = delivery._enqueueItem({ kind: 'group', message: {
    sender: 'human', content: 'direct', room: 'group-dev', attachments: [],
  } }, 'chosen', true);
  assert.equal(delivery._retarget(itemId, 'chosen', 'mouse-a'), false);
  assert.deepEqual(delivery.queue.pending('chosen'), []);
  assert.equal(delivery.queue.state.pending[0].diverting, true);
});

test('a queued explicit side uses the established foreground after admission later fails', async t => {
  const dir = directory(t);
  const { createSideDispatch } = require('../src/lib/side-dispatch');
  const { createWindowOpening } = require('../src/lib/window-opening');
  const { createSideQueue } = require('../src/lib/side-queue');
  const windows = [
    homeWindow('main', 'mouse-a', 'mouse-a'),
    homeWindow('chosen', 'mouse-a-s11111111', 'mouse-a', {
      side: { parent: 'main', parentThread: 'topic-chosen', branch: 'branch-chosen', collected: true },
    }),
  ];
  const state = { archived: false };
  const sends = [], logs = [], reports = [];
  const manager = {
    list: () => windows,
    get: id => windows.find(row => row.id === id) || null,
    runtime: () => null,
    add: () => true,
    status: () => ({ main: { state: 'idle', queueLength: 0 }, chosen: { state: 'stopped', queueLength: 0 } }),
    sendBackgroundMessage(id, message, options) {
      sends.push({ id, message, collected: manager.get(id).side?.collected ?? null });
      options.onStart();
      return Promise.resolve({});
    },
  };
  const store = { roster: windows, workspaces: [{ id: 'seat', displayName: 'Seat', workDir: dir,
    homeIdentity: { id: 'mouse-a', name: 'Mouse A', aliases: [] } }] };
  const threads = {
    async getThread(name) { return { name, kind: 'main', project: 'app',
      ...(state.archived ? { archived_at: '2026-10-27T06:00:00Z' } : {}) }; },
    async branchFor() { return { name: 'branch-chosen' }; },
  };
  const sides = {
    threads,
    async resume() { return { ok: false, status: 409, code: 'side_limit' }; },
    async prepare() { return { ok: false, status: 409, code: 'side_limit' }; },
    async open() { throw new Error('unexpected new window'); },
  };
  const openings = createWindowOpening({ manager, rosterStore: store, sides,
    homeBridge: {}, validateConfig: () => null });
  let dispatch;
  const queue = createSideQueue({ sides, openings, rosterStore: store, say: text => logs.push(text),
    failMessage: (message, failure) => dispatch.failMessage(message, failure) });
  openings.setQueue(queue);
  const delivery = new HomeDelivery({ manager, directory: dir,
    connected: () => true, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  dispatch = createSideDispatch({ openings, rosterStore: store, homeBridge: {},
    threads, queue, say: text => logs.push(text),
    reportGroup: async (sender, content, reDispatch) => reports.push({ sender, content, reDispatch }) });
  delivery.sideRouter = dispatch;
  delivery.start();
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: manager.list,
    observe: record => delivery.receive(record), baselineMessage: () => {} });

  inbox.group({ type: 'message', sender: 'human', room: 'group-dev', content: 'direct queued topic',
    to: ['mouse-a-s11111111'] });
  await until(() => queue.queued().length === 1);
  state.archived = true;
  await queue.drain('seat');
  assert.deepEqual(delivery.queue.state.pending.map(row => row.windowId), ['main']);
  assert.equal(delivery.queue.state.pending[0].deliveryFailure.attempts, 1);
  assert.match(logs.at(-1), /进了主窗/);
  assert.deepEqual(reports.map(({ sender, reDispatch }) => ({ sender, reDispatch })),
    [{ sender: 'mouse-a', reDispatch: false }]);
  delivery.tick();
  await until(() => sends.length === 1);
  assert.equal(sends[0].id, 'main');
  assert.equal(sends[0].collected, null);
  assert.match(sends[0].message, /⚠️ 这条没送进/);
});

test('a queued side rejection with no main stays parked instead of falling into another side', async t => {
  const dir = directory(t);
  const { createWindowOpening } = require('../src/lib/window-opening');
  const { createSideQueue } = require('../src/lib/side-queue');
  const windows = [
    homeWindow('chosen', 'mouse-a-s1', 'mouse-a', { workspace: 'seat',
      side: { parent: null, parentThread: 'topic-chosen', branch: 'branch-chosen', collected: true } }),
    homeWindow('other', 'mouse-a-s2', 'mouse-a', { workspace: 'seat',
      side: { parent: null, parentThread: 'topic-other', branch: 'branch-other', collected: false } }),
  ];
  const state = { archived: false };
  const reports = [], sends = [];
  const manager = {
    list: () => windows, get: id => windows.find(row => row.id === id) || null,
    runtime: id => ({ listSessions: () => ({ sessions: [{ lastActiveAt: id === 'other'
      ? '2026-10-27T10:00:00Z' : '2026-10-27T09:00:00Z' }] }) }),
    add: () => true, status: () => ({}),
    sendBackgroundMessage(id) { sends.push(id); return Promise.resolve({}); },
  };
  const store = { roster: windows, workspaces: [{ id: 'seat', displayName: 'Fixture Mouse', workDir: dir,
    homeIdentity: { id: 'mouse-a', aliases: [] } }] };
  const threads = {
    async getThread(name) { return { name, kind: 'main', project: 'app',
      ...(state.archived ? { archived_at: '2026-10-27T06:00:00Z' } : {}) }; },
    async branchFor() { return { name: 'branch-chosen' }; },
  };
  const sides = { threads,
    async resume() { return { ok: false, status: 409, code: 'side_limit' }; },
    async prepare() { return { ok: false, status: 409, code: 'side_limit' }; },
    async open() { throw new Error('unexpected new window'); } };
  const openings = createWindowOpening({ manager, rosterStore: store, sides,
    homeBridge: {}, validateConfig: () => null });
  let dispatch;
  const queue = createSideQueue({ sides, openings, rosterStore: store,
    failMessage: (message, failure) => dispatch.failMessage(message, failure) });
  openings.setQueue(queue);
  const delivery = new HomeDelivery({ manager, directory: dir, connected: () => true,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''), say: () => {} });
  dispatch = createSideDispatch({ openings, rosterStore: store, homeBridge: {}, threads, queue,
    reportMain: async (agent, sender, content) => reports.push({ agent, sender, content }) });
  delivery.sideRouter = dispatch;
  delivery.start();
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: manager.list, observe: record => delivery.receive(record),
    baselineMessage: () => {} });
  inbox.group({ type: 'message', sender: 'human', room: 'group-dev', content: 'queued no main',
    to: ['mouse-a-s1'] });
  await until(() => queue.queued().length === 1);
  state.archived = true;
  await queue.drain('seat');
  await until(() => reports.length === 1);
  assert.equal(delivery.queue.state.pending.length, 1);
  assert.equal(delivery.queue.state.pending[0].diverting, true);
  assert.deepEqual(delivery.queue.windows(), []);
  assert.deepEqual(sends, []);
  assert.equal(reports[0].agent, 'chosen');
  assert.match(reports[0].content, /home-pending\.json/);
});

test('a window stays in mouse selection while also being explicitly addressed', t => {
  const dir = directory(t);
  const windows = [
    homeWindow('old', 'mouse-a-s11111111', 'mouse-a', { side: {} }),
    homeWindow('recent', 'mouse-a-s22222222', 'mouse-a', { side: {} }),
  ];
  const records = [];
  const manager = {
    list: () => windows,
    get: id => windows.find(row => row.id === id) || null,
    runtime: id => ({ listSessions: () => ({ sessions: [{ lastActiveAt: id === 'recent'
      ? '2026-10-27T06:00:00Z' : '2026-10-26T06:00:00Z' }] }) }),
    status: () => ({}),
  };
  const delivery = new HomeDelivery({ manager, directory: dir,
    connected: () => false, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: manager.list,
    observe: record => { records.push(record); delivery.receive(record); }, baselineMessage: () => {} });

  inbox.group({ type: 'message', sender: 'human', room: 'group-dev', content: 'both roles',
    to: ['mouse-a', 'mouse-a-s22222222'] });
  assert.deepEqual(records[0].mouseTargets, ['old', 'recent']);
  assert.deepEqual(records[0].windowTargets, ['recent']);
  assert.deepEqual(delivery.queue.state.pending.map(row => row.windowId), ['recent']);
});

test('home roster to target to delivery keeps an explicit side address when no main exists', t => {
  const dir = directory(t);
  const windows = [
    homeWindow('old', 'old-side', 'mouse-a', { displayName: '梅鼠 · 旧线', side: {} }),
    homeWindow('recent', 'recent-side', 'mouse-a', { displayName: '梅鼠 · 新线', side: {} }),
  ];
  const manager = {
    get: id => windows.find(row => row.id === id) || null,
    runtime: id => ({ listSessions: () => ({ sessions: [{ lastActiveAt: id === 'recent'
      ? '2026-10-27T00:00:00Z' : '2026-10-26T00:00:00Z' }] }) }),
    status: () => ({}),
  };
  const published = homeRoster(windows);
  assert.deepEqual(published.map(row => row.id), ['old-side', 'recent-side']);
  const message = { sender: 'human', content: '@梅鼠', to: ['old-side'], room: 'group-dev' };
  const targets = require('../src/lib/homeTargets')(windows, message, 'group');
  assert.deepEqual(targets, ['old']);
  const delivery = new HomeDelivery({ manager, directory: dir,
    connected: () => false, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  t.after(() => delivery.destroy());
  delivery.receive({ kind: 'group', ...targetFields(targets, 'window'), message });
  assert.deepEqual(delivery.queue.state.pending.map(item => item.windowId), ['old']);
});

test('a migrated legacy two-main workspace routes mouse group and DM through its addressed window', t => {
  const dir = directory(t);
  const agentsFile = path.join(dir, 'agents.json');
  const workspaces = [{ id: 'seat', displayName: '梅鼠', workDir: dir }];
  const roster = [
    { id: 'plain', workspace: 'seat', displayName: '旧窗', transport: 'local', runner: 'pi', workDir: dir },
    { id: 'identified', workspace: 'seat', displayName: '梅鼠', transport: 'local', runner: 'pi', workDir: dir,
      homeIdentity: { id: 'mouse-a', aliases: ['梅鼠'] } },
  ];
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces, agents: roster }));
  assert.equal(migrateWorkspaceIdentity({ agentsFile })[0].code, 'migrated');
  const migrated = JSON.parse(fs.readFileSync(agentsFile, 'utf8'));
  const windows = migrated.agents.map(row => normalizeAgent(row, migrated.workspaces));
  const manager = {
    list: () => windows,
    get: id => windows.find(row => row.id === id) || null,
    runtime: () => null,
    status: () => ({}),
  };
  const delivery = new HomeDelivery({ manager, directory: dir, dmSent: new HomeDmSent(dir, () => {}),
    connected: () => false, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: manager.list,
    observe: record => delivery.receive(record), baselineMessage: () => {} });

  inbox.group({ type: 'message', sender: 'human', room: 'group-dev', content: '@梅鼠 group' });
  inbox.dm({ type: 'dm', sender: 'human', target: 'mouse-a', dmId: 'legacy-dm', content: 'private' });
  assert.deepEqual(delivery.queue.state.pending.map(row => row.windowId), ['identified', 'identified']);
});

test('home delivery chooses the main, or the most recently completed side when no main exists', t => {
  const dir = directory(t);
  const rows = {
    main: homeWindow('main', 'old-main', 'mouse-a'),
    old: homeWindow('old', 'old-side', 'mouse-a', { side: {} }),
    recent: homeWindow('recent', 'recent-side', 'mouse-a', { side: {} }),
  };
  let active = [rows.main, rows.old, rows.recent];
  const manager = {
    get: id => active.find(row => row.id === id) || null,
    list: () => active,
    runtime: id => ({ listSessions: () => ({ sessions: id === 'recent'
      ? [{ lastActiveAt: '2026-10-27T00:00:00Z' }]
      : [{ lastActiveAt: '2026-10-26T00:00:00Z' }] }) }),
    status: () => ({}),
  };
  const delivery = new HomeDelivery({ manager, directory: dir, dmSent: new HomeDmSent(dir, () => {}),
    connected: () => false, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  t.after(() => delivery.destroy());
  const record = { kind: 'dm', ...targetFields(['main', 'old', 'recent']), message: {
    sender: 'human', target: 'mouse-a', content: 'hi', dmId: 'one', attachments: [],
  } };
  delivery.receive(record);
  assert.deepEqual(delivery.queue.state.pending.map(item => item.windowId), ['main']);
  delivery.queue.state.pending = [];
  active = [rows.old, rows.recent];
  delivery.receive({ ...record, ...targetFields(['old', 'recent']), message: { ...record.message, dmId: 'two' } });
  assert.deepEqual(delivery.queue.state.pending.map(item => item.windowId), ['recent']);
  assert.equal(delivery.queue.state.pending[0].target, 'recent-side');
  assert.equal(delivery.queue.state.pending[0].receiptTarget, 'mouse-a');
});

test('a mouse DM delivered to its recent side acknowledges the mouse, not the side address', async t => {
  const dir = directory(t), sends = [], posts = [];
  const rows = {
    old: homeWindow('old', 'old-side', 'mouse-a', { side: {} }),
    recent: homeWindow('recent', 'recent-side', 'mouse-a', { side: {} }),
  };
  const manager = {
    get: id => rows[id] || null,
    list: () => Object.values(rows),
    runtime: id => ({ listSessions: () => ({ sessions: [{ lastActiveAt: id === 'recent'
      ? '2026-10-27T00:00:00Z' : '2026-10-26T00:00:00Z' }] }) }),
    status: () => ({ old: { state: 'idle', queueLength: 0 }, recent: { state: 'idle', queueLength: 0 } }),
    sendBackgroundMessage(id, _message, options) {
      sends.push(id);
      options.onStart();
      return Promise.resolve({});
    },
  };
  const delivery = new HomeDelivery({ manager, directory: dir, dmSent: new HomeDmSent(dir, () => {}),
    connected: () => true, get: async () => ({}), post: async route => { posts.push(route); },
    download: async () => Buffer.from(''), say: () => {} });
  delivery.start();
  t.after(() => delivery.destroy());
  delivery.receive({ kind: 'dm', ...targetFields(['old', 'recent']), message: {
    sender: 'human', target: 'mouse-a', dmId: 'recent-dm', content: 'hi', attachments: [],
  } });
  delivery.tick();
  await until(() => sends.length === 1 && posts.length === 1);
  assert.deepEqual(sends, ['recent']);
  assert.equal(posts[0], '/api/dm/mouse-a/ack');
});

test('home presence reports only claimed seats and preserves stopped versus idle distinctions', () => {
  const windows = [homeWindow(), { id: 'other', transport: 'local' }];
  for (const state of ['idle', 'unspawned', 'stopped', 'busy', 'starting', 'waiting_approval', 'error', 'unknown']) {
    const expected = ['busy', 'starting', 'waiting_approval'].includes(state) ? 'busy' : state === 'idle' ? 'idle' : 'stopped';
    assert.equal(homePresence(windows, { one: { state, queueLength: 0 } }).agents.kimi.state, expected);
  }
  assert.deepEqual(homePresence(windows, {}).agents, { kimi: { state: 'stopped', detail: 'source:app:unknown' } });
  assert.deepEqual(homePresence([{ id: 'other', transport: 'local' }], {}), { agents: {} });
  const sides = [
    homeWindow('side-a', 'side-a-address', 'mouse-a', { side: {} }),
    homeWindow('side-b', 'side-b-address', 'mouse-a', { side: {} }),
  ];
  assert.equal(homePresence(sides, {
    'side-a': { state: 'stopped', queueLength: 0 }, 'side-b': { state: 'busy', queueLength: 0 },
  }).agents['mouse-a'].state, 'busy');
  assert.equal(homePresence([homeWindow('main', 'main-address', 'mouse-a'), ...sides], {
    main: { state: 'stopped', queueLength: 0 }, 'side-b': { state: 'busy', queueLength: 0 },
  }).agents['mouse-a'].state, 'stopped', 'a present main remains authoritative');
});

test('orderRefs ride only on side-window deliveries (C-002)', async t => {
  const dir = directory(t);
  const seen = [];
  const sendBackgroundMessage = (id, _message, options) => {
    seen.push({ id, orderRefs: options.orderRefs });
    options.onStart?.('local-1');
    return Promise.resolve({ text: '' });
  };
  const manager = {
    list: () => ['main', 'side', 'side2'].map(id => manager.get(id)),
    get: (id) => ({
      main: homeWindow('main', 'mouse-a', 'mouse-a'),
      side: homeWindow('side', 'mouse-a-s1', 'mouse-a',
        { side: { parent: 'main', branch: '梅鼠 · 线', parentThread: '线', collected: false } }),
      side2: homeWindow('side2', 'mouse-a-s2', 'mouse-a',
        { side: { parent: 'main', branch: '梅鼠 · 另一线', parentThread: '另一线', collected: false } }),
    })[id],
    status: () => ({
      main: { state: 'idle', queueLength: 0 }, side: { state: 'idle', queueLength: 0 },
      side2: { state: 'idle', queueLength: 0 },
    }),
    sendBackgroundMessage,
    runtime: () => ({ canInterject: () => false }),
  };
  const delivery = new HomeDelivery({ manager, directory: dir,
    connected: () => true, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  delivery.start();
  t.after(() => delivery.destroy());

  const order = { id: 'APP-1' };
  delivery.receive({ kind: 'group', ...targetFields(['main']), message: {
    sender: 'server-bot', content: '@梅鼠 派单', room: 'board-room', orderRef: order, attachments: [] } });
  delivery.receive({ kind: 'group', ...targetFields(['side'], 'window'), message: {
    sender: 'server-bot', content: '@梅鼠 · 线 驳回', room: 'board-room', orderRef: order, attachments: [] } });
  // 只有知会（dispatcher-*）的批不改名也不记单——改名和记单同一张表（B3）
  delivery.receive({ kind: 'group', ...targetFields(['side2'], 'window'), message: {
    sender: 'server-bot', content: '@梅鼠 · 另一线 你的单合了', room: 'board-room',
    orderRef: { id: 'APP-2', kind: 'dispatcher-merged' }, attachments: [] } });
  delivery.tick();
  await until(() => seen.length === 3);
  assert.equal(seen.find((r) => r.id === 'main').orderRefs, undefined,
    'the front window never gets orderRefs — its long-lived session must not take an order name');
  assert.deepEqual(seen.find((r) => r.id === 'side').orderRefs, ['APP-1']);
  assert.deepEqual(seen.find((r) => r.id === 'side2').orderRefs, [],
    'a batch whose only orderRef is a dispatcher notice names nothing');
});

test('a diverted item carries the resolved window identity for the delivery rechecks (⑥)', async t => {
  const dir = directory(t);
  const enqueued = [];
  const queue = {
    enqueue: (items) => { enqueued.push(...items); return []; },
    diverting: () => [],
  };
  const delivery = new HomeDelivery({ manager: {
      get: (id) => homeWindow(id, id === 'side' ? 'mouse-a-s1' : 'mouse-a', 'mouse-a'),
      status: () => ({}), sendBackgroundMessage: () => Promise.resolve({}),
      runtime: () => null },
    directory: dir, connected: () => true, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  delivery.queue = queue;   // inspect the items before they hit the real queue
  delivery.start();
  t.after(() => delivery.destroy());
  // The durable queue target remains the selected window address; mouse identity
  // stays separate for DM receipts and workspace ownership.
  delivery._enqueueItem({ kind: 'group', message: { sender: 'x', content: 'hi', room: 'r' } }, 'side');
  assert.equal(enqueued[0].target, 'mouse-a-s1');
  assert.equal(enqueued[0].windowId, 'side');
});

test('an order-bearing interjection names the side window session on disk; the main window stays unnamed (327)', async t => {
  const dir = directory(t);
  const procs = [];
  const workspace = [{ id: 'seat', displayName: 'M', workDir: dir,
    homeIdentity: { id: 'kimi', aliases: [] } }];
  const manager = new AgentManager([
    normalizeAgent({ id: 'main-w', workspace: 'seat', displayName: 'M', transport: 'local', runner: 'pi',
      workDir: dir, homeIdentity: { id: 'kimi', aliases: [] } }, workspace),
    normalizeAgent({ id: 'side-w', workspace: 'seat', displayName: 'S', transport: 'local', runner: 'pi',
      workDir: dir, homeIdentity: { id: 'kimi-s00000001', aliases: [] },
      side: { parent: 'main-w', branch: 'b', parentThread: 't', collected: false } }, workspace),
  ], { dataDir: dir, spawn: () => { const proc = processFixture(); procs.push(proc); return proc; } });
  t.after(() => manager.destroyAll());
  const groupSettings = new HomeGroupSettings(dir);
  groupSettings.update('home', { senders: ['server-bot'], fallbackMinutes: 10 });
  const delivery = new HomeDelivery({ manager, directory: dir, groupSettings,
    connected: () => true, get: async () => ({}), post: async () => ({}),
    download: async () => Buffer.from(''), say: () => {} });
  delivery.start();
  t.after(() => delivery.destroy());

  // 副窗先有会话：持久 runner 才有账本行；interject 桩到「送达」那格为止
  const sideRt = manager.runtime('side-w');
  const sideSid = await sideRt.ensureLocalSession();
  const interjected = [];
  sideRt.interject = (message, options) => {
    interjected.push(message);
    options.onInterjectionStatus('delivered', sideSid);
    return Promise.resolve({ delivered: true, localSessionId: sideSid });
  };
  delivery._enqueueItem({ kind: 'group', message: {
    sender: 'server-bot', content: '派单', room: 'board-room', orderRef: { id: 'ORD-1' }, attachments: [] } },
  'side-w');
  await delivery._interject('side-w', delivery.queue.pending('side-w'), 'interject');
  assert.equal(interjected.length, 1, 'the interjection reached the running turn');
  await sideRt._sessionLedger.flush();
  const sessions = JSON.parse(fs.readFileSync(path.join(dir, 'session_side-w.json'), 'utf8')).sessions;
  assert.deepEqual(
    sessions.map((s) => ({ title: s.title, orderIds: s.orderIds })),
    [{ title: null, orderIds: ['ORD-1'] }],
    'the interjected order records on the running session and it is on disk');

  // 主窗插一张单：不起名
  const mainRt = manager.runtime('main-w');
  const mainSid = await mainRt.ensureLocalSession();
  mainRt.interject = (message, options) => {
    options.onInterjectionStatus('delivered', mainSid);
    return Promise.resolve({ delivered: true, localSessionId: mainSid });
  };
  delivery._enqueueItem({ kind: 'group', message: {
    sender: 'server-bot', content: '派单', room: 'board-room', orderRef: { id: 'ORD-9' }, attachments: [] } },
  'main-w');
  await delivery._interject('main-w', delivery.queue.pending('main-w'), 'interject');
  const mainFile = path.join(dir, 'session_main-w.json');
  const mainSessions = fs.existsSync(mainFile)
    ? JSON.parse(fs.readFileSync(mainFile, 'utf8')).sessions : [];
  assert.deepEqual(mainSessions.map((s) => s.title), [null],
    'the main window session keeps its untitled state');
});

test('real Inbox order routing survives two 502 lookups and leaves one row in the side', async t => {
  const dir = directory(t), logs = [];
  const main = homeWindow('main', 'mouse-a', 'mouse-a', { workspace: 'seat' });
  const side = homeWindow('side', 'mouse-a-s1', 'mouse-a', { workspace: 'seat',
    side: { parent: 'main', parentThread: 'fixture-thread', branch: 'fixture-branch', collected: false } });
  const windows = [main, side];
  const manager = { list: () => windows, get: id => windows.find(row => row.id === id) || null,
    runtime: () => null, status: () => ({}) };
  const delivery = new HomeDelivery({ manager, directory: dir, connected: () => false,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''), say: () => {} });
  let now = 0, lookups = 0;
  delivery.sideRouter = createSideDispatch({
    openings: { fallbackWindow: () => 'main', open: async () => ({ ok: true, id: 'side' }) },
    rosterStore: { roster: windows, workspaces: [{ id: 'seat', homeIdentity: { id: 'mouse-a' } }] },
    homeBridge: {}, threads: { async orderRow() {
      lookups += 1;
      if (lookups < 3) throw Object.assign(new Error('temporary'), { code: 'http_502' });
      return { thread: 'fixture-thread' };
    } },
    queue: { onCollected() {}, queued: () => [] }, say: text => logs.push(text), now: () => now,
    wait: async ms => { now += ms; },
  });
  delivery.start();
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: manager.list, observe: record => delivery.receive(record),
    baselineMessage: () => {}, orderPrefixes: ['APP'] });

  inbox.group({ type: 'message', sender: 'fixture-human', room: 'group-dev', content: 'APP-1 survives',
    to: ['mouse-a'], order_id: 'APP-1' });
  await until(() => delivery.queue.pending('side').length === 1);
  assert.equal(lookups, 3);
  assert.equal(logs.filter(line => line.includes('分窗重试')).length, 2);
  assert.equal(delivery.queue.pending('main').length, 0);
  assert.equal(delivery.queue.state.pending.length, 1);
  assert.equal(delivery.queue.state.pending[0].windowId, 'side');
});

function lineDeliveryRig({ dir, online, sends, logs = [], reports = [], clock = { value: 0 } }) {
  const main = homeWindow('main', 'mouse-a', 'mouse-a', { displayName: 'Fixture Mouse', workspace: 'seat' });
  const side = homeWindow('side', 'mouse-a-s1', 'mouse-a', { workspace: 'seat',
    side: { parent: 'main', parentThread: 'fixture-thread', branch: 'fixture-branch', collected: false } });
  const windows = [main, side];
  const manager = {
    list: () => windows, get: id => windows.find(row => row.id === id) || null, runtime: () => null,
    status: () => ({ main: { state: 'idle', queueLength: 0 }, side: { state: 'idle', queueLength: 0 } }),
    sendBackgroundMessage(id, message, options) {
      sends.push({ id, message }); options.onStart?.('local-main'); return Promise.resolve({});
    },
  };
  const delivery = new HomeDelivery({ manager, directory: dir, connected: () => true,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''), say: () => {} });
  delivery.sideRouter = createSideDispatch({
    openings: { fallbackWindow: () => 'main',
      open: async () => (online() ? { ok: true, id: 'side' } : { ok: false, status: 504, error: 'gateway' }) },
    rosterStore: { roster: windows, workspaces: [{ id: 'seat', displayName: 'Fixture Mouse',
      homeIdentity: { id: 'mouse-a' } }] }, homeBridge: {},
    threads: { async orderRow() {
      if (!online()) throw Object.assign(new Error('temporary'), { code: 'timeout' });
      return { thread: 'fixture-thread' };
    } },
    queue: { onCollected() {}, queued: () => [] },
    say: text => logs.push(text), now: () => clock.value, wait: async ms => { clock.value += ms; },
    reportGroup: async (sender, content, reDispatch) => reports.push({ sender, content, reDispatch }),
  });
  return { delivery, manager, windows };
}

const lineInbox = (rig, delivery) => new HomeInbox({ getWindows: rig.manager.list,
  observe: record => delivery.receive(record), baselineMessage: () => {}, orderPrefixes: ['APP'] });

test('temporary order lookup failures retry to six minutes, then the line message waits for the home instead of going into the main', async t => {
  const dir = directory(t), logs = [], reports = [], sends = [], clock = { value: 0 };
  const rig = lineDeliveryRig({ dir, online: () => false, sends, logs, reports, clock });
  const { delivery } = rig;
  delivery.start();
  t.after(() => delivery.destroy());
  const original = '@Fixture Mouse keep these bytes exactly';
  lineInbox(rig, delivery).group({ type: 'message', sender: 'fixture-human', room: 'group-dev',
    content: original, to: ['mouse-a'], order_id: 'APP-1' });
  await until(() => logs.some(line => line.startsWith('分窗暂缓')));
  const item = delivery.queue.state.pending[0];
  assert.equal(item.content, original, '原话一个字节没变，留在待递行里');
  assert.equal(item.windowId, 'main');
  assert.equal(item.diverting, true);
  assert.deepEqual(delivery.queue.pending('main'), [], '话不落主窗');
  assert.equal(item.deliveryFailure, undefined, '没走失败退路，不挂那条标记');
  assert.equal(logs.filter(line => line.includes('分窗重试')).length, 5);
  assert.match(logs.at(-1), /留着/);
  assert.match(logs.at(-1), /工单 APP-1 那条线/);
  assert.deepEqual(reports, [], '留着的话不发群里那条送不进去的报告');
  assert.deepEqual(sends, [], '主窗一句都没收到');
});

test('a line message retained while offline still goes into its side after App restarts once the home is back', async t => {
  const dir = directory(t), logs = [], sends = [], clock = { value: 0 };
  const online = { value: false };
  // 前两个实例一直断着网（它们被强杀、重起，都在网通之前）；网通只对最后那个实例发生。
  const first = lineDeliveryRig({ dir, online: () => false, sends, logs, clock });
  first.delivery.start();
  t.after(() => first.delivery.destroy());
  const original = 'restart keeps this line';
  lineInbox(first, first.delivery).group({ type: 'message', sender: 'fixture-human', room: 'group-dev',
    content: original, to: ['mouse-a'], order_id: 'APP-1' });
  await until(() => first.delivery.queue.diverting().length === 1);
  assert.deepEqual(first.delivery.queue.pending('main'), []);
  assert.deepEqual(sends, []);

  // 后台被强杀后重起：盘上那条还挂着，网还没通，再试一轮仍然留着、不落主窗。
  first.delivery.destroy();
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'home-pending.json'), 'utf8'));
  assert.equal(onDisk.pending.length, 1);
  assert.equal(onDisk.pending[0].diverting, true);
  assert.equal(onDisk.pending[0].windowId, 'main');
  const second = lineDeliveryRig({ dir, online: () => false, sends, logs, clock });
  second.delivery.start();
  t.after(() => second.delivery.destroy());
  await until(() => second.delivery.queue.diverting().length === 1);
  assert.deepEqual(second.delivery.queue.pending('main'), []);
  assert.deepEqual(sends, []);

  // 连回家了：重起那一轮把留着的那条送到原来的目标（那条线的副窗）。
  second.delivery.destroy();
  online.value = true;
  const third = lineDeliveryRig({ dir, online: () => online.value, sends, logs, clock });
  third.delivery.start();
  t.after(() => third.delivery.destroy());
  await until(() => third.delivery.queue.pending('side').length === 1
    || third.delivery.queue.state.pending.length === 0);
  for (let i = 0; i < 200 && sends.length === 0; i++) { third.delivery.tick(); await sleep(10); }
  assert.deepEqual(sends.map(row => row.id), ['side'], '送进的是那条线的副窗，不是主窗');
  assert.ok(sends[0].message.includes(original));
  assert.equal(third.delivery.queue.state.pending.length, 0);
  const deliveredLine = logs.filter(line => line.startsWith('分窗补送'));
  assert.equal(deliveredLine.length, 1, '重起以后补送成功也记一行送达');
  assert.match(deliveredLine[0], /线「fixture-thread」，留了 \d+ 分钟/);
});

test('a message waiting for the home does not hold its workspace main window', async t => {
  const dir = directory(t), logs = [], sends = [], clock = { value: 0 };
  const online = { value: false };
  const rig = lineDeliveryRig({ dir, online: () => online.value, sends, logs, clock });
  const { delivery } = rig;
  delivery.start();
  t.after(() => delivery.destroy());
  const inbox = lineInbox(rig, delivery);
  inbox.group({ type: 'message', sender: 'fixture-human', room: 'group-dev',
    content: 'order line waiting', to: ['mouse-a'], order_id: 'APP-1' });
  await until(() => delivery.queue.diverting().length === 1);
  // 同工作区主窗来一条普通的话：不等留着的那条，照常进去。
  inbox.group({ type: 'message', sender: 'fixture-human', room: 'group-dev',
    content: 'plain one', to: ['mouse-a'] });
  delivery.tick();
  await until(() => sends.length === 1);
  assert.equal(sends[0].id, 'main');
  assert.ok(sends[0].message.includes('plain one'));
  assert.deepEqual(sends.some(row => row.message.includes('order line waiting')), false);

  online.value = true;
  clock.value += 60_000;
  for (let i = 0; i < 200 && sends.length === 1; i++) { delivery.tick(); await sleep(10); }
  assert.equal(sends.length, 2);
  assert.equal(sends[1].id, 'side');
  assert.ok(sends[1].message.includes('order line waiting'));
});

test('no main keeps the failed message parked even when fallbackWindow names another recent side', async t => {
  const dir = directory(t), reports = [], sends = [], groupReports = [];
  const source = homeWindow('source', 'mouse-a-s1', 'mouse-a', { displayName: 'Fixture · Target', workspace: 'seat',
    side: { parent: null, parentThread: 'target-thread', branch: 'fixture-target', collected: true } });
  const other = homeWindow('other', 'mouse-a-s2', 'mouse-a', { displayName: 'Fixture · Other', workspace: 'seat',
    side: { parent: null, parentThread: 'other-thread', branch: 'fixture-other', collected: false } });
  const windows = [source, other];
  const manager = {
    list: () => windows, get: id => windows.find(row => row.id === id) || null,
    runtime: id => ({ listSessions: () => ({ sessions: [{ lastActiveAt: id === 'other'
      ? '2026-10-27T10:00:00Z' : '2026-10-27T09:00:00Z' }] }) }),
    status: () => ({ source: { state: 'stopped', queueLength: 0 }, other: { state: 'idle', queueLength: 0 } }),
    sendBackgroundMessage(id) { sends.push(id); return Promise.resolve({}); },
  };
  const delivery = new HomeDelivery({ manager, directory: dir, connected: () => true,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''), say: () => {} });
  const dispatch = createSideDispatch({
    openings: { fallbackWindow: () => 'other', open: async () => ({ ok: false, status: 409,
      code: 'thread_archived', error: 'archived' }) },
    rosterStore: { roster: windows, workspaces: [{ id: 'seat', displayName: 'Fixture Mouse',
      homeIdentity: { id: 'mouse-a' } }] }, homeBridge: {}, threads: {},
    queue: { onCollected() {}, queued: () => [] }, say: () => {},
    reportGroup: async (...args) => groupReports.push(args),
    reportMain: async (agent, sender, content) => reports.push({ agent, sender, content }),
  });
  delivery.sideRouter = dispatch;
  delivery.start();
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: manager.list, observe: record => delivery.receive(record),
    baselineMessage: () => {} });
  inbox.group({ type: 'message', sender: 'fixture-human', room: 'group-dev', content: 'explicit target',
    to: ['mouse-a-s1'] });
  await until(() => reports.length === 1);
  assert.equal(delivery.queue.state.pending.length, 1);
  assert.equal(delivery.queue.state.pending[0].diverting, true);
  assert.deepEqual(delivery.queue.windows(), []);
  assert.deepEqual(sends, []);
  assert.deepEqual(groupReports, []);
  assert.equal(reports[0].agent, 'source');
  assert.equal(reports[0].sender, 'mouse-a');
  assert.match(reports[0].content, /home-pending\.json/);
  assert.match(reports[0].content, /主 agent 请立刻处理/);
});

test('no-main alerts and later failures do not wait for the main-agent turn to finish', async t => {
  const dir = directory(t), direct = [], reports = [], releases = [];
  const source = homeWindow('source', 'mouse-a-s1', 'mouse-a', { workspace: 'seat',
    side: { parent: null, parentThread: 'target-thread', branch: 'fixture-target', collected: true } });
  const other = homeWindow('other', 'mouse-a-s2', 'mouse-a', { workspace: 'seat',
    side: { parent: null, parentThread: 'other-thread', branch: 'fixture-other', collected: false } });
  const chief = homeWindow('chief', 'chief-home', 'chief-mouse', { workspace: 'chief-seat' });
  const windows = [source, other, chief];
  const manager = {
    list: () => windows, get: id => windows.find(row => row.id === id) || null,
    runtime: () => null, status: () => ({}), emit() {},
    sendBackgroundMessage(id, content, options) {
      direct.push({ id, content, options });
      return new Promise(resolve => releases.push(resolve));
    },
  };
  const homeBridge = { config: { humanMention: 'fixture-human' },
    reportGroup(sender, content, reDispatch) { reports.push({ sender, content, reDispatch }); return Promise.resolve(); } };
  const reportMain = WashFailure.createHomeFailureReporter({ manager,
    mainAgent: { resolve: () => ({ window: 'chief', agent: chief }) }, homeBridge });
  const delivery = new HomeDelivery({ manager, directory: dir, connected: () => false,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''), say: () => {} });
  let openAttempts = 0;
  delivery.sideRouter = createSideDispatch({
    openings: { fallbackWindow: () => 'other', async open() {
      openAttempts += 1;
      return { ok: false, status: 409, code: 'thread_archived', error: 'archived' };
    } },
    rosterStore: { roster: windows, workspaces: [{ id: 'seat', displayName: 'Fixture Mouse',
      homeIdentity: { id: 'mouse-a' } }] },
    homeBridge: {}, threads: {}, queue: { onCollected() {}, queued: () => [] },
    reportMain: (agent, sender, content) => reportMain(agent, content, { sender, mentionHuman: true }),
  });
  delivery.start();
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: manager.list, observe: record => delivery.receive(record),
    baselineMessage: () => {} });

  for (const content of ['first failure', 'second failure']) {
    inbox.group({ type: 'message', sender: 'fixture-human', room: 'group-dev', content,
      to: ['mouse-a-s1'] });
  }
  await until(() => reports.length === 2);
  assert.equal(openAttempts, 2, 'the workspace chain advanced to the later failure');
  assert.equal(direct.length, 2, 'both main-agent turns were queued without waiting for either reply');
  assert.equal(delivery.queue.state.pending.length, 2);
  assert.ok(delivery.queue.state.pending.every(row => row.diverting === true));
  assert.ok(reports.every(row => row.reDispatch === true && row.content.startsWith('@fixture-human')));
  for (const release of releases) release({});
});

test('a collected main agent in the same workspace does not deadlock its own failure chain', async t => {
  const dir = directory(t), reports = [], direct = [];
  const workspaces = [{ id: 'seat', displayName: 'Fixture Mouse', workDir: dir,
    homeIdentity: { id: 'mouse-a', aliases: [] } }];
  const source = normalizeAgent({ id: 'source', workspace: 'seat', displayName: 'Fixture · Source',
    transport: 'local', runner: 'exec', exec: { command: '/bin/true' }, workDir: dir,
    homeIdentity: { id: 'mouse-a-s1', aliases: [] },
    side: { parentThread: 'archived', branch: 'archived-side', collected: true } }, workspaces);
  const manager = new EventEmitter();
  manager.get = id => id === 'source' ? source : null;
  manager.list = () => [source];
  manager.status = () => ({});
  const pendingTurn = new Promise(() => {});
  manager.runtime = id => ({ send(content, options) { direct.push({ id, content, options }); return pendingTurn; } });
  manager.sendBackgroundMessage = (id, content, options) => sendBackgroundMessage(manager, id, content, options);
  const dispatcher = createDispatcher({ manager, identity: buildIdentity([source], workspaces),
    hub: { broadcast() {}, post() {} }, workspace: {}, config: { workspaces, remoteBridge: {} } });
  const homeBridge = { config: { humanMention: 'fixture-human' },
    reportGroup(sender, content, reDispatch) { reports.push({ sender, content, reDispatch }); return Promise.resolve(); } };
  const reporter = WashFailure.createHomeFailureReporter({ manager, dispatcher, homeBridge,
    mainAgent: { resolve: () => ({ window: 'source', agent: source }) } });
  const delivery = new HomeDelivery({ manager, directory: dir, connected: () => false,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''), say: () => {} });
  let opens = 0;
  delivery.sideRouter = createSideDispatch({
    openings: { fallbackWindow: () => 'source', async open() {
      opens += 1;
      if (opens <= 2) return { ok: false, status: 409, code: 'thread_archived', error: 'archived' };
      source.side.collected = false;
      return { ok: true, id: 'source' };
    } },
    rosterStore: { roster: [source], workspaces }, homeBridge: {}, threads: {},
    queue: { onCollected() {}, queued: () => [] },
    reportMain: (agent, sender, content) => reporter(agent, content, { sender, mentionHuman: true }),
  });
  dispatcher.setSideRouter(delivery.sideRouter);
  delivery.start();
  t.after(() => { dispatcher.detach(); delivery.destroy(); });
  const inbox = new HomeInbox({ getWindows: manager.list, observe: record => delivery.receive(record),
    baselineMessage: () => {} });
  for (const content of ['first failed message', 'second failed message']) {
    inbox.group({ type: 'message', sender: 'fixture-human', room: 'group-dev', content,
      to: ['mouse-a-s1'] });
  }
  await until(() => reports.length === 2 && direct.length === 2);
  assert.ok(opens >= 3, 'the queued self-resume ran after both original failures');
  assert.equal(delivery.queue.state.pending.length, 2);
  assert.ok(delivery.queue.state.pending.every(row => row.diverting === true));
});

test('upgrade recovery sends a real base-format ambiguous row to the main with an error instead of guessing', async t => {
  const dir = directory(t), reports = [];
  const correct = homeWindow('correct', 'mouse-a-s1', 'mouse-a', { workspace: 'seat',
    side: { parentThread: 'order-thread', branch: 'order-branch', collected: false } });
  const recent = homeWindow('recent', 'mouse-a-s2', 'mouse-a', { workspace: 'seat',
    side: { parentThread: 'unrelated-thread', branch: 'unrelated-branch', collected: false } });
  const saved = await writeBaseParkedMouseRow(dir);
  const main = homeWindow('main', 'mouse-a', 'mouse-a', { workspace: 'seat' });
  const windows = [main, correct, recent];
  const manager = { list: () => windows, get: id => windows.find(row => row.id === id) || null,
    runtime: () => null, status: () => ({}) };
  const delivery = new HomeDelivery({ manager, directory: dir, connected: () => false,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''), say: () => {} });
  let lookups = 0;
  delivery.sideRouter = createSideDispatch({
    openings: { fallbackWindow: () => 'main', open: async () => { throw new Error('must not guess a route'); } },
    rosterStore: { roster: windows, workspaces: [{ id: 'seat', displayName: 'Fixture Mouse',
      homeIdentity: { id: 'mouse-a' } }] }, homeBridge: {},
    threads: { async orderRow() { lookups += 1; return { thread: 'order-thread' }; } },
    queue: { onCollected() {}, queued: () => [] },
    reportGroup: async (sender, content, reDispatch) => reports.push({ sender, content, reDispatch }),
  });
  delivery.start();
  t.after(() => delivery.destroy());
  await until(() => delivery.queue.pending('main').length === 1);
  const recovered = delivery.queue.pending('main')[0];
  assert.equal(recovered.id, saved.id);
  assert.equal(recovered.content, saved.content);
  assert.equal(recovered.deliveryFailure.reason, '升级前挂着的一条，缺收件角色，没法判断该进哪');
  assert.equal(recovered.diverting, undefined);
  assert.equal(lookups, 0);
  assert.deepEqual(reports.map(({ sender, reDispatch }) => ({ sender, reDispatch })),
    [{ sender: 'mouse-a', reDispatch: false }]);
  assert.equal(reports[0].content.includes('@'), false);
  assert.match(reports[0].content, /进了主窗/);
});

test('upgrade recovery reports a refused retarget as still parked', async t => {
  const { pending, logs, reports, retargetResults } = await rejectedRetargetFixture(t, true);
  assert.deepEqual(retargetResults, [false]);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, BASE_PARKED_MOUSE_ROW.id);
  assert.equal(pending[0].windowId, 'recent');
  assert.equal(pending[0].diverting, true);
  assert.equal(pending[0].deliveryFailure, undefined);
  assert.match(reports[0][1], /home-pending\.json/);
  assert.doesNotMatch(reports[0][1], /进了主窗/);
  assert.match(JSON.stringify(logs), /home-pending\.json/);
  assert.doesNotMatch(JSON.stringify(logs), /进了主窗/);
});

test('a new-message failure reports a refused retarget as still parked', async t => {
  const { pending, logs, reports, retargetResults } = await rejectedRetargetFixture(t, false);
  assert.deepEqual(retargetResults, [false]);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].windowId, 'recent');
  assert.equal(pending[0].diverting, true);
  assert.equal(pending[0].deliveryFailure, undefined);
  assert.match(reports[0][1], /home-pending\.json/);
  assert.doesNotMatch(reports[0][1], /进了主窗/);
  assert.match(JSON.stringify(logs), /home-pending\.json/);
  assert.doesNotMatch(JSON.stringify(logs), /进了主窗/);
});

test('upgrade recovery owns a failed legacy-row retarget without reporting persistence success', async t => {
  const dir = directory(t), logs = [], reports = [];
  const correct = homeWindow('correct', 'mouse-a-s1', 'mouse-a', { workspace: 'seat',
    side: { parentThread: 'order-thread', branch: 'order-branch', collected: false } });
  const recent = homeWindow('recent', 'mouse-a-s2', 'mouse-a', { workspace: 'seat',
    side: { parentThread: 'unrelated-thread', branch: 'unrelated-branch', collected: false } });
  const saved = await writeBaseParkedMouseRow(dir);
  const main = homeWindow('main', 'mouse-a', 'mouse-a', { workspace: 'seat' });
  const windows = [main, correct, recent];
  const manager = { list: () => windows, get: id => windows.find(row => row.id === id) || null,
    runtime: () => null, status: () => ({}) };
  const delivery = new HomeDelivery({ manager, directory: dir, connected: () => false,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''),
    say: (...args) => logs.push(args) });
  delivery.sideRouter = createSideDispatch({
    openings: { fallbackWindow: () => 'main' },
    rosterStore: { roster: windows, workspaces: [{ id: 'seat', displayName: 'Fixture Mouse',
      homeIdentity: { id: 'mouse-a' } }] }, homeBridge: {}, threads: {},
    queue: { onCollected() {}, queued: () => [] }, say: text => logs.push(text),
    reportGroup: async (...args) => reports.push(args),
  });
  const file = path.join(dir, 'home-pending.json');
  const rename = fs.renameSync;
  let injected = 0;
  fs.renameSync = function(from, to) {
    const state = to === file ? JSON.parse(fs.readFileSync(from, 'utf8')) : null;
    if (state?.pending.some(row => row.deliveryFailure)) {
      injected += 1;
      throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' });
    }
    return rename.call(this, from, to);
  };
  try {
    delivery.start();
    await until(() => logs.some(row => Array.isArray(row) && row[1]?.includes('分窗恢复失败处理异常')));
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    fs.renameSync = rename;
    delivery.destroy();
  }
  const recovered = JSON.parse(fs.readFileSync(file, 'utf8')).pending;
  assert.equal(injected, 1);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].id, saved.id);
  assert.equal(recovered[0].windowId, 'recent');
  assert.equal(recovered[0].diverting, true);
  assert.deepEqual(reports, []);
  assert.equal(logs.some(row => String(Array.isArray(row) ? row[1] : row).includes('话现在进了主窗')), false);
});

test('upgrade recovery keeps a real base-format ambiguous row parked when there is no main', async t => {
  const dir = directory(t), alerts = [];
  const correct = homeWindow('correct', 'mouse-a-s1', 'mouse-a', { workspace: 'seat',
    side: { parentThread: 'order-thread', branch: 'order-branch', collected: false } });
  const recent = homeWindow('recent', 'mouse-a-s2', 'mouse-a', { workspace: 'seat',
    side: { parentThread: 'unrelated-thread', branch: 'unrelated-branch', collected: false } });
  const saved = await writeBaseParkedMouseRow(dir);
  const windows = [correct, recent];
  const manager = { list: () => windows, get: id => windows.find(row => row.id === id) || null,
    runtime: () => null, status: () => ({}) };
  const delivery = new HomeDelivery({ manager, directory: dir, connected: () => false,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''), say: () => {} });
  let lookups = 0;
  delivery.sideRouter = createSideDispatch({
    openings: { fallbackWindow: () => 'recent', open: async () => { throw new Error('must not guess a route'); } },
    rosterStore: { roster: windows, workspaces: [{ id: 'seat', displayName: 'Fixture Mouse',
      homeIdentity: { id: 'mouse-a' } }] }, homeBridge: {},
    threads: { async orderRow() { lookups += 1; return { thread: 'order-thread' }; } },
    queue: { onCollected() {}, queued: () => [] },
    reportMain: async (agent, sender, content) => alerts.push({ agent, sender, content }),
  });
  delivery.start();
  t.after(() => delivery.destroy());
  await until(() => alerts.length === 1);
  const recovered = delivery.queue.state.pending[0];
  assert.equal(recovered.id, saved.id);
  assert.equal(recovered.windowId, 'recent');
  assert.equal(recovered.content, saved.content);
  assert.equal(recovered.diverting, true);
  assert.equal(lookups, 0);
  assert.equal(alerts[0].agent, 'recent');
  assert.match(alerts[0].content, /升级前挂着的一条，缺收件角色，没法判断该进哪/);
});

test('delivery start reroutes a persisted diverting row in place through the connected side dispatcher', async t => {
  const dir = directory(t);
  const main = homeWindow('main', 'mouse-a', 'mouse-a', { workspace: 'seat' });
  const side = homeWindow('side', 'mouse-a-s1', 'mouse-a', { workspace: 'seat',
    side: { parent: 'main', parentThread: 'fixture-thread', branch: 'fixture-branch', collected: false } });
  fs.writeFileSync(path.join(dir, 'home-pending.json'), JSON.stringify({ pending: [{
    id: 'parked-restart', kind: 'group', sender: 'fixture', room: 'group-dev', content: 'from disk',
    attachments: [], orderRef: { id: 'APP-1' }, windowId: 'main', target: 'mouse-a',
    queuedAt: '2020-01-01T00:00:00.000Z', diverting: true, divertMethod: 'divertMouse',
  }], receipts: [] }));
  const windows = [main, side];
  const manager = { list: () => windows, get: id => windows.find(row => row.id === id) || null,
    runtime: () => null, status: () => ({}) };
  const delivery = new HomeDelivery({ manager, directory: dir, connected: () => false,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''), say: () => {} });
  let now = Date.parse('2026-10-27T12:00:00.000Z'), attempts = 0;
  const waits = [];
  delivery.sideRouter = createSideDispatch({
    openings: { fallbackWindow: () => 'main', open: async () => ({ ok: true, id: 'side' }) },
    rosterStore: { roster: windows, workspaces: [{ id: 'seat', homeIdentity: { id: 'mouse-a' } }] },
    homeBridge: {}, threads: { async orderRow() {
      attempts += 1;
      if (attempts < 3) throw Object.assign(new Error('temporary'), { code: 'timeout' });
      return { thread: 'fixture-thread' };
    } },
    queue: { onCollected() {}, queued: () => [] }, say: () => {}, now: () => now,
    wait: async (ms) => { waits.push(ms); now += ms; },
  });
  delivery.start();
  t.after(() => delivery.destroy());
  await until(() => delivery.queue.pending('side').length === 1);
  assert.equal(delivery.queue.state.pending.length, 1);
  assert.equal(delivery.queue.state.pending[0].id, 'parked-restart');
  assert.equal(delivery.queue.state.pending[0].windowId, 'side');
  assert.equal(delivery.queue.state.pending[0].content, 'from disk');
  assert.equal(delivery.queue.state.pending[0].diverting, undefined);
  assert.equal(attempts, 3, 'restart starts a fresh retry window instead of inheriting queuedAt');
  assert.deepEqual(waits, [15_000, 45_000]);
});

test('delivery start without a side router unmarks a persisted row on its original window', t => {
  const dir = directory(t);
  const main = homeWindow('main', 'mouse-a', 'mouse-a');
  fs.writeFileSync(path.join(dir, 'home-pending.json'), JSON.stringify({ pending: [{
    id: 'parked-no-router', kind: 'group', sender: 'fixture', room: 'group-dev', content: 'from disk',
    attachments: [], windowId: 'main', target: 'mouse-a', queuedAt: new Date().toISOString(), diverting: true,
  }], receipts: [] }));
  const delivery = new HomeDelivery({ manager: { get: () => main }, directory: dir, connected: () => false,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''), say: () => {} });
  delivery.start();
  t.after(() => delivery.destroy());
  assert.equal(delivery.queue.pending('main').length, 1);
  assert.equal(delivery.queue.pending('main')[0].id, 'parked-no-router');
});

test('delivery start unmarks one persisted row in place when the side router refuses it', t => {
  const dir = directory(t);
  const main = homeWindow('main', 'mouse-a', 'mouse-a');
  fs.writeFileSync(path.join(dir, 'home-pending.json'), JSON.stringify({ pending: [{
    id: 'parked-refused', kind: 'group', sender: 'fixture', room: 'group-dev', content: 'from disk',
    attachments: [], windowId: 'main', target: 'mouse-a', queuedAt: new Date().toISOString(),
    diverting: true, divertMethod: 'divertMouse',
  }], receipts: [] }));
  let attempts = 0;
  const delivery = new HomeDelivery({ manager: { get: () => main }, directory: dir, connected: () => false,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''), say: () => {} });
  delivery.sideRouter = { divertMouse() { attempts += 1; return false; } };
  delivery.start();
  t.after(() => delivery.destroy());
  assert.equal(attempts, 1);
  assert.equal(delivery.queue.state.pending.length, 1);
  assert.equal(delivery.queue.state.pending[0].id, 'parked-refused');
  assert.equal(delivery.queue.state.pending[0].windowId, 'main');
  assert.equal(delivery.queue.state.pending[0].diverting, undefined);
});

test('home queue failed write leaves no partial settlement or receipt', t => {
  const dir = directory(t), queue = new HomeQueue(dir);
  const item = { kind: 'dm', dmId: 'one', windowId: 'one', target: 'kimi', sender: 'fixture', content: 'private fixture', queuedAt: new Date().toISOString() };
  queue.enqueue([item]);
  const failingRename = t.mock.method(fs, 'renameSync', () => { throw new Error('fixture failure'); });
  assert.throws(() => queue.started(queue.pending('one').map(row => row.id)), /home_queue_write_failed/);
  assert.equal(queue.pending('one').length, 1); assert.equal(queue.receipts().length, 0);
  failingRename.mock.restore();
  assert.equal(new HomeQueue(dir).pending('one').length, 1);
});

test('a window with no delivery address of its own is not queued and leaves one warning without the message body', t => {
  const dir = directory(t), logs = [];
  const windows = [{ id: 'bare', workspace: 'seat', transport: 'local',
    workspaceIdentity: { id: 'kimi', aliases: ['潮'] } }];
  const manager = { list: () => windows, get: id => windows.find(row => row.id === id) || null,
    runtime: () => null, status: () => ({}) };
  const delivery = new HomeDelivery({ manager, directory: dir, connected: () => false,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''),
    say: (...args) => logs.push(args) });
  delivery.start();
  t.after(() => delivery.destroy());
  delivery.receive({ kind: 'group', windowTargets: ['bare'], mouseTargets: [],
    message: { sender: 'human', room: 'group-dev', content: 'body-only-in-this-test-7c1' } });
  assert.equal(delivery.hasPending('bare'), false);
  const warns = logs.filter(([level, , meta]) => level === 'warn' && meta?.kind === 'home-delivery');
  assert.deepEqual(warns.map(([, , meta]) => meta.agent), ['bare']);
  assert.equal(JSON.stringify(logs).includes('body-only-in-this-test-7c1'), false);
});

function inboxDelivery(t, windows) {
  const dir = directory(t), logs = [];
  const manager = { list: () => windows, get: id => windows.find(row => row.id === id) || null,
    runtime: () => null, status: () => ({}) };
  const delivery = new HomeDelivery({ manager, directory: dir, dmSent: new HomeDmSent(dir, () => {}), connected: () => false,
    get: async () => ({}), post: async () => ({}), download: async () => Buffer.from(''),
    say: (...args) => logs.push(args) });
  delivery.start();
  t.after(() => delivery.destroy());
  const inbox = new HomeInbox({ getWindows: manager.list, observe: record => delivery.receive(record),
    baselineMessage: () => {} });
  const warns = () => logs.filter(([level, , meta]) => level === 'warn' && meta?.kind === 'home-delivery');
  return { delivery, inbox, logs, warns };
}

test('a dm to a workspace whose only main has no delivery address is not queued and leaves one warning without the body', t => {
  const { delivery, inbox, logs, warns } = inboxDelivery(t, [{ id: 'bare', workspace: 'seat', transport: 'local',
    workspaceIdentity: { id: 'kimi', aliases: ['潮'] } }]);
  inbox.dm({ type: 'dm', dmId: 'dm-bare-1', sender: 'human', target: 'kimi', content: 'dm-body-only-here-4f2' });
  assert.equal(delivery.hasPending('bare'), false);
  assert.equal(warns().length, 1);
  assert.match(warns()[0][1], /seat/);
  assert.match(warns()[0][1], /dm/);
  assert.equal(JSON.stringify(logs).includes('dm-body-only-here-4f2'), false);
});

test('a dm to a workspace with one addressed and one unaddressed main queues the addressed one without a warning', t => {
  const mouse = { id: 'kimi', aliases: ['潮'] };
  const { delivery, inbox, warns } = inboxDelivery(t, [
    { id: 'addr', workspace: 'seat', transport: 'local', homeIdentity: { id: 'kimi', aliases: ['潮'] }, workspaceIdentity: mouse },
    { id: 'bare', workspace: 'seat', transport: 'local', workspaceIdentity: mouse },
  ]);
  inbox.dm({ type: 'dm', dmId: 'dm-pair-1', sender: 'human', target: 'kimi', content: 'pair body' });
  assert.equal(delivery.hasPending('addr'), true);
  assert.equal(delivery.hasPending('bare'), false);
  assert.deepEqual(warns(), []);
});

// 家是壳子时：家里那段私聊并进「回话就回它」的那一轮——票上带去处，
// 并进去那一下回执一次；没送进去待递留着、不回执。
test('家私聊并进回它的那一轮：票带去处、回执一次；没送进去 ⇒ 待递留、不回执', async t => {
  for (const outcome of ['delivered', 'undelivered']) {
    const dir = directory(t);
    const posts = [];
    const calls = [];
    const window = homeWindow('w-main', 'kimi', 'kimi');
    const manager = Object.assign(new EventEmitter(), {
      list: () => [window],
      get: id => (id === 'w-main' ? window : null),
      status: () => ({ 'w-main': { state: 'busy', runner: 'pi', processAlive: true,
        queueLength: 0, washLocked: false } }),
      runtime: () => ({
        canInterject: () => true,
        interject: (message, options) => {
          calls.push({ message, options });
          if (outcome === 'delivered') {
            options.onInterjectionStatus('delivered', null);
            return Promise.resolve({ delivered: true });
          }
          return Promise.resolve({ delivered: false, status: 'undelivered' });
        },
      }),
    });
    const delivery = new HomeDelivery({ manager, directory: dir, kind: 'mousecrew',
      connected: () => true, get: async () => ({}),
      post: async (endpoint, body) => { posts.push({ endpoint, body }); },
      download: async () => Buffer.from(''), say: () => {} });
    delivery.start();
    t.after(() => delivery.destroy());
    delivery._enqueueItem({ kind: 'dm', message: { sender: 'visitor', content: '忙时一句',
      dmId: 'dm-x', ts: '2026-11-12T01:00:00.000Z' } }, 'w-main');
    await delivery._interject('w-main', delivery.queue.pending('w-main'), 'home-dm');

    assert.equal(calls.length, 1, `${outcome}: 插话送到了 runtime`);
    assert.equal(calls[0].options.caller, 'dm:home', `${outcome}: 回话回家私聊`);
    assert.equal(calls[0].options.source, 'background', `${outcome}: 退回队列时是一轮自己的 dm:home 轮`);
    assert.equal(calls[0].options.showReply, true);
    assert.equal(calls[0].options.homeReply, 'dm', `${outcome}: 票上带这一轮的回话去处`);
    assert.match(calls[0].message, /忙时一句/);
    assert.equal(calls[0].message.includes('插进来的群消息'), false, `${outcome}: 私聊不带群那套提醒`);
    const acks = () => posts.filter(post => post.endpoint.includes('/ack'));
    if (outcome === 'delivered') {
      await until(() => delivery.queue.pending('w-main').length === 0);
      await until(() => acks().length === 1);
      assert.deepEqual(acks()[0].body, { dmId: 'dm-x', status: 'delivered' });
    } else {
      await sleep(50);
      assert.equal(delivery.queue.pending('w-main').length, 1, '没送进去：待递留着');
      assert.equal(acks().length, 0, '没送进去：不回执');
    }
  }
});

// C-002/C-004：家带的叫谁那一栏坏了 ⇒ 谁也不叫（不退回按正文认），inbox 记一行，
// 行里只带消息编号，⛔ 正文、⛔ 那一栏原样。
test('坏栏 ⇒ 谁也不递、日志记一行带消息编号、正文独有的词和栏原样都不进日志', () => {
  const said = [];
  const observed = [];
  const windows = [{
    id: 'w-alpha', workspaceIdentity: { id: 'mouse-a', aliases: ['UniqueWordXY'] },
    homeIdentity: { id: 'mouse-a', aliases: [] },
  }];
  const inbox = new HomeInbox({
    getWindows: () => windows, observe: record => observed.push(record),
    baselineMessage: () => {}, say: (level, text) => said.push({ level, text }),
  });
  // 正文 @ 的别名本来按正文认会叫到这扇窗；栏坏了 ⇒ 谁也不叫。
  inbox.group({ type: 'message', sender: 'visitor', room: 'group-dev',
    content: '@UniqueWordXY 在吗', mentions: 'not-an-array', messageId: 42 });
  assert.equal(observed.length, 1, '消息照进观察');
  assert.deepEqual(observed[0].targets, [], '谁也不递');
  assert.deepEqual(observed[0].mouseTargets, []);
  assert.deepEqual(observed[0].windowTargets, []);
  assert.equal(said.length, 1, '日志多一行');
  assert.equal(said[0].level, 'warn');
  assert.match(said[0].text, /家带来的叫谁那一栏坏了，这一句谁也没叫/);
  assert.match(said[0].text, /42/, '带消息编号');
  assert.ok(!said[0].text.includes('UniqueWordXY'), '正文独有的词不进日志');
  assert.ok(!said[0].text.includes('not-an-array'), '那一栏原样不进日志');
});

// B5：栏是 null 不是「没带」——只有根本没这个键才是旧家。null ⇒ 谁也不递 + 记一行。
test('栏为 null ⇒ 当坏栏：谁也不递、记一行；没这个键 ⇒ 旧家按正文认、不记', () => {
  const said = [];
  const observed = [];
  const windows = [{
    id: 'w-alpha', workspaceIdentity: { id: 'mouse-a', aliases: ['UniqueWordXY'] },
    homeIdentity: { id: 'mouse-a', aliases: [] },
  }];
  const inbox = new HomeInbox({
    getWindows: () => windows, observe: record => observed.push(record),
    baselineMessage: () => {}, say: (level, text) => said.push({ level, text }),
  });
  inbox.group({ type: 'message', sender: 'visitor', room: 'group-dev',
    content: '@UniqueWordXY 在吗', mentions: null, messageId: 43 });
  assert.deepEqual(observed[0].targets, [], 'null 栏谁也不递');
  assert.equal(said.length, 1, 'null 栏记一行');
  assert.match(said[0].text, /43/);
  // 没这个键 ⇒ 旧家：按正文认到了、不记日志
  inbox.group({ type: 'message', sender: 'visitor', room: 'group-dev',
    content: '@UniqueWordXY 在吗', messageId: 44 });
  assert.deepEqual(observed[1].targets, ['w-alpha'], '旧家按正文认');
  assert.equal(said.length, 1, '旧家不记');
});

for (const [label, kind, messageKind, expected] of [
  ['壳子家私聊', 'mousecrew', 'dm', 1],
  ['壳子家群聊', 'mousecrew', 'group', 0],
  ['家不是壳子（kind 不写）私聊', undefined, 'dm', 0],
]) test(`${label}：只在壳子家私聊取召回getter并把prefix递入原轮次`, async t => {
  const dir = directory(t);
  const fake = await home(t);
  const m = manager(t, dir);
  const h = await bridge(t, dir, fake, m, kind ? { kind } : {});
  let reads = 0, prepared = 0;
  h.instance.delivery.getMemoryRecall = () => {
    reads += 1;
    return { prepare: async input => { prepared += 1; return input.message; },
      prefix: (_input, result) => result ? 'HOME-RECALL-FIXTURE\n' : '' };
  };
  fake.send(messageKind === 'dm' ? dm('memory-dm', 'memory getter fixture') : group('memory getter fixture'));
  await until(() => m.procs[0]?.written.includes('memory getter fixture'));
  assert.equal(reads, expected);
  assert.equal(prepared, expected);
  assert.equal(m.procs[0].written.includes('HOME-RECALL-FIXTURE'), expected === 1);
});

test('壳子家私聊插话：prepare后prefix拼入原interject而不是另起轮次', async t => {
  let input;
  const h = interjectionFixture(t, { senders: ['human'], fallbackMinutes: null }, {
    kind: 'mousecrew', getMemoryRecall: () => ({
      prepare: async recall => { input = recall; return 'INTERJECT-RECALL'; },
      prefix: (_recall, prepared) => `${prepared}\n`,
    }),
  });
  h.delivery.receive({ kind: 'dm', ...targetFields(['one']), message: dm('recall-interject', '一轮里的鲸鱼风铃') });
  h.delivery.tick();
  await until(() => h.calls.length === 1);
  assert.equal(input.caller, 'dm:home');
  assert.equal(input.message, '一轮里的鲸鱼风铃');
  assert.equal(input.homeDmId, 'recall-interject');
  assert.match(h.calls[0].message, /^INTERJECT-RECALL\n/);
  assert.match(h.calls[0].message, /一轮里的鲸鱼风铃/);
});

test('presence follows the live companion main window instead of the first one', () => {
  const window = (id, mouse) => ({ id, transport: 'local', workspaceIdentity: { id: mouse } });
  const windows = [
    window('comp-a', 'companion'), window('comp-b', 'companion'),
    window('desk-a', 'desk'), window('desk-b', 'desk'),
  ];
  const statuses = { 'comp-a': { state: 'idle' }, 'comp-b': { state: 'stopped' },
    'desk-a': { state: 'idle' }, 'desk-b': { state: 'stopped' } };
  const manager = { activeCompanionWindow: list => list.find(item => item.id === 'comp-b') || null };
  const payload = homePresence(windows, statuses, manager);
  assert.equal(payload.agents.companion.state, 'stopped', 'the live main window decides, not the first one');
  assert.equal(payload.agents.desk.state, 'idle', 'other workspaces keep the first main window');
  assert.equal(homePresence(windows, statuses).agents.companion.state, 'idle',
    'without the companion service nothing changes');
});
