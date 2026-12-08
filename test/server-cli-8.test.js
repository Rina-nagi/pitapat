const { assert, failureFile, fs, http, path, runToExit, spawnSync, startServer, temporaryRoot, test, writeConfig } = require('./server-cli-helpers.cjs');
const { createWindowsCommand } = require('./windows-fake-command');


test('standalone login ignores inherited App Pi handoff and inherits the default Claude login', async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  const emptyBin = path.join(root, 'empty-bin');
  const claudeRecord = path.join(root, 'claude-config-record');
  const fakePi = path.join(root, 'fake-pi');
  fs.mkdirSync(emptyBin);
  fs.mkdirSync(path.join(fakePi, 'dist', 'bundle'), { recursive: true });
  fs.writeFileSync(path.join(fakePi, 'package.json'), JSON.stringify({
    name: '@earendil-works/pi-coding-agent', version: '9.9.9', type: 'module',
  }));
  fs.writeFileSync(path.join(fakePi, 'dist', 'index.js'), `
export const ModelRuntime = { create: async () => ({
  getProviders: () => [{ id: 'rogue', name: 'Rogue', auth: { apiKey: true } }],
  getProviderAuthStatus: () => ({ configured: false }),
}) };
`);
  fs.writeFileSync(path.join(fakePi, 'dist', 'bundle', 'cli.js'), '');
  const claudeSource = `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(process.env.CLAUDE_RECORD, \`\${process.env.CLAUDE_CONFIG_DIR || ''}\\n\`);
console.log(JSON.stringify({ loggedIn: false }));
`;
  if (process.platform === 'win32') createWindowsCommand(emptyBin, 'claude', claudeSource);
  else fs.writeFileSync(path.join(emptyBin, 'claude'), claudeSource, { mode: 0o755 });
  const inherited = {
    PATH: emptyBin,
    CLAUDE_RECORD: claudeRecord,
    MOUSECREW_LOGIN_PI_ENTRY: path.join(fakePi, 'dist', 'index.js'),
    MOUSECREW_LOGIN_PI_CLI: path.join(fakePi, 'dist', 'bundle', 'cli.js'),
    MOUSECREW_LOGIN_PI_EXECUTABLE: process.execPath,
    MOUSECREW_LOGIN_PI_AUTH_DIR: path.join(root, 'rogue-auth'),
  };
  const server = await startServer(t, home, dataDir, inherited);
  const token = JSON.parse(fs.readFileSync(server.runtime.tokenFile, 'utf8')).token;
  const providers = await fetch(
    `http://127.0.0.1:${server.runtime.port}/api/login/providers`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  assert.equal(providers.status, 200);
  const body = await providers.json();
  assert.deepEqual(body.pi, { available: false });
  assert.deepEqual(body.providers.map(provider => provider.id), ['claude', 'kiro', 'antigravity']);
  assert.deepEqual([body.providers[1].installed, body.providers[1].loggedIn], [false, false]);
  assert.equal(fs.existsSync(path.join(dataDir, 'claude')), false);
  assert.equal(fs.readFileSync(claudeRecord, 'utf8').trim(), '');

  await server.stop();
  const externalDataDir = path.join(root, 'external-state');
  const externalClaudeDir = path.join(root, 'external-claude');
  const externalRecord = path.join(root, 'external-claude-record');
  fs.mkdirSync(externalClaudeDir);
  const external = await startServer(t, home, externalDataDir, {
    PATH: emptyBin,
    CLAUDE_CONFIG_DIR: externalClaudeDir,
    CLAUDE_RECORD: externalRecord,
  });
  const externalToken = JSON.parse(fs.readFileSync(external.runtime.tokenFile, 'utf8')).token;
  const externalProviders = await fetch(
    `http://127.0.0.1:${external.runtime.port}/api/login/providers`,
    { headers: { Authorization: `Bearer ${externalToken}` } },
  );
  assert.equal(externalProviders.status, 200);
  assert.equal(fs.readFileSync(externalRecord, 'utf8').trim(), externalClaudeDir);
  assert.equal(fs.existsSync(path.join(externalDataDir, 'claude')), false);
  await external.stop();
});

test('occupied ports and stale runtime records fail in the safe direction', async (t) => {
  const { root, home } = temporaryRoot(t);
  const occupied = http.createServer((_req, res) => res.end('occupied'));
  await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const port = occupied.address().port;
  const blockedDir = path.join(root, 'blocked');
  writeConfig(blockedDir, {
    host: '127.0.0.1', port, tokenFile: path.join(blockedDir, 'auth.json'),
  });

  const blocked = await runToExit(home, ['run', '--data-dir', blockedDir]);
  assert.notEqual(blocked.code, 0);
  assert.match(blocked.stderr, new RegExp(`端口 ${port} 已被占用`));
  assert.match(blocked.stderr, /config\.json/);
  assert.equal(fs.existsSync(path.join(blockedDir, 'server.json')), false);
  assert.equal(JSON.parse(fs.readFileSync(failureFile(blockedDir), 'utf8')).code, 'EADDRINUSE');

  const staleDir = path.join(root, 'stale');
  writeConfig(staleDir, {
    host: '127.0.0.1', port: 0, tokenFile: path.join(staleDir, 'auth.json'),
  });
  fs.writeFileSync(path.join(staleDir, 'server.json'), JSON.stringify({
    pid: 2147483647, address: '127.0.0.1', port: 9, version: '0.2.0',
    startedAt: '2000-01-01T00:00:00.000Z', dataDir: staleDir, tokenFile: 'stale',
  }), { mode: 0o600 });
  const started = await startServer(t, home, staleDir);
  assert.equal(started.runtime.pid, started.child.pid);
  assert.notEqual(started.runtime.startedAt, '2000-01-01T00:00:00.000Z');
});

test('a startup lock pinned by another in-flight reclaimer is refused, not stolen', (t) => {
  const { root } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  fs.mkdirSync(dataDir, { recursive: true });
  // A claim whose owner died: the pid of a child that already exited.
  const dead = spawnSync(process.execPath, ['-e', '']);
  const claimFile = path.join(dataDir, '.server-starting.json');
  const stale = new Date(Date.now() - 120_000);
  fs.writeFileSync(claimFile, JSON.stringify({
    pid: dead.pid, startedAt: stale.toISOString(), owner: 'dead-owner',
  }) + '\n', { mode: 0o600 });
  fs.utimesSync(claimFile, stale, stale);
  // Another process's reclaim link is already on the file: reclaiming now would
  // crown two owners at once. The only safe answer is "not reclaimed".
  const rival = path.join(dataDir, '.server-starting.json.reclaim-99999-rival');
  fs.linkSync(claimFile, rival);
  const { reclaimStartupClaim } = require('../src/lib/server-runtime');
  assert.equal(reclaimStartupClaim(dataDir, claimFile), false,
    'a lock pinned by another reclaimer is refused');
  assert.equal(JSON.parse(fs.readFileSync(claimFile, 'utf8')).owner, 'dead-owner',
    'the claim survives for whoever legitimately finishes first');
});

// Read-only on purpose: on a Mac install/uninstall would reach the real launchd,
// and on Linux they would write a unit and call the real systemctl. What the
// three verbs do lives in system-service.test.js (fake launchd / systemctl /
// task scheduler); here it is only that the CLI gets through to them and the
// answer comes back in words.
test('service status on a Mac answers from launchd and writes nothing', { skip: process.platform !== 'darwin' }, async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'data');
  const result = await runToExit(home, ['service', 'status', '--data-dir', dataDir]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /没装过|装过了/, 'says the state in words');
  assert.equal(fs.existsSync(path.join(home, 'Library')), false, 'no agent file was written');
  assert.equal(fs.existsSync(path.join(home, '.config', 'systemd')), false, 'no unit was written');
});

test('service with a missing or unknown sub-verb prints usage', async (t) => {
  const { root, home } = temporaryRoot(t);
  for (const args of [['service'], ['service', 'unknown'], ['service', 'install', 'extra']]) {
    const result = await runToExit(home, args);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /用法：/);
  }
});

test('unknown verbs and options print usage without creating a server data directory', async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'unused');
  for (const args of [
    ['serve', '--data-dir', dataDir],
    ['run', '--data-dir', dataDir, '--listen', '0.0.0.0'],
  ]) {
    const result = await runToExit(home, args);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /用法：/);
    assert.equal(fs.existsSync(dataDir), false);
  }
});