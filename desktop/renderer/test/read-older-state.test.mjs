import test from 'node:test';
import assert from 'node:assert/strict';
import { failOnConsoleErrors } from './dom-harness.mjs';
import { crewHarness } from './crew-harness.mjs';

failOnConsoleErrors();
const row = id => ({ id, content: 'c' + id, metadata: '{}', ts: '2026-01-01T00:00:' + String(id % 60).padStart(2, '0') + '.000Z', role: 'assistant' });
const rows = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i));

// The window's latest page, the group's latest page and the older pages behind each `before` token.
// A held older read stays held for every older request until it settles; a page the backend does not know, or any older page while failOlder() is on, is its 400 JSON reply.
function backend() {
  let latest = rows(251, 450), latestOlder = 'T251', groupLatest = rows(101, 300), groupOlder = 'G101', olderHold = null, olderFails = false;
  const olderPages = {
    T251: { messages: rows(51, 250), older: 'T51' },
    T51: { messages: rows(1, 50), older: null },
    G101: { messages: rows(1, 100), older: null },
  };
  const older = async (token, failing) => {
    if (failing) return Response.json({ error: 'invalid_before' }, { status: 400 });
    if (olderHold) return Response.json(await olderHold.promise);
    const page = olderPages[token];
    return page ? Response.json(structuredClone(page)) : Response.json({ error: 'invalid_before' }, { status: 400 });
  };
  const reply = ({ route, url }) => {
    const before = url.searchParams.get('before');
    if (route === '/api/agent/one/history') return before === null ? Response.json({ messages: structuredClone(latest), older: latestOlder }) : older(before, olderFails);
    if (route === '/api/group/history') return before === null ? Response.json({ messages: structuredClone(groupLatest), older: groupOlder }) : older(before, null);
    if (route === '/api/agents/status') return Response.json({ one: { id: 'one', transport: 'local', runner: 'pi', state: 'idle', approvals: [] } });
    if (route === '/api/agents/seats') return Response.json({ error: 'HTTP 404' }, { status: 404 });
    if (route.endsWith('/seat')) return Response.json({ displayName: 'Example' });
    if (route.endsWith('/sessions')) return Response.json({ sessions: [] });
    if (route.endsWith('/rounds')) return Response.json({ rounds: [] });
    if (route === '/api/browser/owner') return Response.json({ available: true, owner: null, releasePending: false });
    if (route === '/api/side-windows') return Response.json({ sides: [], workspaces: [] });
    if (route === '/api/workspaces') return Response.json({ workspaces: [] });
    if (route === '/api/meeting-requests' || route === '/api/meeting-requests/resolved') return Response.json({ requests: [] });
    if (route === '/api/orders') return Response.json([]);
  };
  return { reply,
    moveLatest(delta) { latest = rows(251 + delta, 450 + delta); },
    moveGroupLatest(delta) { groupLatest = rows(101 + delta, 300 + delta); groupOlder = 'G' + (101 + delta); },
    setLatest(from, to, token) { latest = rows(from, to); latestOlder = token; },
    addPage(token, page) { olderPages[token] = page; },
    holdOlder() {
      const held = Promise.withResolvers();
      olderHold = held;
      return { resolve: value => { olderHold = null; held.resolve(value); } };
    },
    failOlder() { olderFails = true; }, healOlder() { olderFails = false; },
    sameContent(a, b) {
      const find = id => latest.find(value => value.id === id) ?? Object.values(olderPages).flatMap(page => page.messages).find(value => value.id === id);
      find(b).content = find(a).content;
    },
  };
}
// The real hook on the real device client; the room feed and the group feed connect on mount. A later connect is a drop and a reconnect.
async function harness(t, { before } = {}) {
  const fake = backend(); before?.(fake);
  const h = await crewHarness(t, { active: 'one', reply: fake.reply });
  const sent = () => h.requests.map(request => request.route + request.url.search);
  return Object.assign(h, fake, {
    sent,
    olderReads: () => sent().filter(route => route.includes('before=')).length,
    async reopen() { await h.drop(); await h.reconnect({ reset: true }); },
    groupMessage: () => h.groupEvent({ type: 'message' }),
    serverStatus: state => h.roster({ state }),
    settle: (held, method, value) => h.run(() => held[method](value)),
  });
}
const rowIds = messages => messages.map(message => message.rowId).filter(value => value != null);

test('往前读一页：最近一页的请求一个字不改，往前那页带 before；拼上不重不漏、消息带行 id', async t => {
  const h = await harness(t);
  assert.ok(h.sent().includes('/api/agent/one/history?limit=200'), JSON.stringify(h.sent()));
  assert.ok(!h.sent().some(route => route.includes('before=')));
  assert.equal(h.crew().rooms.one.messages.length, 200);
  await h.call(crew => crew.readOlder('one'));
  assert.ok(h.sent().includes('/api/agent/one/history?limit=200&before=T251'), JSON.stringify(h.sent()));
  const room = h.crew().rooms.one;
  const ids = rowIds(room.messages);
  assert.equal(ids.length, new Set(ids).size, '按 id 不重');
  assert.ok(ids.includes(51) && ids.includes(450), '拼上的一页和最近一页都在');
  assert.deepEqual(ids.toSorted((x, y) => x - y), rows(51, 450).map(item => item.id), '不漏：51 到 450 一条不少');
  assert.equal(room.paging.older, 'T51');
});

test('正在读时连发三次只发一个请求；读完才有下一页', async t => {
  const h = await harness(t);
  const hold = h.holdOlder();
  await h.call(crew => { crew.readOlder('one'); crew.readOlder('one'); crew.readOlder('one'); });
  assert.equal(h.olderReads(), 1);
  assert.equal(h.crew().rooms.one.paging.reading, true);
  await h.settle(hold, 'resolve', { messages: rows(51, 250), older: 'T51' });
  assert.equal(h.crew().rooms.one.paging.reading, false);
  await h.call(crew => crew.readOlder('one'));
  assert.equal(h.olderReads(), 2);
});

test('读失败 ⇒ failed，屏上一条不丢；好了重试读出来', async t => {
  const h = await harness(t);
  h.failOlder();
  await h.call(crew => crew.readOlder('one'));
  assert.equal(h.crew().rooms.one.paging.failed, true);
  assert.equal(h.crew().rooms.one.messages.length, 200);
  h.healOlder();
  await h.call(crew => crew.readOlder('one'));
  assert.equal(h.crew().rooms.one.paging.failed, false);
  assert.equal(rowIds(h.crew().rooms.one.messages).length, 400);
});

test('C-001 ①：ready → connecting → ready 再刷新，翻出来的页还在、和最近一页之间没有缺口', async t => {
  const h = await harness(t);
  await h.call(crew => crew.readOlder('one'));
  assert.ok(h.crew().rooms.one.messages.some(message => message.rowId === 51));
  await h.drop();
  await h.serverStatus('connecting');
  await h.serverStatus('ready');
  h.moveLatest(1);
  await h.reopen();
  const room = h.crew().rooms.one;
  const ids = rowIds(room.messages);
  assert.ok(ids.includes(51), '翻出来的页还在');
  assert.ok(ids.includes(251), '接缝那行没丢（没有缺口）');
  assert.ok(ids.includes(451), '新到的一行并上了');
  assert.deepEqual(ids.toSorted((x, y) => x - y), rows(51, 451).map(item => item.id), '不重不漏：51 到 451 一条不少');
  assert.equal(room.paging.older, 'T51');
});

test('工单群一个 readOlderGroup：地址带 before，合上按 id 不重', async t => {
  const h = await harness(t);
  assert.ok(h.sent().includes('/api/group/history?limit=200'));
  await h.call(crew => crew.readOlderGroup());
  assert.ok(h.sent().includes('/api/group/history?limit=200&before=G101'), JSON.stringify(h.sent()));
  const ids = rowIds(h.crew().group);
  assert.equal(ids.length, new Set(ids).size);
  assert.ok(ids.includes(1) && ids.includes(300));
  assert.equal(h.crew().groupPaging.older, null);
});

test('换会话（最近一页整个接不上）⇒ 旧串不糊上去（C-002 四：断网太久接不上也是这格，没有缺口优先）', async t => {
  const h = await harness(t);
  await h.call(crew => crew.readOlder('one'));
  h.moveLatest(1000);
  await h.reopen();
  const ids = rowIds(h.crew().rooms.one.messages);
  assert.ok(!ids.some(id => id <= 450), '旧会话的行一条不剩');
  assert.ok(ids.includes(1251) && ids.includes(1450));
});

test('在飞的往前读不被刷新冲掉：读更早在飞 + 群里来一条（刷新一次）+ 再滚一下 ⇒ 只发了一次（C-002）', async t => {
  const h = await harness(t);
  const hold = h.holdOlder();
  await h.call(crew => crew.readOlderGroup());
  assert.equal(h.olderReads(), 1);
  const refreshes = h.sent().filter(route => route === '/api/group/history?limit=200').length;
  await h.groupMessage();
  assert.equal(h.sent().filter(route => route === '/api/group/history?limit=200').length, refreshes + 1, '群里来一条刷新了一次');
  assert.equal(h.crew().groupPaging.reading, true, '刷新不把「正在读」冲掉');
  await h.call(crew => crew.readOlderGroup());
  assert.equal(h.olderReads(), 1, '还是只发了一次');
  await h.settle(hold, 'resolve', { messages: rows(1, 100), older: null });
  assert.equal(h.crew().groupPaging.reading, false);
  assert.ok(h.crew().group.some(message => message.rowId === 1), '在飞的那次回来照常落地');
});

test('认同一条只按行 id：两页各有一条正文一样的，拼上后两条都在（按正文认 ⇒ 红）', async t => {
  const h = await harness(t, { before: fake => fake.sameContent(251, 51) });
  await h.call(crew => crew.readOlder('one'));
  const ids = rowIds(h.crew().rooms.one.messages);
  assert.ok(ids.includes(51) && ids.includes(251), '两条都在（按正文认 ⇒ 51 被当重的丢掉 ⇒ 红）');
  assert.equal(ids.length, new Set(ids).size);
});

test('在飞的往前读失败跨断线：放掉「正在读」，连回来再读发得出去（B1）', async t => {
  for (const scope of ['private', 'crew']) for (const late of [false, true]) {
    const h = await harness(t);
    const hold = h.holdOlder(), page = scope === 'private' ? { messages: rows(51, 250), older: 'T51' } : { messages: rows(1, 100), older: null };
    const read = () => h.call(crew => scope === 'private' ? crew.readOlder('one') : crew.readOlderGroup()), ids = () => rowIds(scope === 'private' ? h.crew().rooms.one.messages : h.crew().group), at = scope + (late ? '・连回来以后才回' : '・断着时回');
    await read();
    await h.serverStatus('offline');
    if (!late) await h.settle(hold, 'resolve', page);
    await h.serverStatus('ready'); if (late) await h.settle(hold, 'resolve', page);
    assert.equal(h.olderReads(), 1, at + '：还没重读'); assert.equal(ids().includes(scope === 'private' ? 51 : 1), false, at + '：断线前发出的那页回来了也不拼（设备换代判它失效）');
    await read();
    assert.equal(h.olderReads(), 2, at + '：连回来再读发得出去（正在读没卡住）');
  }
});

test('在飞时群最近一页整串换成接不上的 ⇒ 迟到的更早页不拼回去，没有缺口（B2）', async t => {
  const h = await harness(t);
  const hold = h.holdOlder();
  await h.call(crew => crew.readOlderGroup());
  h.moveGroupLatest(1000);
  await h.groupMessage();
  await h.settle(hold, 'resolve', { messages: rows(1, 100), older: null });
  const ids = rowIds(h.crew().group);
  assert.ok(ids.length > 0 && !ids.some(id => id <= 1000), '迟到的旧页没拼回去：' + JSON.stringify(ids.slice(0, 5)));
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, '没缺口');
  assert.equal(h.crew().groupPaging.older, 'G1101');
  assert.equal(h.crew().groupPaging.reading, false, '正在读放掉了');
  await h.call(crew => crew.readOlderGroup());
  assert.ok(h.sent().some(route => route.includes('before=G1101')), JSON.stringify(h.sent()));
});

test('在飞时刷新裁掉最老那段 ⇒ 迟到的页扔掉、没有缺口（C-003 一）', async t => {
  const h = await harness(t, { before: fake => {
    fake.moveGroupLatest(1300);
    for (const [token, from, to, older] of [['G1401', 1201, 1400, 'G1201'], ['G1201', 1001, 1200, 'G1001'], ['G1001', 801, 1000, 'G801'], ['G801', 601, 800, 'G601'], ['G601', 401, 600, 'G401']])
      fake.addPage(token, { messages: rows(from, to), older });
  } });
  for (let i = 0; i < 5; i++) await h.call(crew => crew.readOlderGroup());
  assert.equal(h.crew().group.length, 1200);
  const hold = h.holdOlder();
  await h.call(crew => crew.readOlderGroup());
  h.moveGroupLatest(1301);
  await h.groupMessage();
  assert.equal(h.crew().groupPaging.older, 'G801');
  assert.equal(h.crew().groupPaging.reading, true, '刷新不放「正在读」');
  await h.settle(hold, 'resolve', { messages: rows(201, 400), older: 'G201' });
  const ids = h.crew().group.map(message => message.rowId);
  assert.ok(!ids.some(id => id <= 800), '迟到的页没拼回去：' + JSON.stringify(ids.slice(0, 5)));
  assert.equal(h.crew().groupPaging.older, 'G801', 'older 照此刻拿着的串算');
  assert.equal(h.crew().groupPaging.reading, false, '正在读放掉了');
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, '没缺口');
});

test('在飞时同一连接里来 session 事件整串换 ⇒ 迟到的页扔掉、没有缺口（C-003 一）', async t => {
  const h = await harness(t);
  const hold = h.holdOlder();
  await h.call(crew => crew.readOlder('one'));
  h.setLatest(1251, 1450, 'S1251');
  h.addPage('S1251', { messages: rows(1051, 1250), older: 'S1051' });
  const connections = h.requests.filter(request => request.route === '/api/agents/events').length;
  await h.event({ type: 'session' });
  assert.equal(h.requests.filter(request => request.route === '/api/agents/events').length, connections, '同一连接，没走重连');
  await h.settle(hold, 'resolve', { messages: rows(51, 250), older: 'T51' });
  const ids = rowIds(h.crew().rooms.one.messages);
  assert.equal(ids.length, 200, '整串换成新会话的最近页');
  assert.equal(new Set(ids).size, ids.length, '不重');
  assert.ok(ids.every(id => id >= 1251 && id <= 1450), '全是新会话最近页的行');
  assert.ok(!ids.some(id => id <= 450), '旧会话的行一条不剩、迟到的页没拼回去');
  assert.equal(h.crew().rooms.one.paging.older, 'S1251', 'older 照新会话算');
  assert.equal(h.crew().rooms.one.paging.reading, false, '正在读放掉了');
  await h.call(crew => crew.readOlder('one'));
  assert.ok(h.sent().some(route => route.includes('before=S1251')), JSON.stringify(h.sent()));
  assert.equal(Math.min(...rowIds(h.crew().rooms.one.messages)), 1051, '新会话也接得上往前翻');
});

test('读更早那一路不裁（useCrew 层）：连读 5 页拿 1200 行，刷新才裁回上限（C-003 二）', async t => {
  // before=<b> answers the 200 rows just before b and points at b - 200.
  const pages = (prefix, first) => Array.from({ length: 5 }, (_, k) => { const b = first - 200 * k; return [`${prefix}${b}`, b - 200, b - 1, `${prefix}${b - 200}`]; });
  const g = await harness(t, { before: fake => {
    fake.moveGroupLatest(1300);
    for (const [token, from, to, older] of pages('G', 1401)) fake.addPage(token, { messages: rows(from, to), older });
  } });
  for (let i = 0; i < 5; i++) await g.call(crew => crew.readOlderGroup());
  assert.equal(g.crew().group.length, 1200, '群：读那一路不裁（照旧裁 ⇒ 红）');
  g.moveGroupLatest(1301); await g.groupMessage();
  assert.ok(g.crew().group.length <= 1000, `群：刷新裁回上限：${g.crew().group.length}`);
  const h = await harness(t, { before: fake => {
    fake.setLatest(1051, 1250, 'T1051');
    for (const [token, from, to, older] of pages('T', 1051)) fake.addPage(token, { messages: rows(from, to), older });
  } });
  for (let i = 0; i < 5; i++) await h.call(crew => crew.readOlder('one'));
  assert.equal(h.crew().rooms.one.messages.length, 1200, '单聊：读那一路不裁（照旧裁 ⇒ 红）');
  h.moveLatest(801); await h.reopen();
  assert.ok(h.crew().rooms.one.messages.length <= 1000, `单聊：刷新裁回上限：${h.crew().rooms.one.messages.length}`);
});

test('noteKeep 报上来的行所在段 ⇒ 刷新裁的时候碰到就停（C-003 二）', async t => {
  const h = await harness(t, { before: fake => {
    fake.setLatest(1051, 1250, 'T1051');
    for (const [token, from, to, older] of [['T1051', 851, 1050, 'T851'], ['T851', 651, 850, 'T651'], ['T651', 451, 650, 'T451'], ['T451', 251, 450, 'T251'], ['T251', 51, 250, 'T51'], ['T51', 1, 50, null]])
      fake.addPage(token, { messages: rows(from, to), older });
  } });
  for (let i = 0; i < 5; i++) await h.call(crew => crew.readOlder('one'));
  assert.equal(h.crew().rooms.one.messages.length, 1200);
  await h.call(crew => crew.noteKeep('one', [51]));
  h.moveLatest(801); await h.reopen();
  const ids = h.crew().rooms.one.messages.map(message => message.rowId);
  assert.ok(ids.includes(51), '要保的行还在（组件不报 ⇒ 裁掉 ⇒ 红）');
  assert.ok(ids.length > 1000, `要保的段是最老那段 ⇒ 一行不裁、宁可超上限：${ids.length}`);
});
