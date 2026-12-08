const { ROOT, SERVER_CLI, assert, cleanEnv, collect, failureFile, fs, path, spawn, startServer, temporaryRoot, test, waitFor, writeConfig } = require('./server-cli-helpers.cjs');


test('fresh incomplete startup claims are preserved while crash leftovers recover', async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  const claimFile = path.join(dataDir, '.server-starting.json');
  const runtimeFile = path.join(dataDir, 'server.json');
  writeConfig(dataDir, {
    host: '127.0.0.1', port: 0, tokenFile: path.join(dataDir, 'auth.json'),
  });
  fs.writeFileSync(claimFile, '', { mode: 0o600 });
  const previousFailure = '{"old":"incomplete-startup"}\n';
  fs.writeFileSync(failureFile(dataDir), previousFailure);

  const child = spawn(process.execPath, [SERVER_CLI, 'run', '--data-dir', dataDir], {
    cwd: ROOT,
    env: cleanEnv(home),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const observed = collect(child);
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGTERM');
    return observed.closed;
  });
  await waitFor(() => {
    if (child.exitCode !== null) return true;
    try { return JSON.parse(fs.readFileSync(runtimeFile, 'utf8')).pid === child.pid; } catch { return false; }
  }, child, observed.output);
  if (child.exitCode === null) child.kill('SIGTERM');
  const refused = await observed.closed;
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /启动锁尚未完成/);
  assert.equal(fs.existsSync(claimFile), true);
  assert.equal(fs.readFileSync(failureFile(dataDir), 'utf8'), previousFailure);

  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(claimFile, old, old);
  const recovered = await startServer(t, home, dataDir);
  assert.equal(recovered.runtime.pid, recovered.child.pid);
  const recoveredExit = await recovered.stop();
  assert.equal(recoveredExit.code, 0, recoveredExit.stderr);

  fs.writeFileSync(claimFile, `${JSON.stringify({
    pid: 2147483647,
    startedAt: '2000-01-01T00:00:00.000Z',
    owner: 'dead-owner',
  })}\n`, { mode: 0o600 });
  fs.linkSync(
    claimFile,
    path.join(dataDir, '.server-starting.json.owner-2147483647-dead-owner.tmp'),
  );
  fs.linkSync(
    claimFile,
    path.join(dataDir, '.server-starting.json.reclaim-2147483647-dead-reclaimer'),
  );
  const recoveredPublished = await startServer(t, home, dataDir);
  assert.equal(recoveredPublished.runtime.pid, recoveredPublished.child.pid);
  assert.deepEqual(
    fs.readdirSync(dataDir).filter(name => name.startsWith('.server-starting.json.')),
    [],
  );
});