'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const MemoryMove = require('../src/lib/MemoryMove');
const { LOCAL, HOME, entry, database, seed, desktop } = require('./memory-move-fixture.cjs');

for (const change of ['edit', 'approve', 'delete', 'member']) test(`半程断线后${change}：只核成员变化，保留家中处理并补齐映射`, async t => {
  const source = database(t), target = database(t), h = desktop(t, source, target);
  for (let id = 1; id <= 201; id++) seed(source.memory, LOCAL, entry(id, { status: 'review',
    reviewReason: id === 2 ? 'similar:1' : null,
    links: id === 3 ? [{ to: 1, label: null, why: '第一枚' }] : id === 4 ? [{ to: 2, label: null, why: '第二枚' }] : [] }));
  const other = seed(target.memory, HOME, entry(300));
  let calls = 0;
  h.intercept = (id, route) => {
    if (route.endsWith('/memory/move') && ++calls === 2) throw new Error('connection dropped');
  };
  await h.worker.run();
  assert.equal(source.memory.list(LOCAL).length, 201);
  assert.equal(target.memory.list(HOME).length, 201);
  const received = target.memory.list(HOME), first = received.find(row => row.content === entry(1).content);
  const second = received.find(row => row.content === entry(2).content);
  assert.equal(second.reviewReason, null);
  assert.deepEqual(received.find(row => row.content === entry(3).content).links, []);
  if (change === 'member') {
    source.memory.update(LOCAL, 1, { content: '成员在断线后修改了原条目。' });
  } else {
    target.memory.update(HOME, second.id, { links: [{ to: other, label: '她加的', why: '家中旧连线' }] });
    if (change === 'edit') target.memory.update(HOME, first.id, { content: '她在家里修改了这一条。' });
    if (change === 'approve') target.memory.approve(HOME, first.id);
    if (change === 'delete') assert.equal(target.memory.remove(HOME, first.id), true);
  }
  const before = target.memory.list(HOME).find(row => row.id === first.id);
  h.intercept = null;
  await h.worker.retry();
  if (change === 'member') {
    assert.equal(h.selection.moveProgress('local').categories.memory.reason, 'import_conflict');
    assert.equal(source.memory.list(LOCAL).length, 201, '成员内容变化仍不挪');
    assert.deepEqual(target.memory.list(HOME), received);
    return;
  }
  const arrived = target.memory.list(HOME);
  assert.equal(h.selection.moveProgress('local').categories.memory.status, 'done', '家中变化不阻挡完成');
  assert.equal(source.memory.list(LOCAL).length, 0);
  assert.equal(arrived.length, change === 'delete' ? 201 : 202);
  assert.deepEqual(arrived.find(row => row.id === first.id), before, '家中改批删保持原样，删了不复活');
  assert.equal(arrived.find(row => row.id === second.id).reviewReason, change === 'delete' ? null : `similar:${first.id}`);
  assert.deepEqual(arrived.find(row => row.id === second.id).links, [{ to: other, label: '她加的', why: '家中旧连线' }]);
  assert.deepEqual(arrived.find(row => row.content === entry(3).content).links.map(link => link.to), change === 'delete' ? [] : [first.id]);
  assert.deepEqual(arrived.find(row => row.content === entry(4).content).links.map(link => link.to), [second.id]);
  assert.equal(source.store.db.prepare('SELECT COUNT(*) n FROM memory_moved_entries').get().n, 201);
});

test('映射已提交但回包丢失：重试保留她替换和清空的连线，只补未完成页', async t => {
  const source = database(t), target = database(t), h = desktop(t, source, target);
  for (let id = 1; id <= 201; id++) seed(source.memory, LOCAL, entry(id, {
    links: [2, 3, 201].includes(id) ? [{ to: 1, label: null, why: '原连线' }] : [],
  }));
  const other = seed(target.memory, HOME, entry(300));
  const existing = seed(target.memory, HOME, entry(2, { status: 'review', source: 'import',
    triggers: ['家中触发词'], aliases: ['家中很长很长的别名'], antiTriggers: [] }));
  let dropped = false;
  h.intercept = (id, route, body) => {
    if (!route.endsWith('/memory/move') || body.phase !== 'resolve' || dropped) return;
    target.move.accept('device', HOME, body);
    dropped = true;
    throw new Error('resolve response lost after commit');
  };
  await h.worker.run();
  const arrived = target.memory.list(HOME);
  const first = arrived.find(row => row.content === entry(1).content);
  const replaced = arrived.find(row => row.content === entry(2).content);
  const cleared = arrived.find(row => row.content === entry(3).content);
  assert.deepEqual(replaced.links.map(link => link.to), [first.id], '已完成页真的写入原连线');
  assert.equal(replaced.id, existing, '第一次同正文确实合并到家中原条目');
  assert.equal(replaced.status, 'current');
  assert.deepEqual(replaced.triggers, ['吃饭', '家中触发词']);
  assert.deepEqual(cleared.links.map(link => link.to), [first.id]);
  assert.deepEqual(arrived.find(row => row.content === entry(201).content).links, [], '末页还没映射');
  assert.equal(source.memory.list(LOCAL).length, 201, '回包丢失时本机不挪');
  target.memory.update(HOME, replaced.id, { links: [{ to: other, label: '她改的', why: '只连C' }],
    triggers: [], aliases: [], antiTriggers: [] });
  target.memory.update(HOME, cleared.id, { links: [] });
  const before = target.memory.list(HOME).filter(row => [replaced.id, cleared.id].includes(row.id));
  seed(source.memory, LOCAL, entry(202));
  target.move = new MemoryMove(target.memory);
  h.intercept = null;
  await h.worker.retry();
  const retried = target.memory.list(HOME);
  assert.equal(h.selection.moveProgress('local').categories.memory.status, 'done');
  assert.equal(source.memory.list(LOCAL).length, 0);
  assert.deepEqual(retried.filter(row => [replaced.id, cleared.id].includes(row.id)), before,
    '映射已完成的条目保留她改后的连线，不恢复旧连线');
  assert.deepEqual(retried.find(row => row.content === entry(201).content).links.map(link => link.to), [first.id],
    '尚未完成的末页继续映射');
  assert.equal(source.store.db.prepare('SELECT COUNT(*) n FROM memory_moved_entries').get().n, 202);
});

test('映射写入中断：连线和完成进度一起回滚，重来仍能补上', t => {
  const source = database(t), target = database(t);
  seed(source.memory, LOCAL, entry(1, { links: [{ to: 2, label: null, why: '关联' }] }));
  seed(source.memory, LOCAL, entry(2));
  seed(target.memory, HOME, entry(300));
  const body = { batch: source.repository.moveManifest(LOCAL).digest, items: source.repository.movePage(LOCAL).items };
  target.move.accept('device', HOME, { ...body, phase: 'receive' });
  const write = target.repository.moveReferences.bind(target.repository);
  target.repository.moveReferences = (...args) => {
    write(...args);
    throw new Error('reference write interrupted');
  };
  try {
    assert.throws(() => target.move.accept('device', HOME, { ...body, phase: 'resolve' }), /reference write interrupted/);
  } finally {
    target.repository.moveReferences = write;
  }
  assert.deepEqual(target.memory.list(HOME).find(row => row.content === entry(1).content).links, [], '失败写入已回滚');
  target.move = new MemoryMove(target.memory);
  target.move.accept('device', HOME, { ...body, phase: 'resolve' });
  const arrived = target.memory.list(HOME), second = arrived.find(row => row.content === entry(2).content);
  assert.deepEqual(arrived.find(row => row.content === entry(1).content).links.map(link => link.to), [second.id],
    '回滚不能留下已完成进度而跳过真正的映射');
});
