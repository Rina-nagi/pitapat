const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const worktreeSweepInputs = require('../src/lib/worktreeSweepInputs');
const { git, rig, NOW } = require('./worktree-sweep-rig');

test('recent unrecognized trees and mixed unlanded orders are kept', async t => {
  const r = rig(t); r.order(); r.order('APP-002', 'in_progress');
  for (const [name, reason] of [['no-ticket', 'recent_activity'], ['app999', 'recent_activity'], ['app1-app2', 'not_landed']]) {
    const target = r.tree(name);
    assert.equal((await r.row(target)).reason, reason);
  }
  for (const status of ['accepted', 'assigned', 'submitted', 'auditing', 'paused', 'rejected']) {
    r.orders[0].status = status;
    assert.equal((await r.row(r.tree(`app001-${status}`))).reason, 'not_landed');
  }
  assert.equal((await r.sweep.sweep({ source: 'collect', orderIds: ['APP-001'] })).removed, 0);
});

test('extra untracked file is dirty in the preview, borrowed dependency symlinks alone are not', async t => {
  const r = rig(t); r.order();
  const target = r.tree();
  const dependencies = path.join(r.root, 'dependencies'); fs.mkdirSync(dependencies);
  fs.writeFileSync(path.join(dependencies, 'keep'), 'untouched');
  for (const name of ['node_modules', 'desktop/node_modules']) fs.symlinkSync(dependencies, path.join(target, name));
  fs.writeFileSync(path.join(target, 'notes'), 'untracked');
  const dirty = await r.row(target);
  assert.equal(dirty.action, 'keep'); assert.equal(dirty.reason, 'dirty');
  fs.unlinkSync(path.join(target, 'notes'));
  assert.equal((await r.row(target)).action, 'remove');
  assert.equal((await r.sweep.sweep({ source: 'manual' })).removed, 1);
  assert.equal(fs.readFileSync(path.join(dependencies, 'keep'), 'utf8'), 'untouched');
});

for (const staged of [false, true]) {
  test(`tracked edits are dirty and nothing is touched (${staged ? 'staged' : 'unstaged'})`, async t => {
    const r = rig(t); r.order();
    const target = r.tree();
    const dependencies = path.join(r.root, 'dependencies'); fs.mkdirSync(dependencies);
    fs.symlinkSync(dependencies, path.join(target, 'node_modules'));
    fs.writeFileSync(path.join(target, 'anchor'), 'edited');
    if (staged) git(target, 'add', 'anchor');
    const row = await r.row(target);
    assert.equal(row.action, 'keep'); assert.equal(row.reason, 'dirty');
    assert.equal((await r.sweep.sweep({ source: 'manual' })).removed, 0);
    assert.equal(fs.lstatSync(path.join(target, 'node_modules')).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(r.root, 'worktree-sweep-recovery.jsonl')), false);
  });
}
