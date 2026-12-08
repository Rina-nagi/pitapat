const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const worktreeSweepInputs = require('../src/lib/worktreeSweepInputs');
const { git, rig, NOW } = require('./worktree-sweep-rig');

test('recovery appends every removal across sweeps without replacing old records', async t => {
  const r = rig(t); r.order(); r.tree('app1-first'); r.tree('app1-second');
  assert.equal((await r.sweep.sweep({ source: 'manual' })).removed, 2);
  const first = fs.readFileSync(r.sweep.recoveryFile, 'utf8');
  assert.equal(first.trim().split('\n').length, 2);
  r.tree('app1-third');
  assert.equal((await r.sweep.sweep({ source: 'manual' })).removed, 1);
  const second = fs.readFileSync(r.sweep.recoveryFile, 'utf8');
  assert.equal(second.startsWith(first), true); assert.equal(second.trim().split('\n').length, 3);
  assert.equal(new Set(second.trim().split('\n').map(line => JSON.parse(line).path)).size, 3);
});

test('a registered worktree replaced by a clone is protected before recovery or unlinking', async t => {
  const r = rig(t); r.order(); const target = r.tree();
  fs.rmSync(target, { recursive: true }); git(r.root, 'clone', r.repo, target);
  const dependencies = path.join(r.root, 'dependencies'); fs.mkdirSync(dependencies);
  fs.symlinkSync(dependencies, path.join(target, 'node_modules'));
  assert.equal((await r.row(target)).reason, 'main_tree');
  assert.equal((await r.sweep.sweep({ source: 'manual' })).removed, 0);
  assert.equal(fs.existsSync(r.sweep.recoveryFile), false);
  assert.equal(fs.lstatSync(path.join(target, 'node_modules')).isSymbolicLink(), true);
});

for (const failure of ['partial', 'missing', 'timeout']) {
  test(`cwd reader rejects ${failure} command results even with partial directories`, async t => {
    const r = rig(t); r.order(); const target = r.tree();
    const command = path.join(r.root, 'fake-lsof');
    if (failure !== 'missing') {
      fs.writeFileSync(command, '#!/bin/sh\nprintf "n/some/readable/path\\n"\n'
        + (failure === 'partial' ? 'exit 1\n' : 'exec sleep 60\n'), { mode: 0o700 });
    }
    const input = worktreeSweepInputs({ projects: { attachedRepos: () => [r.repo] }, dataDir: r.root, cwdCommand: command });
    r.sweep.activeDirectories = input.activeDirectories;
    const result = await r.sweep.sweep({ source: 'manual' });
    assert.equal(result.removed, 0); assert.match(result.stopped, /读不出此刻在用的目录/);
    assert.equal(fs.existsSync(target), true); assert.equal(fs.existsSync(r.sweep.recoveryFile), false);
  });
}

test('repo inputs combine and deduplicate project repos and read-only registry', t => {
  const r = rig(t);
  fs.writeFileSync(path.join(r.root, 'worktree-sweep.json'), JSON.stringify({ repos: [r.repo, r.remote] }));
  const input = worktreeSweepInputs({ projects: { attachedRepos: () => [r.repo] }, dataDir: r.root });
  assert.deepEqual(input.repos(), [r.repo, r.remote]);
  assert.deepEqual(worktreeSweepInputs({ projects: { attachedRepos: () => null }, dataDir: r.repo }).repos(), []);
  fs.writeFileSync(path.join(r.root, 'worktree-sweep.json'), '{broken');
  assert.throws(() => input.repos(), /读不懂/);
});

test('tree names and branches normalize order ids to the padded three digits the write side uses', async t => {
  const r = rig(t);
  r.order('APP-012');
  const padded = r.tree('app-12-something');
  const branchNamed = r.tree('delivery-worker', 'sample-a/APP-0012');
  const first = await r.row(padded);
  const second = await r.row(branchNamed);
  assert.deepEqual(first?.orders, ['APP-012']);
  assert.deepEqual(second?.orders, ['APP-012']);
});

test('a tree whose prefix is not in the project list stays when recently active', async t => {
  const r = rig(t);
  r.order('APP-001');
  const target = r.tree('zzz-001-old-project');
  assert.equal((await r.row(target)).reason, 'recent_activity');
});

test('order ids go upstream in ids batches of at most 200 and the list is never read whole', async t => {
  const r = rig(t);
  for (let index = 1; index <= 3; index += 1) r.order(`APP-${String(index).padStart(3, '0')}`);
  const asked = [];
  r.sweep.orders = async (ids) => {
    asked.push(ids);
    return r.orders.filter(row => ids.includes(row.id));
  };
  r.tree('app-001-a');
  const result = await r.sweep.preview();
  assert.ok(asked.length >= 1, 'orders are asked at all');
  assert.ok(asked.every(ids => Array.isArray(ids)), 'every read carries an ids array');
  assert.ok(asked.every(ids => ids.length <= 200), 'every batch is at most 200');
});
