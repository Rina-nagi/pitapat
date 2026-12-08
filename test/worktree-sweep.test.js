const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const worktreeSweepInputs = require('../src/lib/worktreeSweepInputs');
const { git, rig, NOW } = require('./worktree-sweep-rig');

for (const [name, branch] of [['app-553-delivery', null], ['APP_0553', null], ['task029', null],
  ['delivery', 'worker/task224-window-text'], ['APP-0001', null]]) {
  test(`recognizes order spelling ${name} ${branch || ''}`, async t => {
    const r = rig(t);
    r.order('APP-553'); r.order('TASK-029'); r.order('TASK-224'); r.order();
    const target = r.tree(name, branch);
    assert.equal((await r.row(target)).action, 'remove');
    const result = await r.sweep.sweep({ source: 'manual' });
    assert.equal(result.removed, 1);
    assert.equal(fs.existsSync(target), false);
    const record = JSON.parse(fs.readFileSync(r.sweep.recoveryFile, 'utf8'));
    assert.equal(record.path, target);
    assert.match(record.head, /^[0-9a-f]{40}$/);
    assert.equal(record.repo, r.repo);
    assert.equal(record.source, 'manual');
    assert.ok(record.at && record.orders.length && record.branch);
  });
}
