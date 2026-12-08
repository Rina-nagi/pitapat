const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const worktreeSweepInputs = require('../src/lib/worktreeSweepInputs');
const { git, rig, NOW } = require('./worktree-sweep-rig');

for (const change of ['dirty', 'in_use', 'locked', 'not_pushed']) {
  test(`deletion rechecks a newly ${change} tree after the preview`, async t => {
    const r = rig(t); r.order(); const target = r.tree(); let reads = 0;
    r.sweep.activeDirectories = async () => {
      if (++reads === 2) {
        if (change === 'dirty') fs.writeFileSync(path.join(target, 'new-file'), 'in flight');
        if (change === 'locked') git(r.repo, 'worktree', 'lock', target);
        if (change === 'not_pushed') {
          fs.writeFileSync(path.join(target, 'anchor'), 'new commit');
          git(target, 'add', '.'); git(target, 'commit', '-m', 'new commit');
        }
      }
      return change === 'in_use' && reads >= 2 ? [path.join(target, 'desktop')] : [r.root];
    };
    const result = await r.sweep.sweep({ source: 'manual' });
    assert.equal(result.removed, 0);
    assert.equal(result.rows.find(row => row.path === target).reason, change);
    assert.equal(fs.existsSync(r.sweep.recoveryFile), false);
  });
}
