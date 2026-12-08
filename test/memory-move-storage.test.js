'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const MemoryVectorRepository = require('../src/lib/MemoryVectorRepository');
const createMemoryRecall = require('../src/lib/memory-recall');
const { LOCAL, HOME, entry, database, seed, migrate, member } = require('./memory-move-fixture.cjs');

const backups = h => h.store.db.prepare('SELECT * FROM memory_moved_entries ORDER BY backup_id').all();

test('记忆原样收下，已批仍已批；待批原因、三种词、时间和引用重映射，挪开后所有本机读口失去条目', async t => {
  const source = database(t), target = database(t);
  seed(target.memory, HOME, entry(100, { content: '家中原有且与搬家无关的记忆。' }));
  const one = seed(source.memory, LOCAL, entry(1, { triggers: ['橙色贝壳'], aliases: ['很长很长的橙色贝壳', 'a'.repeat(1001)] }));
  const two = seed(source.memory, LOCAL, entry(2, { source: 'import', status: 'review', reviewReason: `similar:${one}` }));
  seed(source.memory, LOCAL, entry(3, { links: [{ to: one, label: '同一天', why: '都在海边' }, { to: 9999, label: null, why: '已删除' }] }));
  const before = source.memory.list(LOCAL), keysBefore = source.repository.keys(one);
  const recall = createMemoryRecall({ memory: source.memory, store: source.store });
  const input = { runtime: { cfg: { id: 'before', workspace: 'seat', transport: 'local', compactKind: 'companion',
    memory: { library: true, recall: true } }, localSessionId: 'session' }, caller: 'dm',
    message: '那枚橙色贝壳还在吗', messageId: 1, messageAt: entry(1).createdAt };
  assert.match(recall.prefix(input), /海边捡到的第1枚/, '搬前本机召回确实能读到条目');
  const vectors = new MemoryVectorRepository(source.store);
  for (const item of before) vectors.upsert({ entryId: item.id, model: 'fixture', contentHash: source.repository.get(item.id).content_hash,
    vector: [1, 0], updatedAt: item.updatedAt });
  target.memory.vectorIndex = { queue: t.mock.fn() };
  const { manifest, moving } = await migrate(source, target);
  const arrived = target.memory.list(HOME).filter(item => before.some(old => old.content === item.content));
  const first = arrived.find(item => item.content === before[0].content);
  assert.equal(arrived.find(item => item.content === entry(1).content).status, 'current', '家里那条还是已批');
  for (const old of before) {
    const actual = arrived.find(item => item.content === old.content);
    for (const field of ['source', 'status', 'createdAt', 'updatedAt', 'triggers', 'aliases', 'antiTriggers', 'topics', 'quoteChecked'])
      assert.deepEqual(actual[field], old[field], field);
  }
  const mappedOne = arrived.find(item => item.content === entry(1).content).id;
  assert.equal(arrived.find(item => item.content === entry(2).content).reviewReason, `similar:${mappedOne}`);
  assert.deepEqual(arrived.find(item => item.content === entry(3).content).links.map(link => link.to), [mappedOne]);
  assert.ok(first); assert.notEqual(mappedOne, one); assert.ok(target.memory.vectorIndex.queue.mock.callCount() > 0);
  assert.equal(moving.commit('window', manifest).moved, 3);
  assert.deepEqual(source.memory.list(LOCAL), []);
  assert.equal(source.memory.listPage(LOCAL, {}).total, 0);
  assert.equal(source.repository.get(two), null);
  input.runtime.cfg.id = 'after';
  assert.equal(recall.prefix(input), '', '搬后新的本机窗口也召回不到条目');
  assert.deepEqual(vectors.stale({ model: 'fixture', limit: 10 }), []);
  assert.equal(source.store.db.prepare('SELECT COUNT(*) n FROM memory_vectors').get().n, 0);
  const saved = backups(source);
  assert.equal(saved.length, 3);
  const savedOne = saved.find(row => row.original_id === one), savedKeys = JSON.parse(savedOne.keys_json);
  assert.equal(JSON.parse(savedOne.entry_json).status, 'current');
  assert.equal(savedKeys.length, keysBefore.length);
  for (const key of keysBefore) assert.ok(savedKeys.some(savedKey => savedKey.kind === key.kind && savedKey.word === key.word),
    '备份保留三种词的全部原词');
});

test('同正文并入家中条目：独有三种词都保留、已批提升、链接并集，家中元数据不变', async t => {
  const source = database(t), target = database(t);
  seed(source.memory, LOCAL, entry(1, { triggers: ['来源独有词'], aliases: ['来源别名'], antiTriggers: ['来源反词'],
    links: [{ to: 2, label: '成员连线', why: '新连线' }] }));
  seed(source.memory, LOCAL, entry(2));
  const other = seed(target.memory, HOME, entry(100));
  const existing = seed(target.memory, HOME, entry(1, { status: 'review', source: 'import', reviewReason: 'not_callable',
    triggers: ['家中独有词'], aliases: ['家中别名'], antiTriggers: ['家中反词'],
    links: [{ to: other, label: '家中连线', why: '她加的' }], createdAt: '2025-01-01T00:00:00.000Z' }));
  const before = target.memory.list(HOME).find(row => row.id === existing);
  const { manifest, moving } = await migrate(source, target);
  const rows = target.memory.list(HOME), combined = rows.find(row => row.id === existing);
  const linked = rows.find(row => row.content === entry(2).content);
  assert.equal(rows.filter(row => row.content === entry(1).content).length, 1, '同正文只一份');
  assert.deepEqual(combined.triggers, ['家中独有词', '来源独有词'], '成员独有词没有丢');
  assert.deepEqual(combined, { ...before, status: 'current', triggers: ['家中独有词', '来源独有词'],
    aliases: ['家中别名', '来源别名'], antiTriggers: ['家中反词', '来源反词'],
    links: [...before.links, { to: linked.id, label: '成员连线', why: '新连线' }] });
  assert.equal(moving.commit('window', manifest).moved, 2);
  assert.equal(source.memory.list(LOCAL).length, 0);
});

test('来源账认重复 id，家中编辑保留，只有成员变化算冲突', t => {
  const h = database(t), items = [entry(10)], body = { phase: 'receive', batch: 'a'.repeat(64), items };
  const first = h.move.accept('device', HOME, body);
  let repeated;
  assert.doesNotThrow(() => { repeated = h.move.accept('device', HOME, body); }, '送两遍家里只一份，重送成功');
  assert.deepEqual(repeated.ids, first.ids);
  assert.equal(h.memory.list(HOME).length, 1);
  const id = first.ids[0].id;
  h.memory.update(HOME, id, { content: '家中手动改过的条目。' });
  assert.doesNotThrow(() => h.move.accept('device', HOME, body), '家中变化不算成员冲突');
  assert.equal(h.memory.list(HOME).length, 1, '送两遍家里只一份，账保护已编辑的家条目');
  assert.equal(h.memory.list(HOME)[0].content, '家中手动改过的条目。');
  assert.throws(() => h.move.accept('device', HOME, { ...body, items: [entry(10, { content: '来源也改过了。' })] }), { code: 'import_conflict' });
});

test('跨过 200 条分页的 links/similar 对齐；缺失引用丢掉；同正文对上家中既有条目', async t => {
  const source = database(t), target = database(t);
  for (let id = 1; id <= 201; id++) seed(source.memory, LOCAL, entry(id));
  source.store.db.prepare("UPDATE memory_entries SET status = 'review' WHERE id = 1").run();
  source.repository.moveReferences(1, [{ to: 201, label: null, why: '跨页' }], 'similar:201');
  const existing = seed(target.memory, HOME, entry(201, { status: 'review' }));
  assert.equal(member(source.memory).page('window', 0).items.length, 200);
  assert.equal(member(source.memory).page('window', 200).items.length, 1);
  const { manifest, moving } = await migrate(source, target);
  const rows = target.memory.list(HOME);
  assert.equal(rows.length, 201);
  const first = rows.find(row => row.content === entry(1).content);
  assert.deepEqual(first.links.map(link => link.to), [existing]);
  assert.equal(first.reviewReason, `similar:${existing}`);
  assert.deepEqual(rows.find(row => row.id === existing), { ...source.memory.list(LOCAL).find(row => row.content === entry(201).content),
    id: existing, workspaceId: HOME.workspaceId }, '同正文复用并保留已批状态');
  assert.equal(moving.commit('window', manifest).moved, 201);
});

for (const change of ['count', 'digest']) test(`挪开前事务核对 ${change}，对不上不挪并保留词与向量`, async t => {
  const source = database(t), target = database(t);
  seed(source.memory, LOCAL, entry(1));
  const { manifest, moving } = await migrate(source, target);
  if (change === 'count') seed(source.memory, LOCAL, entry(2));
  else source.repository.moveReferences(1, [], 'not_callable');
  let error;
  try { moving.commit('window', manifest); } catch (failure) { error = failure; }
  assert.equal(source.memory.list(LOCAL).length, change === 'count' ? 2 : 1, '数对不上不挪');
  assert.equal(error?.code, 'count_changed');
});

test('本机备份与删除同事务，中途失败不留半截，恢复后能挪', t => {
  const h = database(t), moving = member(h.memory);
  moving.commit('window', moving.manifest('window'));
  seed(h.memory, LOCAL, entry(1));
  const expected = moving.manifest('window'), before = h.memory.list(LOCAL);
  h.store.db.exec("CREATE TRIGGER fail_memory_move BEFORE DELETE ON memory_entries BEGIN SELECT RAISE(ABORT, 'disk failed'); END");
  assert.throws(() => moving.commit('window', expected), /disk failed/);
  assert.deepEqual(h.memory.list(LOCAL), before);
  assert.equal(backups(h).length, 0);
  h.store.db.exec('DROP TRIGGER fail_memory_move');
  assert.equal(moving.commit('window', expected).moved, 1);
  assert.equal(backups(h).length, 1);
});

test('旧家改成员只搬空串分区，别的分区原样保留', async t => {
  const source = database(t), target = database(t);
  seed(source.memory, LOCAL, entry(1));
  const other = { partition: 'other-device', workspaceId: 'seat' };
  seed(source.memory, other, entry(2));
  const before = source.memory.list(other);
  const { manifest, moving } = await migrate(source, target);
  moving.commit('window', manifest);
  assert.deepEqual([source.memory.list(other), target.memory.list(HOME).filter(row => row.content === entry(2).content)],
    [before, []], '别的分区一条没动');
  assert.equal(target.memory.list(HOME).length, 1);
});

test('工作区去重选住家窗；远端、无身份、不同家与无桥都不搬；空库不发请求', async t => {
  const h = database(t), target = database(t);
  const windows = [{ id: 'one', workspace: 'seat', transport: 'local', homeIdentity: { id: 'home-one' } },
    { id: 'side', workspace: 'seat', transport: 'local', homeIdentity: { id: 'home-side' } },
    { id: 'remote', workspace: 'remote', transport: 'remote', homeIdentity: { id: 'home-remote' } },
    { id: 'no-home', workspace: 'missing', transport: 'local' }];
  assert.deepEqual(member(h.memory, undefined, windows).windows().map(row => row.id), ['one']);
  for (const bridge of [null, { config: { kind: 'external' } }]) assert.deepEqual(member(h.memory, bridge, windows).windows(), []);
  let sent = 0;
  await migrate(h, target, { send: () => { sent++; } });
  assert.equal(sent, 0);
});
