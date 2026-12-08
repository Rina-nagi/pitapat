const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { git, NOW } = require('./worktree-sweep-rig');
const { unassigned, headFile } = require('./worktree-sweep-unassigned-fixture.cjs');

for (const change of ['head_recent', 'in_use']) {
  test(`unassigned deletion rereads ${change} after finding an eligible candidate`, async t => {
    const r = unassigned(t); let reads = 0;
    r.sweep.activeDirectories = async () => {
      if (++reads === 2 && change === 'head_recent') fs.utimesSync(headFile(r.target), NOW / 1000, NOW / 1000);
      return change === 'in_use' && reads >= 2 ? [r.target] : [r.root];
    };
    const result = await r.sweep.sweep({ source: 'manual' });
    assert.equal(reads, 2, 'a candidate was found before the final check');
    assert.equal(result.rows.find(row => row.path === r.target).reason, change === 'in_use' ? 'in_use' : 'recent_activity');
    assert.equal(result.removed, 0); assert.equal(fs.existsSync(r.target), true);
    assert.equal(fs.existsSync(r.sweep.recoveryFile), false);
  });
}

for (const failure of ['stat', 'head_path', 'commit_git', 'commit_invalid']) {
  test(`unassigned tree is kept when its activity time cannot be read (${failure})`, async t => {
    const r = unassigned(t);
    assert.equal((await r.row(r.target)).action, 'remove');
    const head = headFile(r.target);
    if (failure === 'stat') {
      const realStat = fs.statSync;
      t.mock.method(fs, 'statSync', (file, ...args) => {
        if (file === head) throw new Error('HEAD stat failed');
        return realStat(file, ...args);
      });
    }
    const realGit = r.sweep.git.bind(r.sweep);
    r.sweep.git = async (repo, ...args) => {
      if (repo === r.target && args[0] === 'rev-parse' && args[1] === '--git-path' && failure === 'head_path') {
        throw new Error('HEAD path failed');
      }
      if (repo === r.target && args[0] === 'show') {
        if (failure === 'commit_git') throw new Error('commit time failed');
        if (failure === 'commit_invalid') return 'not a timestamp\n';
      }
      return realGit(repo, ...args);
    };
    const result = await r.sweep.sweep({ source: 'daily' });
    const row = result.rows.find(row => row.path === r.target);
    assert.equal(row.action, 'keep'); assert.equal(row.reason, 'git_refused'); assert.ok(row.detail);
    assert.equal(result.removed, 0); assert.equal(fs.existsSync(r.target), true);
    assert.equal(fs.existsSync(r.sweep.recoveryFile), false);
  });
}

for (const gate of ['locked', 'missing', 'partial']) {
  test(`unassigned trees remain protected at ${gate}`, async t => {
    const r = unassigned(t);
    if (gate === 'locked') git(r.repo, 'worktree', 'lock', r.target);
    if (gate === 'missing') fs.rmSync(r.target, { recursive: true });
    if (gate === 'partial') {
      fs.writeFileSync(r.sweep.recoveryFile, JSON.stringify({ path: r.target, head: git(r.target, 'rev-parse', 'HEAD').trim() }) + '\n');
      fs.unlinkSync(path.join(r.target, 'anchor'));
    }
    const result = await r.sweep.sweep({ source: 'manual' });
    assert.equal(result.rows.find(row => row.path === r.target).reason,
      { locked: 'locked', missing: 'no_order', partial: 'dirty' }[gate]);
    assert.equal(result.removed, 0); assert.equal(result.pruned, 0);
    assert.match(git(r.repo, 'worktree', 'list'), new RegExp(path.basename(r.target)));
    assert.equal(r.logs.some(entry => entry.text.startsWith('单已落地但有改动')), false);
  });
}
