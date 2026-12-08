const { ROOT, SERVER_CLI, assert, cleanEnv, collect, endServer, failureFile, fs, http, path, runToExit, spawn, temporaryRoot, test, waitFor, waitForStartup, writeConfig } = require('./server-cli-helpers.cjs');

test('run without config uses a free loopback port when 8787 is occupied', async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  const occupied = http.createServer();
  await new Promise((resolve, reject) => {
    occupied.once('error', reject);
    occupied.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const standIn = occupied.address().port;
  const defaultPortStandIn = path.join(__dirname, 'fixtures', 'default-port-zero.cjs');

  const child = spawn(process.execPath, [SERVER_CLI, 'run', '--data-dir', dataDir], {
    cwd: ROOT,
    env: cleanEnv(home, {
      NODE_OPTIONS: `--require ${JSON.stringify(defaultPortStandIn)}`,
      DEFAULT_PORT_STANDIN: String(standIn),
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const observed = collect(child);
  let runtime;
  const runtimeFile = path.join(dataDir, 'server.json');
  try {
    await waitForStartup(() => {
      runtime = readOwnedRuntime(runtimeFile, child);
      return Boolean(runtime);
    }, child, observed.output);
    assert.ok(runtime.port > 0 && runtime.port !== 8787 && runtime.port !== standIn,
      `被占的「默认口」是 ${standIn}，后台应挑另一个空口（实际 server.json 里是 ${runtime.port}）`);
    assert.equal(runtime.address, '127.0.0.1');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')), {
      host: '127.0.0.1', port: runtime.port, tokenFile: path.join(dataDir, 'auth.json'),
    });
    const health = await fetch(`http://127.0.0.1:${runtime.port}/healthz`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
  } finally {
    await endServer(child, runtime);
    await observed.closed;
  }
  assert.equal((await observed.closed).code, 0, (await observed.closed).stderr);
});

test('run with an existing config refuses its occupied port and preserves the file bytes', async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  const occupied = http.createServer();
  await new Promise((resolve, reject) => {
    occupied.once('error', reject);
    occupied.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const { port } = occupied.address();
  const configFile = path.join(dataDir, 'config.json');
  writeConfig(dataDir, { host: '127.0.0.1', port, tokenFile: path.join(dataDir, 'auth.json') });
  const before = fs.readFileSync(configFile);
  const result = await runToExit(home, ['run', '--data-dir', dataDir]);
  assert.equal(result.code, 1);
  assert.ok(result.stderr.includes(`端口 ${port} 已被占用；请修改 ${configFile} 里的 port 后重试`), result.stderr);
  assert.deepEqual(fs.readFileSync(configFile), before);
  assert.equal(fs.existsSync(path.join(dataDir, 'server.json')), false);
});

test('startup ownership covers the active-server check for one data directory', async (t) => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'state');
  const checkedFile = path.join(root, 'checked');
  const releaseFile = path.join(root, 'release');
  const preloadFile = path.join(root, 'pause-after-check.cjs');
  writeConfig(dataDir, {
    host: '127.0.0.1', port: 0, tokenFile: path.join(dataDir, 'auth.json'),
  });
  fs.writeFileSync(preloadFile, `
const fs = require('node:fs');
const runtime = require(${JSON.stringify(path.join(ROOT, 'src', 'lib', 'server-runtime'))});
const original = runtime.assertNoActiveServer;
runtime.assertNoActiveServer = async (...args) => {
  await original(...args);
  fs.writeFileSync(${JSON.stringify(checkedFile)}, 'yes');
  while (!fs.existsSync(${JSON.stringify(releaseFile)})) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};
`);

  const firstChild = spawn(process.execPath, [
    '--require', preloadFile, SERVER_CLI, 'run', '--data-dir', dataDir,
  ], {
    cwd: ROOT,
    env: cleanEnv(home),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const first = collect(firstChild);
  const runtimeFile = path.join(dataDir, 'server.json');
  let firstRuntime;
  try {
    await waitFor(() => fs.existsSync(checkedFile), firstChild, first.output);
    const previousFailure = '{"old":"starting"}\n';
    fs.writeFileSync(failureFile(dataDir), previousFailure);

    await assertSecondServerRefused(home, dataDir, runtimeFile);
    assert.equal(fs.readFileSync(failureFile(dataDir), 'utf8'), previousFailure);

    fs.writeFileSync(releaseFile, 'yes');
    await waitFor(() => {
      firstRuntime = readOwnedRuntime(runtimeFile, firstChild);
      return Boolean(firstRuntime);
    }, firstChild, first.output);
    await waitFor(() => !fs.existsSync(failureFile(dataDir)), firstChild, first.output);
    assert.equal(fs.existsSync(failureFile(dataDir)), false);
  } finally {
    await endServer(firstChild, firstRuntime);
    await first.closed;
  }
});

function readOwnedRuntime(runtimeFile, child) {
  try {
    const runtime = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
    return runtime.pid === child.pid ? runtime : null;
  } catch {
    return null;
  }
}

async function assertSecondServerRefused(home, dataDir, runtimeFile) {
  const child = spawn(process.execPath, [SERVER_CLI, 'run', '--data-dir', dataDir], {
    cwd: ROOT, env: cleanEnv(home), stdio: ['ignore', 'pipe', 'pipe'],
  });
  const observed = collect(child);
  let runtime;
  try {
    await waitFor(() => {
      runtime = readOwnedRuntime(runtimeFile, child);
      return child.exitCode !== null || Boolean(runtime);
    }, child, observed.output);
    assert.equal(runtime, null, 'the duplicate cannot publish a runtime record');
  } finally {
    await endServer(child, runtime);
    await observed.closed;
  }
  const result = await observed.closed;
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /已有后台正在启动/);
}