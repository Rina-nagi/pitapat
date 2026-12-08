const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const repo = path.resolve(__dirname, '..');
const listPath = path.join(repo, 'scripts/windows-check/known-reds.json');

function git(args) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('known-reds list keys are tracked test files with a why and a fix, and follow renames', () => {
  assert.ok(fs.existsSync(listPath), 'scripts/windows-check/known-reds.json must exist');
  const list = JSON.parse(fs.readFileSync(listPath, 'utf8'));
  assert.ok(Object.keys(list).length > 0, 'the list must not be empty');
  const tracked = new Set(git(['ls-files', 'test', 'desktop/renderer/test']).split('\n').filter(Boolean));
  const trackedAll = new Set(git(['ls-files']).split('\n').filter(Boolean));
  for (const [key, entry] of Object.entries(list)) {
    assert.ok(!key.includes('\\'), `${key}: use forward slashes`);
    assert.ok(!key.endsWith('/'), `${key}: keys are files, not directories`);
    assert.ok(key.startsWith('test/') || key.startsWith('desktop/renderer/test/'),
      `${key}: keys must live below test/ or desktop/renderer/test/`);
    assert.ok(tracked.has(key),
      `${key}: not a git-tracked test file — the file was renamed, split or deleted without updating the list`);
    assert.ok(trackedAll.has(key), `${key}: not tracked by git at all`);
    assert.equal(typeof entry.why, 'string', `${key}: why must be a string`);
    assert.ok(entry.why.trim().length > 0, `${key}: why must not be empty`);
    assert.equal(typeof entry.fix, 'string', `${key}: fix must be a string`);
    assert.ok(entry.fix.trim().length > 0, `${key}: fix must not be empty`);
  }
});
