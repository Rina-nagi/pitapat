'use strict';

// home-background.test.js — 成员这头收到家里递来的后台话：认出它不是
// 私聊、找到家里地址对得上的本机那扇窗、经本机那套递进去、回执。
//
// 一半是 HomeBackground 自己的几格；一半用真假搭的真栈：真 dispatch +
// 真 background-message.js + 测试里现写的假 claude 进程（收起的副窗那格）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const HomeBackground = require('../src/lib/HomeBackground');
const sendBackgroundMessage = require('../src/lib/background-message');
const { createDispatcher } = require('../src/lib/dispatch');
const { WorkspaceRules } = require('../src/lib/workspace');
const { buildIdentity } = require('../src/lib/identity');
const { normalizeAgent } = require('../src/config');

const flush = () => new Promise(resolve => setImmediate(resolve));
const BG_TEXT = '【待拍板 #7 有回复了】proj · 线甲\n问题（B窗）：要不要开？\n她的回复：开';

function fixture(t, { windows = [], deliver = null, ackFails = false } = {}) {
  const acks = [], delivered = [], logs = [];
  const background = new HomeBackground({
    getWindows: () => windows,
    say: (level, text, meta) => logs.push({ level, text, meta }),
    ack: async (target, dmId, status) => {
      acks.push({ target, dmId, status });
      if (ackFails) throw new Error('home down');
    },
  });
  background.setDeliver(deliver || ((id, text, options) => {
    delivered.push({ id, text, options });
    return Promise.resolve();
  }));
  return { background, acks, delivered, logs, windows };
}

const event = (over = {}) => ({ type: 'background', dmId: 'bg-1', target: 'huahua-s1a2b3c4d',
  content: BG_TEXT, ts: '2026-11-12T02:00:00.000Z', ...over });
const B_WINDOW = { id: 'w-b', displayName: 'B 窗', transport: 'local',
  homeIdentity: { id: 'huahua-s1a2b3c4d', aliases: ['花花'] } };

test('家里地址对得上本机那扇窗 ⇒ 递进去一次、以后台话的模样、回执 delivered', async t => {
  const h = fixture(t, { windows: [B_WINDOW] });
  h.background.receive(event());
  await flush();
  assert.deepEqual(h.delivered, [{ id: 'w-b', text: BG_TEXT,
    options: { showReply: false, caller: 'home-background' } }], '字一字不差、不显示回话');
  assert.deepEqual(h.acks, [{ target: 'huahua-s1a2b3c4d', dmId: 'bg-1', status: 'delivered' }]);
  assert.deepEqual(h.logs, []);
});

test('对不上家里地址、对得上名字（本机名/别名）⇒ 兜到那一扇；两扇都叫这个名 ⇒ 不猜', async t => {
  const byAlias = fixture(t, { windows: [B_WINDOW] });
  byAlias.background.receive(event({ target: '花花' }));
  await flush();
  assert.deepEqual(byAlias.delivered.map(item => item.id), ['w-b'], '别名兜得到');

  const ambiguous = fixture(t, { windows: [B_WINDOW, { ...B_WINDOW, id: 'w-b2' }] });
  ambiguous.background.receive(event({ target: '花花' }));
  await flush();
  assert.deepEqual(ambiguous.delivered, [], '多于一个命中就不猜');
  assert.deepEqual(ambiguous.acks, [], '不猜就 ⛔ 回 expired —— 家里留着，下回再递');
  assert.equal(ambiguous.logs.length, 1, '写一行原因为什么没递');
  assert.ok(ambiguous.logs[0].text.includes('花花'));
  assert.ok(!ambiguous.logs[0].text.includes('要不要开'), '⛔ 写正文');

  // 地址一模一样的两扇也是不猜：拿掉一扇以后下一回就递进去、回执 delivered
  const sameAddress = fixture(t, { windows: [B_WINDOW, { ...B_WINDOW, id: 'w-b2' }] });
  sameAddress.background.receive(event());
  await flush();
  assert.deepEqual(sameAddress.acks, [], '同一个家里地址对上两扇也不回执');
  sameAddress.windows.pop();
  sameAddress.background.receive(event());
  await flush();
  assert.deepEqual(sameAddress.delivered.map(item => item.id), ['w-b'], '下一回只剩一扇就递进去');
  assert.deepEqual(sameAddress.acks.map(ack => ack.status), ['delivered']);
});

test('本机找不到那扇窗 ⇒ 回执 expired、一个字都不递', async t => {
  const h = fixture(t, { windows: [{ ...B_WINDOW, homeIdentity: { id: 'another' } }] });
  h.background.receive(event());
  await flush();
  assert.deepEqual(h.delivered, []);
  assert.deepEqual(h.acks, [{ target: 'huahua-s1a2b3c4d', dmId: 'bg-1', status: 'expired' }]);
});

test('拉两回同一条 ⇒ 窗口只进一次（第二回只补回执）', async t => {
  const h = fixture(t, { windows: [B_WINDOW] });
  h.background.receive(event());
  await flush();
  h.background.receive(event());
  await flush();
  assert.equal(h.delivered.length, 1, '窗口只进一次');
  assert.deepEqual(h.acks.map(ack => ack.status), ['delivered', 'delivered'], '回执照旧补上');
});

test('递进窗口失败 ⇒ 不回执、下回拉照样再试一次；成功后回执一次', async t => {
  let fail = true;
  const h = fixture(t, { windows: [B_WINDOW], deliver: (id, text) => {
    if (fail) return Promise.reject(Object.assign(new Error('busy'), { code: 'busy' }));
    h.delivered.push({ id, text });
    return Promise.resolve();
  } });
  h.background.receive(event());
  await flush();
  assert.deepEqual(h.acks, [], '没递进去就不回执（家里那条留着）');
  assert.ok(h.logs.some(row => row.text.includes('没递进 w-b')), '记了一行、不带正文');
  assert.ok(!h.logs.some(row => row.text.includes('她的回复')), '正文不进日志');
  fail = false;
  h.background.receive(event());
  await flush();
  assert.equal(h.delivered.length, 1, '下回拉再递一次');
  assert.deepEqual(h.acks.map(ack => ack.status), ['delivered']);
});

test('回执送不到家 ⇒ 只记一行；再拉同一条只补回执不重递', async t => {
  const h = fixture(t, { windows: [B_WINDOW], ackFails: true });
  h.background.receive(event());
  await flush();
  assert.equal(h.delivered.length, 1);
  assert.ok(h.logs.some(row => row.text.includes('回执没送到家（delivered）')));
  h.background.receive(event());
  await flush();
  assert.equal(h.delivered.length, 1, '递过的不再递');
});

test('不是后台话（私聊那种 dm、形状不全）⇒ 一律不理，不递不回执', async t => {
  const h = fixture(t, { windows: [B_WINDOW] });
  h.background.receive({ type: 'dm', dmId: 'dm-1', target: 'huahua-s1a2b3c4d', content: '一句私聊', ts: '2026-11-12T02:00:00.000Z' });
  h.background.receive(event({ dmId: '' }));
  h.background.receive(event({ content: undefined }));
  h.background.receive(null);
  await flush();
  assert.deepEqual(h.delivered, []);
  assert.deepEqual(h.acks, []);
});

test('本机还没接上递话那一处 ⇒ 不吞：只记一行，家里那条留着等下一回', async t => {
  const acks = [], logs = [];
  const background = new HomeBackground({
    getWindows: () => [B_WINDOW], say: (level, text) => logs.push(text),
    ack: async (target, dmId, status) => { acks.push(status); },
  });
  background.receive(event());
  await flush();
  assert.deepEqual(acks, []);
  assert.ok(logs.some(text => text.includes('本机还没接上递话的那一处')));
});

// ── 真栈：收起的副窗由本机那套接回再递（真 dispatch + 真 background-message）──

function fakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.writable = true;
  proc.kill = () => { proc.killed = true; proc.emit('close', 143); };
  return proc;
}

test('收起的那扇副窗 ⇒ 成员照本机那套接回再递，只进一次', async t => {
  // 副窗在家里有自己的地址（主窗那条是鼠的家里地址，副窗另有一条）
  const side = { ...B_WINDOW, id: 'w-side', displayName: 'B · 线',
    homeIdentity: { id: 'huahua-s9f8e7d6c', aliases: ['B 线'] },
    side: { parent: 'w-b', parentThread: '线甲', collected: true } };
  const crew = [B_WINDOW, side].map(agent => normalizeAgent(agent));
  const sent = [];
  let runtime = null;
  const manager = Object.assign(new EventEmitter(), {
    registry: new Map(crew.map(agent => [agent.id, agent])),
    list: () => crew,
    get: id => manager.registry.get(id) || null,
    runtime: () => {
      runtime = runtime || { send: async (text, opts) => { sent.push({ text, opts }); return { text: '' }; } };
      return runtime;
    },
  });
  manager.sendBackgroundMessage = (id, message, options) => sendBackgroundMessage(manager, id, message, options);
  const dispatcher = createDispatcher({ manager,
    identity: buildIdentity(crew, []), hub: { post() {}, broadcast() {} },
    workspace: new WorkspaceRules(crew, []), config: { workspaces: [] } });
  t.after(() => dispatcher.detach());
  const resumed = [];
  dispatcher.setSideRouter({ routeOrder: async () => ({ id: 'w-side' }),
    routeSide: async (parent, id) => { resumed.push(id); return { id }; } });

  const h = fixture(t, { windows: crew, deliver: (id, text, options) => dispatcher.deliverDirect(id, text, options) });
  h.background.receive(event({ target: 'huahua-s9f8e7d6c' }));
  await flush(); await flush();
  assert.deepEqual(resumed, ['w-side'], '接回那一下留在成员这头');
  assert.equal(sent.length, 1, '递进去一次');
  assert.equal(sent[0].text, BG_TEXT, '字一字不差');
  const { onStart, ...opts } = sent[0].opts;
  assert.equal(typeof onStart, 'function', '这一轮开始时落「收到后台消息」那一行');
  assert.deepEqual(opts, { source: 'background', showReply: false, caller: 'home-background' });
  assert.deepEqual(h.acks.map(ack => ack.status), ['delivered']);
});

test('递话还在路上时再拉 ⇒ 不回执、不递第二次，递完才回执 delivered', async t => {
  const calls = [];
  let release = null;
  const h = fixture(t, { windows: [B_WINDOW], deliver: (id, text, options) => {
    calls.push({ id, text, options });
    return new Promise(resolve => { release = resolve; });
  } });
  h.background.receive(event());
  await flush();
  assert.equal(calls.length, 1);
  h.background.receive(event());
  await flush();
  assert.equal(calls.length, 1, '还在路上就不递第二次');
  assert.deepEqual(h.acks, [], '还在路上 ⛔ 回执 —— 家里那条不能先被收掉');
  release();
  await flush();
  await flush();
  assert.deepEqual(h.acks, [{ target: 'huahua-s1a2b3c4d', dmId: 'bg-1', status: 'delivered' }],
    '递完才回执');
  h.background.receive(event());
  await flush();
  assert.equal(calls.length, 1, '递过了不再递');
  assert.equal(h.acks.length, 2, '补一次回执，不改状态');
});

test('回执没送到家 ⇒ 下一回拉补发同一个状态，⛔ 过期了改报 delivered', async t => {
  let failing = true;
  const acks = [], logs = [];
  const background = new HomeBackground({ getWindows: () => [B_WINDOW],
    say: (level, text, meta) => logs.push({ level, text, meta }),
    ack: async (target, dmId, status) => {
      acks.push({ status });
      if (failing) throw new Error('home down');
    } });
  background.setDeliver(() => Promise.resolve());
  const expired = { ...event(), target: 'somewhere-else' };
  background.receive(expired);
  await flush();
  background.receive(expired);
  await flush();
  assert.deepEqual(acks.map(row => row.status), ['expired', 'expired'], '过期就一直是过期');
  assert.equal(logs.filter(row => row.text.includes('回执没送到家')).length, 2);
  failing = false;
  background.receive(expired);
  await flush();
  assert.deepEqual(acks.map(row => row.status), ['expired', 'expired', 'expired'], '送到了也照原来那个状态');

  const delivered = { ...event(), dmId: 'bg-2' };
  let release = null;
  background.setDeliver(() => new Promise(resolve => { release = resolve; }));
  failing = true;
  background.receive(delivered);
  await flush();
  release();
  await flush();
  background.receive(delivered);
  await flush();
  assert.deepEqual(acks.slice(-2).map(row => row.status), ['delivered', 'delivered']);
});

test('容量到界 ⇒ 只清已经回过执的，在途那条不被挤掉，慢窗那条不发第二回', async t => {
  const calls = [];
  let release = null;
  const h = fixture(t, { windows: [B_WINDOW, { id: 'w-slow', homeIdentity: { id: 'slow-1' } }],
    deliver: (id, text, options) => {
      calls.push({ id, text, options });
      // 慢窗那条一直递不完，别的窗逐条成 功、回执到家 —— 状态表被挤到上限以上。
      return id === 'w-slow' ? new Promise(resolve => { release = resolve; }) : Promise.resolve();
    } });
  h.background.receive(event({ dmId: 'bg-slow', target: 'slow-1' }));
  await flush();
  assert.equal(calls.filter(row => row.id === 'w-slow').length, 1);
  for (let i = 0; i < 2001; i += 1) {
    h.background.receive(event({ dmId: `bg-fill-${i}`, content: `第 ${i} 条` }));
    await flush();
  }
  assert.ok(h.background.state.size <= 2000, '清到上限以内（⛔ 只调大上限）');
  assert.equal(h.background.state.get('bg-slow').status, 'inflight', '在途那条还记着');
  h.background.receive(event({ dmId: 'bg-slow', target: 'slow-1' }));
  await flush();
  assert.equal(calls.filter(row => row.id === 'w-slow').length, 1, '在途那条 ⛔ 递第二回');
  assert.deepEqual(h.acks.filter(row => row.dmId === 'bg-slow'), [], '在途 ⛔ 回执');
  release();
  await flush();
  await flush();
  assert.deepEqual(h.acks.filter(row => row.dmId === 'bg-slow'),
    [{ target: 'slow-1', dmId: 'bg-slow', status: 'delivered' }], '递完了回执一次');
});

test('回执没到家那条（待补原回执）不被容量淘汰挤掉 ⇒ 下回拉只补回执、不重递', async t => {
  const calls = [], acks = [];
  let ackDown = true;
  const background = new HomeBackground({ getWindows: () => [B_WINDOW], say: () => {},
    ack: async (target, dmId, status) => {
      acks.push({ dmId, status });
      if (ackDown && dmId === 'bg-lost') throw new Error('home down');
    } });
  background.setDeliver((id, text, options) => { calls.push({ id, text, options }); return Promise.resolve(); });
  background.receive(event({ dmId: 'bg-lost' }));
  await flush();
  assert.deepEqual(acks, [{ dmId: 'bg-lost', status: 'delivered' }], '递过了才回执');
  for (let i = 0; i < 2001; i += 1) {
    background.receive(event({ dmId: `bg-fill-${i}`, content: `第 ${i} 条` }));
    await flush();
  }
  assert.equal(background.state.get('bg-lost').acked, false, '待补原回执那条还记着');
  ackDown = false;
  background.receive(event({ dmId: 'bg-lost' }));
  await flush();
  await flush();
  assert.equal(calls.length, 2002, '那条 ⛔ 重递（1 条慢 + 2001 条填充）');
  assert.deepEqual(acks.filter(row => row.dmId === 'bg-lost').map(row => row.status),
    ['delivered', 'delivered'], '补的是原来那个状态');
});

test('递话被拒 ⇒ ⛔ 回执，下一回拉再递一次', async t => {
  let attempts = 0;
  const h = fixture(t, { windows: [B_WINDOW], deliver: () => {
    attempts += 1;
    return attempts === 1 ? Promise.reject(Object.assign(new Error('busy'), { code: 'busy' })) : Promise.resolve();
  } });
  h.background.receive(event());
  await flush();
  await flush();
  assert.deepEqual(h.acks, [], '没递进去就不回执');
  assert.ok(h.logs.some(row => row.text.includes('没递进')));
  h.background.receive(event());
  await flush();
  assert.equal(attempts, 2, '下一回再递');
  assert.deepEqual(h.acks.map(ack => ack.status), ['delivered']);
});
