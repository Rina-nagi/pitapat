const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-private-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('safe answers pass assert, both ensureDirectory branches, and protectFile, recording every question', t => {
  const dir = tmpdir(t);
  const file = path.join(dir, 'token.json');
  fs.writeFileSync(file, '{}');
  const { files, calls } = createFakeWindowsPrivateFiles();
  files.assert(file);
  files.assert(file);
  assert.deepEqual(calls, [{ operation: 'read', paths: [path.resolve(file)] }], 'the second assert is answered by the cache');
  files.ensureDirectory(dir);
  assert.deepEqual(calls.at(-1), { operation: 'read', paths: [path.resolve(dir)] }, 'an existing directory is asserted');
  const created = path.join(dir, 'new-dir');
  files.ensureDirectory(created);
  assert.ok(fs.statSync(created).isDirectory(), 'a missing directory is created');
  assert.deepEqual(calls.at(-1), { operation: 'protect-directory', paths: [path.resolve(created)] });
  files.protectFile(file);
  assert.deepEqual(calls.slice(-2), [
    { operation: 'protect-file', paths: [path.resolve(file)] },
    { operation: 'read', paths: [path.resolve(file)] },
  ], 'protectFile rechecks through read');
});

test('unsafe answers make assert and a new ensureDirectory throw PRIVATE_FILE_UNSAFE', t => {
  const dir = tmpdir(t);
  const file = path.join(dir, 'token.json');
  fs.writeFileSync(file, '{}');
  const { files, calls } = createFakeWindowsPrivateFiles({ safe: false });
  assert.throws(() => files.assert(file), { code: 'PRIVATE_FILE_UNSAFE' });
  assert.throws(() => files.ensureDirectory(path.join(dir, 'new-dir')), { code: 'PRIVATE_FILE_UNSAFE' });
  assert.deepEqual(calls.map(call => call.operation), ['read', 'protect-directory']);
  assert.deepEqual(calls.map(call => call.paths[0]), [path.resolve(file), path.resolve(path.join(dir, 'new-dir'))]);
});
