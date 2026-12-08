'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { git, rig } = require('./worktree-sweep-rig');
const { record, strip, registered } = require('./worktree-sweep-half-fixture.cjs');

for (const extra of ['modified', 'staged', 'untracked']) {
  test(`a recorded half removed tree with ${extra} work besides the deletions is kept`, async t => {
    const r = rig(t); r.order(); const target = r.tree('app1-half'); record(r, target); strip(target, ['anchor']);
    if (extra === 'modified') fs.writeFileSync(path.join(target, 'desktop', 'anchor'), 'edited');
    if (extra === 'staged') git(target, 'rm', '-q', '--cached', 'desktop/anchor');
    if (extra === 'untracked') fs.writeFileSync(path.join(target, 'notes.txt'), 'mine');
    const result = await r.sweep.sweep({ source: 'manual' });
    assert.equal(result.rows.find(row => row.path === target).reason, 'dirty');
    assert.equal(fs.existsSync(target), true);
  });
}

test('an unreadable recovery list makes no tree count as half removed and does not stop the sweep', async t => {
  const r = rig(t); r.order(); const target = r.tree('app1-half'); strip(target);
  fs.mkdirSync(r.sweep.recoveryFile);
  assert.equal((await r.row(target)).reason, 'dirty');
  if (process.platform === 'win32') return;
  fs.rmdirSync(r.sweep.recoveryFile);
  record(r, target); fs.chmodSync(r.sweep.recoveryFile, 0o200);
  const clean = r.tree('app1-clean');
  const result = await r.sweep.sweep({ source: 'manual' });
  assert.equal(result.rows.find(row => row.path === target).reason, 'dirty'); assert.equal(fs.existsSync(target), true);
  assert.equal(result.removed, 1); assert.equal(fs.existsSync(clean), false);
});

test('unreadable recovery lines are skipped one by one', async t => {
  const r = rig(t); r.order(); const good = r.tree('app1-good'); const partial = r.tree('app1-partial');
  fs.writeFileSync(r.sweep.recoveryFile, ['{"path":', 'not json', 'null', JSON.stringify({ path: partial }),
    JSON.stringify({ path: partial, head: 42 }), ''].join('\n'));
  record(r, good); strip(good); strip(partial);
  const result = await r.sweep.sweep({ source: 'manual' });
  assert.equal(fs.existsSync(good), false);
  assert.equal(result.rows.find(row => row.path === partial).reason, 'dirty'); assert.equal(fs.existsSync(partial), true);
});

for (const gate of ['not_pushed', 'in_use', 'locked', 'not_landed', 'too_recent']) {
  test(`finishing a half removed tree still stops at ${gate}`, async t => {
    const r = rig(t); const order = r.order(); const target = r.tree('app1-half');
    if (gate === 'not_pushed') { fs.writeFileSync(path.join(target, 'extra'), 'x'); git(target, 'add', 'extra'); git(target, 'commit', '-qm', 'local'); }
    record(r, target); strip(target);
    if (gate === 'in_use') r.sweep.activeDirectories = async () => [target];
    if (gate === 'locked') git(r.repo, 'worktree', 'lock', target);
    if (gate === 'not_landed') order.status = 'in_progress';
    if (gate === 'too_recent') order.updated_at = new Date(r.sweep.now() - 3600000).toISOString().slice(0, 19).replace('T', ' ');
    const result = await r.sweep.sweep({ source: gate === 'too_recent' ? 'daily' : 'manual' });
    assert.equal(result.rows.find(row => row.path === target).reason, gate);
    assert.equal(fs.existsSync(target), true); assert.equal(registered(r, target), true);
  });
}

