import test from 'node:test';
import assert from 'node:assert/strict';
import * as crewLive from '../src/crewLive.js';
import { historyMessages, reconcileHistory, removeRoundMessages } from '../src/messages.js';
import { failOnConsoleErrors } from './dom-harness.mjs';
import { crewHarness } from './crew-harness.mjs';

failOnConsoleErrors();
// Two windows on one device feed: one is looked at, two talks elsewhere. A held history read for one
// stays held for every read of it until replaced.
function backend({ providers }) {
  let history = [], older = null, roster = {}, historyGate = null;
  const reply = ({ route }) => {
    if (route === '/api/agents/status') return Response.json({ one: { state: 'idle', transport: 'local', approvals: [] }, two: { state: 'idle', transport: 'local', approvals: [] }, ...roster });
    if (route === '/api/agents/seats') return Response.json({});
    if (route.endsWith('/seat')) return Response.json({ displayName: route.split('/')[3] });
    if (route === '/api/agent/one/history' && historyGate) return historyGate.then(value => Response.json(value));
    if (route.endsWith('/history')) return Response.json({ messages: route.includes('two') ? [] : structuredClone(history), older });
    if (route.endsWith('/rounds')) return Response.json({ rounds: [], next: null });
    if (route.endsWith('/todo')) return Response.json({ items: [] });
    if (route.endsWith('/background-tasks')) return Response.json({ tasks: [] });
    if (route.endsWith('/sessions')) return Response.json({ sessions: [] });
    if (route === '/api/workspaces') return Response.json({ workspaces: [] });
    if (route === '/api/orders') return Response.json([]);
    if (route === '/api/side-windows') return Response.json({ sides: [], workspaces: [] });
    if (route.startsWith('/api/meeting-requests')) return Response.json({ requests: [] });
    if (route === '/api/browser/owner') return Response.json({ available: true, owner: null });
    if (route === '/api/login/providers') return Response.json({ providers });
    if (route === '/api/profile') return Response.json({ name: 'n', version: 'v', avatarRevision: null });
  };
  return { reply,
    setHistory(value, nextOlder = null) { history = value; older = nextOlder; },
    holdHistory() { const held = Promise.withResolvers(); historyGate = held.promise; return held; },
    addWindows(value) { roster = value; },
  };
}
// The real hook on the real device client; the room feed and the group feed connect on mount. A later connect is a drop and a reconnect.
async function harness(t, { capabilities = ['agent-live-feed'], providers = [] } = {}) {
  const fake = backend({ providers });
  const h = await crewHarness(t, { active: 'one', device: { capabilities }, reply: fake.reply });
  return Object.assign(h, fake, {
    histories: () => h.requests.filter(request => request.route.endsWith('/history') && request.url.search.startsWith('?limit=200')).map(request => request.route),
    statusReads: () => h.requests.filter(request => request.route === '/api/agents/status').length,
    feedRoutes: () => h.requests.filter(request => request.route === '/api/agents/events').map(request => request.url.search),
    stale: (windowId, turn) => h.frame({ type: 'stale', windowId, turn }),
    async reopen() { await h.drop(); await h.reconnect({ reset: true }); },
  });
}

const chunkOf = text => ({ type: 'chunk', text, turnId: 'turn-1', ts: '2026-11-21T00:00:00.000Z' });
const assistantText = room => (room?.messages || []).filter(message => message.role === 'assistant').map(message => message.text).join('');

test('500 chunks in another window repaint nothing, and switching to it shows all 500 with zero requests', async t => {
  const h = await harness(t);
  await h.activate('two'); await h.activate('one');
  const requests = h.requests.length;
  await h.event(chunkOf('1'), 'two');
  const first = h.renders();
  for (let i = 2; i <= 500; i += 1) await h.event(chunkOf(String(i % 10)), 'two');
  assert.equal(h.renders(), first, 'no repaint for the window nobody is looking at');
  const during = h.requests.length;
  await h.activate('two');
  assert.equal(h.requests.length, during, 'switching to an opened window sends no request');
  assert.equal(assistantText(h.crew().rooms.two), Array.from({ length: 500 }, (_, i) => String((i + 1) % 10)).join(''));
  assert.ok(h.requests.length >= requests);
});

test('a list read through the shared refresh reaches the screen as the same list', async t => {
  const providers = [{ id: 'magpie', name: '码道' }];
  const h = await harness(t, { capabilities: ['agent-live-feed', 'login'], providers });
  assert.deepEqual(h.crew().providers, providers);
});

test('the first open reads history once, and later switches do not read it again', async t => {
  const h = await harness(t);
  const settled = h.histories().length;
  await h.activate('two');
  assert.equal(h.histories().length, settled + 1, 'the first open of the other window reads once');
  assert.equal(h.histories().at(-1), '/api/agent/two/history');
  await h.activate('one'); await h.activate('two');
  assert.equal(h.histories().length, settled + 1, 'switching between opened windows reads nothing');
});

test('a reconnect replays the gap without repeating an event, and a stale record replaces that window turn', async t => {
  const h = await harness(t);
  await h.activate('two'); await h.activate('one');
  await h.event(chunkOf('a'), 'two');
  await h.event(chunkOf('b'), 'two');
  await h.drop();
  await h.reconnect({ reset: false, seq: 3 });
  assert.equal(h.feedRoutes().at(-1), '?server=fixture-local&since=2', 'the reconnect asks for the gap after the last applied seq');
  await h.frame({ type: 'chunk', text: 'ab', turnId: 'turn-1', windowId: 'two', seq: 2 }, '2'); await h.frame({ ...chunkOf('x'), windowId: 'two', seq: 3 }, '3');
  await h.activate('two');
  const texts = () => assistantText(h.crew().rooms.two);
  assert.equal(texts(), 'abx', 'the repeated seq 2 is dropped and seq 3, replayed from since=2 up to the hello cut, lands');
  await h.stale('two', { version: 1, id: 'turn-1', startedAt: '2026-11-21T00:00:00.000Z', items: [{ type: 'text', id: 't1', text: 'snapshot', startedAt: '2026-11-21T00:00:00.000Z' }] });
  assert.equal(texts(), 'snapshot');
  await h.event(chunkOf('c'), 'two');
  assert.equal(texts(), 'snapshotc');
});

test('an old backend without the capability never opens the feed and reports liveFeed unsupported', async t => {
  const h = await harness(t, { capabilities: [] });
  assert.equal(h.crew().liveFeed, 'unsupported');
  assert.deepEqual(h.feedRoutes(), [], 'no request ever opens the feed');
  await h.activate('two');
  assert.deepEqual(h.histories().toSorted(), ['/api/agent/one/history', '/api/agent/two/history', '/api/group/history'], 'without a feed every switch reads the page it is about to show');
  await h.replaceClient();
  assert.equal(h.crew().rooms.two?.disconnected, false, 'polling still works, so the window is not reported as offline');
});
// 总通道这一层的现场：不经过 useCrew，直接给 crewLive 喂帧，看它怎么写 store、怎么问服务器。
function liveStore({ capabilities = ['agent-live-feed'], activeId = 'one' } = {}) {
  const rooms = {}, routes = [], reads = [], approvals = [], noop = () => {};
  let stream = null, live = null;
  const routeOf = options => typeof options.route === 'function' ? options.route() : options.route;
  const client = { device: () => ({ capabilities }), key: (...parts) => parts.join(':'), fetch: noop };
  live = crewLive.createCrewLive({
    client, connection: noop,
    subscribeSSE: options => {
      stream = options;
      routes.push(routeOf(options));
      return { close: noop, reconnect: noop };
    },
    setRooms: value => { Object.assign(rooms, typeof value === 'function' ? value(rooms) : value); },
    setLiveFeed: noop, setApprovalStream: value => { approvals.push(value); }, showChannelState: noop, setAgents: noop, setSessions: noop, setRestoredDrafts: noop,
    activeId: () => activeId, isAvailable: () => true, bumpVersion: noop, bumpState: noop,
    roundWrites: { current: new Map() },
    hooks: { loadHistory: id => reads.push(['history', id]), loadRounds: noop, loadTodo: noop, loadBackgroundTasks: noop, loadSessions: noop,
      loadStatus: noop, loadWorkspaces: noop, roomReads: { invalidate: noop, invalidateRounds: noop, resetRounds: noop }, readInterjections: async () => {},
      removeRounds: (id, ids, removal) => live.update(id, room => removeRoundMessages(room, ids, false, removal)),
      delayedHistory: noop, mergeQuota: noop, companionRelay: noop },
  });
  return { live, rooms, routes, reads, approvals, frame: (data, id) => stream.onEvent(data, id), route: () => routeOf(stream) };
}

const feedChunk = (windowId, seq, text) => ({ type: 'chunk', windowId, seq, turnId: `turn-${windowId}`, text, ts: '2026-11-21T00:00:00.000Z' });
const snapshotOf = (windowId, text) => ({ version: 1, id: `turn-${windowId}`, startedAt: '2026-11-21T00:00:00.000Z', items: [{ type: 'text', id: 'text1', text, startedAt: '2026-11-21T00:00:00.000Z' }] });
const said = (live, id) => (live.room(id)?.messages || []).filter(message => message.role === 'assistant').map(message => message.text).join('');

test('frames for a window the list does not name yet are kept until it does, and a window it never names stays gone', async () => {
  const h = liveStore();
  h.live.start();
  h.frame({ type: 'hello', server: 's1', seq: 9, reset: true });
  h.frame({ type: 'turn', windowId: 'one', turn: snapshotOf('one', 'prefix') });
  h.frame(feedChunk('one', 10, 'next'));            // 名单还没到
  h.live.prune(new Set(['one']));
  h.frame(feedChunk('one', 11, 'tail'));
  h.frame(feedChunk('two', 12, 'before-list'));     // 名单到了，但还不含新窗 two
  h.frame(feedChunk('three', 13, 'never'));
  h.live.prune(new Set(['one', 'two']));
  h.frame(feedChunk('two', 14, 'after-list'));
  assert.equal(said(h.live, 'one'), 'prefixnexttail');
  assert.equal(said(h.live, 'two'), 'before-listafter-list');
  assert.equal(h.live.room('three'), undefined, 'the list never names three, so those frames are dropped');
});

test('被藏起来的窗从名单里拿掉以后再回来，点进去重新读历史，不留一个空会话', () => {
  const h = liveStore({ activeId: 'one' });
  h.live.start();
  h.frame({ type: 'hello', server: 's1', seq: 1, reset: true });
  h.live.prune(new Set(['one']));
  h.live.activate('one');
  assert.deepEqual(h.reads, [['history', 'one']], 'first open reads it');
  const before = h.reads.length;
  h.live.prune(new Set());
  h.live.prune(new Set(['one']));
  h.live.activate('one');
  assert.deepEqual(h.reads.slice(before), [['history', 'one']], 'coming back reads it again');
});

test('dropping and restarting the same device feed keeps the position it applied, and a new server resets it', () => {
  const h = liveStore();
  h.live.start();
  h.frame({ type: 'hello', server: 's1', seq: 9, reset: true });
  for (const seq of [10, 11, 12, 13]) h.frame(feedChunk('one', seq, 'x'));
  assert.equal(h.route(), '/api/agents/events?server=s1&since=13');
  h.live.stop();
  h.live.start();
  assert.equal(h.route(), '/api/agents/events?server=s1&since=13', 'the device keeps its last applied seq across a drop');
  h.frame({ type: 'hello', server: 's2', seq: 3, reset: true });
  assert.equal(h.route(), '/api/agents/events?server=s2&since=3');
});

test('另一入口写进这扇窗的一句从总通道当场补进来，不读历史、自己发的回声不多一条', () => {
  const h = liveStore({ activeId: 'one' });
  h.live.start();
  h.frame({ type: 'hello', server: 's1', seq: 1, reset: true });
  h.live.prune(new Set(['one']));
  h.live.activate('one');
  const before = h.reads.length;
  const row = { id: 7, role: 'user', content: 'from the phone', ts: '2026-11-21T00:00:01.000Z',
    metadata: JSON.stringify({ sender: 'someone', clientMessageId: 'c-1' }) };
  h.frame({ type: 'message:stored', windowId: 'one', seq: 2, message: row });
  const messages = () => h.live.room('one').messages;
  assert.equal(messages().length, 1);
  assert.equal(messages()[0].text, 'from the phone');
  assert.equal(messages()[0].savedKey, historyMessages([row], undefined)[0].savedKey, '和重读历史是同一组 savedKey');
  assert.equal(h.reads.length, before, '补这一句不发任何读请求');
  h.frame({ type: 'message:stored', windowId: 'one', seq: 3, message: { ...row, metadata: JSON.stringify({ sender: 'someone', clientMessageId: 'c-1', localSessionId: 's' }) } });
  assert.equal(messages().length, 1, '交付把 session 写进 metadata 后再来一次，还是这一条');
  h.live.update('one', room => ({ ...room, messages: [{ id: 'local', clientMessageId: 'c-2', role: 'user', text: 'mine', date: row.ts }] }));
  h.frame({ type: 'message:stored', windowId: 'one', seq: 4, message: { ...row, id: 8, content: 'mine', metadata: JSON.stringify({ clientMessageId: 'c-2' }) } });
  assert.equal(messages().length, 1, '自己发的那条回声换成存下来的那一份，不多一条');
  assert.equal(messages()[0].text, 'mine');
});

test('旧后台只看最近一次状态轮询：成功才算跟得上看着那扇，失败就断开、再来一次就好了', () => {
  const h = liveStore({ capabilities: [], activeId: 'one' });
  h.live.start();
  h.live.activate('one');
  assert.equal(h.approvals.at(-1), null, '还没轮询成功，先不放开');
  assert.equal(h.live.isReady(), false);
  h.live.prune(new Set(['one']));
  assert.equal(h.approvals.at(-1), 'one');
  assert.equal(h.live.isReady(), true);
  h.live.statusDown();
  assert.equal(h.approvals.at(-1), null);
  assert.equal(h.live.room('one').disconnected, true);
  assert.equal(h.live.room('one').approvalsReady, false);
  h.live.prune(new Set(['one']));
  assert.equal(h.approvals.at(-1), 'one', '状态回来就又能发、能答确认');
});

test('旧后台 status 失败之后切到另一扇已经加载过的窗，那扇也显示断开；status 回来才恢复', () => {
  const h = liveStore({ capabilities: [], activeId: 'one' });
  h.live.prune(new Set(['one', 'two']));
  h.live.activate('one');
  h.live.update('two', room => ({ ...room, loaded: true }));
  h.live.prune(new Set(['one', 'two']));
  assert.notEqual(h.rooms.two.disconnected, true);
  h.live.statusDown();
  assert.equal(h.rooms.one.disconnected, true);
  h.live.activate('two');
  assert.equal(h.rooms.two.disconnected, true, '切过去的那扇也反映最近一次 status 的失败');
  assert.equal(h.rooms.two.approvalsReady, false);
  h.live.prune(new Set(['one', 'two']));
  assert.equal(h.rooms.two.disconnected, false);
});

test('总流断开时状态轮询成功，不把已经标断开的窗洗回在线', async t => {
  const h = await harness(t);
  await h.activate('two'); await h.activate('one');
  h.holdNextFeed();
  await h.drop();
  assert.equal(h.crew().rooms.one.disconnected, true);
  assert.equal(h.crew().rooms.two.disconnected, true);
  const reads = h.statusReads();
  await h.poll();
  assert.ok(h.statusReads() > reads, 'the status poll ran');
  assert.equal(h.crew().rooms.one.disconnected, true, '轮询成功不等于这条流连回来了');
});

test('一张迟到的旧名单不吃掉名单外新窗的 turn 快照和增量，同一毫秒里先发的请求也一样（B2 反例）', () => {
  const realNow = Date.now, stamp = realNow();
  Date.now = () => stamp;
  try {
    const h = liveStore();
    h.live.start();
    h.frame({ type: 'hello', server: 's1', seq: 9, reset: true });
    h.live.prune(new Set(['one']));
    const sampledBefore = h.live.mark();
    h.frame({ type: 'turn', windowId: 'two', turn: snapshotOf('two', 'prefix+') });
    h.frame(feedChunk('two', 10, 'before-list+'));
    h.live.prune(new Set(['one']), sampledBefore);
    h.live.prune(new Set(['one', 'two']), h.live.mark());
    h.frame(feedChunk('two', 11, 'tail'));
    assert.equal(said(h.live, 'two'), 'prefix+before-list+tail');
  } finally { Date.now = realNow; }
});

test('名单取样晚于那些帧、还不含它，才是真的删了：不再回来', () => {
  const h = liveStore();
  h.live.start();
  h.frame({ type: 'hello', server: 's1', seq: 9, reset: true });
  h.live.prune(new Set(['one']));
  h.frame(feedChunk('gone', 10, 'x'));
  h.live.prune(new Set(['one']), h.live.mark());
  assert.equal(h.live.room('gone'), undefined);
});

test('历史回包比这一行先发出，就不能抹掉它；回包在它之后发出且没有它，才说明它被删了（B5① 反例）', () => {
  const row = id => ({ id, ts: '2026-11-21T00:00:00.000Z', role: 'user', content: 'same text', metadata: null });
  const current = [{ ...historyMessages([row(2)], 'one')[0], arrivedAt: Date.now() }];
  const early = reconcileHistory([row(1)], current, 'one', Date.now() - 5000);
  assert.ok(early.some(message => message.rowId === 2), 'the reply was sampled before the row arrived');
  const late = reconcileHistory([row(1)], current, 'one', Date.now() + 5000);
  assert.ok(!late.some(message => message.rowId === 2), 'the reply was sampled after the row and does not have it');
});

test('别的入口推来的一行，撤回按它的行 id 删得掉（不靠历史）（B5② 反例）', () => {
  const h = liveStore();
  h.live.prune(new Set(['one']));
  h.live.receive('one', { type: 'message:stored', message: { id: 7, role: 'user', content: 'from elsewhere', ts: '2026-11-21T00:00:00.000Z', metadata: null } });
  assert.equal((h.live.room('one').messages || []).length, 1);
  h.live.receive('one', { type: 'rounds:removed', messageIds: [7] });
  assert.equal((h.live.room('one').messages || []).length, 0);
});

test('同一毫秒、同一内容的两行是两行，不会被并成一条（B5③ 反例）', () => {
  const h = liveStore();
  h.live.prune(new Set(['one']));
  const row = id => ({ id, role: 'user', content: 'same second', ts: '2026-11-21T00:00:00.000Z', metadata: null });
  h.live.receive('one', { type: 'message:stored', message: row(3) });
  h.live.receive('one', { type: 'message:stored', message: row(4) });
  assert.equal((h.live.room('one').messages || []).length, 2);
  assert.deepEqual(h.live.room('one').messages.map(message => message.rowId), [3, 4]);
});
test('端到端：甲正看着时别的入口给乙发一句，切到乙那句就在，切过去一条请求都不发', async t => {
  const h = await harness(t);
  await h.activate('two'); await h.activate('one');
  const before = h.requests.length;
  await h.event({ type: 'message:stored', message: { id: 11, role: 'user', content: '别的入口写的一句', ts: '2026-11-21T00:00:00.000Z', metadata: { sender: 'elsewhere' } } }, 'two');
  await h.activate('two');
  const texts = (h.crew().rooms.two?.messages || []).map(message => message.text);
  assert.ok(texts.includes('别的入口写的一句'), 'the sentence written by the other entry is there');
  assert.equal(h.requests.length, before, 'switching to it asks the server for nothing');
});

test('总通道连上以后才出现的窗，选中它就能发：断开按设备算，不按窗（B4 反例）', async t => {
  const h = await harness(t);
  assert.equal(h.crew().liveFeed, 'live');
  h.addWindows({ three: { state: 'idle', transport: 'local', approvals: [] } });
  await h.call(crew => crew.refreshCrew());
  await h.activate('three');
  assert.equal(h.crew().approvalStream, 'three');
  assert.equal(h.crew().rooms.three?.disconnected, false, '手机的发送门要 disconnected === false');
  await h.drop();
  assert.equal(h.crew().rooms.three.disconnected, true);
});

test('同一毫秒里先发出的历史请求抹不掉后推来的同正文那行；两行各是各的，撤回第二行只少它（B5 反例）', async t => {
  const stamp = Date.now();
  t.mock.method(Date, 'now', () => stamp);
  const row = id => ({ id, ts: '2026-11-21T00:00:00.000Z', role: 'user', content: 'same', metadata: null });
  const h = await harness(t);
  h.setHistory([row(41)]);
  const reply = h.holdHistory();
  await h.reopen();
  await h.event({ type: 'message:stored', message: row(42) }, 'one');
  await h.run(() => reply.resolve({ messages: [row(41)], older: null }));
  const shown = () => h.crew().rooms.one.messages;
  assert.deepEqual(shown().map(message => message.rowId), [41, 42]);
  assert.notEqual(shown()[0].id, shown()[1].id);
  h.holdHistory();
  await h.event({ type: 'rounds:removed', messageIds: [42] }, 'one');
  assert.deepEqual(shown().map(message => message.rowId), [41]);
});

const turnRow = (id, turn) => ({ id, ts: '2026-11-21T00:00:00.000Z', role: 'user', content: 'same',
  metadata: JSON.stringify({ dm: true, localSessionId: 's', executionTurnId: turn }) });

test('同一毫秒、同正文、只差执行轮的两行，一份历史回包里也是两个界面 id；不带行号的旧后台也一样', () => {
  const shown = reconcileHistory([turnRow(41, 'turn-41'), turnRow(42, 'turn-42')], [], 'one');
  assert.deepEqual(shown.map(message => message.rowId), [41, 42]);
  assert.notEqual(shown[0].id, shown[1].id);
  const { id: _a, ...older41 } = turnRow(41, 'turn-41'), { id: _b, ...older42 } = turnRow(42, 'turn-42');
  const old = reconcileHistory([older41, older42], [], 'one');
  assert.equal(old.length, 2);
  assert.notEqual(old[0].id, old[1].id);
});
test('两行先由总通道推来、旧历史回包后到且两行都在：界面 id 还是推来时那两个，撤回第二行只少它（B1 反例）', async t => {
  const stamp = Date.now();
  t.mock.method(Date, 'now', () => stamp);
  const h = await harness(t);
  const reply = h.holdHistory();
  await h.reopen();
  await h.event({ type: 'message:stored', message: turnRow(41, 'turn-41') }, 'one');
  await h.event({ type: 'message:stored', message: turnRow(42, 'turn-42') }, 'one');
  const shown = () => h.crew().rooms.one.messages;
  const pushed = shown().map(message => message.id);
  assert.notEqual(pushed[0], pushed[1]);
  await h.run(() => reply.resolve({ messages: [turnRow(41, 'turn-41'), turnRow(42, 'turn-42')], older: null }));
  assert.deepEqual(shown().map(message => message.rowId), [41, 42]);
  assert.deepEqual(shown().map(message => message.id), pushed);
  h.holdHistory();
  await h.event({ type: 'rounds:removed', messageIds: [42] }, 'one');
  assert.deepEqual(shown().map(message => message.rowId), [41]);
});

test('已经显示着的一行保住它的界面 id；回包里新出现的同键行不能跟它撞成一个', () => {
  const pushed = { ...historyMessages([turnRow(41, 'turn-41')], 'one')[0], arrivedAt: 1 };
  const shown = reconcileHistory([turnRow(40, 'turn-40'), turnRow(41, 'turn-41')], [pushed], 'one');
  assert.deepEqual(shown.map(message => message.rowId), [40, 41]);
  assert.equal(shown[1].id, pushed.id);
  assert.notEqual(shown[0].id, shown[1].id);
});
