const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const worktreeSweepInputs = require('../src/lib/worktreeSweepInputs');
const { git, rig, NOW } = require('./worktree-sweep-rig');

test('unpushed HEAD and repositories without remotes stay', async t => {
  const r = rig(t); r.order(); const target = r.tree();
  fs.writeFileSync(path.join(target, 'anchor'), 'new'); git(target, 'add', '.'); git(target, 'commit', '-m', 'not pushed');
  assert.equal((await r.row(target)).reason, 'not_pushed');
  git(r.repo, 'remote', 'remove', 'origin');
  assert.equal((await r.row(target)).reason, 'no_remote');
  assert.equal((await r.sweep.sweep({ source: 'manual' })).removed, 0);
});

test('cwd underneath the tree and locked trees are kept', async t => {
  const r = rig(t); r.order(); const target = r.tree();
  r.sweep.activeDirectories = async () => [path.join(target, 'desktop')];
  assert.equal((await r.row(target)).reason, 'in_use');
  r.sweep.activeDirectories = async () => [r.root]; git(r.repo, 'worktree', 'lock', target);
  assert.equal((await r.row(target)).reason, 'locked');
  assert.equal((await r.sweep.sweep({ source: 'manual' })).removed, 0);
});

test('unreadable cwd fails closed before any removal or empty registration cleanup', async t => {
  const r = rig(t); r.order(); const target = r.tree();
  const missing = r.tree('app1-missing'); fs.rmSync(missing, { recursive: true });
  for (const read of [async () => [], async () => { throw new Error('lsof unavailable'); }, async () => ['invalid']]) {
    r.sweep.activeDirectories = read;
    const result = await r.sweep.sweep({ source: 'manual' });
    assert.equal(result.removed, 0); assert.match(result.stopped, /在用的目录/);
    assert.equal(fs.existsSync(target), true);
    assert.match(git(r.repo, 'worktree', 'list'), /app1-missing/);
    assert.equal(fs.existsSync(r.sweep.recoveryFile), false);
  }
});

test('unreadable orders stop both preview and deletion with a diagnostic', async t => {
  const r = rig(t); r.order(); const target = r.tree();
  r.sweep.orders = async () => { throw new Error('orders are unavailable'); };
  await assert.rejects(r.sweep.preview(), /读不到单，这一趟不再删除，也不清空登记/);
  assert.equal(r.logs.length, 1); assert.match(r.logs[0].text, /只读判定失败.*读不到单/);
  const result = await r.sweep.sweep({ source: 'manual' });
  assert.equal(result.removed, 0); assert.match(result.stopped, /读不到单/);
  assert.equal(fs.existsSync(target), true); assert.equal(fs.existsSync(r.sweep.recoveryFile), false);
});

test('bare repository is kept as a main tree', async t => {
  const r = rig(t);
  r.sweep.repos = () => [r.remote];
  const preview = await r.sweep.preview();
  assert.equal(preview.rows.find(row => row.path === r.remote).reason, 'main_tree');
  const result = await r.sweep.sweep({ source: 'manual' });
  assert.equal(result.rows.find(row => row.path === r.remote).reason, 'main_tree');
  assert.equal(result.removed, 0);
  assert.equal(fs.existsSync(r.remote), true);
});

test('main tree and independent clones are never deleted', async t => {
  const r = rig(t); r.order();
  const target = path.join(r.root, 'app1-clone'); git(r.root, 'clone', r.remote, target);
  r.sweep.repos = () => [r.repo, target];
  const preview = await r.sweep.preview();
  assert.equal(preview.rows.find(row => row.path === r.repo).reason, 'main_tree');
  assert.equal(preview.rows.find(row => row.path === target).reason, 'main_tree');
  assert.equal((await r.sweep.sweep({ source: 'manual' })).removed, 0);
  assert.ok(fs.statSync(path.join(target, '.git')).isDirectory());
});
