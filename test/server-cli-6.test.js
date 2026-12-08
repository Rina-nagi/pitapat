const { assert, fs, path, runToExit, startServer, temporaryRoot, test, writeConfig } = require('./server-cli-helpers.cjs');


test('run without data-dir uses the isolated home default', async (t) => {
  const { home } = temporaryRoot(t);
  const server = await startServer(t, home, null);
  const expected = path.join(home, '.config', 'mousecrew');
  assert.equal(server.runtime.dataDir, expected);
  assert.ok(fs.existsSync(path.join(expected, 'config.json')));
  assert.ok(fs.existsSync(path.join(expected, 'agents.json')));
  assert.ok(fs.existsSync(path.join(expected, 'auth.json')));
  await server.stop();
});

test('run rejects unsafe token permissions without changing an existing config or exposing the token', { skip: process.platform === 'win32' ? 'server-token validateTokenFile使用Windows ACL，0644模拟仅POSIX；Windows反例另测' : false }, async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  const tokenFile = path.join(dataDir, 'auth.json');
  const configText = writeConfig(dataDir, { host: '127.0.0.1', port: 0, tokenFile });
  const secret = 'must-not-appear-in-output';
  fs.writeFileSync(tokenFile, JSON.stringify({ token: secret }), { mode: 0o644 });

  const result = await runToExit(home, ['run', '--data-dir', dataDir]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, new RegExp(tokenFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(result.stderr, /chmod 600/);
  assert.equal(result.stderr.includes(secret), false);
  assert.equal(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'), configText);
  assert.equal(fs.existsSync(path.join(dataDir, 'server.json')), false);
});

test('run reports malformed token files without exposing their contents', async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  const tokenFile = path.join(dataDir, 'auth.json');
  writeConfig(dataDir, { host: '127.0.0.1', port: 0, tokenFile });
  const fakeToken = 'F4K3';
  fs.writeFileSync(tokenFile, `{"token":${fakeToken}}`, { mode: 0o600 });

  const result = await runToExit(home, ['run', '--data-dir', dataDir]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /令牌文件/);
  assert.match(result.stderr, /内容格式错误或缺少 token 字段/);
  assert.equal(result.stderr.includes(fakeToken), false);
  assert.doesNotMatch(result.stderr, /chmod 600/);
  assert.equal(fs.existsSync(path.join(dataDir, 'server.json')), false);
});