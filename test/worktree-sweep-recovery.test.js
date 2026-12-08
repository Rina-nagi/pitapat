const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const worktreeSweepInputs = require('../src/lib/worktreeSweepInputs');
const { git, rig, NOW } = require('./worktree-sweep-rig');

test('empty registrations use the same rules and only the eligible path is removed without a recovery row', async t => {
  const r = rig(t); r.order();
  const eligible = r.tree('app1-missing'); const unknown = r.tree('no-ticket-missing');
  const unpushed = r.tree('app1-unpushed');
  fs.writeFileSync(path.join(unpushed, 'anchor'), 'new'); git(unpushed, 'add', '.'); git(unpushed, 'commit', '-m', 'unpushed');
  const locked = r.tree('app1-locked'); git(r.repo, 'worktree', 'lock', locked);
  for (const target of [eligible, unknown, unpushed, locked]) fs.rmSync(target, { recursive: true });
  const result = await r.sweep.sweep({ source: 'manual' });
  assert.equal(result.pruned, 1); assert.equal(result.removed, 0);
  const remaining = git(r.repo, 'worktree', 'list');
  const gitPath = target => target.split(path.sep).join('/');
  assert.equal(remaining.includes(gitPath(eligible)), false);
  for (const target of [unknown, unpushed, locked]) assert.equal(remaining.includes(gitPath(target)), true);
  assert.equal(fs.existsSync(r.sweep.recoveryFile), false);
});

test('git refusal skips one tree, not the next; bad repositories also do not stop later repos', async t => {
  const r = rig(t); r.order(); const first = r.tree('app1-first'); const second = r.tree('app1-second');
  r.sweep.repos = () => [path.join(r.root, 'gone'), r.repo];
  const realGit = r.sweep.git.bind(r.sweep);
  r.sweep.git = async (repo, ...args) => {
    if (args[0] === 'worktree' && args[1] === 'remove' && args[2] === first) throw new Error('git timed out');
    return realGit(repo, ...args);
  };
  const result = await r.sweep.sweep({ source: 'manual' });
  assert.equal(result.errors.length, 1); assert.equal(result.removed, 1);
  assert.equal(fs.existsSync(first), true); assert.equal(fs.existsSync(second), false);
  assert.equal(result.rows.find(row => row.path === first).reason, 'git_refused');
  assert.ok(r.logs.some(row => row.level === 'warn' && row.text.includes(first) && row.text.includes('git timed out')));
});

test('shutdown stops an in-flight sweep without writing to the closed logbook', async t => {
  const r = rig(t); r.order(); const target = r.tree(); let release;
  r.sweep.activeDirectories = () => new Promise(resolve => { release = resolve; });
  const running = r.sweep.sweep({ source: 'manual' });
  await new Promise(resolve => setImmediate(resolve));
  r.sweep.stop();
  r.sweep.logbook.append = () => { throw new Error('logbook is already closed'); };
  release([r.root]);
  assert.equal((await running).removed, 0);
  assert.equal(fs.existsSync(target), true); assert.equal(fs.existsSync(r.sweep.recoveryFile), false);
});

test('one order snapshot governs the whole sweep while cwd is reread before deletion', async t => {
  const r = rig(t); const order = r.order(); const target = r.tree(); let reads = 0; let cwdReads = 0;
  // The mutation rides the read, not the cwd call: with ids-batched reads the order list is
  // only asked once the trees are scanned, so mutating on the first cwd read would land before
  // the snapshot. What the test means is the same either way — the order flips after the
  // snapshot is copied, and the sweep still judges by the snapshot.
  const padded = (id) => {
    const match = /^([A-Za-z]+)-(\d+)$/.exec(id);
    return match ? `${match[1].toUpperCase()}-${String(parseInt(match[2], 10)).padStart(3, '0')}` : null;
  };
  r.sweep.orders = async (ids) => {
    reads += 1;
    const snapshot = r.orders.filter(row => ids.includes(padded(row.id))).map(row => ({ ...row }));
    order.status = 'in_progress';
    return snapshot;
  };
  r.sweep.activeDirectories = async () => { cwdReads += 1; return [r.root]; };
  const result = await r.sweep.sweep({ source: 'manual' });
  assert.equal(reads, 1); assert.equal(cwdReads, 2); assert.equal(result.removed, 1);
  assert.equal(fs.existsSync(target), false);
});
