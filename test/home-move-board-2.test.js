'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { family, project, order, thread, board } = require('./home-move-fixture.cjs');

test('不可变的线日志必须在写入之前换好号', async t => {
  const h = await family(t), a = project(h.peer), b = project(h.home);
  order(h.peer, 'ORD-001', a); order(h.home, 'ORD-001', b);
  thread(h.peer, '陪伴', a); thread(h.home, '陪伴', b);
  h.peer.ctx.store.db.prepare("INSERT INTO thread_log(thread_name, who, what) VALUES ('陪伴', '搬家鼠', '接 ORD-001')").run();
  let error;
  try { await board(h).run(); } catch (caught) { error = caught; }
  const row = h.home.ctx.store.db.prepare("SELECT * FROM thread_log WHERE thread_name = '陪伴 (1)'").get();
  assert.equal(row?.what, '接 ORD-002', '线日志里是新号');
  assert.ifError(error);
  assert.throws(() => h.home.ctx.store.db.prepare('UPDATE thread_log SET what = ? WHERE id = ?').run('改不了', row.id), /append-only/);
  assert.throws(() => h.home.ctx.store.db.prepare('DELETE FROM thread_log WHERE id = ?').run(row.id), /append-only/);
});

test('不同名项目撞前缀：按 B 现有规矩起新前缀，没撞的单号和文字原样', async t => {
  const h = await family(t), a = project(h.peer, '迁入项目'), b = project(h.home, '原有项目');
  for (let n = 1; n <= 5; n++) order(h.home, `ORD-00${n}`, b);
  order(h.peer, 'ORD-007', a);
  const before = h.home.ctx.projectRegistry.records(true);
  const prefix = h.home.ctx.projectRegistry.suggestPrefix(a.name);
  await board(h).run();
  const projects = h.home.ctx.projectRegistry.records(true);
  const moved = projects.find(row => row.name === a.name);
  assert.ok(moved);
  assert.equal(moved.prefix, prefix);
  assert.notEqual(moved.prefix, b.prefix);
  assert.deepEqual(projects.filter(row => row.id === b.id), before);
  const row = h.home.ctx.store.db.prepare('SELECT * FROM work_orders WHERE id = ?').get('ORD-007');
  assert.equal(row.project_id, moved.id);
  assert.equal(row.description, '合同 ORD-007', '没撞的原号和文字不随项目前缀变');
});
