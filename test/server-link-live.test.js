const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { PassThrough } = require('node:stream');
const runLink = require('../bin/server-link');
const { temporaryRoot, startServer, writeConfig } = require('./server-cli-fixture.cjs');
const { commandEnvironment, cli } = require('./server-link-process.cjs');

function configureBackend(root) {
  const dir = path.join(root.root, 'data');
  const workDir = path.join(root.root, 'empty-workspace');
  fs.mkdirSync(workDir);
  writeConfig(dir, { host: '127.0.0.1', port: 0, tokenFile: path.join(dir, 'auth.json') });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ agents: [],
    workspaces: [{ id: 'headless-fixture', displayName: 'Headless fixture', workDir }] }));
  return dir;
}

function workspaceNames(home) {
  const root = path.join(home, 'mousecrew');
  const names = [];
  function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      names.push(path.relative(root, file));
      if (entry.isDirectory()) walk(file);
    }
  }
  if (fs.existsSync(root)) walk(root);
  return names.sort();
}

function pipeBytes(server) {
  const { stdout, stderr } = server.output();
  return Buffer.byteLength(stdout) + Buffer.byteLength(stderr);
}

async function until(predicate, milliseconds = 40_000) {
  const deadline = Date.now() + milliseconds;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('live link condition timed out');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function archiveMoveErrors(text) {
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(row => row.kind === 'archive-move' && ['warn', 'error'].includes(row.level));
}

async function api(server, route, body) {
  const token = JSON.parse(fs.readFileSync(server.runtime.tokenFile, 'utf8')).token;
  const response = await fetch(`http://127.0.0.1:${server.runtime.port}${route}`, {
    method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal(response.status, 200, 'real backend API refused');
  return response.json();
}

test('real A/B backends: stdin link, manual restart, authoritative history, offline leave and nonblocking managed wait', {
  timeout: 90_000,
  skip: process.platform === 'win32' && 'Mac/Linux live scenario; Windows production CLI and service owners have separate tests',
}, async t => {
  const started = Date.now();
  const a = temporaryRoot(t), b = temporaryRoot(t);
  const aDir = configureBackend(a), bDir = configureBackend(b);
  const env = home => ({ ...commandEnvironment(home),
    NODE_OPTIONS: `--require=${JSON.stringify(path.join(__dirname, 'server-link-pipe-probe.cjs'))}` });
  const allA = [], allB = [], outputs = [], secrets = [];
  const A = await startServer(t, a.home, aDir, env(a.home));
  allA.push(A);
  let B = await startServer(t, b.home, bDir, env(b.home));
  allB.push(B);
  const names = workspaceNames(b.home);
  const bytesB = () => allB.reduce((n, server) => n + pipeBytes(server), 0);
  const assertSafe = text => {
    for (const secret of secrets) assert.ok(!text.includes(secret), 'live stdout/stderr or log exposed a private value');
  };
  secrets.push(JSON.parse(fs.readFileSync(A.runtime.tokenFile, 'utf8')).token,
    JSON.parse(fs.readFileSync(B.runtime.tokenFile, 'utf8')).token);
  assert.throws(() => assertSafe(secrets[0]), /private value/);
  async function issue() {
    const value = await api(A, '/api/device-pair/codes', { address: `http://127.0.0.1:${A.runtime.port}` });
    secrets.push(value.code, value.linkCode);
    return value.linkCode;
  }
  async function run(link, code = '', options = {}) {
    const before = workspaceNames(b.home);
    const value = await cli(b.home, ['link', link, '--data-dir', bDir, ...(link === 'join' ? ['--name', 'headless-member'] : [])], code + '\n', options);
    outputs.push(value.stdout + value.stderr);
    assertSafe(value.stdout + value.stderr);
    assert.deepEqual(workspaceNames(b.home), before, 'CLI must not seed a workspace');
    t.diagnostic(`CLI ${link}: exit=${value.code}, result=${/\[([^\]]+)\]/.exec(value.stdout)?.[1] || 'none'}`);
    return value;
  }
  async function restartB() {
    await B.stop();
    B = await startServer(t, b.home, bDir, env(b.home));
    allB.push(B);
  }
  function captureLinkSecrets() {
    const record = JSON.parse(fs.readFileSync(path.join(bDir, 'data/device-link.json'), 'utf8'));
    secrets.push(record.viewKey, record.memberViewKey,
      JSON.parse(fs.readFileSync(path.join(bDir, 'data/hub-device-key.json'), 'utf8')).token);
    return record;
  }
  const originalCode = await issue();
  const foreground = await run('join', originalCode);
  assert.equal(foreground.code, 0);
  assert.match(foreground.stdout, /manual_restart.*停掉再起/);
  const record = captureLinkSecrets();
  await restartB();
  await until(async () => (await api(B, '/api/home-group')).connected);
  assert.deepEqual(workspaceNames(b.home), names);
  const status = await run('status');
  assert.equal(status.code, 0);
  assert.match(status.stdout, /主设备.*headless-member.*一致/);
  const message = 'headless integration authoritative message';
  await api(B, '/api/home-group/chat', { message, clientMessageId: 'headless-cli-message' });
  const rows = await until(async () => {
    const page = await api(A, '/api/group/history?room=all&limit=200');
    const found = page.messages.filter(row => row.content === message);
    return found.length ? found : null;
  });
  assert.equal(rows.length, 1);
  t.diagnostic(`A authoritative history count=${rows.length}`);
  await B.stop();
  assert.equal((await run('leave')).code, 0);
  B = await startServer(t, b.home, bDir, env(b.home));
  allB.push(B);
  assert.equal((await api(B, '/api/home-group')).enabled, false);
  assert.ok((await api(A, '/api/device-keys')).devices.some(device => device.id === record.deviceId));
  const reused = await run('join', originalCode);
  assert.equal(reused.code, 10);
  assert.match(reused.stdout, /invalid_code/);

  let restartFinished;
  let restartSeen;
  const restarting = new Promise(resolve => { restartSeen = resolve; });
  const control = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, code: 0, lines: ['fixture service restarted'] }));
    restartFinished = restartB();
    restartSeen();
  });
  await new Promise(resolve => control.listen(0, '127.0.0.1', resolve));
  t.after(async () => { control.closeAllConnections(); await new Promise(resolve => control.close(resolve)); });
  const newCode = await issue();
  const beforeA = pipeBytes(A), beforeB = bytesB();
  let commandFinished = false;
  const waitingCommand = run('join', newCode, { entry: path.join(__dirname, 'server-link-managed-cli.cjs'),
    extraEnv: { MOUSECREW_TEST_MANAGED_PID: String(B.child.pid),
      MOUSECREW_TEST_RESTART_CONTROL: `http://127.0.0.1:${control.address().port}/restart` } })
    .then(value => { commandFinished = true; return value; });
  await restarting;
  assert.equal(commandFinished, false, 'CLI is still waiting while B restarts');
  const health = await fetch(`http://127.0.0.1:${A.runtime.port}/healthz`, { signal: AbortSignal.timeout(10_000) });
  assert.equal(health.status, 200, 'A continues serving while CLI awaits B');
  await health.arrayBuffer();
  await until(() => pipeBytes(A) > beforeA && bytesB() > beforeB);
  t.diagnostic(`nonblocking wait: healthz=${health.status}, A pipe bytes ${beforeA}->${pipeBytes(A)}, B pipe bytes ${beforeB}->${bytesB()}`);
  await restartFinished;
  const managed = await waitingCommand;
  assert.equal(managed.code, 0);
  assert.match(managed.stdout, /restarted.*已接上/);
  captureLinkSecrets();
  await B.stop();
  assert.equal((await run('leave')).code, 0);
  const unavailableCode = await issue();
  await A.stop();
  const unavailable = await run('join', unavailableCode);
  assert.equal(unavailable.code, 23);
  assert.match(unavailable.stdout, /unreachable.*检查两台的 Tailscale/);
  assert.deepEqual(workspaceNames(b.home), names);
  const logs = [path.join(aDir, 'data/server-log.jsonl'), path.join(bDir, 'data/server-log.jsonl')]
    .map(file => fs.readFileSync(file, 'utf8')).join('\n');
  const visible = outputs.join('\n') + logs + [...allA, ...allB].map(server => {
    const output = server.output();
    return output.stdout + output.stderr;
  }).join('\n');
  assertSafe(visible);
  assert.equal(archiveMoveErrors('{"kind":"archive-move","level":"warn","text":"known refusal"}').length, 1);
  assert.deepEqual(archiveMoveErrors(logs), [], 'LinkedArchiveMove has no warnings or errors after real restarts');
  t.diagnostic(`observed live scenario elapsed=${Date.now() - started}ms; service manager fake only; pipe probes are test-only producers`);
});

test('CLI waiting for stdin refuses a real backend that starts meanwhile', {
  skip: process.platform === 'win32' && 'Mac/Linux live scenario',
}, async t => {
  const a = temporaryRoot(t), b = temporaryRoot(t);
  const aDir = configureBackend(a), bDir = configureBackend(b);
  const A = await startServer(t, a.home, aDir, commandEnvironment(a.home));
  const issued = await api(A, '/api/device-pair/codes', { address: `http://127.0.0.1:${A.runtime.port}` });
  const input = new PassThrough();
  t.after(() => input.destroy());
  const reading = once(input, 'resume');
  const pending = runLink({ link: 'join', dataDir: bDir, name: 'late-backend-member' }, {
    input, errorOutput: { write() {} }, service: { runningPid: async () => null },
  });
  await reading;
  const B = await startServer(t, b.home, bDir, commandEnvironment(b.home));
  const files = ['device-link.json', 'hub-device-key.json', 'home-bridge.json']
    .map(name => path.join(bDir, 'data', name));
  const bytes = () => files.map(file => fs.existsSync(file) ? fs.readFileSync(file) : null);
  const before = bytes();
  input.end(issued.linkCode + '\n');
  const response = await pending;
  assert.equal(response.code, 'backend_started');
  assert.equal(response.exitCode, 48);
  assert.equal(response.lines[0], '[backend_started] 这台的后台刚起来了，再敲一次。');
  assert.ok(bytes().every((value, i) => before[i] === null ? value === null : value?.equals(before[i])),
    'the CLI leaves all three link files byte-identical or absent');
  const { claimStartup } = require('../src/lib/server-runtime');
  claimStartup(bDir)();
  const output = await cli(b.home, ['link', 'status', '--data-dir', bDir], '');
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, /unlinked/);
  t.diagnostic(`late runtime pid=${B.runtime.pid}; CLI exit=${response.exitCode}; result=${response.code}; three link files unchanged`);
});
