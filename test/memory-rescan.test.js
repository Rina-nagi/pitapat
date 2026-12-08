'use strict';

// 换窗时的全库重扫：库满 3000 句，一个词在她全部原话里占的比例超过 0.3% 就从 triggers 降成别名。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const MemoryLibrary = require('../src/lib/memory-library');

const SCOPE = { partition: '', workspaceId: 'desk' };
const OTHER = { partition: '', workspaceId: 'elsewhere' };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-rescan-'));
  const store = open(path.join(dir, 'fixture.sqlite'));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const archive = { texts: ['今天天气不错。', '她说明天要去看海。'] };
  const library = new MemoryLibrary({ store, archive: {
    exportFor() { return archive.texts.map((content) => ({ speaker: '她', content })); },
  }, now: () => '2026-11-18T00:00:00.000Z' });
  // 直接种一条（不经过 write 的写入时体检，才能验「重扫」这一步本身）。
  const seed = (targetScope, { triggers, aliases = [], anti = [], status = 'current', content = '我们聊到了海边。' }) => {
    const id = library.repository.insert({
      partition: targetScope.partition, workspaceId: targetScope.workspaceId, content,
      contentHash: `h${Math.random().toString(36).slice(2)}`, title: '一条', focus: null, happenedAt: null,
      type: null, quote: null, quoteChecked: false, source: 'import', status,
      reviewReason: null, createdAt: '2026-11-18T00:00:00.000Z', updatedAt: '2026-11-18T00:00:00.000Z',
    });
    library.repository.insertKeys(id, [['trigger', triggers], ['alias', aliases], ['anti', anti]]);
    return id;
  };
  return { library, archive, store, seed };
}

// 3000 句：指定的词出现在指定条数里，别的都是填充句。
function chat(marks) {
  const texts = [];
  for (const [word, count] of Object.entries(marks)) {
    for (let index = 0; index < count; index += 1) texts.push(`第 ${index} 句提到${word}的事。`);
  }
  while (texts.length < 3000) texts.push('今天也没有特别的事。');
  return texts;
}

const entry = (triggers, aliases = []) => ({ content: `我们聊到了${triggers[0]}。`, title: '一条', triggers, aliases });

test('库不到 3000 句：什么都不改、回空数组', async (t) => {
  const h = fixture(t);
  h.archive.texts = chat({ 海边: 10 }).slice(0, 2999);
  const row = h.seed(SCOPE, { triggers: ['海边'] });
  assert.deepEqual(h.library.rescanTriggers(SCOPE), []);
  assert.deepEqual(h.library.list(SCOPE)[0].triggers, ['海边'], `没降（${row}）`);
});

test('3000 句里出现 10 句的词降、9 句的不降（「超过」才算）', async (t) => {
  const h = fixture(t);
  h.archive.texts = chat({ 海边: 10, 团子: 9 });
  h.seed(SCOPE, { triggers: ['海边', '团子'] });
  assert.deepEqual(h.library.rescanTriggers(SCOPE), [{ entryId: 1, demoted: 1 }]);
  const row = h.library.list(SCOPE)[0];
  assert.deepEqual(row.triggers, ['团子']);
  assert.deepEqual(row.aliases, ['海边']);
});

test('降完只动两栏：正文、content_hash、updated_at、status、antiTriggers 都不变', async (t) => {
  const h = fixture(t);
  h.archive.texts = chat({ 海边: 10 });
  const written = { id: h.seed(SCOPE, { triggers: ['海边', '团子'], aliases: ['指北针'], anti: ['下雨'] }) };
  const before = h.library.list(SCOPE)[0];
  const sql = 'SELECT content, content_hash, updated_at, status FROM memory_entries WHERE id = ?';
  const rawBefore = h.store.db.prepare(sql).get(before.id);
  h.library.rescanTriggers(SCOPE);
  const after = h.library.list(SCOPE)[0];
  const rawAfter = h.store.db.prepare(sql).get(before.id);
  assert.deepEqual(rawAfter, rawBefore, '正文、hash、更新时间、状态一个字没动');
  assert.equal(after.id, written.id);
  assert.deepEqual(after.triggers, ['团子']);
  assert.deepEqual(after.aliases, ['指北针', '海边']);
  assert.deepEqual(after.antiTriggers, ['下雨']);
});

test('别名里已经有同一个词（大小写不同）就不重复加', async (t) => {
  const h = fixture(t);
  h.archive.texts = chat({ SeaSide: 10 });
  h.seed(SCOPE, { triggers: ['SeaSide'], aliases: ['seaside'] });
  h.library.rescanTriggers(SCOPE);
  const row = h.library.list(SCOPE)[0];
  assert.deepEqual(row.triggers, []);
  assert.deepEqual(row.aliases, ['seaside']);
});

test('别名已满 20 个：只从 triggers 拿掉，不加进 aliases', async (t) => {
  const h = fixture(t);
  h.archive.texts = chat({ 海边: 10 });
  const aliases = Array.from({ length: 20 }, (_, index) => `别名${index}号`);
  h.seed(SCOPE, { triggers: ['海边'], aliases });
  h.library.rescanTriggers(SCOPE);
  const row = h.library.list(SCOPE)[0];
  assert.deepEqual(row.triggers, []);
  assert.equal(row.aliases.length, 20);
  assert.equal(row.aliases.includes('海边'), false);
});

test('待审（review）的条目也扫；别的工作区的条目不碰', async (t) => {
  const h = fixture(t);
  h.archive.texts = chat({ 海边: 10 });
  const mine = h.seed(SCOPE, { triggers: ['海边'] });
  h.seed(SCOPE, { triggers: ['海边'], status: 'review' });
  h.seed(OTHER, { triggers: ['海边'] });
  const plan = h.library.rescanTriggers(SCOPE);
  assert.deepEqual(plan.map((item) => item.demoted), [1, 1], '当前和待审的都在这个范围里');
  assert.deepEqual(plan.map((item) => item.entryId).sort(), [mine, mine + 1].sort());
  assert.deepEqual(h.library.list(OTHER)[0].triggers, ['海边'], '别的工作区不动');
});

test('只降不升：以前降成别名的词占比回落了，也不回 triggers', async (t) => {
  const h = fixture(t);
  h.archive.texts = chat({ 海边: 10 });
  h.seed(SCOPE, { triggers: ['海边', '团子'] });
  h.library.rescanTriggers(SCOPE);
  assert.deepEqual(h.library.list(SCOPE)[0].triggers, ['团子']);
  h.archive.texts = chat({ 海边: 1 });
  assert.deepEqual(h.library.rescanTriggers(SCOPE), []);
  const row = h.library.list(SCOPE)[0];
  assert.deepEqual(row.triggers, ['团子']);
  assert.deepEqual(row.aliases, ['海边']);
});

test('原话库读不到：抛出来（调用方记一行，不改换窗结果）', async (t) => {
  const h = fixture(t);
  h.archive.texts = chat({ 海边: 10 });
  h.seed(SCOPE, { triggers: ['海边'] });
  const broken = new MemoryLibrary({ store: h.store, archive: { exportFor() { throw Object.assign(new Error('x'), { code: 'archive_not_ready' }); } } });
  assert.throws(() => broken.rescanTriggers(SCOPE), (error) => error.code === 'archive_not_ready');
});

test('triageKeys 写入时那一判照旧：比例线还是这一份的数（2999 不降、满 3000 才判、9 句正好不降）', async (t) => {
  const triageKeys = require('../kit/core/memory/triageKeys');
  const chatRatio = require('../kit/core/memory/chatRatio');
  assert.equal(chatRatio({ total: 2999, texts: [] }).ready, false);
  assert.equal(chatRatio({ total: 3000, texts: [] }).ready, true);
  assert.equal(chatRatio({ total: 3000, texts: Array(10).fill('海边') }).overLimit('海边'), true);
  assert.equal(chatRatio({ total: 3000, texts: Array(9).fill('海边') }).overLimit('海边'), false, '9 句正好 0.3%，「超过」才算');
  const texts = ['提到海边的事。'];
  const chat2999 = { total: 2999, texts };
  const lowered = triageKeys({ fields: { triggers: ['海边'] }, commonWords: [], chat: { total: 2999, texts: chat2999.texts } });
  assert.deepEqual(lowered.triggers, ['海边'], '不到 3000 句不降');
  const texts10 = Array.from({ length: 10 }, () => '提到海边的事。');
  const chat3000 = { total: 3000, texts: texts10 };
  const hit = triageKeys({ fields: { triggers: ['海边'] }, commonWords: [], chat: chat3000 });
  assert.deepEqual(hit.triggers, []);
  assert.equal(hit.demoted[0].reason, 'common_in_chat');
  assert.ok(Math.abs(hit.demoted[0].ratio - 10 / 3000) < 1e-9);
});

test('一个字的触发词超线也照样降成别名（旧键重扫不带写入时那套短词口径）', async (t) => {
  const h = fixture(t);
  h.archive.texts = chat({ 海: 20 });
  h.seed(SCOPE, { triggers: ['海', '团子'] });
  assert.deepEqual(h.library.rescanTriggers(SCOPE), [{ entryId: 1, demoted: 1 }]);
  const row = h.library.list(SCOPE)[0];
  assert.deepEqual(row.triggers, ['团子']);
  assert.deepEqual(row.aliases, ['海']);
});
