const { CLIENT_CLI, SERVER_CLI, START_FAILURE_MAX_BYTES, assert, assertPrivateFile, cleanEnv, failureFile, fs, http, path, runToExit, spawnSync, startServer, temporaryRoot, test, waitFor, writeConfig, writeStartFailure } = require('./server-cli-helpers.cjs');

const { ensureStandaloneConfig } = require('../src/lib/standalone-config');

test('first config keeps 8787 when the default port probe can bind it', async (t) => {
  const { root } = temporaryRoot(t);
  const dataDir = path.join(root, 'defaults');
  const ports = [];
  const configFile = await ensureStandaloneConfig(dataDir, {
    probePort: async port => { ports.push(port); return port; },
  });
  assert.deepEqual(ports, [8787]);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')), {
    host: '127.0.0.1', port: 8787, tokenFile: path.join(dataDir, 'auth.json'),
  });
});

// 这条起两次后台，每次就绪等待的预算 45 秒（墙 30 + 到墙后再看 15），整条得容得下两次。
test('run provisions one data directory, serves immediately, refuses a second owner, and preserves state on restart', { timeout: 120000 }, async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  const reservation = http.createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  writeConfig(dataDir, { host: '127.0.0.1', port, tokenFile: path.join(dataDir, 'auth.json') });
  const first = await startServer(t, home, dataDir);
  const configFile = path.join(dataDir, 'config.json');
  const configBefore = fs.readFileSync(configFile);
  const config = JSON.parse(configBefore);
  const tokenFile = config.tokenFile;
  const tokenBefore = fs.readFileSync(tokenFile);
  const token = JSON.parse(tokenBefore).token;
  const tokenMtime = fs.statSync(tokenFile).mtimeMs;
  const runtimeText = fs.readFileSync(path.join(dataDir, 'server.json'), 'utf8');

  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, first.runtime.port);
  assert.equal(tokenFile, path.join(dataDir, 'auth.json'));
  assertPrivateFile(tokenFile, () => {
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  });
  assertPrivateFile(path.join(dataDir, 'server.json'), () => {
    assert.equal(fs.statSync(path.join(dataDir, 'server.json')).mode & 0o777, 0o600);
  });
  assert.equal(token.length, 64);
  assert.equal(first.runtime.pid, first.child.pid);
  assert.equal(first.runtime.address, '127.0.0.1');
  assert.equal(first.runtime.port, port);
  assert.equal(first.runtime.dataDir, dataDir);
  assert.equal(first.runtime.tokenFile, tokenFile);
  assert.equal(first.runtime.logFile, path.join(dataDir, 'data', 'server-log.jsonl'));
  assert.ok(fs.existsSync(first.runtime.logFile), 'server.json points at the logbook the server is actually writing');
  assert.equal(runtimeText.includes(token), false);
  assert.ok(fs.existsSync(path.join(dataDir, 'agents.json')));
  assert.ok(fs.existsSync(path.join(dataDir, 'data', 'mousecrew.db')));
  assert.ok(fs.existsSync(path.join(home, 'mousecrew', 'companion')));
  assert.equal(fs.existsSync(failureFile(dataDir)), false);

  const base = `http://127.0.0.1:${first.runtime.port}`;
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
  assert.equal((await fetch(`${base}/api/orders`)).status, 401);
  const list = spawnSync(process.execPath, [CLIENT_CLI, 'list'], {
    cwd: root,
    env: cleanEnv(home, { MOUSECREW_ROOT: dataDir }),
    encoding: 'utf8',
  });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /\(0 orders\)/);

  const duplicateWithoutRecord = await runToExit(home, ['run', '--data-dir', dataDir]);
  assert.notEqual(duplicateWithoutRecord.code, 0);
  assert.equal(fs.existsSync(failureFile(dataDir)), false);

  const previousFailure = '{"old":true}\n';
  fs.writeFileSync(failureFile(dataDir), previousFailure);
  const duplicate = await runToExit(home, ['run', '--data-dir', dataDir]);
  assert.notEqual(duplicate.code, 0);
  assert.match(duplicate.stderr, new RegExp(`PID ${first.child.pid}`));
  assert.equal(fs.readFileSync(failureFile(dataDir), 'utf8'), previousFailure);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);

  const firstExit = await first.stop();
  assert.equal(firstExit.code, 0, firstExit.stderr);
  assert.doesNotMatch(firstExit.stderr, /MaxListenersExceededWarning/);
  assert.equal(fs.existsSync(path.join(dataDir, 'server.json')), false);
  assert.equal(fs.readFileSync(failureFile(dataDir), 'utf8'), previousFailure);

  const second = await startServer(t, home, dataDir);
  // server.json is published before the CLI removes the old failure record; wait out that gap.
  await waitFor(() => !fs.existsSync(failureFile(dataDir)), second.child, second.output);
  assert.equal(fs.existsSync(failureFile(dataDir)), false);
  assert.deepEqual(fs.readFileSync(configFile), configBefore);
  assert.deepEqual(fs.readFileSync(tokenFile), tokenBefore);
  assert.equal(fs.statSync(tokenFile).mtimeMs, tokenMtime);
  const secondExit = await second.stop();
  assert.equal(secondExit.code, 0, secondExit.stderr);
  assert.doesNotMatch(secondExit.stderr, /MaxListenersExceededWarning/);
  assert.equal(fs.existsSync(failureFile(dataDir)), false);
});

test('start failure records are owner-only, bounded, valid JSON, and redact secret shapes', (t) => {
  const { root } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  const secret = ['sk', 'abcdefghijklmnopqrst'].join('-');
  const shortSecret = ['sk', 'a'].join('-');
  const hex = '0123456789abcdef0123456789abcdef01234567';
  const bearerDouble = 'double secret value';
  const bearerSingle = 'single secret value';
  const bearerEscaped = 'escaped secret value';
  const secretShapes = [
    secret, `tok_${hex}`, `0x${hex}`, `key${hex}`, `${hex}zz`, `${hex}_v2`,
    `Bearer "${bearerDouble}"`, `Bearer '${bearerSingle}'`,
    `Authorization: Bearer \\"${bearerEscaped}\\"`,
    `${shortSecret}\\secret-value`, `KEY_${shortSecret}`, `x${secret}`,
    '/mnt/disk-usage/x', '/home/disk-usage-with-a-very-long-name/config.json', 'xsk-a',
  ];
  const error = new Error(`failed ${secretShapes.join(' ')} ${'x'.repeat(20_000)}`);
  error.code = 'ENOSPC';
  const file = writeStartFailure(dataDir, error);
  const source = fs.readFileSync(file, 'utf8');
  const record = JSON.parse(source);

  assertPrivateFile(file, () => assert.equal(fs.statSync(file).mode & 0o777, 0o600));
  assert.ok(Buffer.byteLength(source) <= START_FAILURE_MAX_BYTES);
  assert.equal(record.code, 'ENOSPC');
  assert.match(record.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(typeof record.version, 'string');
  assert.equal(typeof record.message, 'string');
  assert.equal(typeof record.stack, 'string');
  const redacted = [record.code, record.message, record.stack].join('\n');
  for (const value of [
    secret, `x${secret}`, `KEY_${shortSecret}`, `${shortSecret}\\secret-value`,
    hex, bearerDouble, bearerSingle, bearerEscaped,
  ]) {
    assert.equal(redacted.includes(value), false, `unredacted startup failure value: ${value}`);
  }
  assert.match(record.message, /\/mnt\/disk-usage\/x/);
  assert.match(record.message, /\/home\/disk-usage-with-a-very-long-name\/config\.json/);
  assert.match(record.message, /xsk-a/);

  const oversized = new Error('配置🙂'.repeat(5_000));
  oversized.code = '错误🙂'.repeat(5_000);
  const oversizedSource = fs.readFileSync(writeStartFailure(dataDir, oversized), 'utf8');
  const oversizedRecord = JSON.parse(oversizedSource);
  assert.ok(Buffer.byteLength(oversizedSource) <= START_FAILURE_MAX_BYTES);
  assert.equal(typeof oversizedRecord.code, 'string');
  assert.equal(typeof oversizedRecord.message, 'string');
  assert.equal(typeof oversizedRecord.stack, 'string');
});

test('run records a server require failure while service and invalid commands stay independent', async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(failureFile(dataDir), '{"old":true}\n');
  const preload = path.join(root, 'fail-server-require.cjs');
  fs.writeFileSync(preload, `
const Module = require('node:module');
const original = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === '../src/server' && parent?.filename === ${JSON.stringify(SERVER_CLI)}) {
    const error = new Error('Cannot find module fake-startup-dependency');
    error.code = 'MODULE_NOT_FOUND';
    throw error;
  }
  return original.call(this, request, parent, isMain);
};
`);
  const extraEnv = { NODE_OPTIONS: `--require=${preload}` };
  const failed = await runToExit(home, ['run', '--data-dir', dataDir], extraEnv);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /Cannot find module fake-startup-dependency/);
  const recordedSource = fs.readFileSync(failureFile(dataDir), 'utf8');
  const record = JSON.parse(recordedSource);
  assert.equal(record.code, 'MODULE_NOT_FOUND');
  assert.match(record.message, /fake-startup-dependency/);

  const freshDataDir = path.join(root, 'fresh-state');
  const freshFailure = await runToExit(home, ['run', '--data-dir', freshDataDir], extraEnv);
  assert.equal(freshFailure.code, 1);
  assert.equal(JSON.parse(fs.readFileSync(failureFile(freshDataDir), 'utf8')).code, 'MODULE_NOT_FOUND');

  const service = await runToExit(home, ['service', 'status', '--data-dir', dataDir], extraEnv);
  assert.doesNotMatch(`${service.stdout}\n${service.stderr}`, /fake-startup-dependency/);
  assert.equal(fs.readFileSync(failureFile(dataDir), 'utf8'), recordedSource);
  const invalid = await runToExit(home, ['serve', '--data-dir', dataDir], extraEnv);
  assert.match(invalid.stderr, /用法：/);
  assert.equal(fs.readFileSync(failureFile(dataDir), 'utf8'), recordedSource);

  const runningDataDir = path.join(root, 'running-state');
  const running = await startServer(t, home, runningDataDir);
  const activeFailure = await runToExit(
    home, ['run', '--data-dir', runningDataDir], extraEnv,
  );
  assert.equal(activeFailure.code, 1);
  assert.equal(
    JSON.parse(fs.readFileSync(failureFile(runningDataDir), 'utf8')).code,
    'MODULE_NOT_FOUND',
  );
  assert.equal((await fetch(`http://127.0.0.1:${running.runtime.port}/healthz`)).status, 200);
  const runningExit = await running.stop();
  assert.equal(runningExit.code, 0, runningExit.stderr);
});