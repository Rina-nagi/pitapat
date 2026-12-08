const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { git, NOW } = require('./worktree-sweep-rig');
const { unassigned, headFile, DAY, OLD } = require('./worktree-sweep-unassigned-fixture.cjs');

for (const gate of ['head_recent', 'commit_recent', 'tracked', 'untracked', 'not_pushed', 'no_remote', 'in_use', 'collect']) {
  test(`unassigned tree with every other gate satisfied is kept at ${gate}`, async t => {
    const r = unassigned(t, 'unassigned-delivery', 'worker'); const { target } = r;
    const expected = { head_recent: 'recent_activity', commit_recent: 'recent_activity', tracked: 'dirty',
      untracked: 'dirty', not_pushed: 'not_pushed', no_remote: 'no_remote', in_use: 'in_use', collect: 'no_order' };
    assert.equal((await r.row(target)).action, 'remove', 'the unchanged tree is eligible');
    if (gate === 'head_recent') fs.utimesSync(headFile(target), (NOW - DAY) / 1000, (NOW - DAY) / 1000);
    if (['commit_recent', 'not_pushed'].includes(gate)) {
      const date = new Date(gate === 'commit_recent' ? NOW - DAY : OLD).toISOString();
      git(target, 'commit', '--allow-empty', '-m', 'another commit', { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date });
      if (gate === 'commit_recent') git(target, 'push', 'origin', 'HEAD:refs/heads/recent');
      fs.utimesSync(headFile(target), OLD / 1000, OLD / 1000);
    }
    if (gate === 'tracked') fs.writeFileSync(path.join(target, 'anchor'), 'changed');
    if (gate === 'untracked') fs.writeFileSync(path.join(target, 'notes'), 'mine');
    if (gate === 'no_remote') git(r.repo, 'remote', 'remove', 'origin');
    if (gate === 'in_use') r.sweep.activeDirectories = async () => [path.join(target, 'desktop')];
    const options = gate === 'collect' ? { source: 'collect', orderIds: ['APP-001'] } : { source: 'manual' };
    const result = await r.sweep.sweep(options);
    const row = result.rows.find(item => item.path === target);
    assert.equal(row.action, 'keep'); assert.equal(row.reason, expected[gate]);
    if (row.reason === 'recent_activity') assert.equal(row.why, '3 天内动过');
    assert.equal(result.removed, 0); assert.equal(fs.existsSync(target), true);
    assert.equal(fs.existsSync(r.sweep.recoveryFile), false);
    assert.equal(r.logs.some(entry => entry.text.startsWith('单已落地但有改动')), false);
    assert.match(r.logs[0].text, new RegExp(`${row.why} 1`));
  });
}

for (const [source, name, branch] of [['daily', 'unassigned-delivery', null], ['manual', 'app999', null],
  ['manual', 'plain-123', 'worker/456']]) {
  test(`eligible unassigned tree is removed and can be restored (${source}, ${name})`, async t => {
    const r = unassigned(t, name, branch); r.order();
    const { target } = r;
    const dependencies = path.join(r.root, 'dependencies'); fs.mkdirSync(dependencies);
    fs.writeFileSync(path.join(dependencies, 'keep'), 'dependency');
    for (const name of ['node_modules', 'desktop/node_modules']) fs.symlinkSync(dependencies, path.join(target, name));
    const preview = await r.row(target);
    assert.equal(preview.action, 'remove'); assert.deepEqual(preview.orders, []);
    assert.equal(fs.existsSync(r.sweep.recoveryFile), false);
    const realGit = r.sweep.git.bind(r.sweep); const removals = [];
    r.sweep.git = async (repo, ...args) => {
      if (args[0] === 'worktree' && args[1] === 'remove') {
        const record = JSON.parse(fs.readFileSync(r.sweep.recoveryFile, 'utf8'));
        assert.deepEqual(record.orders, []); assert.equal(record.head, git(target, 'rev-parse', 'HEAD').trim());
        removals.push(args);
      }
      return realGit(repo, ...args);
    };
    const result = await r.sweep.sweep({ source });
    assert.equal(result.removed, 1); assert.equal(fs.existsSync(target), false);
    assert.equal(removals.length, 1); assert.equal(removals[0].includes('--force'), false);
    const record = JSON.parse(fs.readFileSync(r.sweep.recoveryFile, 'utf8'));
    assert.equal(record.path, target); assert.equal(record.source, source); assert.deepEqual(record.orders, []);
    git(record.repo, 'worktree', 'add', record.path, record.head);
    assert.equal(fs.readFileSync(path.join(target, 'anchor'), 'utf8'), 'tracked');
    assert.equal(git(target, 'rev-parse', 'HEAD').trim(), record.head);
    assert.equal(fs.readFileSync(path.join(dependencies, 'keep'), 'utf8'), 'dependency');
  });
}
