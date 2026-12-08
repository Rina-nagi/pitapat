const { assert, failureFile, fs, path, perms, runToExit, temporaryRoot, test } = require('./server-cli-helpers.cjs');


test('a failed record write adds one diagnostic but preserves the original startup error', async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'not-a-directory');
  fs.writeFileSync(dataDir, 'occupied path');
  const result = await runToExit(home, ['run', '--data-dir', dataDir]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /EEXIST|ENOTDIR/);
  assert.match(result.stderr, /无法写入启动失败记录/);

  const lockedDir = path.join(root, 'locked-state');
  fs.mkdirSync(lockedDir);
  fs.writeFileSync(path.join(lockedDir, 'config.json'), '{broken');
  const previousFailure = '{"old":true}\n';
  fs.writeFileSync(failureFile(lockedDir), previousFailure);
  const locked = await perms.restrictingAsync(lockedDir, 0o500, 0o700, () => runToExit(home, ['run', '--data-dir', lockedDir]));
  assert.equal(locked.code, 1);
  assert.match(locked.stderr, /无法写入启动失败记录/);
  assert.equal(fs.readFileSync(failureFile(lockedDir), 'utf8'), previousFailure);
});

test('a malformed standalone config overwrites an old failure record and keeps the original stderr', async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  fs.mkdirSync(dataDir);
  const configSecret = 'hunter2-very-secret-value-here';
  fs.writeFileSync(path.join(dataDir, 'config.json'), `{"password": \n${configSecret},}`);
  fs.writeFileSync(failureFile(dataDir), '{"old":true}\n');

  const result = await runToExit(home, ['run', '--data-dir', dataDir]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Expected|JSON|property|Unexpected/i);
  const failureSource = fs.readFileSync(failureFile(dataDir), 'utf8');
  const record = JSON.parse(failureSource);
  assert.notEqual(record.old, true);
  assert.match(record.stack, /SyntaxError/);
  assert.match(record.stack, /\bJSON\b/);
  assert.doesNotMatch(failureSource, /hunter2|assword/);
});