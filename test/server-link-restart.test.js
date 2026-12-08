const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { writeRuntime } = require('../src/lib/server-runtime');
const { CONNECT_WAIT_MS } = require('../bin/server-link-restart');
const { setup, backend, invoke } = require('./server-link-fixture.cjs');

for (const link of ['join', 'leave']) {
  test(`${link}: same manager PID restarts only once and reads the new backend's connection state`, async t => {
    const rig = setup(t);
    const online = await backend(t, rig, { enabled: link === 'join', connected: link === 'join' });
    let restarted = 0;
    const service = { runningPid: async () => process.pid, restart: async () => {
      restarted++;
      writeRuntime(rig.dataDir, { ...online.record, startedAt: 'new-service-run' });
      return { ok: true, lines: ['已重起'] };
    } };
    const response = await invoke(rig, link, rig.code, service);
    assert.equal(response.code, 'restarted');
    assert.equal(restarted, 1);
    assert.match(response.lines[0], link === 'join' ? /已接上主设备/ : /已断开/);
    assert.equal(online.calls.filter(call => call.route.endsWith('/' + link)).length, 1);
    assert.ok(online.calls.some(call => call.route === '/api/home-group'));
  });
}

test('service restarted but not connected at deadline: no second join, result remains associated', async t => {
  const rig = setup(t);
  const online = await backend(t, rig, { connected: false });
  let clock = 0;
  let restarted = 0;
  t.mock.method(Date, 'now', () => clock);
  Object.defineProperty(online.state, 'connected', { get() { clock += CONNECT_WAIT_MS; return false; } });
  const service = { runningPid: async () => process.pid, restart: async () => {
    restarted++;
    writeRuntime(rig.dataDir, { ...online.record, startedAt: 'new-service-run' });
    return { ok: true, lines: [] };
  } };
  const response = await invoke(rig, 'join', rig.code, service);
  assert.equal(response.code, 'pending_connection');
  assert.match(response.lines[0], /已关联、已重起.*还没接上/);
  assert.equal(restarted, 1);
  assert.equal(online.calls.filter(call => call.route === '/api/device-link/join').length, 1);
});

test('restart failure keeps written association and reports the service refusal', async t => {
  const rig = setup(t);
  const online = await backend(t, rig);
  const response = await invoke(rig, 'join', rig.code, { runningPid: async () => process.pid,
    restart: async () => ({ ok: false, lines: ['服务管理器拒绝重起：user manager unavailable'] }) });
  assert.equal(response.code, 'restart_failed');
  assert.match(response.lines[0], /已关联、文件已写好.*user manager unavailable/);
  assert.equal(online.calls.length, 1);
});

for (const mode of ['chmod000', 'deleted-before-open']) {
  test(`token ${mode}: fixed explanation without raw error, absolute path or request`, async t => {
    const rig = setup(t);
    const online = await backend(t, rig);
    const read = fs.readFileSync;
    if (mode === 'chmod000') fs.chmodSync(rig.tokenFile, 0o000);
    t.after(() => { if (fs.existsSync(rig.tokenFile)) fs.chmodSync(rig.tokenFile, 0o600); });
    t.mock.method(fs, 'readFileSync', function (file, ...args) {
      if (file === rig.tokenFile) {
        if (mode === 'deleted-before-open') fs.unlinkSync(file);
        else if (process.platform === 'win32' || process.getuid?.() === 0) {
          throw Object.assign(new Error(`EACCES ${file}`), { code: 'EACCES' });
        }
      }
      return read.call(this, file, ...args);
    });
    const response = await invoke(rig, 'join');
    assert.equal(response.code, 'token_unavailable');
    assert.equal(online.calls.length, 0);
    const output = response.lines.join('\n');
    for (const secret of [rig.root, rig.tokenFile, 'EACCES', 'ENOENT', 'local-private-backend-token']) {
      assert.ok(!output.includes(secret));
    }
  });
}
