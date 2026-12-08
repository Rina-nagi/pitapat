const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
  SHELL_SKIP, fixture, records, run, writeModifiedOn, cleanupAfter,
} = require('./recall-helpers');

cleanupAfter(test);

test('explicit scope stops at the file-count limit and reports the partial scan', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const scope = path.join(root, 'too-many');
  fs.mkdirSync(scope);
  for (let index = 0; index < 2001; index += 1) {
    fs.writeFileSync(path.join(scope, `${String(index).padStart(4, '0')}.txt`), 'LIMIT-PROOF\n');
  }

  const result = run(['LIMIT-PROOF', scope], records(pi));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /只搜了最新的 2000 份/);
  assert.match(result.stdout, /范围太大.*缩小/);
  assert.doesNotMatch(result.stdout, /共 2001 处命中/);
});

test('explicit scope over the file limit keeps the newest files, not the first names', t => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const { root, pi } = fixture(t);
  const scope = path.join(root, 'too-many-by-age');
  fs.mkdirSync(scope);
  for (let index = 1; index < 2000; index += 1) {
    writeModifiedOn(path.join(scope, `${String(index).padStart(4, '0')}.txt`), 'SHARED\n', 2);
  }
  writeModifiedOn(path.join(scope, '0000.txt'), 'ONLY-IN-THE-OLDEST\n', 1);
  writeModifiedOn(path.join(scope, '2000.txt'), 'ONLY-IN-THE-NEWEST\n', 3);

  const kept = run(['ONLY-IN-THE-NEWEST', scope], records(pi));
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /共 1 处命中/);
  assert.match(kept.stdout, /只搜了最新的 2000 份/);

  const dropped = run(['ONLY-IN-THE-OLDEST', scope], records(pi));
  assert.equal(dropped.status, 0, dropped.stderr);
  assert.match(dropped.stdout, /没有命中/);
  assert.match(dropped.stdout, /只搜了最新的 2000 份/);
});
