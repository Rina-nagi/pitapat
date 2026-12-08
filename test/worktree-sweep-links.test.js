const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const worktreeSweepInputs = require('../src/lib/worktreeSweepInputs');
const { git, rig, NOW } = require('./worktree-sweep-rig');

for (const extra of ['', 'desktop/notes', 'desktop/nested/notes']) {
  test(`untracked desktop expands borrowed links without hiding real files (${extra || 'only links'})`, async t => {
    const r = rig(t); r.order();
    git(r.repo, 'rm', 'desktop/anchor'); git(r.repo, 'commit', '-m', 'no tracked desktop');
    git(r.repo, 'push', 'origin', 'main');
    const target = r.tree(); const dependencies = path.join(r.root, 'dependencies');
    fs.mkdirSync(dependencies); fs.writeFileSync(path.join(dependencies, 'keep'), 'untouched');
    fs.mkdirSync(path.join(target, 'desktop'));
    for (const name of ['node_modules', 'desktop/node_modules']) fs.symlinkSync(dependencies, path.join(target, name));
    if (extra) {
      fs.mkdirSync(path.dirname(path.join(target, extra)), { recursive: true });
      fs.writeFileSync(path.join(target, extra), 'real untracked file');
    }
    assert.match(git(target, 'status', '--porcelain', '--untracked-files=normal'), /\?\? desktop\//);
    const row = await r.row(target);
    assert.equal(row.action, extra ? 'keep' : 'remove');
    assert.equal(row.reason, extra ? 'dirty' : 'eligible');
    assert.equal((await r.sweep.sweep({ source: 'manual' })).removed, extra ? 0 : 1);
    assert.equal(fs.existsSync(target), Boolean(extra));
    assert.equal(fs.readFileSync(path.join(dependencies, 'keep'), 'utf8'), 'untouched');
    if (extra) assert.equal(fs.readFileSync(path.join(target, extra), 'utf8'), 'real untracked file');
  });
}

test('tracked desktop symlinks do not let dependency unlinking escape the tree', async t => {
  const r = rig(t); r.order();
  const outside = path.join(r.root, 'outside'); const dependencies = path.join(r.root, 'dependencies');
  fs.mkdirSync(outside); fs.mkdirSync(dependencies);
  fs.writeFileSync(path.join(dependencies, 'keep'), 'untouched');
  fs.symlinkSync(dependencies, path.join(outside, 'node_modules'));
  git(r.repo, 'rm', 'desktop/anchor'); fs.symlinkSync(outside, path.join(r.repo, 'desktop'));
  git(r.repo, 'add', 'desktop'); git(r.repo, 'commit', '-m', 'tracked external desktop link');
  git(r.repo, 'push', 'origin', 'main');
  const target = r.tree();
  assert.equal((await r.sweep.sweep({ source: 'manual' })).removed, 1);
  assert.equal(fs.lstatSync(path.join(outside, 'node_modules')).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(dependencies, 'keep'), 'utf8'), 'untouched');
});

test('ignored real dependency directories can be removed by git without force', async t => {
  const r = rig(t); r.order(); const target = r.tree();
  for (const name of ['node_modules', 'desktop/node_modules']) {
    fs.mkdirSync(path.join(target, name)); fs.writeFileSync(path.join(target, name, 'installed'), 'dependency');
  }
  const result = await r.sweep.sweep({ source: 'manual' });
  assert.equal(result.removed, 1, JSON.stringify(result));
  assert.equal(fs.existsSync(target), false);
});
