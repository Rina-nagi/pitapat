'use strict';

// pending-dms.test.js — 家里待递私聊落盘（合同生死表三每行一条）+ clientMessageId 认重发。
// 真文件、真 db；insertDirectMessage 照 agents.js 的样子写进 messages 表，
// findDmIdByClientMessageId 照 agents.js 的同一句 SQL。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const { createPendingDms } = require('../src/lib/pending-dms');
const assertPrivateFile = require('./assert-private-file');
const perms = require('./permission-fixture');

const CM = '00000000-0000-4000-8000-00000000000a';

function fixture(t, { directory = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-dms-'));
  const store = open(path.join(dir, 'test.db'));
  t.after(() => store.close());
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broadcasts = [];
  const agentBroadcasts = [];
  const logs = [];
  const insertDirectMessage = (id, role, content, ts, metadata) => {
    return store.msg.insert.run(`dm-${id}`, role, content, ts, JSON.stringify({ ...metadata, localSessionId: null }));
  };
  const findDmIdByClientMessageId = (id, clientMessageId) => store.db.prepare(
    "SELECT json_extract(metadata, '$.dmId') AS dmId FROM messages WHERE channel = ? AND role = 'user' AND json_extract(metadata, '$.clientMessageId') = ? ORDER BY id DESC LIMIT 1")
    .get(`dm-${id}`, clientMessageId)?.dmId || null;
  const expiredBackgrounds = [];
  const make = (overrides = {}) => createPendingDms({
    directory: directory || dir, say: (level, text) => logs.push(text), homeScopeFor: () => null,
    insertDirectMessage,
    dmBroadcast: event => broadcasts.push(event),
    agentBroadcast: (id, event) => agentBroadcasts.push({ id, event }),
    displayNameOf: id => `窗-${id}`,
    findDmIdByClientMessageId,
    onBackgroundExpired: event => expiredBackgrounds.push(event),
    ...overrides,
  });
  const rows = id => store.msg.all.all(`dm-${id}`)
    .map(row => ({ role: row.role, content: row.content, metadata: JSON.parse(row.metadata) }));
  return { dir, store, broadcasts, agentBroadcasts, logs, make, rows, expiredBackgrounds };
}

test('待递落盘：offer 存行带 clientMessageId、事件带 clientMessageId，成员离线时重起后台读得回', t => {
  const h = fixture(t);
  const first = h.make();
  const offered = first.offer({ id: 'kimi', message: '家里说一句', ts: '2026-11-08T00:00:00.000Z',
    metadata: { dm: true }, clientMessageId: CM });
  assert.equal(offered.duplicated, false);
  const [row] = h.rows('kimi');
  assert.equal(row.role, 'user');
  assert.equal(row.metadata.dmId, offered.dmId);
  assert.equal(row.metadata.clientMessageId, CM);
  assert.deepEqual(h.broadcasts, [{ type: 'dm', dmId: offered.dmId, target: 'kimi', sender: 'human',
    content: '家里说一句', ts: '2026-11-08T00:00:00.000Z', homeMessageId: 1, clientMessageId: CM }]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.dir, 'pending-dms.json'), 'utf8')).pending.length, 1,
    '落盘文件里有那一条');
  assertPrivateFile(path.join(h.dir, 'pending-dms.json'), () => assert.equal(fs.statSync(path.join(h.dir, 'pending-dms.json')).mode & 0o777, 0o600, '0600'));

  // 家重启：新实例读回同一条，形状和内存版一字不差（/api/dm/pending 的回包就靠它）
  const reopened = h.make();
  assert.deepEqual(reopened.pending(), h.broadcasts);
  assert.deepEqual(reopened.pending('2026-11-07T00:00:00.000Z'), h.broadcasts);
  assert.deepEqual(reopened.pending('2026-12-01T00:00:00.000Z'), [], 'since 过滤照旧');

  // 回执 delivered：待递没了，文件里也没了，系统行不出现
  reopened.settle('kimi', offered.dmId, 'delivered');
  assert.deepEqual(h.make().pending(), []);
  assert.equal(h.rows('kimi').filter(row => row.role === 'system').length, 0);
});

test('待递附件：事件/家行/重启同一份记录，单条坏数据不拖掉其余好条', t => {
  const h = fixture(t), store = h.make();
  const attachments = [{ name: 'one.txt', type: 'text/plain', path: '/fixture/one.txt', size: 2 }];
  const made = store.offer({ id: 'kimi', message: '看文件', ts: '2026-11-12T00:00:00.000Z', metadata: { attachments } });
  assert.deepEqual(h.rows('kimi')[0].metadata.attachments, attachments);
  assert.deepEqual(h.broadcasts[0].attachments, attachments);
  const file = path.join(h.dir, 'pending-dms.json');
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  disk.pending.push({ ...disk.pending[0], dmId: 'bad-row', attachments: 'not-an-array' });
  fs.writeFileSync(file, JSON.stringify(disk));
  const reopened = h.make();
  assert.deepEqual(reopened.pending().map(event => event.dmId), [made.dmId]);
  assert.deepEqual(reopened.pending()[0].attachments, attachments);
  assert.equal(h.logs.filter(text => text.includes('这一条')).length, 1);
});

test('待递落盘：回执 expired 删那条并留一行「没送到」', t => {
  const h = fixture(t);
  const store = h.make();
  const offered = store.offer({ id: 'kimi', message: '没人接', ts: '2026-11-08T00:00:00.000Z' });
  store.settle('kimi', offered.dmId, 'expired');
  assert.deepEqual(h.make().pending(), []);
  const system = h.rows('kimi').find(row => row.role === 'system');
  assert.match(system.content, /not delivered/);
  assert.deepEqual([system.metadata.dmId, system.metadata.dmStatus], [offered.dmId, 'expired']);
  assert.deepEqual(h.agentBroadcasts.map(({ event }) => event.type), ['reply']);
});

test('待递落盘：第 501 条丢最老的并记一行日志', t => {
  const h = fixture(t);
  // 500 条照落盘格式直接写进文件，不逐条 offer：每次 offer 都真 fsync 一回，
  // 全量里几百次整盘刷会把别的测试拖超时。真正要验的「第 501 条」照旧 offer。
  const seeded = [];
  for (let i = 0; i < 500; i++) {
    seeded.push({ type: 'dm', dmId: `dm-seed-${i}`, target: 'kimi', sender: 'human',
      content: `第${i}条`, ts: `2026-11-08T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z` });
  }
  fs.writeFileSync(path.join(h.dir, 'pending-dms.json'), JSON.stringify({ pending: seeded }), { mode: 0o600 });
  const store = h.make();
  assert.equal(store.size(), 500);
  const extra = store.offer({ id: 'kimi', message: '第501条', ts: '2026-11-08T01:40:00.000Z' });
  assert.equal(store.size(), 500);
  assert.deepEqual(h.make().pending().map(event => event.dmId).includes(extra.dmId), true);
  assert.equal(h.make().pending()[0].content, '第1条', '最老的那条被丢了');
  assert.ok(h.logs.some(text => text.includes('500') && text.includes('丢弃')), '丢的时候记了一行');
});

test('待递落盘：文件读坏先改名保留原字节、记一行日志，从空的起来', t => {
  const h = fixture(t);
  fs.writeFileSync(path.join(h.dir, 'pending-dms.json'), '{not json');
  const store = h.make();
  assert.deepEqual(store.pending(), []);
  assert.equal(h.logs.filter(text => text.includes('读坏')).length, 1);
  const preserved = fs.readdirSync(h.dir).filter(name => name.startsWith('pending-dms.json.broken-'));
  assert.equal(preserved.length, 1);
  assert.equal(fs.readFileSync(path.join(h.dir, preserved[0]), 'utf8'), '{not json');
  const offered = store.offer({ id: 'kimi', message: '照常', ts: '2026-11-08T00:00:00.000Z' });
  assert.equal(h.make().pending()[0].dmId, offered.dmId);
  assert.equal(fs.readFileSync(path.join(h.dir, preserved[0]), 'utf8'), '{not json');
});

test('待递落盘：写盘失败照样存行、照样推事件，只多一行日志', t => {
  const h = fixture(t);
  const readOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-dms-ro-'));
  t.after(() => fs.rmSync(readOnly, { recursive: true, force: true }));
  perms.restricting(readOnly, 0o555, 0o755, () => {
    const store = h.make();
    // 目录只读：读（ENOENT，当空）正常；写（tmp 建不了）失败
    const frozen = createPendingDms({
      directory: readOnly, say: (level, text) => h.logs.push(text), homeScopeFor: () => null,
      insertDirectMessage: (id, role, content, ts, metadata) =>
        h.store.msg.insert.run(`dm-${id}`, role, content, ts, JSON.stringify({ ...metadata, localSessionId: null })),
      dmBroadcast: event => h.broadcasts.push(event),
      agentBroadcast: () => {}, displayNameOf: id => id, findDmIdByClientMessageId: () => null,
    });
    const offered = frozen.offer({ id: 'kimi', message: '写不进去的那句', ts: '2026-11-08T00:00:00.000Z' });
    assert.ok(offered.dmId, '照样回 dmId（⛔ 回错让人以为没发出去）');
    assert.equal(h.rows('kimi').length, 1, '对话里照样存了');
    assert.equal(h.broadcasts.length, 1, '事件照样推了');
    assert.ok(h.logs.some(text => text.includes('写盘失败')), '记了一行');
    assert.equal(frozen.size(), 1, '内存里这条还在（下次起不来才丢）');
  });
});

test('clientMessageId 认重发：待递里撞了 ⇒ 回旧 dmId、不插行、不推；已递出库里有 ⇒ 照样认', t => {
  const h = fixture(t);
  const store = h.make();
  const first = store.offer({ id: 'kimi', message: '同一句话', ts: '2026-11-08T00:00:00.000Z', clientMessageId: CM });
  const again = store.offer({ id: 'kimi', message: '同一句话', ts: '2026-11-08T00:00:01.000Z', clientMessageId: CM });
  assert.deepEqual(again, { dmId: first.dmId, duplicated: true });
  assert.equal(h.rows('kimi').length, 1, '只存一行');
  assert.equal(h.broadcasts.length, 1, '只推一次');

  // 已递出（回执删了待递）以后同一个 clientMessageId 再来：库里有那行，照样认重发
  store.settle('kimi', first.dmId, 'delivered');
  const third = store.offer({ id: 'kimi', message: '同一句话', ts: '2026-11-08T00:00:02.000Z', clientMessageId: CM });
  assert.deepEqual(third, { dmId: first.dmId, duplicated: true });
  assert.equal(h.rows('kimi').length, 1);
  assert.equal(h.broadcasts.length, 1);

  // 别的窗口同一个 clientMessageId 不串（按 channel 分）
  const other = store.offer({ id: 'other', message: '同一句话', ts: '2026-11-08T00:00:03.000Z', clientMessageId: CM });
  assert.equal(other.duplicated, false);

  // 不带 clientMessageId 的照旧：来几次存几行
  store.offer({ id: 'kimi', message: '老样子', ts: '2026-11-08T00:00:04.000Z' });
  store.offer({ id: 'kimi', message: '老样子', ts: '2026-11-08T00:00:05.000Z' });
  assert.equal(h.rows('kimi').filter(row => row.role === 'user' && row.content === '老样子').length, 2);
});

// ── 后台话：和私聊同盘共存，⛔ 进她的对话、⛔ 推私聊流 ──────────────────────

const BG = '【待拍板 #7 有回复了】proj · 线甲\n问题（B窗）：要不要开？\n她的回复：开';

test('后台话：存进同一份盘、带 ask 字段，⛔ 进私聊历史、⛔ 推私聊流；家重启照读', t => {
  const h = fixture(t);
  const store = h.make();
  const offered = store.offerBackground({ id: 'huahua-s1a2b3c4d', message: BG,
    ts: '2026-11-12T02:00:00.000Z', ask: { id: 7, thread: '线甲' } });
  assert.deepEqual(store.pending(), [{ type: 'background', dmId: offered.dmId,
    target: 'huahua-s1a2b3c4d', content: BG, ts: '2026-11-12T02:00:00.000Z',
    ask: { id: 7, thread: '线甲' } }]);
  assert.equal(h.rows('huahua-s1a2b3c4d').length, 0, '她跟那只鼠的对话里一行都没多');
  assert.deepEqual(h.broadcasts, [], '私聊流不推它');
  assert.deepEqual(h.agentBroadcasts, []);
  assert.equal(h.make().pending()[0].dmId, offered.dmId, '家重启读回同一条（带 ask）');
  assert.deepEqual(h.make().pending()[0].ask, { id: 7, thread: '线甲' });

  // 没有待拍板号的调用方照存，字段不凭空补
  const plain = h.make().offerBackground({ id: 'w-term', message: '一句后台话', ts: '2026-11-12T02:00:01.000Z' });
  assert.equal(h.make().pending().find(event => event.dmId === plain.dmId).ask, undefined);
});

test('后台话：expired ⇒ 交给 onBackgroundExpired 的那条带着存下的字段，⛔ 往私聊写系统行', t => {
  const h = fixture(t);
  const store = h.make();
  const offered = store.offerBackground({ id: 'huahua-s1a2b3c4d', message: BG,
    ts: '2026-11-12T02:00:00.000Z', ask: { id: 7, thread: '线甲' } });
  store.settle('huahua-s1a2b3c4d', offered.dmId, 'expired');
  assert.deepEqual(h.make().pending(), [], '家里收掉那条');
  assert.deepEqual(h.expiredBackgrounds.map(event => [event.target, event.ask]),
    [['huahua-s1a2b3c4d', { id: 7, thread: '线甲' }]]);
  assert.equal(h.rows('huahua-s1a2b3c4d').filter(row => row.role === 'system').length, 0,
    '私聊里不写系统行（本机递不到也不进私聊）');
  assert.deepEqual(h.broadcasts, []);
  assert.deepEqual(h.agentBroadcasts, []);

  // delivered 只清、不问一句
  const second = store.offerBackground({ id: 'huahua-s1a2b3c4d', message: BG, ts: '2026-11-12T02:00:02.000Z' });
  store.settle('huahua-s1a2b3c4d', second.dmId, 'delivered');
  assert.equal(h.expiredBackgrounds.length, 1, 'delivered 不调那一支');
  assert.deepEqual(h.make().pending(), []);

  // 注入的那一支自己炸了 ⇒ 只记一行日志，回执照旧落
  const broken = h.make({ onBackgroundExpired: () => { throw new Error('log blew'); } });
  const third = broken.offerBackground({ id: 'huahua-s1a2b3c4d', message: BG, ts: '2026-11-12T02:00:03.000Z' });
  broken.settle('huahua-s1a2b3c4d', third.dmId, 'expired');
  assert.ok(h.logs.some(text => text.includes('后台话过期没记上日志')), '记了一行');
});

test('后台话和私聊各算各的上限：后台话塞满只丢自己最老的，私聊一条不少、照旧推', t => {
  const h = fixture(t);
  const seeded = [];
  for (let i = 0; i < 200; i++) {
    seeded.push({ type: 'background', dmId: `bg-seed-${i}`, target: 'huahua-s1a2b3c4d',
      content: `第${i}句`, ts: `2026-11-12T01:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z` });
  }
  // 私聊排在最老、也排在盘上第一格：按种类丢（只丢后台话最老的）和丢整盘最老一条，在这一格上结果不同
  seeded.unshift({ type: 'dm', dmId: 'dm-kept', target: 'kimi', sender: 'human', content: '她的一句',
    ts: '2026-11-12T00:00:00.000Z' });
  fs.writeFileSync(path.join(h.dir, 'pending-dms.json'), JSON.stringify({ pending: seeded }), { mode: 0o600 });
  const store = h.make();
  const extra = store.offerBackground({ id: 'huahua-s1a2b3c4d', message: '第200句', ts: '2026-11-12T02:00:00.000Z' });
  const all = h.make().pending();
  assert.equal(all.filter(event => event.type === 'background').length, 200);
  assert.equal(all.some(event => event.dmId === 'bg-seed-0'), false, '后台话丢的是自己最老的');
  assert.equal(all.some(event => event.dmId === extra.dmId), true);
  assert.equal(all.filter(event => event.type === 'dm').map(event => event.dmId).join(), 'dm-kept',
    '私聊一条都没被挤掉');
  assert.ok(h.logs.some(text => text.includes('200') && text.includes('丢弃')));

  // 再来一句私聊 ⇒ 照旧存、照旧进对话、照旧推流
  const dm = h.make().offer({ id: 'kimi', message: '她的下一句', ts: '2026-11-12T02:00:01.000Z' });
  assert.equal(h.rows('kimi').filter(row => row.content === '她的下一句').length, 1);
  assert.deepEqual(h.broadcasts.map(event => event.dmId), [dm.dmId]);
  assert.equal(h.make().size(), 202, '私聊没把后台话挤掉、后台话也没把私聊挤掉');
});

test('名册撤掉一扇窗 ⇒ 给它的后台话按过期收掉、走同一条结算；私聊一条不动', t => {
  const h = fixture(t);
  const store = h.make();
  const bg1 = store.offerBackground({ id: 'huahua-s1a2b3c4d', message: '给它的第一句',
    ts: '2026-11-12T02:00:00.000Z', ask: { id: 7, thread: '线甲' } });
  const bg2 = store.offerBackground({ id: 'huahua-s1a2b3c4d', message: '给它的第二句',
    ts: '2026-11-12T02:00:01.000Z', ask: { id: 8, thread: '线甲' } });
  const other = store.offerBackground({ id: 'someone-else', message: '给别人的',
    ts: '2026-11-12T02:00:02.000Z' });
  const dm = store.offer({ id: 'huahua-s1a2b3c4d', message: '她的私聊', ts: '2026-11-12T02:00:03.000Z' });
  h.make().expireBackgroundsFor('huahua-s1a2b3c4d');
  const left = h.make().pending();
  assert.deepEqual(left.map(event => event.dmId).sort(), [other.dmId, dm.dmId].sort(),
    '只收掉那扇窗的后台话，别人那条和私聊都还在');
  assert.deepEqual(h.expiredBackgrounds.map(event => event.dmId), [bg1.dmId, bg2.dmId]);
  assert.deepEqual(h.expiredBackgrounds.map(event => event.ask), [{ id: 7, thread: '线甲' }, { id: 8, thread: '线甲' }]);
  assert.deepEqual(h.rows('huahua-s1a2b3c4d').map(row => row.content), ['她的私聊'], '私聊照旧进对话');
  assert.equal(h.make().pending().find(event => event.dmId === dm.dmId).type, 'dm');
});
