'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { shellQuote } = require('./shell-quote');
const { execFileSync } = require('node:child_process');
const { git, rig } = require('./worktree-sweep-rig');
const { head, record, strip, registered, spyGit } = require('./worktree-sweep-half-fixture.cjs');

for (const names of [['anchor'], ['anchor', 'desktop/anchor', '.gitignore']]) {
  test(`a tree this sweep recorded and half removed (${names.length} tracked files gone) is finished with force, others without`, async t => {
    const r = rig(t); r.order(); const half = r.tree('app1-half'); const clean = r.tree('app1-clean');
    record(r, half); strip(half, names);
    const calls = spyGit(r);
    const result = await r.sweep.sweep({ source: 'manual' });
    assert.equal(result.removed, 2);
    assert.equal(fs.existsSync(half), false); assert.equal(registered(r, half), false);
    assert.equal(fs.existsSync(clean), false);
    const removes = calls.filter(args => args[0] === 'worktree' && args[1] === 'remove');
    assert.deepEqual(removes.find(args => args.includes(half)).slice(2, 4), ['--force', half]);
    assert.equal(removes.find(args => args.includes(clean)).includes('--force'), false);
    assert.equal(result.rows.find(row => row.path === half).action, 'removed');
    assert.ok(r.logs.some(row => row.text === `上次删到一半，这次补删：${half}`));
  });
}

test('deletions this sweep never recorded, or recorded at another HEAD, stay as changed work', async t => {
  const r = rig(t); r.order(); const unknown = r.tree('app1-unknown'); const moved = r.tree('app1-moved');
  record(r, moved, '0'.repeat(40)); strip(unknown); strip(moved);
  const result = await r.sweep.sweep({ source: 'manual' });
  assert.equal(result.removed, 0);
  for (const target of [unknown, moved]) {
    assert.equal(result.rows.find(row => row.path === target).reason, 'dirty');
    assert.equal(fs.existsSync(target), true); assert.equal(registered(r, target), true);
    assert.ok(r.logs.some(row => row.text === `单已落地但有改动，留着：${target}`));
  }
});

test('a recorded half removed tree whose HEAD moves to another pushed commit before the last check is kept', async t => {
  const r = rig(t); r.order(); const target = r.tree('app1-half'); record(r, target); strip(target);
  const moved = git(target, 'commit-tree', `${head(target)}^{tree}`, '-p', head(target), '-m', 'same tree').trim();
  git(r.repo, 'push', '-q', 'origin', `${moved}:refs/heads/moved`);
  const realGit = r.sweep.git.bind(r.sweep); let reads = 0;
  r.sweep.git = async (repo, ...args) => {
    if (repo === target && args[0] === 'rev-parse' && ++reads === 2) git(target, 'update-ref', '--no-deref', 'HEAD', moved);
    return realGit(repo, ...args);
  };
  const result = await r.sweep.sweep({ source: 'manual' });
  assert.equal(reads, 2);
  const row = result.rows.find(item => item.path === target);
  assert.equal(row.action, 'keep'); assert.equal(row.reason, 'dirty');
  assert.equal(fs.existsSync(target), true); assert.equal(registered(r, target), true);
});

test('a recorded tree whose directory is gone is pruned as before', async t => {
  const r = rig(t); r.order(); const target = r.tree('app1-half'); record(r, target);
  fs.rmSync(target, { recursive: true });
  const result = await r.sweep.sweep({ source: 'manual' });
  assert.equal(result.pruned, 1); assert.equal(registered(r, target), false);
});

test('removal waits past the short git limit up to its own limit', { skip: process.platform === 'win32' && '假 git 是 sh 脚本' }, async t => {
  const r = rig(t); r.order(); const target = r.tree('app1-slow');
  const bin = fs.mkdtempSync(path.join(r.root, 'bin-')); const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nif [ "$3" = worktree ] && [ "$4" = remove ]; then sleep 4; fi\nexec ${shellQuote(real)} "$@"\n`, { mode: 0o755 });
  const before = process.env.PATH; process.env.PATH = `${bin}${path.delimiter}${before}`;
  t.after(() => { process.env.PATH = before; });
  r.sweep.limits = { git: 3000, remove: 20000 };
  const result = await r.sweep.sweep({ source: 'manual' });
  assert.equal(result.rows.find(row => row.path === target).reason, 'removed');
  assert.equal(fs.existsSync(target), false);
});

test('a failed removal is kept for the next sweep, which finishes the half removed tree', async t => {
  const r = rig(t); r.order(); const target = r.tree('app1-half');
  const realGit = r.sweep.git.bind(r.sweep);
  r.sweep.git = async (repo, ...args) => {
    if (args[0] === 'worktree' && args[1] === 'remove') { strip(target, ['anchor']); throw new Error('git 超时'); }
    return realGit(repo, ...args);
  };
  const first = await r.sweep.sweep({ source: 'manual' });
  assert.equal(first.rows.find(row => row.path === target).reason, 'git_refused');
  assert.ok(r.logs.some(row => row.text === `git 没做成，这一棵留着、下一趟再看：${target}（git 超时）`));
  r.sweep.git = realGit;
  const second = await r.sweep.sweep({ source: 'manual' });
  assert.equal(second.removed, 1); assert.equal(fs.existsSync(target), false);
});

test('the read-only preview shows a half removed tree as one it would finish and touches nothing', async t => {
  const r = rig(t); r.order(); const target = r.tree('app1-half'); record(r, target); strip(target);
  const list = fs.readFileSync(r.sweep.recoveryFile, 'utf8');
  const row = await r.row(target);
  assert.equal(row.action, 'remove'); assert.equal(row.why, '上次删到一半');
  assert.equal(fs.existsSync(target), true); assert.equal(registered(r, target), true);
  assert.equal(fs.readFileSync(r.sweep.recoveryFile, 'utf8'), list);
});
