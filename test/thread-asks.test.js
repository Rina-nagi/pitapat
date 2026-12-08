const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { open } = require('../src/db');
const { ensure: ensureMetadataSchema } = require('../src/lib/schema-metadata');
const { createOrderHold } = require('../src/lib/order-hold');
const { createThreadAsks } = require('../src/lib/thread-asks');
const { createDeliveryFlowStub } = require('./delivery-flow-stub.cjs');
const { createMainAgent } = require('../src/lib/main-agent');
const bus = require('../src/lib/event-bus');

// A throwaway store + hold + askFlow, one per test. `deps` lets tests stub the
// roster/manager/main-agent setting — lib tests never boot the HTTP stack.
function makeRig({ dataDir, roster = [], sents = {}, mainAgent = null, dispatcher = null,
  identity: identityOverride = null, workspace: workspaceOverride = null, phonePush = null } = {}) {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'asks-'));
  const dbPath = path.join(dir, 'test.db');
  const store = open(dbPath);
  ensureMetadataSchema(store.db);
  const identity = identityOverride || {
    normalizeAgentId: (x) => String(x || '').trim(),
    displayNameOf: (x) => String(x || ''),
    sameMouse: (left, right) => String(left || '').trim() === String(right || '').trim(),
  };
  const notifications = [];
  const hold = createOrderHold({
    store, identity, notifier: { send: async (...args) => { notifications.push(args); } },
    workspace: workspaceOverride || { isSelfManaged: () => true },
    deliveryFlow: createDeliveryFlowStub(),
  });
  const sent = [];
  const manager = {
    sendBackgroundMessage: (id, msg, opts) => {
      if (sents[id] === 'fail') throw new Error('no runtime');
      sent.push({ id, msg });
      return { ok: true };
    },
  };
  const rows = roster.map((r) => typeof r === 'string' ? { id: r } : r);
  if (mainAgent !== null) {
    fs.writeFileSync(path.join(dir, 'main-agent.json'), JSON.stringify({ workspace: mainAgent }));
  }
  const mainAgentOwner = createMainAgent({ dataDir: dir, roster: () => rows, workspaces: () => [] });
  const asks = createThreadAsks({ store, hold, roster: () => rows, manager, mainAgent: mainAgentOwner, identity, dispatcher, phonePush });
  const addThread = (name, { owner = 'win-a', project = 'proj-a', needs_human = '', archived = false } = {}) => {
    store.thread.create.run(name, owner, 'discussing', 'public', 'main', '', '', null, '', '', null, '');
    if (project) store.db.prepare(`UPDATE threads SET project = ? WHERE name = ?`).run(project, name);
    if (needs_human) store.db.prepare(`UPDATE threads SET needs_human = ? WHERE name = ?`).run(needs_human, name);
    if (archived) store.db.prepare(`UPDATE threads SET archived_at = datetime('now') WHERE name = ?`).run(name);
    return store.thread.get.get(name);
  };
  const addOrder = (id, status = 'in_progress') => {
    store.db.prepare('INSERT OR IGNORE INTO projects (id,name,prefix) VALUES (?,?,?)')
      .run('proj-a', 'Project A', 'MOU');
    store.order.create.run({ id, project_id: 'proj-a', title: 't', description: '',
      status, assignee: 'win-a', repo: null, created_by: 't', timeline: '[]' });
    if (status !== 'draft') {
      store.db.prepare(`UPDATE work_orders SET status = ? WHERE id = ?`).run(status, id);
    }
    return store.order.getById.get(id);
  };
  const addWindow = (r) => rows.push(typeof r === 'string' ? { id: r } : r);
  const threadLog = (name) => store.threadLog.byThread.all(name);
  return { store, hold, asks, sent, notifications, addThread, addOrder, addWindow, threadLog, dir, identity, mainAgentOwner, manager };
}

// ---------- ask ----------

test('ask with an order pauses it, logs the line, and dms the main agent', async () => {
  const rig = makeRig({ roster: [{ id: 'main-1', workspace: 'ws-main' }, { id: 'win-a', workspace: 'ws1' }], mainAgent: 'ws-main' });
  rig.addThread('线甲');
  rig.addOrder('APP-N');
  const r = rig.asks.askOn({ name: '线甲', who: 'win-a', text: '要不要开？', order: 'APP-N' });
  assert.equal(r.ask.state, 'open');
  assert.equal(r.ask.order_id, 'APP-N');
  assert.equal(r.ask.asked_by, 'win-a');
  const o = rig.store.order.getById.get('APP-N');
  assert.equal(o.status, 'paused');
  assert.match(o.pause_reason, /^等拍板：要不要开？/);
  assert.ok(rig.threadLog('线甲').some((l) => l.what.includes('待拍板：要不要开？（挂起 APP-N）')));
  const undelivered = await rig.asks.runEffects(r.effects);
  assert.deepEqual(undelivered, []);
  assert.equal(rig.sent.length, 1);
  assert.equal(rig.sent[0].id, 'main-1');
  // 整句相等：和改之前同一个输入、同一句话（旧拼法逐字相同）。
  assert.equal(rig.sent[0].msg, `【待拍板 #${r.ask.id}】proj-a · 线甲：win-a 问：要不要开？（挂起了 APP-N）`);
});

test('ask pause wakes another mouse immediately but not the assignee own side window', async () => {
  const mouse = id => ({ 'win-main': 'worker', 'win-side': 'worker', other: 'other' }[id]);
  const identity = {
    normalizeAgentId: id => id,
    displayNameOf: id => id,
    sameMouse: (left, right) => mouse(left) && mouse(left) === mouse(right),
  };
  const workspace = { isSelfManaged: () => true };
  const events = [];
  const onWake = event => { if (event.immediateInterjection) events.push(event); };
  bus.on('group:dispatch_mentions', onWake);
  try {
    const own = makeRig({ identity, workspace, roster: ['win-main', 'win-side'] });
    own.addThread('自己的问题', { owner: 'win-side' });
    own.addOrder('APP-OWN');
    own.store.order.setAssignee.run('win-main', 'APP-OWN');
    await own.asks.runEffects(own.asks.askOn({
      name: '自己的问题', who: 'win-side', text: '自己问', order: 'APP-OWN',
    }).effects);
    assert.equal(events.length, 0, 'a side window does not wake its own mouse');
    own.store.close();
    fs.rmSync(own.dir, { recursive: true, force: true });

    const other = makeRig({ identity, workspace, roster: ['win-main', 'other'] });
    other.addThread('别人提问', { owner: 'other' });
    other.addOrder('APP-OTHER');
    other.store.order.setAssignee.run('win-main', 'APP-OTHER');
    await other.asks.runEffects(other.asks.askOn({
      name: '别人提问', who: 'other', text: '理由-挂起-7Q3', order: 'APP-OTHER',
    }).effects);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].to, ['win-main']);
    assert.match(events[0].content, /理由-挂起-7Q3/);
    assert.equal(other.notifications.length, 0, 'the stop notice does not push the phone');
    other.store.close();
    fs.rmSync(other.dir, { recursive: true, force: true });
  } finally {
    bus.off('group:dispatch_mentions', onWake);
  }
});

test('ask on a missing or un-pausable order creates nothing — no half-done', async () => {
  const rig = makeRig({ roster: ['win-a'] });
  rig.addThread('线甲');
  // The un-pausable order first: this is where an "ignore the pause failure"
  // mutant would still write the ask row and the log line (atomicity evidence).
  rig.addOrder('APP-N', 'submitted');   // submitted → paused is not a real transition
  // Swallow the call's outcome first so the state assertions run even under an
  // "ignore the pause failure" mutant — the red must land on the row/log/status.
  let threw = null;
  try { rig.asks.askOn({ name: '线甲', who: 'win-a', text: 'x', order: 'APP-N' }); } catch (e) { threw = e; }
  assert.equal(rig.asks.unclosedAsks('线甲').length, 0, 'no ask row when the pause failed');
  assert.equal(rig.threadLog('线甲').filter((l) => l.what.includes('待拍板')).length, 0, 'no log line');
  assert.equal(rig.store.order.getById.get('APP-N').status, 'submitted');
  assert.match(String(threw && threw.message), /挂不起来/);
  assert.throws(() => rig.asks.askOn({ name: '线甲', who: 'win-a', text: 'x', order: 'APP-9' }), /不存在/);
  assert.equal(rig.asks.unclosedAsks('线甲').length, 0);
});

test('asking from the main window itself sends no dm', async () => {
  const rig = makeRig({ roster: [
    { id: 'main-1', workspace: 'ws-main' },
    { id: 'side-1', workspace: 'ws-main', side: { parent: 'main-1', branch: 'b', parentThread: 't', collected: false } },
  ], mainAgent: 'ws-main' });
  rig.addThread('线甲');
  await rig.asks.runEffects(rig.asks.askOn({ name: '线甲', who: 'main-1', text: 'x' }).effects);
  assert.equal(rig.sent.length, 0);
});

test('asking from the main agent workspace side window dms the main window', async () => {
  const identity = {
    normalizeAgentId: (x) => String(x || '').trim(),
    displayNameOf: (x) => (x === 'side-1' ? '侧一' : String(x || '')),
    sameMouse: (left, right) => String(left || '').trim() === String(right || '').trim(),
  };
  const rig = makeRig({ roster: [
    { id: 'main-1', workspace: 'ws-main' },
    { id: 'side-1', workspace: 'ws-main', side: { parent: 'main-1', branch: 'b', parentThread: 't', collected: false } },
  ], mainAgent: 'ws-main', identity });
  rig.addThread('线甲');
  rig.addOrder('APP-N');
  const r = rig.asks.askOn({ name: '线甲', who: 'side-1', text: '要不要开？', order: 'APP-N' });
  assert.deepEqual(await rig.asks.runEffects(r.effects), []);
  assert.equal(rig.sent.length, 1);
  assert.equal(rig.sent[0].id, 'main-1');
  assert.match(rig.sent[0].msg, /【待拍板 #\d+】proj-a · 线甲：侧一 问：要不要开？（挂起了 APP-N）/);
  const again = rig.asks.askOn({ name: '线甲', who: 'side-1', text: '只问一句' });
  await rig.asks.runEffects(again.effects);
  assert.equal(rig.sent.length, 2);
  assert.match(rig.sent[1].msg, /侧一 问：只问一句（没挂单）/);
});

test('askOn with a workspace signature who but a window origin notifies by the origin window', async () => {
  const identity = {
    normalizeAgentId: (x) => String(x || '').trim(),
    displayNameOf: (x) => (x === 'side-1' ? '侧一' : String(x || '')),
    sameMouse: (left, right) => String(left || '').trim() === String(right || '').trim(),
  };
  const rig = makeRig({ roster: [
    { id: 'main-1', workspace: 'ws-main' },
    { id: 'side-1', workspace: 'ws-main', side: { parent: 'main-1', branch: 'b', parentThread: 't', collected: false } },
  ], mainAgent: 'ws-main', identity });
  rig.addThread('线甲');
  // crew 的 thread_* 签名是工作区身份（who 落库照旧），判定和显示名都看发起窗口
  const r = rig.asks.askOn({ name: '线甲', who: 'ws-main', text: '副窗问的', origin: 'side-1' });
  assert.equal(r.ask.asked_by, 'ws-main', 'asked_by 照旧落签名身份');
  assert.deepEqual(await rig.asks.runEffects(r.effects), []);
  assert.equal(rig.sent.length, 1);
  assert.equal(rig.sent[0].id, 'main-1');
  assert.match(rig.sent[0].msg, /【待拍板 #\d+】proj-a · 线甲：侧一 问：副窗问的（没挂单）/);
  // 主窗自己发起（who 同为工作区身份）⇒ 不叫自己
  await rig.asks.runEffects(rig.asks.askOn({ name: '线甲', who: 'ws-main', text: '主窗问的', origin: 'main-1' }).effects);
  assert.equal(rig.sent.length, 1);
});

test('asking as the main agent workspace id or home identity (not a window) keeps the workspace verdict: no dm', async () => {
  const rig = makeRig({ roster: [
    { id: 'main-1', workspace: 'ws-main', workspaceIdentity: { id: 'architect-home' } },
    { id: 'side-1', workspace: 'ws-main', side: { parent: 'main-1', branch: 'b', parentThread: 't', collected: false }, workspaceIdentity: { id: 'architect-home' } },
  ], mainAgent: 'ws-main' });
  rig.addThread('线甲');
  // who 是主 agent 的工作区 id（名册命中 a.workspace 支，认不出是哪个窗口）
  await rig.asks.runEffects(rig.asks.askOn({ name: '线甲', who: 'ws-main', text: 'x' }).effects);
  assert.equal(rig.sent.length, 0);
  // who 是主 agent 工作区的家里身份 id（名册命中 a.workspaceIdentity?.id 支）
  await rig.asks.runEffects(rig.asks.askOn({ name: '线甲', who: 'architect-home', text: 'y' }).effects);
  assert.equal(rig.sent.length, 0);
});

test('the legacy needs_human PATCH with a non-scoped caller (owner = main agent workspace) sends no dm', async () => {
  const rig = makeRig({ roster: [
    { id: 'main-1', workspace: 'ws-main' },
    { id: 'side-1', workspace: 'ws-main', side: { parent: 'main-1', branch: 'b', parentThread: 't', collected: false } },
  ], mainAgent: 'ws-main' });
  rig.addThread('线甲', { owner: 'ws-main' });
  // 非小机令牌（桌面/手机）的 PATCH：who 两样都空 ⇒ by 落成线的主人 ws-main
  await rig.asks.runEffects(rig.asks.replacePending({ name: '线甲', value: '等她拍板', who: '' }).effects);
  assert.equal(rig.sent.length, 0);
  assert.deepEqual(rig.asks.unclosedAsks('线甲').map((a) => a.text), ['等她拍板']);
});

test('missing main-agent config, bad json, unknown or ambiguous workspace → undelivered "main"', async () => {
  // not set at all
  const a = makeRig({ roster: [{ id: 'main-1', workspace: 'ws-main' }, { id: 'win-a', workspace: 'ws1' }] });
  a.addThread('线甲');
  assert.deepEqual(await a.asks.runEffects(a.asks.askOn({ name: '线甲', who: 'win-a', text: 'x' }).effects), ['main']);

  // written after boot — read fresh every ask
  fs.writeFileSync(path.join(a.dir, 'main-agent.json'), JSON.stringify({ workspace: 'ws-main' }));
  const und = await a.asks.runEffects(a.asks.askOn({ name: '线甲', who: 'win-a', text: 'y' }).effects);
  assert.deepEqual(und, [], 'setting written after startup takes effect');
  assert.equal(a.sent.length, 1);
  assert.equal(a.sent[0].id, 'main-1');

  // bad json
  const b = makeRig({ roster: [{ id: 'win-a', workspace: 'ws1' }] });
  b.addThread('线甲');
  fs.writeFileSync(path.join(b.dir, 'main-agent.json'), 'not json{');
  assert.deepEqual(await b.asks.runEffects(b.asks.askOn({ name: '线甲', who: 'win-a', text: 'x' }).effects), ['main']);

  // unknown workspace
  const c = makeRig({ roster: [{ id: 'win-a', workspace: 'ws1' }], mainAgent: 'ws-nope' });
  c.addThread('线甲');
  assert.deepEqual(await c.asks.runEffects(c.asks.askOn({ name: '线甲', who: 'win-a', text: 'x' }).effects), ['main']);

  // two non-side windows in the workspace — ⛔ never guess
  const d = makeRig({ roster: [
    { id: 'm1', workspace: 'ws-main' }, { id: 'm2', workspace: 'ws-main' }, { id: 'win-a', workspace: 'ws1' },
  ], mainAgent: 'ws-main' });
  d.addThread('线甲');
  assert.deepEqual(await d.asks.runEffects(d.asks.askOn({ name: '线甲', who: 'win-a', text: 'x' }).effects), ['main']);
});

test('ask delivery calls the injected main-agent owner instead of keeping a private resolver', async () => {
  const rig = makeRig({ roster: [
    { id: 'file-main', workspace: 'from-file' },
    { id: 'owner-main', workspace: 'from-owner' },
    { id: 'win-a', workspace: 'ws1' },
  ], mainAgent: 'from-file' });
  let resolves = 0;
  rig.mainAgentOwner.resolve = () => {
    resolves += 1;
    return { workspace: 'from-owner', window: 'owner-main', problem: null };
  };
  rig.addThread('线甲');
  await rig.asks.runEffects(rig.asks.askOn({ name: '线甲', who: 'win-a', text: 'x' }).effects);
  assert.equal(rig.sent[0].id, 'owner-main');
  assert.equal(resolves, 1, 'the production ask entry calls the shared owner');
});

test('ask on a missing thread 404s', () => {
  const rig = makeRig({ roster: ['win-a'] });
  assert.throws(() => rig.asks.askOn({ name: '没有这条', who: 'win-a', text: 'x' }), (e) => e.code === 'not_found');
});

// ---------- reply ----------

test('reply flips state, logs, and dms to/cc with the five required parts', async () => {
  const rig = makeRig({ roster: [{ id: 'win-a', workspace: 'ws1' }, { id: 'win-b', workspace: 'ws2' }] });
  rig.addThread('线甲');
  const ask = rig.asks.askOn({ name: '线甲', who: 'win-a', text: '多行\n问题' }).ask;
  const r = rig.asks.replyAsk({ id: ask.id, to: 'win-a', cc: ['win-b'], text: '回这个' });
  assert.equal(r.ask.state, 'replied');
  assert.deepEqual(r.ask.reply, { to: 'win-a', cc: ['win-b'], text: '回这个', at: r.ask.reply.at });
  assert.ok(rig.threadLog('线甲').some((l) => l.who === 'human' && l.what.includes('回复了待拍板')));
  const undelivered = await rig.asks.runEffects(r.effects);
  assert.deepEqual(undelivered, []);
  assert.equal(rig.sent.length, 2);
  const [to, cc] = rig.sent;
  assert.equal(to.id, 'win-a');
  for (const frag of ['【待拍板 #' + ask.id + ' 有回复了】', '问题（win-a）：多行\n问题', 'proj-a · 线甲', '她的回复：回这个', '抄送：win-b', 'mousecrew_crew']) {
    assert.ok(to.msg.includes(frag), `reply body missing ${frag}`);
  }
  assert.equal(cc.id, 'win-b');
  assert.match(cc.msg, /^抄送：这件交给了 win-a\n/);
});

test('reply to an id not in the roster 400s; closed ask 409s', async () => {
  const rig = makeRig({ roster: [{ id: 'win-a', workspace: 'ws1' }] });
  rig.addThread('线甲');
  const ask = rig.asks.askOn({ name: '线甲', who: 'win-a', text: 'x' }).ask;
  assert.throws(() => rig.asks.replyAsk({ id: ask.id, to: 'ghost', text: 'y' }), /名册/);
  rig.asks.closeAsk({ id: ask.id, who: 'win-a', decision: 'done' });
  assert.throws(() => rig.asks.replyAsk({ id: ask.id, to: 'win-a', text: 'y' }), (e) => e.code === 'already_closed');
});

// ---------- close ----------

test('close resumes the held order and reports it', async () => {
  const rig = makeRig({ roster: ['win-a'] });
  rig.addThread('线甲');
  rig.addOrder('APP-N');
  const ask = rig.asks.askOn({ name: '线甲', who: 'win-a', text: '要不要开？', order: 'APP-N' }).ask;
  const r = rig.asks.closeAsk({ id: ask.id, who: 'win-a', decision: '开' });
  assert.equal(r.ask.state, 'closed');
  assert.deepEqual(r.order, { id: 'APP-N', resumed: true });
  assert.equal(rig.store.order.getById.get('APP-N').status, 'in_progress');
  assert.equal(rig.store.order.getById.get('APP-N').pause_reason, null);
});

test('close leaves an order that is no longer held by this ask alone', async () => {
  const rig = makeRig({ roster: ['win-a'] });
  rig.addThread('线甲');
  rig.addOrder('APP-N');
  const ask = rig.asks.askOn({ name: '线甲', who: 'win-a', text: 'x', order: 'APP-N' }).ask;
  // someone else released it meanwhile
  rig.store.order.setBlockFields.run(null, '别的原因', 'APP-N');
  const r = rig.asks.closeAsk({ id: ask.id, who: 'win-a', decision: 'fine' });
  assert.equal(r.ask.state, 'closed');
  assert.equal(r.order.resumed, false);
  assert.match(r.order.reason, /别的原因|挂着/);
  assert.equal(rig.store.order.getById.get('APP-N').status, 'paused');
});

test('an open ask can close too; closed 409s on a second close', async () => {
  const rig = makeRig({ roster: ['win-a'] });
  rig.addThread('线甲');
  const ask = rig.asks.askOn({ name: '线甲', who: 'win-a', text: 'x' }).ask;
  const r = rig.asks.closeAsk({ id: ask.id, who: 'win-a', decision: '不用等了' });
  assert.equal(r.ask.state, 'closed');
  assert.equal(r.order, null);
  assert.throws(() => rig.asks.closeAsk({ id: ask.id, who: 'win-a', decision: 'again' }), (e) => e.code === 'already_closed');
});

// ---------- §5 legacy PATCH translation ----------

test('replacePending diffs lines: adds open, removes close, keeps both', async () => {
  const rig = makeRig({ roster: ['win-a'], mainAgent: null });
  rig.addThread('线甲');
  const r1 = rig.asks.replacePending({ name: '线甲', value: '第一件\n第二件', who: 'win-a' });
  assert.equal(rig.asks.unclosedAsks('线甲').length, 2);
  assert.equal(rig.asks.pendingText('线甲'), '第一件\n第二件');
  const r2 = rig.asks.replacePending({ name: '线甲', value: '第二件\n第三件', who: 'win-a' });
  const open = rig.asks.unclosedAsks('线甲');
  assert.equal(open.length, 2);
  assert.equal(rig.asks.pendingText('线甲'), '第二件\n第三件');
  // identical duplicates keep count, close the later
  rig.asks.replacePending({ name: '线甲', value: '同\n同\n同', who: 'win-a' });
  assert.equal(rig.asks.unclosedAsks('线甲').length, 3);
  rig.asks.replacePending({ name: '线甲', value: '同', who: 'win-a' });
  assert.equal(rig.asks.unclosedAsks('线甲').length, 1);
  rig.asks.replacePending({ name: '线甲', value: '', who: 'win-a' });
  assert.equal(rig.asks.pendingText('线甲'), '');
});

// ---------- §6 migration ----------

test('the needs_human column migrates once: one ask per line, then the column is empty', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asks-mig-'));
  // seed an old-shape db: column populated BEFORE thread-asks exists
  const store = open(path.join(dir, 'test.db'));
  ensureMetadataSchema(store.db);
  store.thread.create.run('线甲', 'win-a', 'discussing', 'public', 'main', '', '', null, '', '', null, '');
  store.db.prepare(`UPDATE threads SET needs_human = ?, updated_at = '2026-10-20 12:00:00' WHERE name = '线甲'`).run('一\n\n二');
  store.close();

  const first = makeRig({ dataDir: dir, roster: ['win-a'] });
  const asks1 = first.asks.unclosedAsks('线甲');
  assert.equal(asks1.length, 2);
  assert.ok(asks1.every((a) => a.asked_at_estimated));
  assert.equal(first.store.thread.get.get('线甲').needs_human, '');
  assert.equal(first.asks.pendingText('线甲'), '一\n二');
  first.store.close();

  // reopen: no double migration
  const second = makeRig({ dataDir: dir, roster: ['win-a'] });
  assert.equal(second.asks.unclosedAsks('线甲').length, 2);
  second.store.close();
});

// ---------- list ----------

test('asker metadata uses the live same roster for all transports and leaves the generic export unchanged', t => {
  const side = { id: 'side', workspaceIdentity: { id: 'seat' }, transport: 'remote', side: { parentThread: 'Metadata' } };
  const rig = makeRig({ roster: [
    { id: 'foreign', workspace: 'other', side: { branch: 'Metadata' } },
    { id: 'main', workspace: 'seat' }, side,
  ] });
  t.after(() => { rig.store.close(); fs.rmSync(rig.dir, { recursive: true, force: true }); });
  rig.addThread('Metadata', { project: 'app' });
  const { ask } = rig.asks.askOn({ name: 'Metadata', who: 'seat', text: 'Question' });
  assert.deepEqual(ask.asker, { window: 'side', name: 'seat' });
  assert.equal(ask.can_dismiss, true);
  assert.deepEqual(rig.asks.listAsks()[0], ask);
  assert.deepEqual(rig.asks.unclosedAsks('Metadata')[0], ask);
  const generic = require('../src/lib/thread-asks').unclosedAsksOf(rig.store, 'Metadata')[0];
  assert.equal(generic.id, ask.id);
  assert.equal(generic.asker, undefined);
  assert.equal(generic.can_dismiss, undefined);
  side.side.parentThread = 'Other';
  assert.equal(rig.asks.listAsks()[0].asker.window, 'main');
  assert.equal(rig.asks.unclosedAsks('Metadata')[0].asker.window, 'main');
  const missing = rig.asks.askOn({ name: 'Metadata', who: 'missing', text: 'No window' }).ask;
  assert.deepEqual(missing.asker, { window: null, name: 'missing' });
});

test('asker fallback selects the recently speaking side and accepts a missing manager', t => {
  const roster = [
    { id: 'recent', workspace: 'seat', side: { branch: 'Other' } },
    { id: 'older', workspace: 'seat', side: { branch: 'Else' } },
  ];
  const rig = makeRig({ roster });
  t.after(() => { rig.store.close(); fs.rmSync(rig.dir, { recursive: true, force: true }); });
  rig.manager.runtime = id => ({ listSessions: () => ({ sessions: [
    { lastActiveAt: id === 'recent' ? '2026-11-25T10:00:00Z' : '2026-11-24T10:00:00Z' },
  ] }) });
  rig.addThread('Metadata');
  assert.equal(rig.asks.askOn({ name: 'Metadata', who: 'seat', text: 'Question' }).ask.asker.window, 'recent');
  const noManager = createThreadAsks({ store: rig.store, hold: rig.hold, roster: () => roster,
    mainAgent: rig.mainAgentOwner, identity: rig.identity });
  assert.equal(noManager.listAsks()[0].asker.window, 'older');
});

test('listAsks defaults to open+replied, honors state/project/thread/archived', async () => {
  const rig = makeRig({ roster: ['win-a'] });
  rig.addThread('线甲', { project: 'p1' });
  rig.addThread('线乙', { project: 'p2' });
  rig.addThread('线丙', { project: 'p1' });
  rig.asks.askOn({ name: '线甲', who: 'win-a', text: 'a' });
  const b = rig.asks.askOn({ name: '线乙', who: 'win-a', text: 'b' }).ask;
  rig.asks.replyAsk({ id: b.id, to: 'win-a', text: 'r' });
  const c = rig.asks.askOn({ name: '线甲', who: 'win-a', text: 'c' }).ask;
  rig.asks.closeAsk({ id: c.id, who: 'win-a', decision: 'x' });
  rig.asks.askOn({ name: '线丙', who: 'win-a', text: 'arch' });
  rig.store.db.prepare(`UPDATE threads SET archived_at = datetime('now') WHERE name = '线丙'`).run();
  // archived thread's ask is hidden by default, visible with include_archived
  const dft = rig.asks.listAsks({});
  assert.deepEqual(dft.map((a) => a.text), ['a', 'b']);
  assert.deepEqual(rig.asks.listAsks({ includeArchived: true }).map((a) => a.text), ['a', 'b', 'arch']);
  assert.deepEqual(rig.asks.listAsks({ state: 'closed' }).map((a) => a.text), ['c']);
  assert.deepEqual(rig.asks.listAsks({ state: 'open' }).map((a) => a.text), ['a']);
  assert.deepEqual(rig.asks.listAsks({ project: 'p2' }).map((a) => a.text), ['b']);
  // space: local threads all count as 「工作」 — unset / 工作 / all ⇒ in scope,
  // any other value ⇒ empty (not an error, not ignored)
  assert.deepEqual(rig.asks.listAsks({ space: '工作' }).map((a) => a.text), []);
  assert.deepEqual(rig.asks.listAsks({ space: 'all' }).map((a) => a.text), ['a', 'b']);
  assert.deepEqual(rig.asks.listAsks({ space: '别处' }).map((a) => a.text), []);
  assert.deepEqual(rig.asks.listAsks({ thread: '线乙' }).map((a) => a.text), ['b']);
  assert.throws(() => rig.asks.listAsks({ state: 'bogus' }), /state 只能是/);
});

// ---------- recipients ----------
test('recipients: 只列没收起的窗口（含醒着的副窗，显示名回退 id）', () => {
  const rig = makeRig({ roster: [{ id: 'win-a', displayName: '甲' }, { id: 'win-b', displayName: '乙', side: { parent: 'win-a' } },
    { id: 'win-z', displayName: '收起', side: { parent: 'win-a', collected: true } }] });
  assert.deepEqual(rig.asks.recipients(), [{ id: 'win-a', name: '甲' }, { id: 'win-b', name: '乙' }]);
});

test('recipients: 新建/归档一只窗口马上反映（现读名册，不是启动快照）', () => {
  const rig = makeRig({ roster: [{ id: 'win-a', displayName: '甲' }] });
  assert.deepEqual(rig.asks.recipients(), [{ id: 'win-a', name: '甲' }]);
  rig.addWindow({ id: 'win-c', displayName: '丙' });
  assert.deepEqual(rig.asks.recipients(), [{ id: 'win-a', name: '甲' }, { id: 'win-c', name: '丙' }]);
});

test('recipients: 名单里每个 id 拿去回复都过，名单外的被拒', () => {
  const rig = makeRig({ roster: [{ id: 'win-a', displayName: '甲' }, { id: 'win-b', side: { parent: 'win-a' } }] });
  rig.addThread('主线');
  const { ask } = rig.asks.askOn({ name: '主线', who: 'win-a', text: '怎么办？' });
  for (const r of rig.asks.recipients()) {
    const out = rig.asks.replyAsk({ id: ask.id, to: r.id, cc: [], text: `回 ${r.id}` });
    assert.equal(out.ask.reply.to, r.id);
  }
  assert.throws(() => rig.asks.replyAsk({ id: ask.id, to: 'win-ghost', cc: [], text: '喂' }), /不在窗口名册里/);
});

test('recipients: 收起的副窗不在名单里，回给它、抄送它照旧过；名册外的照旧拒', () => {
  const rig = makeRig({ roster: [{ id: 'win-a', displayName: '甲' }, { id: 'win-z', side: { parent: 'win-a', collected: true } }] });
  rig.addThread('主线');
  const first = rig.asks.askOn({ name: '主线', who: 'win-a', text: '一' }).ask;
  assert.equal(rig.asks.replyAsk({ id: first.id, to: 'win-z', cc: [], text: '回' }).ask.reply.to, 'win-z');
  const second = rig.asks.askOn({ name: '主线', who: 'win-a', text: '二' }).ask;
  assert.deepEqual(rig.asks.replyAsk({ id: second.id, to: 'win-a', cc: ['win-z'], text: '抄' }).ask.reply.cc, ['win-z']);
  assert.throws(() => rig.asks.replyAsk({ id: second.id, to: 'win-a', cc: ['win-ghost'], text: '喂' }), /不在窗口名册里/);
});

test('a wake addresses both the dispatch and the stored notice to the recipient window', () => {
  const bus = require('../src/lib/event-bus');
  const { hold } = makeRig();
  const posted = [];
  const dispatched = [];
  const onPost = (e) => posted.push(e);
  const onDispatch = (e) => dispatched.push(e);
  bus.on('group:post', onPost);
  bus.on('group:dispatch_mentions', onDispatch);
  try {
    hold.wake({ id: 'WO-1', status: 'assigned', title: 't' }, 'win-a', 'new work for you');
    assert.deepEqual(dispatched[0].to, ['win-a'], 'the wake is addressed to the window, not derived from the @name');
    assert.deepEqual(dispatched[0].orderRef, { id: 'WO-1', record: true });
    assert.deepEqual(posted[0].extraMeta.to, ['win-a'], 'the stored copy carries the same recipient');
    assert.match(posted[0].content, /^@win-a /, 'the text still reads as a mention for humans');
  } finally {
    bus.off('group:post', onPost);
    bus.off('group:dispatch_mentions', onDispatch);
  }
});

test('a closed ask on a thread that later turns private stays out of the default list, visible in space=all (B5)', () => {
  const rig = makeRig({ roster: [{ id: 'win-a', workspace: 'ws1' }] });
  rig.addThread('线私');
  const asked = rig.asks.askOn({ name: '线私', who: 'win-a', text: '定不定？' });
  rig.asks.closeAsk({ id: asked.ask.id, who: 'win-a', decision: '先这样' });
  // The thread flips private afterwards (status/kind move with space, like
  // the real flipSpace transaction): the closed ask row must not leak into
  // the public list, but space=all still lists it.
  rig.store.db.prepare(`UPDATE threads SET space='private', status='idea', kind='' WHERE name='线私'`).run();
  const byState = (x) => rig.asks.listAsks(x).map((a) => a.id);
  assert.deepEqual(byState({ state: 'closed' }), [], 'private space ask is not in the public default');
  assert.deepEqual(byState({ state: 'closed', space: 'public' }), [], 'same under an explicit public filter');
  assert.deepEqual(byState({ state: 'closed', space: 'all' }), [asked.ask.id], 'space=all still sees it');
  assert.deepEqual(byState({ space: '工作' }), [], 'the dropped 工作 word answers empty, not an error');
});

test('unclosedAsksOf(store) reads the same board without an instance', async () => {
  const rig = makeRig({});
  const { unclosedAsksOf } = require('../src/lib/thread-asks');
  const row = rig.addThread('线甲', { project: 'proj-b' });
  rig.asks.askOn({ name: '线甲', who: 'win-a', text: '第一件' });
  rig.asks.askOn({ name: '线甲', who: 'win-a', text: '第二件' });

  assert.deepEqual(unclosedAsksOf(rig.store, '线甲').map((a) => a.text), ['第一件', '第二件']);
  assert.equal(unclosedAsksOf(rig.store, '线甲')[0].project, 'proj-b');
  assert.equal(unclosedAsksOf(rig.store, '不存在的线').length, 0);
});

test('an ask that holds an order plays the card and the wake before the dm (B4)', async () => {
  const trace = [];
  const rig = makeRig({
    roster: [{ id: 'main-1', workspace: 'ws-main' }, { id: 'win-a', workspace: 'ws1' }],
    mainAgent: 'ws-main',
    dispatcher: {
      deliverDirect: (id, _message, options) => {
        trace.push('dm');
        options.onAccepted({ id, pending: new Promise(() => {}) });
        return new Promise(() => {});
      },
    },
  });
  rig.addThread('线甲');
  rig.addOrder('APP-N');
  rig.store.order.setAssignee.run('main-1', 'APP-N');   // 负责人不是发问的那只：叫停那一条才会发出去
  const play = rig.hold.play.bind(rig.hold);
  rig.hold.play = (list) => { trace.push(...list.map((e) => e.type)); return play(list); };
  const r = rig.asks.askOn({ name: '线甲', who: 'win-a', text: '要不要开？', order: 'APP-N' });
  assert.deepEqual(r.effects.map((e) => e.type), ['card', 'wake', 'dm'], '挂起卡片、叫停、再问话');
  await rig.asks.runEffects(r.effects);
  assert.deepEqual(trace, ['card', 'wake', 'dm'], '问话 ⛔ 越过前面的挂起和叫停');
  rig.store.close();
  fs.rmSync(rig.dir, { recursive: true, force: true });
});

function pushStub(impl = async () => ({ targets: 1 })) {
  const calls = [];
  return { calls, notify(...args) { calls.push(args); return impl(...args); } };
}

test('开一件待拍板：问话递过去以后，手机收到一条「待拍板 · 线名」，正文是问题开头', async () => {
  const push = pushStub();
  const rig = makeRig({ roster: [{ id: 'main-1', workspace: 'ws-main' }, { id: 'win-a', workspace: 'ws1' }],
    mainAgent: 'ws-main', phonePush: push });
  rig.addThread('线甲');
  const r = rig.asks.askOn({ name: '线甲', who: 'win-a', text: '第一行问题\n第二行细节', origin: 'win-a' });
  assert.deepEqual(r.effects.map((e) => e.type), ['dm', 'push'], '问话在前、推送在后');
  assert.deepEqual(await rig.asks.runEffects(r.effects), [], '推送不计进「哪扇窗没递到」');
  assert.equal(push.calls.length, 1, '同一件只推一次');
  const [kind, id, title, body, attachments, notificationId] = push.calls[0];
  assert.equal(kind, 'ask');
  assert.equal(String(id), String(r.ask.id));
  assert.equal(title, '待拍板 · 线甲');
  assert.equal(body, '第一行问题');
  assert.deepEqual(attachments, []);
  assert.equal(notificationId, `ask-${r.ask.id}`);
  rig.store.close();
  fs.rmSync(rig.dir, { recursive: true, force: true });
});

test('推送不等：推送一直不回来，问人那次 runEffects 照样收尾', async () => {
  const push = pushStub(() => new Promise(() => {}));
  const rig = makeRig({ roster: [{ id: 'main-1', workspace: 'ws-main' }, { id: 'win-a', workspace: 'ws1' }],
    mainAgent: 'ws-main', phonePush: push });
  rig.addThread('线甲');
  const r = rig.asks.askOn({ name: '线甲', who: 'win-a', text: '要不要开？', origin: 'win-a' });
  const played = await Promise.race([rig.asks.runEffects(r.effects).then(() => 'done'),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 300))]);
  assert.equal(played, 'done');
  assert.equal(push.calls.length, 1);
  rig.store.close();
  fs.rmSync(rig.dir, { recursive: true, force: true });
});

test('主窗自己问也推手机：私聊照旧不发给自己', async () => {
  const push = pushStub();
  const rig = makeRig({ roster: [{ id: 'main-1', workspace: 'ws-main' }], mainAgent: 'ws-main', phonePush: push });
  rig.addThread('线甲');
  const r = rig.asks.askOn({ name: '线甲', who: 'main-1', text: '自己问的', origin: 'main-1' });
  assert.deepEqual(r.effects.map((e) => e.type), ['push'], '没有 dm，但有推送');
  await rig.asks.runEffects(r.effects);
  assert.equal(push.calls.length, 1);
  assert.equal(push.calls[0][3], '自己问的');
  rig.store.close();
  fs.rmSync(rig.dir, { recursive: true, force: true });
});

test('推送抛错 / 没目标不改问人的结果：不抛、不多一条 undelivered', async () => {
  for (const impl of [() => { throw new Error('web-push down'); }, async () => ({ targets: 0 }), async () => { throw new Error('send failed'); }]) {
    const push = pushStub(impl);
    const rig = makeRig({ roster: [{ id: 'main-1', workspace: 'ws-main' }, { id: 'win-a', workspace: 'ws1' }],
      mainAgent: 'ws-main', phonePush: push });
    rig.addThread('线甲');
    const r = rig.asks.askOn({ name: '线甲', who: 'win-a', text: '要不要开？', origin: 'win-a' });
    assert.equal(r.ask.state, 'open');
    assert.deepEqual(await rig.asks.runEffects(r.effects), [], '只有 dm 有可能进 undelivered');
    rig.store.close();
    fs.rmSync(rig.dir, { recursive: true, force: true });
  }
});

test('PATCH needs_human 新加的一行也推一次手机', async () => {
  const push = pushStub();
  const rig = makeRig({ roster: [{ id: 'main-1', workspace: 'ws-main' }, { id: 'win-a', workspace: 'ws1' }],
    mainAgent: 'ws-main', phonePush: push });
  rig.addThread('线甲');
  const r = rig.asks.replacePending({ name: '线甲', value: '等她拍板', who: 'win-a', origin: 'win-a' });
  assert.deepEqual(r.effects.filter((e) => e.type === 'push').length, 1);
  await rig.asks.runEffects(r.effects);
  assert.equal(push.calls.length, 1);
  assert.equal(push.calls[0][3], '等她拍板');
  rig.store.close();
  fs.rmSync(rig.dir, { recursive: true, force: true });
});

test('reply + cc: a cc that can already be delivered is not held behind a side still being resumed', async () => {  const rig = makeRig({ roster: [{ id: 'side', workspace: 'ws1' }, { id: 'cc', workspace: 'ws2' }] });
  let resume;
  const gate = new Promise((resolve) => { resume = resolve; });
  const called = [];
  const asks = createThreadAsks({
    store: rig.store, hold: rig.hold, roster: () => [], manager: { runtime: () => null },
    dispatcher: {
      deliverDirect: async (id, _message, options) => {
        called.push(id);
        if (id === 'side') await gate;      // 这一只还在叫回：目标窗的队还没建好
        options.onAccepted({ id });
        return new Promise(() => {});
      },
    },
  });
  const pending = asks.runEffects([
    { type: 'dm', target: 'side', message: '回给副窗', ask: 1, thread: '线甲' },
    { type: 'dm', target: 'cc', message: '抄送', ask: 1, thread: '线甲' },
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(called, ['side', 'cc'], '第一只还在叫回时，抄送已经递出去了');
  resume();
  assert.deepEqual(await pending, []);
  rig.store.close();
  fs.rmSync(rig.dir, { recursive: true, force: true });
});
