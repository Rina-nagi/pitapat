'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { rig } = require('./worktree-sweep-rig');
const { database } = require('./memory-move-fixture.cjs');
const BoardMoveLedger = require('../src/lib/BoardMoveLedger');
const worktreeSweepInputs = require('../src/lib/worktreeSweepInputs');

test('工作树清理从持久搬家账认旧号：B 同号已关也保留；不在账里的已关树照常可清', async t => {
  const r = rig(t), h = database(t);
  new BoardMoveLedger(h.store);
  r.order('ORD-012', 'closed'); r.order('ORD-050', 'in_progress'); r.order('ORD-013', 'closed');
  const old = r.tree('ord-12-delivery'), control = r.tree('ord-13-delivery');
  assert.equal((await r.row(old)).action, 'remove', '已知可清的正对照');
  h.store.db.prepare('INSERT INTO board_moved_orders VALUES (?, ?)').run('ORD-012', 'ORD-050');
  const input = worktreeSweepInputs({ store: h.store, projects: {}, dataDir: r.root });
  r.sweep.movedOrders = input.movedOrders;
  r.sweep.movedPrefixes = input.movedPrefixes;
  r.sweep.prefixes = async () => ['APP'];
  const kept = await r.row(old);
  assert.equal(kept.action, 'keep', '旧号的树留着');
  assert.equal(kept.reason, 'moved_order');
  assert.equal((await r.row(control)).action, 'remove');
  const result = await r.sweep.sweep({ source: 'manual' });
  assert.equal(result.removed, 1);
  assert.equal(fs.existsSync(old), true); assert.equal(fs.existsSync(control), false);
});

test('搬家账读不了：清理保留旧号树，错误写进该树的原因', async t => {
  const r = rig(t), h = database(t);
  new BoardMoveLedger(h.store);
  r.order('ORD-012', 'closed');
  const old = r.tree('ord-12-delivery');
  assert.equal((await r.row(old)).action, 'remove');
  const input = worktreeSweepInputs({ store: h.store, projects: {}, dataDir: r.root });
  const real = h.store.db.prepare.bind(h.store.db);
  t.mock.method(h.store.db, 'prepare', sql => {
    if (String(sql).includes('board_moved_orders')) throw new Error('migration ledger unreadable');
    return real(sql);
  });
  r.sweep.movedOrders = input.movedOrders;
  const kept = await r.row(old);
  assert.equal(kept.action, 'keep'); assert.match(kept.detail, /ledger unreadable/);
  assert.equal((await r.sweep.sweep({ source: 'manual' })).removed, 0);
  assert.equal(fs.existsSync(old), true);
});
