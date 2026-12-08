const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
require('./clean-caller-env');
const { failureFile } = require('../src/lib/start-failure');
const assertPrivateFile = require('./assert-private-file');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');
const { cleanEnv, temporaryRoot, collect, waitForStartup, startupContext, startServer, runToExit, writeConfig } = require('./server-cli-fixture.cjs');

const ROOT = path.join(__dirname, '..');
const SERVER_CLI = path.join(ROOT, 'bin', 'mousecrew-server.js');
const windowsPrivateOnly = process.platform === 'win32' ? false : 'src/server.js:431 runStandalone与server-token.js的win32分支使用Windows私密目录机制';

function windowsEnv(home) {
  return {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TEMP: process.env.TEMP, TMP: process.env.TMP,
  };
}

test('Windows real CLI provisions a missing directory below Users and restarts with 200 and 401', { skip: windowsPrivateOnly, timeout: 120000 }, async t => {
  const { root, home } = temporaryRoot(t);
  const fixture = new WindowsAclFixture();
  const parent = path.join(root, 'public-parent');
  fs.mkdirSync(parent);
  fixture.grantRead(parent, 'S-1-5-32-545');
  const parentBefore = fixture.read(parent).sddl;
  const dataDir = path.join(parent, 'new-data');
  assert.equal(fs.existsSync(dataDir), false);
  const metricsFile = path.join(root, 'first-metrics.jsonl');
  const observer = path.join(__dirname, 'fixtures/private-file/observe-process.cjs');
  // 这条要证明的就是「目录不存在时 CLI 自己建好」，所以不能先把目录建出来放配置；而 CLI 在这条
  // 路上会去绑整台机器共用的默认端口 8787，同时跑的别的测试、本机的后台都可能在用它，测试不去占。
  // 下面这份 fixture 把这次起的「绑 8787」换成「绑 0」：产品不改、config.json 照旧写 8787。
  const defaultPortZero = path.join(__dirname, 'fixtures', 'default-port-zero.cjs');
  const environment = {
    ...windowsEnv(home),
    NODE_OPTIONS: `--require ${JSON.stringify(defaultPortZero)} --require ${JSON.stringify(observer)}`,
    CHECK_PRIVATE_ACL_METRICS: metricsFile,
  };
  const start = performance.now();
  const child = spawn(process.execPath, [SERVER_CLI, 'run', '--data-dir', dataDir], {
    cwd: ROOT, env: cleanEnv(home, environment), stdio: ['ignore', 'pipe', 'pipe'],
  });
  const observed = collect(child);
  try {
    const runtimeFile = path.join(dataDir, 'server.json');
    await waitForStartup(() => {
      try { return JSON.parse(fs.readFileSync(runtimeFile, 'utf8')).pid === child.pid; } catch { return false; }
    }, child, observed.output, { describe: () => startupContext(dataDir) });
    const milliseconds = performance.now() - start;
    const runtime = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
    assert.ok(runtime.port > 0 && runtime.port !== 8787,
      `首起必须绑在空端口上（实际 server.json 里是 ${runtime.port}）：预加载失效就会又绑回 8787`);
    const calls = () => fs.readFileSync(metricsFile, 'utf8').trim().split('\n').map(JSON.parse);
    t.diagnostic(`Windows standalone child environment ${fs.readFileSync(`${metricsFile}.environment.json`, 'utf8')}`);
    t.diagnostic(`Windows standalone first startup ${JSON.stringify({ milliseconds, calls: calls() })}`);
    const request = authorization => new Promise((resolve, reject) => {
      const outgoing = http.get(`http://127.0.0.1:${runtime.port}/api/orders?limit=1`, { headers: { authorization }, timeout: 5000 }, response => {
        let body = '';
        response.on('data', chunk => { body += chunk; });
        response.on('end', () => resolve({
          status: response.statusCode, body,
          statusLine: `HTTP/${response.httpVersion} ${response.statusCode} ${response.statusMessage}`,
          route: `${outgoing.method} ${outgoing.path}`,
        }));
      });
      outgoing.on('error', reject);
      outgoing.on('timeout', () => outgoing.destroy(new Error('protected request timeout')));
    });
    const tokenFile = path.join(dataDir, 'auth.json');
    const token = JSON.parse(fs.readFileSync(tokenFile, 'utf8')).token;
    const before = calls().length;
    const requestStart = performance.now();
    const accepted = await request(`Bearer ${token}`);
    const requestMilliseconds = performance.now() - requestStart;
    assert.equal(accepted.status, 200);
    t.diagnostic(`pid=${runtime.pid} ${accepted.statusLine} ${accepted.route}`);
    t.diagnostic(`Windows first protected request ${JSON.stringify({ milliseconds: requestMilliseconds, powershell: calls().length - before })}`);
    const refused = await request('Bearer incorrect-fixture');
    assert.equal(refused.status, 401);
    assert.deepEqual(JSON.parse(refused.body), { error: 'unauthorized' });
    t.diagnostic(`pid=${runtime.pid} ${refused.statusLine} ${refused.route}`);
    const logText = fs.readFileSync(runtime.logFile, 'utf8');
    const refusal = logText.trim().split('\n').map(JSON.parse).find(row => row.kind === 'auth' && row.text.includes('401'));
    assert.ok(refusal, 'same backend persisted its auth refusal');
    assert.equal(logText.includes(token), false);
    t.diagnostic(`server-log.jsonl ${JSON.stringify(refusal)}`);
    const acl = fixture.read(dataDir);
    assert.equal(acl.protected, true);
    assert.deepEqual(acl.rules.map(rule => rule.sid).sort(), [acl.currentSid, 'S-1-5-18', 'S-1-5-32-544'].sort());
    assert.ok(acl.rules.every(rule => rule.mask === 2032127 && rule.type === 'Allow' && rule.inheritance === 'ContainerInherit, ObjectInherit'));
    assertPrivateFile(tokenFile);
    assert.equal(fixture.read(parent).sddl, parentBefore);
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await observed.closed;
  }
  const secondMetrics = path.join(root, 'second-metrics.jsonl');
  const secondStart = performance.now();
  const second = await startServer(t, home, dataDir, { ...environment, CHECK_PRIVATE_ACL_METRICS: secondMetrics });
  assert.ok(second.runtime.port > 0 && second.runtime.port !== 8787,
    `重启也得绑在空端口上（实际 server.json 里是 ${second.runtime.port}）：预加载失效就会又绑回 8787`);
  t.diagnostic(`Windows standalone second startup ${JSON.stringify({ milliseconds: performance.now() - secondStart, calls: fs.readFileSync(secondMetrics, 'utf8').trim().split('\n').map(JSON.parse) })}`);
  assert.equal(second.runtime.pid, second.child.pid);
  await second.stop();
});

test('Windows existing public parent does not reject an already private token', { skip: windowsPrivateOnly }, async t => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'public-with-private-file');
  const tokenFile = path.join(dataDir, 'auth.json');
  writeConfig(dataDir, { host: '127.0.0.1', port: 0, tokenFile });
  const fixture = new WindowsAclFixture();
  fixture.grantRead(dataDir, 'S-1-5-32-545');
  fs.writeFileSync(tokenFile, '{"token":"private-file-fixture"}');
  fixture.protectFile(tokenFile);
  const before = fixture.read(dataDir).sddl;
  const running = await startServer(t, home, dataDir, windowsEnv(home));
  try {
    const response = await fetch(`http://127.0.0.1:${running.runtime.port}/api/orders?limit=1`, { headers: { authorization: 'Bearer private-file-fixture' } });
    assert.equal(response.status, 200);
    assert.equal(fixture.read(dataDir).sddl, before);
  } finally { await running.stop(); }
});

test('Windows unsafe existing token records failure and the printed regeneration repair works', { skip: windowsPrivateOnly }, async t => {
  const { root, home } = temporaryRoot(t);
  const dataDir = path.join(root, 'token-repair');
  const tokenFile = path.join(dataDir, 'auth.json');
  writeConfig(dataDir, { host: '127.0.0.1', port: 0, tokenFile });
  const key = 'repair-permission-fixture';
  fs.writeFileSync(tokenFile, JSON.stringify({ token: key }), { mode: 0o600 });
  new WindowsAclFixture().grantRead(tokenFile, 'S-1-5-32-545');
  const failed = await runToExit(home, ['run', '--data-dir', dataDir], windowsEnv(home));
  assert.notEqual(failed.code, 0);
  assert.match(failed.stderr, /别的普通用户/);
  assert.match(failed.stderr, /关闭 App\/后台，删除该文件后重新启动/);
  const failure = fs.readFileSync(failureFile(dataDir), 'utf8');
  assert.match(failure, /别的普通用户/);
  assert.equal(`${failed.stdout}${failed.stderr}${failure}`.includes(key), false);
  fs.unlinkSync(tokenFile);
  const repaired = await startServer(t, home, dataDir, windowsEnv(home));
  try {
    const fresh = JSON.parse(fs.readFileSync(tokenFile, 'utf8')).token;
    const response = await fetch(`http://127.0.0.1:${repaired.runtime.port}/api/orders?limit=1`, { headers: { authorization: `Bearer ${fresh}` } });
    assert.equal(response.status, 200);
    assertPrivateFile(tokenFile);
  } finally { await repaired.stop(); }
  const unknown = await runToExit(home, ['run', '--data-dir', dataDir], { ...windowsEnv(home), SystemRoot: path.join(root, 'missing-system-root') });
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr, /判不出来/);
  assert.match(fs.readFileSync(failureFile(dataDir), 'utf8'), /判不出来/);
});
