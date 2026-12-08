'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('../src/db');
const MemoryLibrary = require('../src/lib/memory-library');

const SCOPE = { partition: '', workspaceId: 'desk' };
const HER = '昨天我们去看了海，风很大。她今天加班到很晚才回家。';
const OTHER = '我知道啦，早点睡。';
const CONTENTS = [
  '她喜欢在加班之后喝热的豆浆。',
  '周末我们去了海边看日落，风很大。',
  '她说下周三要去医院复查，早上不能吃饭。',
  '她的猫叫团子，晚上喜欢睡在窗台上。',
  '她最近在学做面包，说发酵总是失败。',
];

function fixture(t, { entries, wordListDir } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-library-'));
  const store = open(path.join(root, 'store.db'));
  const corpus = entries || [{ speaker: '她', content: HER }, { speaker: '小机', content: OTHER }];
  const archive = {
    error: null,
    exportFor(scope) {
      assert.deepEqual(scope, { workspace: SCOPE.workspaceId });
      if (archive.error) throw archive.error;
      return corpus;
    },
  };
  let tick = 0;
  const library = new MemoryLibrary({
    store, archive, wordListDir,
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
  });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, store, archive, library, corpus };
}

const hand = (content, overrides = {}) => ({
  content, quote: '她今天加班到很晚才回家', triggers: ['豆浆'], ...overrides,
});

const rows = (store) => store.db.prepare('SELECT COUNT(*) AS n FROM memory_entries').get().n;

test('hand 全合规则：写进去 current，回 id/status，三栏钥匙落库，原话核过', (t) => {
  const h = fixture(t);
  const [result] = h.library.write(SCOPE, [hand(CONTENTS[0], {
    title: '豆浆', focus: '加班', happenedAt: '2026-11-01', type: '日常',
    aliases: ['热豆浆'], antiTriggers: ['牛奶'],
  })], { source: 'hand' });
  assert.equal(result.inserted, true);
  assert.equal(result.status, 'current');
  assert.equal(result.reviewReason, null);
  assert.deepEqual(result.demoted, []);
  const [entry] = h.library.list(SCOPE);
  assert.deepEqual(Object.keys(entry), ['id', 'workspaceId', 'content', 'title', 'focus', 'happenedAt',
    'type', 'quote', 'quoteChecked', 'source', 'status', 'reviewReason', 'topics', 'valence', 'arousal',
    'tension', 'confidence', 'links', 'triggers', 'aliases', 'antiTriggers', 'createdAt', 'updatedAt']);
  assert.equal(entry.id, result.id);
  assert.equal(entry.workspaceId, 'desk');
  assert.equal(entry.quoteChecked, true);
  assert.equal(entry.source, 'hand');
  assert.deepEqual(entry.triggers, ['豆浆']);
  assert.deepEqual(entry.aliases, ['热豆浆']);
  assert.deepEqual(entry.antiTriggers, ['牛奶']);
});

test('hand 原话对不上：拒 quote_not_found，detail 带那段，库里一条没有', (t) => {
  const h = fixture(t);
  const [result] = h.library.write(SCOPE, [hand(CONTENTS[0], { quote: '她今天睡了很久才起来' })], { source: 'hand' });
  assert.equal(result.rejected, true);
  assert.equal(result.code, 'quote_not_found');
  assert.match(result.detail, /她今天睡了很久才起来/);
  assert.match(result.detail, /用「 \/ 」隔开（斜杠两边留空格）/);
  assert.equal(rows(h.store), 0);
});

test('hand 叫不出：常用词都降成别名后拒 not_callable，detail 写清为什么被降', (t) => {
  const h = fixture(t);
  const [result] = h.library.write(SCOPE, [hand(CONTENTS[0], { triggers: ['学习', '吃饭'] })], { source: 'hand' });
  assert.equal(result.code, 'not_callable');
  assert.match(result.detail, /「学习」是常用词/);
  assert.match(result.detail, /2～4 个字.*6 个字以上（纯字母要 12 个以上）的别名/);
  assert.equal(rows(h.store), 0);
});

test('hand 长触发词降成别名后还叫得出：照写，demoted 带 too_long', (t) => {
  const h = fixture(t);
  const [result] = h.library.write(SCOPE, [hand(CONTENTS[0], { triggers: ['五十音ごじゅうおん'] })], { source: 'hand' });
  assert.equal(result.inserted, true);
  assert.deepEqual(result.demoted, [{ word: '五十音ごじゅうおん', reason: 'too_long' }]);
  const [entry] = h.library.list(SCOPE);
  assert.deepEqual(entry.triggers, []);
  assert.deepEqual(entry.aliases, ['五十音ごじゅうおん']);
});

test('字段不合规：空 content、太长、非文本各拒各的，整批一条都不写', (t) => {
  const h = fixture(t);
  const results = h.library.write(SCOPE, [
    hand('   '),
    hand('字'.repeat(2001)),
    hand(CONTENTS[0], { title: 7 }),
  ], { source: 'hand' });
  assert.deepEqual(results.map((result) => [result.code, result.detail.includes('content') || result.detail.includes('title')]),
    [['content_required', true], ['too_long', true], ['invalid_field', true]]);
  assert.equal(rows(h.store), 0);
});

test('write：任何一栏超过 20 个整条拒 too_many_keys，库里不多；hand 和 import 都一样', (t) => {
  const h = fixture(t);
  const triggers = Array.from({ length: 21 }, (_, index) => `豆浆${index}`);
  const [handed] = h.library.write(SCOPE, [hand(CONTENTS[0], { triggers })], { source: 'hand' });
  assert.equal(handed.rejected, true);
  assert.equal(handed.code, 'too_many_keys');
  const [imported] = h.library.write(SCOPE, [{ content: CONTENTS[1], triggers }], { source: 'import' });
  assert.equal(imported.rejected, true);
  assert.equal(imported.code, 'too_many_keys');
  assert.equal(rows(h.store), 0);
});

test('一字不差不写第二条：规范化后一样也算重复，回已有的 id', (t) => {
  const h = fixture(t);
  const first = h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' });
  const second = h.library.write(SCOPE, [hand(`（${CONTENTS[0]}）`)], { source: 'hand' });
  assert.equal(first[0].inserted, true);
  assert.deepEqual(second[0], { duplicate: true, id: first[0].id });
  const [imported] = h.library.write(SCOPE, [{ content: `！${CONTENTS[0]}`, triggers: ['豆浆'] }], { source: 'import' });
  assert.deepEqual(imported, { duplicate: true, id: first[0].id });
  assert.equal(rows(h.store), 1);
});

test('很像：hand 拒 similar 并给出那条正文；import 进 review，reviewReason 指那条', (t) => {
  const h = fixture(t);
  const [first] = h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' });
  const variant = '她喜欢在加班之后喝冰的豆浆。';
  const [rejected] = h.library.write(SCOPE, [hand(variant)], { source: 'hand' });
  assert.equal(rejected.rejected, true);
  assert.equal(rejected.code, 'similar');
  assert.equal(rejected.similarTo, first.id);
  assert.equal(rejected.similarContent, CONTENTS[0]);
  assert.equal(rows(h.store), 1);

  const [imported] = h.library.write(SCOPE, [{ content: variant, quote: '不存在的一句话', triggers: ['冰豆浆'] }], { source: 'import' });
  assert.equal(imported.inserted, true);
  assert.equal(imported.status, 'review');
  assert.equal(imported.reviewReason, `similar:${first.id}`);
});

test('import：不核原话；叫不出就进 review，叫得出就 current', (t) => {
  const h = fixture(t);
  const [quiet] = h.library.write(SCOPE, [{ content: CONTENTS[0], quote: '原话里没有这句', triggers: ['豆浆'] }], { source: 'import' });
  assert.equal(quiet.inserted, true);
  assert.equal(quiet.status, 'current');
  const [loud] = h.library.write(SCOPE, [{ content: CONTENTS[1], quote: '原话里没有这句', triggers: ['学习', '吃饭'] }], { source: 'import' });
  assert.equal(loud.inserted, true);
  assert.equal(loud.status, 'review');
  assert.equal(loud.reviewReason, 'not_callable');
  const entries = h.library.list(SCOPE);
  assert.ok(entries.every((entry) => entry.quoteChecked === false));
  assert.ok(entries.every((entry) => entry.source === 'import'));
  assert.deepEqual(loud.demoted.map((item) => item.reason), ['common_word', 'common_word']);
  const patched = h.library.update(SCOPE, quiet.id, { quote: '换一句原话库里也没有的' });
  assert.equal(patched.entry.quote, '换一句原话库里也没有的');
  assert.equal(patched.entry.quoteChecked, false);
});

test('一批按顺序回结果，一个事务：中间拒了别的照写，同批后面的重复认前面的', (t) => {
  const h = fixture(t);
  const results = h.library.write(SCOPE, [
    hand(CONTENTS[0]),
    hand(''),
    hand(CONTENTS[1]),
    hand(CONTENTS[0], { title: '再来一次' }),
  ], { source: 'hand' });
  assert.deepEqual(results.map((result) => result.inserted ? 'inserted' : result.rejected ? 'rejected' : 'duplicate'),
    ['inserted', 'rejected', 'inserted', 'duplicate']);
  assert.equal(results[3].id, results[0].id);
  assert.equal(rows(h.store), 2);

  const imported = h.library.write(SCOPE, [
    { content: CONTENTS[2], triggers: ['豆浆'] },
    { content: '' },
    { content: CONTENTS[3], triggers: ['豆浆'] },
  ], { source: 'import' });
  assert.deepEqual(imported.map((result) => result.inserted ? 'inserted' : result.rejected ? 'rejected' : 'duplicate'),
    ['inserted', 'rejected', 'inserted']);
  assert.equal(rows(h.store), 4);
});

test('原话库读不了：hand 和 import 都整批拒、一条不写；list 照常', (t) => {
  const h = fixture(t);
  h.archive.error = Object.assign(new Error('还没切完'), { code: 'archive_not_ready' });
  assert.throws(() => h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' }), { code: 'archive_not_ready' });
  assert.throws(() => h.library.write(SCOPE, [{ content: CONTENTS[0], triggers: ['豆浆'] }], { source: 'import' }),
    { code: 'archive_not_ready' });
  h.archive.error = new Error('/private/secret-path');
  assert.throws(() => h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' }), { code: 'archive_unavailable' });
  assert.equal(rows(h.store), 0);
  assert.deepEqual(h.library.list(SCOPE), []);
});

test('词表读不到或读出 0 个词：write 整批拒、update 也拒，一条都不写', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-words-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lists = path.join(root, 'empty');
  fs.mkdirSync(lists);
  fs.writeFileSync(path.join(lists, 'common-words-jieba.txt'), '# 只有注释\n\n');
  fs.writeFileSync(path.join(lists, 'common-words-companion.txt'), '哈哈\n');
  const empty = fixture(t, { wordListDir: lists });
  assert.throws(() => empty.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' }), { code: 'word_list_unavailable' });
  assert.equal(rows(empty.store), 0);

  const missing = fixture(t, { wordListDir: path.join(root, 'nowhere') });
  assert.throws(() => missing.library.write(SCOPE, [{ content: CONTENTS[0], triggers: ['豆浆'] }], { source: 'import' }),
    { code: 'word_list_unavailable' });
  assert.equal(rows(missing.store), 0);
});

test('比例：不满 3000 句只看词表；满 3000 且真超过 0.3% 才降成别名', (t) => {
  const chat = (total, matching) => Array.from({ length: total }, (_, index) => ({
    speaker: '她',
    content: index < matching ? '今天又去喝了咖啡' : '好',
  }));
  const under = fixture(t, { entries: chat(2999, 20) });
  const [kept] = under.library.write(SCOPE, [hand(CONTENTS[0], { triggers: ['咖啡'], quote: null })], { source: 'hand' });
  assert.equal(kept.inserted, true, '不满 3000 句时比例不算');
  assert.deepEqual(kept.demoted, []);
  const keptAfter = under.library.update(SCOPE, kept.id, { triggers: ['咖啡', '豆浆'] });
  assert.deepEqual(keptAfter.demoted, []);
  assert.deepEqual(keptAfter.entry.triggers, ['咖啡', '豆浆']);
  const [importedUnder] = under.library.write(SCOPE, [{ content: CONTENTS[1], triggers: ['咖啡'] }], { source: 'import' });
  assert.equal(importedUnder.inserted, true);
  assert.deepEqual(importedUnder.demoted, [], '不满 3000 句时 import 也不算比例');
  assert.deepEqual(under.library.list(SCOPE).find((entry) => entry.id === importedUnder.id).triggers, ['咖啡']);

  const over = fixture(t, { entries: chat(3000, 10) });
  const [demoted] = over.library.write(SCOPE, [hand(CONTENTS[0], { triggers: ['咖啡', '豆浆'], quote: null })], { source: 'hand' });
  assert.equal(demoted.inserted, true);
  assert.deepEqual(demoted.demoted, [{ word: '咖啡', reason: 'common_in_chat', ratio: 10 / 3000 }]);
  const overAfter = over.library.update(SCOPE, demoted.id, { triggers: ['咖啡'] });
  assert.deepEqual(overAfter.demoted, [{ word: '咖啡', reason: 'common_in_chat', ratio: 10 / 3000 }]);
  const [importedOver] = over.library.write(SCOPE, [{ content: CONTENTS[1], triggers: ['咖啡', '豆浆'] }], { source: 'import' });
  assert.equal(importedOver.inserted, true);
  assert.deepEqual(importedOver.demoted, [{ word: '咖啡', reason: 'common_in_chat', ratio: 10 / 3000 }], '满 3000 句时 import 也按比例降');
  const importedEntry = over.library.list(SCOPE).find((entry) => entry.id === importedOver.id);
  assert.deepEqual(importedEntry.triggers, ['豆浆']);
  assert.deepEqual(importedEntry.aliases, ['咖啡']);
});

test('日期原样存：首尾空白不 trim，41 个码点拒 too_long；写了改了都读回原样', (t) => {
  const h = fixture(t);
  const stamp = ' 2026-11-01 ';
  const [result] = h.library.write(SCOPE, [hand(CONTENTS[0], { happenedAt: stamp })], { source: 'hand' });
  assert.equal(result.inserted, true);
  assert.equal(h.library.list(SCOPE)[0].happenedAt, stamp);

  const [tooLong] = h.library.write(SCOPE, [hand(CONTENTS[1], { happenedAt: `${' '.repeat(40)}字` })], { source: 'hand' });
  assert.equal(tooLong.rejected, true);
  assert.equal(tooLong.code, 'too_long');
  assert.equal(rows(h.store), 1);

  assert.equal(h.library.update(SCOPE, result.id, { happenedAt: '2026-11-02  ' }).entry.happenedAt, '2026-11-02  ');
  assert.equal(h.library.list(SCOPE)[0].happenedAt, '2026-11-02  ');
  assert.equal(h.library.update(SCOPE, result.id, { happenedAt: '' }).entry.happenedAt, null);
  assert.throws(() => h.library.update(SCOPE, result.id, { happenedAt: `${' '.repeat(40)}字` }), { code: 'too_long' });
});

test('删掉一条再写，新条目不拿旧编号；旧编号改不了删不了批不了', (t) => {
  const h = fixture(t);
  const [only] = h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' });
  assert.equal(h.library.remove(SCOPE, only.id), true);
  const [again] = h.library.write(SCOPE, [hand(CONTENTS[1])], { source: 'hand' });
  assert.ok(again.id > only.id, `新编号 ${again.id} 没超过旧编号 ${only.id}`);
  assert.equal(h.library.update(SCOPE, only.id, { title: '改旧的' }), null);
  assert.equal(h.library.remove(SCOPE, only.id), false);
  assert.equal(h.library.approve(SCOPE, only.id), null);
  assert.equal(h.library.list(SCOPE).length, 1);
  assert.equal(h.library.list(SCOPE)[0].title, null);
});

test('update：content 空、太长、跟别的重复都拒；hand 改了原话要重核，对不上不改', (t) => {
  const h = fixture(t);
  const [first] = h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' });
  const [second] = h.library.write(SCOPE, [hand(CONTENTS[1])], { source: 'hand' });
  assert.throws(() => h.library.update(SCOPE, first.id, { content: '  ' }), { code: 'content_required' });
  assert.throws(() => h.library.update(SCOPE, first.id, { title: '题'.repeat(61) }), { code: 'too_long' });
  assert.throws(() => h.library.update(SCOPE, first.id, { content: CONTENTS[1] }), { code: 'duplicate' });
  assert.throws(() => h.library.update(SCOPE, first.id, { quote: '她今天睡了很久才起来' }), { code: 'quote_not_found' });

  const before = h.library.list(SCOPE).find((entry) => entry.id === first.id);
  assert.equal(before.content, CONTENTS[0]);
  assert.equal(before.quote, '她今天加班到很晚才回家');
  assert.equal(before.quoteChecked, true);

  const result = h.library.update(SCOPE, second.id, { quote: '昨天我们去看了海' });
  assert.equal(result.entry.quote, '昨天我们去看了海');
  assert.equal(result.entry.quoteChecked, true);
});

test('update：叫不出、很像只回 warnings 照改；降掉的词回给界面', (t) => {
  const h = fixture(t);
  const [first] = h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' });
  const [second] = h.library.write(SCOPE, [hand(CONTENTS[1])], { source: 'hand' });
  const variant = '她喜欢在加班之后喝冰的豆浆。';
  const result = h.library.update(SCOPE, second.id, { content: variant, triggers: ['学习', '吃饭'] });
  assert.equal(result.entry.content, variant);
  assert.deepEqual(result.demoted.map((item) => item.reason), ['common_word', 'common_word']);
  assert.deepEqual(result.warnings, [{ code: 'not_callable' }, { code: 'similar', entryId: first.id }]);
  assert.deepEqual(result.entry.aliases, ['吃饭', '学习']);
  assert.equal(rows(h.store), 2);
});

test('update：只改标题不读原话库；改触发词时原话库读不了就整条不改', (t) => {
  const h = fixture(t);
  const [first] = h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' });
  h.archive.error = Object.assign(new Error('没切完'), { code: 'archive_not_ready' });
  const result = h.library.update(SCOPE, first.id, { title: '换个标题' });
  assert.equal(result.entry.title, '换个标题');
  const body = h.library.update(SCOPE, first.id, { content: CONTENTS[4] });
  assert.equal(body.entry.content, CONTENTS[4], '只改正文不用看原话库');
  assert.equal(body.entry.title, '换个标题');
  assert.equal(h.library.list(SCOPE)[0].content, CONTENTS[4]);
  assert.throws(() => h.library.update(SCOPE, first.id, { triggers: ['豆浆', '热豆浆'] }), { code: 'archive_not_ready' });
  assert.throws(() => h.library.update(SCOPE, first.id, { aliases: ['热豆浆'] }), { code: 'archive_not_ready' });
  assert.throws(() => h.library.update(SCOPE, first.id, { antiTriggers: ['咖啡'] }), { code: 'archive_not_ready' });
  const entry = h.library.list(SCOPE)[0];
  assert.deepEqual(entry.triggers, ['豆浆']);
  assert.equal(entry.title, '换个标题');
});

test('update：任何一栏超过 20 个就拒', (t) => {
  const h = fixture(t);
  const [first] = h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' });
  const triggers = Array.from({ length: 21 }, (_, index) => `豆浆${index}`);
  assert.throws(() => h.library.update(SCOPE, first.id, { triggers }), { code: 'too_many_keys' });
  assert.deepEqual(h.library.list(SCOPE)[0].triggers, ['豆浆']);
});

test('list 按 updated_at 倒序；remove 连钥匙一起删；approve 只从 review 转 current', (t) => {
  const h = fixture(t);
  const [first] = h.library.write(SCOPE, [hand(CONTENTS[0])], { source: 'hand' });
  const [pending] = h.library.write(SCOPE, [{ content: CONTENTS[1], triggers: ['学习', '吃饭'] }], { source: 'import' });
  const listed = h.library.list(SCOPE);
  assert.deepEqual(listed.map((entry) => entry.id), [pending.id, first.id]);
  const approved = h.library.approve(SCOPE, pending.id);
  assert.equal(approved.status, 'current');
  assert.equal(approved.reviewReason, null);
  assert.throws(() => h.library.approve(SCOPE, pending.id), { code: 'not_in_review' });
  assert.equal(h.library.remove(SCOPE, first.id), true);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM memory_keys WHERE entry_id = ?').get(first.id).n, 0);
  assert.deepEqual(h.library.list(SCOPE).map((entry) => entry.id), [pending.id]);
  assert.equal(h.library.remove(SCOPE, first.id), false);
});

test('不同partition或同分区别的工作区都改不了删不了批不了；所属范围能写，不认识的id回null/false', (t) => {
  const h = fixture(t);
  for (const foreignScope of [{ ...SCOPE, partition: 'abc' }, { ...SCOPE, workspaceId: 'other' }]) {
    const id = h.store.db.prepare(`INSERT INTO memory_entries
      (partition, workspace_id, content, content_hash, source, status, created_at, updated_at)
      VALUES (?, ?, ?, 'hash', 'import', 'review', 'now', 'now')`)
      .run(foreignScope.partition, foreignScope.workspaceId, CONTENTS[1]).lastInsertRowid;
    const foreign = { id: Number(id) };
    const before = h.library.list(foreignScope);
    assert.equal(h.library.update(SCOPE, foreign.id, { title: '改' }), null);
    assert.equal(h.library.remove(SCOPE, foreign.id), false);
    assert.equal(h.library.approve(SCOPE, foreign.id), null);
    assert.deepEqual(h.library.list(foreignScope), before);
    assert.equal(h.library.update(foreignScope, foreign.id, { title: '范围对了才改' }).entry.title, '范围对了才改');
    assert.equal(h.library.approve(foreignScope, foreign.id).status, 'current');
    assert.equal(h.library.remove(foreignScope, foreign.id), true);
  }
  assert.equal(h.library.update(SCOPE, 9999, { title: '改' }), null);
  assert.equal(h.library.remove(SCOPE, 9999), false);
  assert.equal(h.library.approve(SCOPE, 9999), null);
});