const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const worktreeSweepInputs = require('../src/lib/worktreeSweepInputs');
const { git, rig, NOW } = require('./worktree-sweep-rig');

test('daily requires 24 hours: 23 hours stays, collect removes freshly landed targeted orders', async t => {
  const r = rig(t); const order = r.order('APP-001', 'pending_restart', 23); const target = r.tree();
  const daily = await r.sweep.sweep({ source: 'daily' });
  assert.equal(daily.rows.find(row => row.path === target).reason, 'too_recent');
  assert.equal(daily.removed, 0);
  order.updated_at = new Date(NOW).toISOString();
  assert.equal((await r.sweep.sweep({ source: 'collect', orderIds: ['APP-001'] })).removed, 1);
  const other = r.tree('app1-other');
  assert.equal((await r.sweep.sweep({ source: 'collect', orderIds: ['APP-002'] })).removed, 0);
  assert.equal(fs.existsSync(other), true);
});

test('UTC timestamps without zones are not read as local time, completed_at wins', async t => {
  const r = rig(t); const order = r.order(); const target = r.tree();
  const oldTZ = process.env.TZ; process.env.TZ = 'America/Los_Angeles';
  try {
    order.updated_at = '2026-11-08 23:00:00';
    order.completed_at = '2026-11-09 01:00:00';
    const recent = await r.sweep.sweep({ source: 'daily' });
    assert.equal(recent.rows.find(row => row.path === target).reason, 'too_recent');
    order.completed_at = null;
    assert.equal((await r.sweep.sweep({ source: 'daily' })).removed, 1);
  } finally { if (oldTZ === undefined) delete process.env.TZ; else process.env.TZ = oldTZ; }
});

test('manual preview and deletion agree for freshly landed orders without the daily delay', async t => {
  const r = rig(t); r.order('APP-001', 'closed', 0);
  const clean = r.tree(); const dirty = r.tree('app1-dirty');
  fs.writeFileSync(path.join(dirty, 'notes'), 'not tracked');
  const expected = (await r.sweep.preview()).rows.filter(row => row.action === 'remove').map(row => row.path);
  assert.deepEqual(expected, [clean]);
  const actual = (await r.sweep.sweep({ source: 'manual' })).rows.filter(row => row.action === 'removed').map(row => row.path);
  assert.deepEqual(actual, expected);
});

test('recovery write failure stops the whole sweep before unlinking or deleting', async t => {
  const r = rig(t); r.order(); const first = r.tree('app1-first'); const second = r.tree('app1-second');
  const dependencies = path.join(r.root, 'dependencies'); fs.mkdirSync(dependencies);
  fs.symlinkSync(dependencies, path.join(first, 'node_modules'));
  fs.mkdirSync(r.sweep.recoveryFile);
  const result = await r.sweep.sweep({ source: 'manual' });
  assert.equal(result.removed, 0); assert.match(result.stopped, /恢复清单/);
  assert.equal(fs.existsSync(first), true); assert.equal(fs.existsSync(second), true);
  assert.equal(fs.lstatSync(path.join(first, 'node_modules')).isSymbolicLink(), true);
});

test('orders unreadable is not an empty list and never prunes registrations', async t => {
  const r = rig(t); r.order(); const missing = r.tree(); fs.rmSync(missing, { recursive: true });
  for (const read of [async () => { throw new Error('secret remote error'); }, async () => ({ orders: [] }), async () => [null]]) {
    r.sweep.orders = read;
    const result = await r.sweep.sweep({ source: 'manual' });
    assert.match(result.stopped, /单/); assert.match(git(r.repo, 'worktree', 'list'), /app-001/);
    assert.doesNotMatch(JSON.stringify(r.logs), /secret remote error/);
  }
});
