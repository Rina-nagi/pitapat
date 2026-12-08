'use strict';

// 六个加成字段（话题、情绪三项、置信度、连线）：可以不填；填了形状和范围得对，写进去读得回来，
// 旧库起来自己长列。这里既验 kit/core/memory/bonusFields 那份判断，也验它真被写入口、改入口、
// 读入口用上——只有判断对不算，库和接口得真按它走。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const MemoryLibrary = require('../src/lib/memory-library');
const MemoryRepository = require('../src/lib/MemoryRepository');
const bonusFields = require('../kit/core/memory/bonusFields');

const SCOPE = { partition: '', workspaceId: 'desk' };
const HER = '昨天我们去看了海，风很大。她今天加班到很晚才回家。';
const CONTENTS = [
  '她喜欢在加班之后喝热的豆浆。',
  '周末我们去了海边看日落，风很大。',
  '她说下周三要去医院复查，早上不能吃饭。',
];
const BONUS = ['topics', 'valence', 'arousal', 'tension', 'confidence', 'links'];

// 0183a844 上那份建表语句，原样抄来种一个「老库」：不抄它就得跑旧代码，抄了才验得了补列。
const OLD_SCHEMA = `CREATE TABLE memory_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  partition TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  title TEXT,
  focus TEXT,
  happened_at TEXT,
  type TEXT,
  quote TEXT,
  quote_checked INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  review_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE memory_keys (
  entry_id INTEGER NOT NULL REFERENCES memory_entries(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  word TEXT NOT NULL,
  PRIMARY KEY (entry_id, kind, word)
);`;

const seedOld = (db) => {
  db.exec(OLD_SCHEMA);
  db.prepare(`INSERT INTO memory_entries
    (partition, workspace_id, content, content_hash, title, source, status, created_at, updated_at)
    VALUES ('', 'desk', ?, 'h-old', '老条目', 'hand', 'current', '2026-11-01', '2026-11-01')`)
    .run('她以前提过一句老话，豆浆要热的。');
};

function fixture(t, { before, old = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-bonus-'));
  const store = open(path.join(root, 'store.db'));
  if (old) seedOld(store.db);
  if (before) before(store.db);
  const archive = { exportFor: () => [{ speaker: '她', content: HER }, { speaker: '小机', content: '我知道啦。' }] };
  const library = new MemoryLibrary({ store, archive });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, store, library };
}

const hand = (content, overrides = {}) => ({
  content, quote: '她今天加班到很晚才回家', triggers: ['豆浆'], ...overrides,
});
const rows = (store) => store.db.prepare('SELECT COUNT(*) AS n FROM memory_entries').get().n;
const columns = (store) => store.db.prepare('PRAGMA table_info(memory_entries)').all().map((column) => column.name);

test('topics：去首尾空白、去重保序，最多 8 个，每个 1～30 字（按码点）', () => {
  const ok = bonusFields({ topics: [' 豆浆 ', '豆浆', '加班'] });
  assert.deepEqual(ok.fields.topics, ['豆浆', '加班']);
  assert.equal(ok.error, null);
  assert.deepEqual(bonusFields({ topics: [] }).fields.topics, []);
  assert.deepEqual(bonusFields({ topics: ['字'.repeat(30)] }).fields.topics, ['字'.repeat(30)]);

  assert.deepEqual(bonusFields({ topics: '豆浆' }).error,
    { code: 'invalid_bonus', field: 'topics', detail: '「topics」要是话题词的数组。' });
  assert.equal(bonusFields({ topics: ['豆浆', '豆浆', '加班', '海边', '面包', '医院', '猫', '面包', '又一条'] }).error.field, 'topics');
  assert.equal(bonusFields({ topics: ['  '] }).error.field, 'topics');
  assert.equal(bonusFields({ topics: ['字'.repeat(31)] }).error.field, 'topics');
  assert.equal(bonusFields({ topics: [7] }).error.field, 'topics');
});

test('valence 是 -1～1，arousal / tension / confidence 是 0～1，非数和不有限都拒', () => {
  assert.deepEqual(bonusFields({ valence: -1, arousal: 0, tension: 1, confidence: 0.4 }).fields,
    { topics: null, valence: -1, arousal: 0, tension: 1, confidence: 0.4, links: null });
  for (const field of ['arousal', 'tension', 'confidence']) {
    assert.equal(bonusFields({ [field]: 1.1 }).error.field, field);
    assert.equal(bonusFields({ [field]: -0.1 }).error.field, field);
    assert.equal(bonusFields({ [field]: '0.5' }).error.field, field);
    assert.equal(bonusFields({ [field]: Number.POSITIVE_INFINITY }).error.field, field);
  }
  assert.equal(bonusFields({ valence: 1.1 }).error.field, 'valence');
  assert.equal(bonusFields({ valence: -1.1 }).error.field, 'valence');
  assert.equal(bonusFields({ valence: 2 }).error.detail, '「valence」要在 -1 到 1 之间。');
});

test('links：to 是正整数条目编号，why 必填 1～120 字，label 可省 20 字以内，同一个 to 只留第一条', () => {
  const ok = bonusFields({ links: [
    { to: 3, why: ' 同一天 ', label: ' 医院 ' },
    { to: 3, why: '重复的那条', label: '留着第一条' },
    { to: 5, why: '风很像那天' },
  ] });
  assert.equal(ok.error, null);
  assert.deepEqual(ok.fields.links, [
    { to: 3, label: '医院', why: '同一天' },
    { to: 5, label: null, why: '风很像那天' },
  ]);

  assert.equal(bonusFields({ links: {} }).error.field, 'links');
  assert.equal(bonusFields({ links: [null] }).error.field, 'links');
  assert.equal(bonusFields({ links: [{ to: '3', why: '好' }] }).error.detail, '「links」里每条连线都要有一个正整数 to（条目编号）。');
  assert.equal(bonusFields({ links: [{ to: 0, why: '好' }] }).error.detail.includes('to'), true);
  assert.equal(bonusFields({ links: [{ to: 1.5, why: '好' }] }).error.detail.includes('to'), true);
  assert.equal(bonusFields({ links: [{ to: 3 }] }).error.detail, '「links」里的 why 必填。');
  assert.equal(bonusFields({ links: [{ to: 3, why: '  ' }] }).error.detail, '「links」里的 why 要 1～120 字。');
  assert.equal(bonusFields({ links: [{ to: 3, why: '字'.repeat(121) }] }).error.detail, '「links」里的 why 要 1～120 字。');
  assert.equal(bonusFields({ links: [{ to: 3, why: '好', label: 5 }] }).error.detail, '「links」里的 label 要是文本。');
  assert.equal(bonusFields({ links: [{ to: 3, why: '好', label: '字'.repeat(21) }] }).error.detail,
    '「links」里的 label 最多 20 字。');
  const many = Array.from({ length: 9 }, (_, index) => ({ to: index + 1, why: '好' }));
  assert.equal(bonusFields({ links: many }).error.detail, '「links」最多 8 条连线。');
});

test('不填、填 null：六个字段都是 null，别的字段照这里有、那里没有', () => {
  assert.deepEqual(bonusFields({}).fields, { topics: null, valence: null, arousal: null, tension: null, confidence: null, links: null });
  assert.deepEqual(bonusFields({ topics: null, valence: null, links: null }).fields,
    { topics: null, valence: null, arousal: null, tension: null, confidence: null, links: null });
  assert.deepEqual(Object.keys(bonusFields({}).fields), BONUS);
});

test('新库建表就带六列；老库起来补六列、旧行一行不动、读出来新字段是空的', (t) => {
  const fresh = fixture(t);
  assert.deepEqual(BONUS.filter((column) => columns(fresh.store).includes(column)), BONUS);

  const old = fixture(t, { before: seedOld });
  assert.deepEqual(BONUS.filter((column) => columns(old.store).includes(column)), BONUS);
  const [entry] = old.library.list(SCOPE);
  assert.equal(entry.content, '她以前提过一句老话，豆浆要热的。');
  assert.equal(entry.title, '老条目');
  assert.equal(entry.createdAt, '2026-11-01');
  for (const field of ['valence', 'arousal', 'tension', 'confidence']) assert.equal(entry[field], null);
  assert.deepEqual(entry.topics, []);
  assert.deepEqual(entry.links, []);
});

test('补列那一步失败：原样抛出，后台起不来，表不删、旧行还在', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-bonus-broken-'));
  const store = open(path.join(root, 'store.db'));
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  store.db.exec(OLD_SCHEMA);
  store.db.prepare(`INSERT INTO memory_entries
    (partition, workspace_id, content, content_hash, source, status, created_at, updated_at)
    VALUES ('', 'desk', '老话', 'h', 'hand', 'current', 't', 't')`).run();
  const broken = {
    db: {
      exec(sql) {
        if (String(sql).startsWith('ALTER TABLE memory_entries')) throw new Error('add column failed');
        store.db.exec(sql);
      },
      prepare: (sql) => store.db.prepare(sql),
    },
  };
  assert.throws(() => new MemoryRepository(broken), /add column failed/);
  assert.equal(rows(store), 1);
  assert.deepEqual(columns(store).filter((column) => BONUS.includes(column)), []);
});

test('老库迁移后：写入四格跟新库一样（不填 / 填合法 / 形状不对 / 连线连不上）', (t) => {
  const h = fixture(t, { old: true });
  assert.equal(rows(h.store), 1, '老库带一条旧行起来');

  const [plain] = h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' });
  assert.equal(plain.inserted, true);
  const bare = h.store.db.prepare('SELECT topics, valence, arousal, tension, confidence, links FROM memory_entries WHERE id = ?').get(plain.id);
  for (const column of BONUS) assert.equal(bare[column], null);

  const [full] = h.library.write(SCOPE, [hand(CONTENTS[1], {
    topics: [' 海边 ', '风'], valence: 0.5, confidence: 1,
    links: [{ to: plain.id, label: '那天', why: '同一阵风' }],
  })], { source: 'hand' });
  assert.equal(full.inserted, true);
  const stored = h.store.db.prepare('SELECT topics, valence, links FROM memory_entries WHERE id = ?').get(full.id);
  assert.equal(stored.topics, '["海边","风"]');
  assert.equal(stored.valence, 0.5);
  const entry = h.library.list(SCOPE).find((item) => item.id === full.id);
  assert.deepEqual(entry.topics, ['海边', '风']);
  assert.equal(entry.confidence, 1);
  assert.deepEqual(entry.links, [{ to: plain.id, label: '那天', why: '同一阵风' }]);

  const [rejected] = h.library.write(SCOPE, [hand(CONTENTS[2], { valence: 2 })], { source: 'hand' });
  assert.equal(rejected.rejected, true);
  assert.equal(rejected.code, 'invalid_bonus');
  assert.equal(rejected.field, 'valence');
  assert.equal(rows(h.store), 3, '老行 + 两条写的，被拒那条没进库');

  const [dropped] = h.library.write(SCOPE, [hand('她说明天要带伞，云压得很低。', {
    links: [{ to: 9999, why: '不在了' }, { to: plain.id, why: '同一天' }],
  })], { source: 'hand' });
  assert.deepEqual(dropped.droppedLinks, [9999]);
  assert.deepEqual(h.library.list(SCOPE).find((item) => item.id === dropped.id).links,
    [{ to: plain.id, label: null, why: '同一天' }]);
});

test('老库迁移后：PATCH 三格跟新库一样（没传保留 / null 清掉 / 目标不在本工作区整条不改）', (t) => {
  const h = fixture(t, { old: true });
  const away = { partition: '', workspaceId: 'away' };
  const [foreign] = h.library.write(away, [hand(CONTENTS[0])], { source: 'hand' });
  const [target] = h.library.write(SCOPE, [hand(CONTENTS[1])], { source: 'hand' });
  const [entry] = h.library.write(SCOPE, [hand(CONTENTS[2], {
    topics: [' 医院 '], valence: 0.2, arousal: 0.3, tension: 0.4, confidence: 0.5,
    links: [{ to: target.id, why: '同一天' }],
  })], { source: 'hand' });

  const kept = h.library.update(SCOPE, entry.id, { title: '换个标题' }).entry;
  assert.deepEqual(kept.topics, ['医院']);
  assert.equal(kept.valence, 0.2);
  assert.equal(kept.confidence, 0.5);
  assert.deepEqual(kept.links, [{ to: target.id, label: null, why: '同一天' }]);

  const cleared = h.library.update(SCOPE, entry.id, { topics: null, links: null, confidence: null }).entry;
  assert.deepEqual(cleared.topics, []);
  assert.deepEqual(cleared.links, []);
  assert.equal(cleared.confidence, null);
  assert.equal(cleared.valence, 0.2, '没传的照旧留着');

  const before = h.library.list(SCOPE).find((item) => item.id === entry.id);
  assert.throws(() => h.library.update(SCOPE, entry.id, { links: [{ to: 9999, why: '不在了' }] }),
    { code: 'link_target_missing' });
  assert.throws(() => h.library.update(SCOPE, entry.id, { links: [{ to: foreign.id, why: '别的工作区' }] }),
    { code: 'link_target_missing' });
  const after = h.library.list(SCOPE).find((item) => item.id === entry.id);
  assert.deepEqual(after.links, before.links);
  assert.equal(after.valence, before.valence);
});

test('老库迁移后：读的时候连线目标已经删了，那条不给，库里那一格不动', (t) => {
  const h = fixture(t, { old: true });
  const [target] = h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' });
  const [source] = h.library.write(SCOPE, [hand(CONTENTS[1], {
    links: [{ to: target.id, why: '同一天' }],
  })], { source: 'hand' });
  assert.equal(h.library.remove(SCOPE, target.id), true);
  const entry = h.library.list(SCOPE).find((item) => item.id === source.id);
  assert.deepEqual(entry.links, []);
  const stored = h.store.db.prepare('SELECT links FROM memory_entries WHERE id = ?').get(source.id);
  assert.deepEqual(JSON.parse(stored.links).map((link) => link.to), [target.id]);
});

test('写入不带加成字段：六列都是 NULL；填了合法值：读回一致，库里 topics / links 是 JSON 文本', (t) => {
  const h = fixture(t);
  const [plain] = h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' });
  assert.equal(plain.inserted, true);
  assert.equal(plain.droppedLinks, undefined);
  const bare = h.store.db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(plain.id);
  for (const column of BONUS) assert.equal(bare[column], null);
  const bareEntry = h.library.list(SCOPE).find((entry) => entry.id === plain.id);
  assert.deepEqual(bareEntry.topics, []);
  assert.deepEqual(bareEntry.links, []);

  const [full] = h.library.write(SCOPE, [hand(CONTENTS[1], {
    topics: [' 海边 ', '风', '海边'],
    valence: 0.5, arousal: 0.2, tension: 0.1, confidence: 1,
    links: [{ to: plain.id, label: '那天', why: '同一阵风' }],
  })], { source: 'hand' });
  assert.equal(full.inserted, true);
  const stored = h.store.db.prepare('SELECT topics, valence, arousal, tension, confidence, links FROM memory_entries WHERE id = ?').get(full.id);
  assert.equal(stored.topics, '["海边","风"]');
  assert.equal(stored.links, `[{"to":${plain.id},"label":"那天","why":"同一阵风"}]`);
  assert.equal(stored.valence, 0.5);
  assert.equal(stored.confidence, 1);

  const entry = h.library.list(SCOPE).find((item) => item.id === full.id);
  assert.deepEqual(entry.topics, ['海边', '风']);
  assert.equal(entry.valence, 0.5);
  assert.equal(entry.arousal, 0.2);
  assert.equal(entry.tension, 0.1);
  assert.equal(entry.confidence, 1);
  assert.deepEqual(entry.links, [{ to: plain.id, label: '那天', why: '同一阵风' }]);
});

test('形状或范围不对：整条拒，码和字段都对得上，库里一条不多', (t) => {
  const h = fixture(t);
  const bad = [
    [hand(CONTENTS[0], { valence: 2 }), 'valence'],
    [hand(CONTENTS[1], { topics: '豆浆' }), 'topics'],
    [hand(CONTENTS[2], { links: [{ to: '3', why: '好' }] }), 'links'],
    [hand(CONTENTS[0], { links: [{ to: 1, why: ' ' }] }), 'links'],
    [hand(CONTENTS[1], { confidence: 1.2 }), 'confidence'],
  ];
  for (const [item, field] of bad) {
    const [result] = h.library.write(SCOPE, [item], { source: 'hand' });
    assert.equal(result.rejected, true);
    assert.equal(result.code, 'invalid_bonus');
    assert.equal(result.field, field);
  }
  assert.equal(rows(h.store), 0);
  const [good] = h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' });
  assert.equal(good.inserted, true, '前面几条被拒不影响后面照常写');
  assert.equal(rows(h.store), 1);
});

test('小机写的连线连不上（不存在 / 别的工作区 / 指自己）：只丢那条，条目照收，回话说哪几条', (t) => {
  const h = fixture(t);
  const away = { partition: '', workspaceId: 'away' };
  const [foreign] = h.library.write(away, [hand(CONTENTS[0])], { source: 'hand' });
  const [first] = h.library.write(SCOPE, [hand(CONTENTS[1])], { source: 'hand' });
  const [second] = h.library.write(SCOPE, [hand(CONTENTS[2], {
    links: [{ to: first.id, why: '同一天' }, { to: 9999, why: '不在了' }, { to: foreign.id, why: '别的工作区' }],
  })], { source: 'hand' });

  assert.equal(second.inserted, true);
  assert.deepEqual(second.droppedLinks, [9999, foreign.id]);
  assert.deepEqual(h.library.list(SCOPE).find((entry) => entry.id === second.id).links,
    [{ to: first.id, label: null, why: '同一天' }]);
  const stored = h.store.db.prepare('SELECT links FROM memory_entries WHERE id = ?').get(second.id);
  assert.deepEqual(JSON.parse(stored.links).map((link) => link.to), [first.id]);
});

test('读出时连线目标已经删了：那条连线不往外给，库里的那一格原样不动', (t) => {
  const h = fixture(t);
  const [target] = h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' });
  const [source] = h.library.write(SCOPE, [hand(CONTENTS[1], {
    links: [{ to: target.id, why: '同一天' }],
  })], { source: 'hand' });
  assert.equal(h.library.remove(SCOPE, target.id), true);
  const entry = h.library.list(SCOPE).find((item) => item.id === source.id);
  assert.deepEqual(entry.links, []);
  const stored = h.store.db.prepare('SELECT links FROM memory_entries WHERE id = ?').get(source.id);
  assert.deepEqual(JSON.parse(stored.links).map((link) => link.to), [target.id]);
});

test('PATCH：没传的保留原值、传 null 清掉、传了的归一；连线目标连不上或指自己就整条不改', (t) => {
  const h = fixture(t);
  const away = { partition: '', workspaceId: 'away' };
  const [foreign] = h.library.write(away, [hand(CONTENTS[0])], { source: 'hand' });
  const [target] = h.library.write(SCOPE, [hand(CONTENTS[1])], { source: 'hand' });
  const [entry] = h.library.write(SCOPE, [hand(CONTENTS[2], {
    topics: [' 医院 '], valence: 0.2, arousal: 0.3, tension: 0.4, confidence: 0.5,
    links: [{ to: target.id, why: '同一天' }],
  })], { source: 'hand' });

  const kept = h.library.update(SCOPE, entry.id, { title: '换个标题' }).entry;
  assert.equal(kept.title, '换个标题');
  assert.deepEqual(kept.topics, ['医院']);
  assert.equal(kept.valence, 0.2);
  assert.equal(kept.arousal, 0.3);
  assert.equal(kept.tension, 0.4);
  assert.equal(kept.confidence, 0.5);
  assert.deepEqual(kept.links, [{ to: target.id, label: null, why: '同一天' }]);

  const changed = h.library.update(SCOPE, entry.id, { topics: ['复查', ' 复查 ', '医院'], valence: -0.5 }).entry;
  assert.deepEqual(changed.topics, ['复查', '医院']);
  assert.equal(changed.valence, -0.5);
  assert.equal(changed.confidence, 0.5);

  const cleared = h.library.update(SCOPE, entry.id, { topics: null, links: null, confidence: null }).entry;
  assert.deepEqual(cleared.topics, []);
  assert.deepEqual(cleared.links, []);
  assert.equal(cleared.confidence, null);
  assert.equal(cleared.valence, -0.5);

  assert.throws(() => h.library.update(SCOPE, entry.id, { links: [{ to: 9999, why: '不在了' }] }),
    { code: 'link_target_missing', message: '「links」里指向 #9999 的不在这个工作区的库里。' });
  assert.throws(() => h.library.update(SCOPE, entry.id, { links: [{ to: foreign.id, why: '别的工作区' }] }),
    { code: 'link_target_missing' });
  assert.throws(() => h.library.update(SCOPE, entry.id, { links: [{ to: entry.id, why: '指自己' }] }),
    { code: 'link_target_missing' });
  assert.throws(() => h.library.update(SCOPE, entry.id, { valence: 2 }), { code: 'invalid_bonus' });
});

test('PATCH 把连线指到同工作区另一条：读回来带上 label；旁边那条条目的加成字段不受影响', (t) => {
  const h = fixture(t);
  const [target] = h.library.write(SCOPE, [hand(CONTENTS[0], { topics: ['豆浆'] })], { source: 'hand' });
  const [entry] = h.library.write(SCOPE, [hand(CONTENTS[1])], { source: 'hand' });
  const updated = h.library.update(SCOPE, entry.id, { links: [{ to: target.id, label: ' 那天 ', why: '同一天' }] }).entry;
  assert.deepEqual(updated.links, [{ to: target.id, label: '那天', why: '同一天' }]);
  const other = h.library.list(SCOPE).find((item) => item.id === target.id);
  assert.deepEqual(other.topics, ['豆浆']);
  assert.deepEqual(other.links, []);
});