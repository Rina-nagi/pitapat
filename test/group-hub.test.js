const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { open } = require('../src/db');
const { GroupHub } = require('../src/lib/group-hub');
const normalizeHomeGroup = require('../src/lib/normalizeHomeGroup');
const { buildIdentity } = require('../src/lib/identity');
const { createArchive } = require('../src/lib/archive');
const { normalizeAgent } = require('../src/config');

function makeHub() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-hub-'));
  const store = open(path.join(dir, 'test.db'));
  const archive = createArchive(path.join(dir, 'archive.jsonl'));
  const identity = buildIdentity([
    { id: 'auditor', displayName: 'reviewer', aliases: ['audit'], model: 'audit-model' },
    { id: 'backend', displayName: 'backend', aliases: [], model: 'backend-model' },
  ].map(normalizeAgent));
  const hub = new GroupHub({ store, archive, identity, getManager: () => null, channel: 'group' });
  return { hub, store, dir, archive };
}

test('order wake writers persist the same order id that the group hub streams', () => {
  const { createOrderHold, createOwnerWake } = require('../src/lib/order-hold');
  const { hub, store } = makeHub();
  const frames = [];
  hub.addClient({ write: line => frames.push(JSON.parse(line.slice(6))) });
  const hold = createOrderHold({ store, identity: hub.identity, notifier: { send: async () => {} } });
  hold.sendNotice({ id: 'TST-001', title: 'notice' }, 'backend', 'TST-001 notice', 'new', 'auditor');
  const wakeOwner = createOwnerWake(hub.identity);
  wakeOwner('backend', 'TST-002 landed', 'landed', 'auditor', { orderId: 'TST-002' });
  wakeOwner('backend', 'plan complete', 'plan', 'auditor');
  const stored = hub.history(10);
  assert.deepEqual(stored.map(row => JSON.parse(row.metadata).order_id), ['TST-001', 'TST-002', undefined]);
  assert.deepEqual(frames.map(row => row.order_id), ['TST-001', 'TST-002', undefined]);
  assert.equal(Object.hasOwn(JSON.parse(stored[2].metadata), 'order_id'), false);
  assert.equal(Object.hasOwn(frames[2], 'order_id'), false);
  assert.deepEqual(frames.map(row => row.to), [['backend'], ['backend'], ['backend']]);
  hub.detach(); store.close();
});

test('one post writes the database, the archive, and the live stream — once each', () => {
  const { hub, store, dir } = makeHub();
  const seen = [];
  hub.addClient({ write: (s) => seen.push(s) });

  hub.post({ role: 'assistant', content: 'done', sender: 'backend' });

  const rows = store.msg.recent.all('group', 10);
  assert.equal(rows.length, 1);
  const lines = fs.readFileSync(path.join(dir, 'archive.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(seen.length, 1);
  assert.equal(JSON.parse(seen[0].slice(6)).model, 'backend-model');
  store.close();
});

test('the sender is stored canonically, with the human name alongside', () => {
  // The version with several write paths produced three spellings of one agent, and a
  // reader concluded the system was running agents that had been retired. Wrong beliefs
  // about your own topology are expensive.
  const { hub, store } = makeHub();
  hub.post({ role: 'assistant', content: 'x', sender: 'reviewer' });      // human name
  hub.post({ role: 'assistant', content: 'y', sender: 'audit' });          // alias
  hub.post({ role: 'assistant', content: 'z', sender: 'auditor' });        // id

  const metas = store.msg.recent.all('group', 10).map((r) => JSON.parse(r.metadata));
  assert.deepEqual([...new Set(metas.map((m) => m.sender))], ['auditor']);
  assert.deepEqual([...new Set(metas.map((m) => m.displayName))], ['reviewer']);
  assert.deepEqual([...new Set(metas.map((m) => m.model))], ['audit-model']);
  store.close();
});

test('post returns the canonical id for the caller to compare against', () => {
  const { hub, store } = makeHub();
  assert.equal(hub.post({ content: 'x', sender: 'reviewer' }), 'auditor');
  store.close();
});

test('直播行带着家存的行号：broadcastRecord 带 messageId，成员那头认成 homeMessageId', () => {
  const { hub, store } = makeHub();
  const seen = [];
  hub.addClient({ write: (s) => seen.push(s) });

  hub.post({ role: 'user', content: '家里一句', sender: 'reviewer' });

  const stored = store.db.prepare('SELECT id FROM messages ORDER BY id DESC LIMIT 1').get();
  const frame = JSON.parse(seen[0].slice(6));
  assert.equal(frame.messageId, stored.id, '直播行带家存的行号');
  assert.equal(normalizeHomeGroup(frame, 'sse', []).homeMessageId, stored.id,
    '成员这头把直播行的 messageId 认成 homeMessageId');
  store.close();
});

test('行记号：history 每行、直播那一帧都带同一个 before，拿它翻正好是这一行之前那一页', () => {
  const { hub, store } = makeHub();
  const frames = [];
  hub.addClient({ write: (s) => frames.push(JSON.parse(s.slice(6))) });
  for (let i = 0; i < 10; i++) {
    hub.postRecord({ content: `m${i}`, sender: 'backend', ts: new Date(Date.UTC(2026, 10, 8, 2, 0, i)).toISOString() });
  }
  const page = hub.historyPage(200);
  assert.equal(page.messages.length, 10);
  assert.ok(page.messages.every(row => typeof row.before === 'string' && row.before), '历史每行都带行记号');
  // 同一行从历史读到的和直播推来的，一字不差
  const byId = new Map(page.messages.map(row => [row.id, row.before]));
  assert.equal(frames.length, 10);
  for (const frame of frames) assert.equal(frame.before, byId.get(frame.messageId));
  // 抽几行，拿它的记号翻：回来的正好是它前面那一页，不叠它、不漏它前面任何一行
  for (const index of [0, 3, 9]) {
    const anchor = page.messages[index];
    const before = hub.historyPage(200, anchor.before);
    assert.deepEqual(before.messages.map(row => row.content), page.messages.slice(0, index).map(row => row.content));
    assert.equal(before.messages.some(row => row.id === anchor.id), false, '不叠这一行');
  }
  // 整页记号与行记号同一个编码：一页的 older 就是这一页最老那行的行记号
  const narrow = hub.historyPage(3);
  assert.equal(narrow.messages.length, 3);
  assert.equal(narrow.older, narrow.messages[0].before);
  const earlier = hub.historyPage(3, narrow.older);
  assert.deepEqual(earlier.messages.map(row => row.content), ['m4', 'm5', 'm6']);
  assert.equal(earlier.older, earlier.messages[0].before);
  // 家没存的行（没有行号）：直播那帧不带行记号
  const notices = [];
  hub.addClient({ write: (s) => notices.push(JSON.parse(s.slice(6))) });
  hub.broadcastRecord({ sender: 'system', displayName: 'system', content: 'notice', role: 'system', ts: 'now', id: null, meta: {} });
  assert.equal(Object.hasOwn(notices[0], 'before'), false, '没行号就没有行记号');
  store.close();
});

test('archiving can be skipped without skipping delivery', () => {
  // Needed for messages the archive itself triggers — archiving those would recurse.
  const { hub, store, dir } = makeHub();
  const seen = [];
  hub.addClient({ write: (s) => seen.push(s) });
  hub.post({ content: 'internal', sender: 'system', archive: false });
  assert.equal(seen.length, 1);
  assert.ok(!fs.existsSync(path.join(dir, 'archive.jsonl')) || fs.readFileSync(path.join(dir, 'archive.jsonl'), 'utf8').trim() === '');
  store.close();
});

test('history returns oldest-first and is capped', () => {
  const { hub, store } = makeHub();
  for (let i = 0; i < 10; i++) {
    hub.post({ content: `m${i}`, sender: 'backend', ts: new Date(Date.now() + i * 1000).toISOString() });
  }
  const rows = hub.history(5);
  assert.equal(rows.length, 5);
  assert.equal(rows[0].content, 'm5');
  assert.equal(rows[4].content, 'm9');
  assert.equal(hub.history(9999).length, 10, 'the cap is applied without erroring');
  store.close();
});

test('a broken stream client does not take the write down with it', () => {
  const { hub, store } = makeHub();
  hub.addClient({ write: () => { throw new Error('socket closed'); } });
  assert.doesNotThrow(() => hub.post({ content: 'still stored', sender: 'backend' }));
  assert.equal(store.msg.recent.all('group', 10).length, 1);
  store.close();
});

test('an unknown sender is kept as-is rather than dropped', () => {
  const { hub, store } = makeHub();
  const id = hub.post({ role: 'user', content: 'hello', sender: 'alice' });
  assert.equal(id, 'alice');
  store.close();
});

// ── explicit `to` delivery ──────────────────────────────────────

test('a to pick rides the stored metadata and the broadcast, as one array', () => {
  const { hub, store } = makeHub();
  const seen = [];
  hub.addClient({ write: (s) => seen.push(JSON.parse(s.slice(6))) });

  hub.post({ role: 'assistant', content: 'picked', sender: 'backend', extraMeta: { to: ['auditor'] } });
  hub.post({ role: 'assistant', content: 'plain', sender: 'backend' });

  const rows = store.msg.recent.all('group', 10);   // newest first
  assert.deepEqual(JSON.parse(rows[1].metadata).to, ['auditor'], 'stored metadata carries the pick');
  assert.deepEqual(seen[0].to, ['auditor'], 'the broadcast carries the same array');
  assert.equal('to' in JSON.parse(rows[0].metadata), false, 'a message without a pick gains no key');
  assert.equal('to' in seen[1], false, 'the broadcast gains no key either');
  store.close();
});
