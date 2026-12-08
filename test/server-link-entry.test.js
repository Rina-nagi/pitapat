const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { PassThrough } = require('node:stream');
const runLink = require('../bin/server-link');
const DeviceLink = require('../src/lib/device-link');
const { claimStartup, writeRuntime, DESKTOP_KIND } = require('../src/lib/server-runtime');
const { parseCommand } = require('../bin/mousecrew-server');
const { setup, backend, invoke } = require('./server-link-fixture.cjs');

test('desktop backend appearing during stdin is refused inside the startup claim without API or owner calls', async t => {
  const rig = setup(t);
  const input = new PassThrough();
  t.after(() => input.destroy());
  t.mock.method(DeviceLink.prototype, 'join', () => assert.fail('late desktop must not reach owner'));
  const reading = once(input, 'resume');
  const pending = runLink({ link: 'join', dataDir: rig.dataDir, name: '测试成员' }, {
    input, errorOutput: { write() {} }, service: { runningPid: async () => null },
  });
  await reading;
  const online = await backend(t, rig, { record: { kind: DESKTOP_KIND } });
  input.end(rig.code + '\n');
  const response = await pending;
  assert.equal(response.code, 'desktop_backend');
  assert.equal(response.exitCode, 40);
  assert.equal(online.calls.length, 0);
  claimStartup(rig.dataDir)();
});

function successfulOwner(t, rig) {
  const sent = [];
  t.mock.method(DeviceLink.prototype, 'sender', () => async (url, init) => {
    sent.push([url, init]);
    return { ok: true, status: 200, json: async () => url.endsWith('/api/group-names') ? { app: '工单群' }
      : { device: { id: 'test-member', name: '测试成员', key: 'k'.repeat(43) }, viewKey: 'v'.repeat(43) } };
  });
  const join = DeviceLink.prototype.join;
  t.mock.method(DeviceLink.prototype, 'join', async function (...args) {
    assert.ok(fs.existsSync(path.join(rig.dataDir, '.server-starting.json')), 'owner runs under startup claim');
    return join.apply(this, args);
  });
  return sent;
}

test('CLI accepts only stdin codes, and names only for join', () => {
  assert.deepEqual(parseCommand(['link', 'join', '--data-dir', '/tmp/member', '--name', '小机器']),
    { verb: 'link', link: 'join', dataDir: path.resolve('/tmp/member'), name: '小机器' });
  assert.ok(parseCommand(['link', 'join']).name);
  for (const args of [['link', 'join', 'secret-code'], ['link', 'join', '--code', 'secret-code'],
    ['link', 'leave', '--name', 'member'], ['link', 'status', '--name', 'member']]) {
    assert.throws(() => parseCommand(args));
  }
});

for (const text of ['not-a-code', 'mc-link-v1.a', '']) {
  test(`bad stdin shape ${text || 'empty'}: no owner, network or claim`, async t => {
    const rig = setup(t);
    t.mock.method(DeviceLink.prototype, 'join', () => assert.fail('owner called'));
    const before = fs.readdirSync(rig.dataDir);
    const response = await invoke(rig, 'join', text);
    assert.equal(response.code, 'invalid_code');
    assert.equal(response.exitCode, 10);
    assert.match(response.lines[0], /复制完整后再贴/);
    assert.deepEqual(fs.readdirSync(rig.dataDir), before);
  });
}

for (const valid of [true, false]) {
  test(`no configuration: ${valid ? 'valid' : 'bad'} code refuses before reading stdin or creating files`, async t => {
    const rig = setup(t, { config: false });
    const before = fs.readdirSync(rig.dataDir);
    assert.equal((await invoke(rig, 'join', valid ? rig.code : '')).code, 'missing_config');
    assert.deepEqual(fs.readdirSync(rig.dataDir), before);
  });
  test(`startup claim already held: ${valid ? 'valid' : 'bad'} code`, async t => {
    const rig = setup(t);
    const release = claimStartup(rig.dataDir);
    t.after(release);
    t.mock.method(DeviceLink.prototype, 'join', () => assert.fail('held claim must not reach owner'));
    const before = fs.readFileSync(path.join(rig.dataDir, '.server-starting.json'), 'utf8');
    assert.equal((await invoke(rig, 'join', valid ? rig.code : '')).code, valid ? 'starting' : 'invalid_code');
    assert.equal(fs.readFileSync(path.join(rig.dataDir, '.server-starting.json'), 'utf8'), before);
  });
  for (const serviceManaged of [true, false]) {
    test(`online ${serviceManaged ? 'service' : 'foreground'}: ${valid ? 'valid' : 'bad'} code`, async t => {
      const rig = setup(t);
      const online = await backend(t, rig);
      t.mock.method(DeviceLink.prototype, 'join', () => assert.fail('online CLI touched owner'));
      let restarted = 0;
      const service = { runningPid: async () => serviceManaged ? process.pid : process.pid + 100000,
        restart: async () => {
          restarted++;
          writeRuntime(rig.dataDir, { ...online.record, startedAt: 'after' });
          return { ok: true, lines: [] };
        } };
      const response = await invoke(rig, 'join', valid ? rig.code : '', service);
      assert.equal(response.code, valid ? serviceManaged ? 'restarted' : 'manual_restart' : 'invalid_code');
      assert.equal(restarted, Number(valid && serviceManaged));
      assert.equal(online.calls.filter(call => call.route === '/api/device-link/join').length, Number(valid));
      if (valid) assert.equal(online.calls[0].body.linkCode, rig.code);
      assert.ok(!fs.existsSync(path.join(rig.dataDir, 'data', 'device-link.json')));
    });
  }
  test(`desktop runtime marker: ${valid ? 'valid' : 'bad'} code refuses all routes`, async t => {
    const rig = setup(t);
    const online = await backend(t, rig, { record: { kind: DESKTOP_KIND } });
    assert.equal((await invoke(rig, 'join', valid ? rig.code : '')).code, 'desktop_backend');
    assert.equal(online.calls.length, 0);
  });
  test(`stale runtime: ${valid ? 'valid' : 'bad'} code uses offline owner only`, async t => {
    const rig = setup(t);
    writeRuntime(rig.dataDir, { pid: 0, port: 1 });
    const sent = successfulOwner(t, rig);
    const response = await invoke(rig, 'join', valid ? rig.code : '');
    assert.equal(response.code, valid ? 'next_start' : 'invalid_code');
    assert.equal(sent.length, valid ? 2 : 0);
  });
  test(`online unreadable token: ${valid ? 'valid' : 'bad'} code`, async t => {
    const rig = setup(t);
    const online = await backend(t, rig);
    fs.writeFileSync(rig.tokenFile, 'not-json');
    assert.equal((await invoke(rig, 'join', valid ? rig.code : '')).code, valid ? 'token_unavailable' : 'invalid_code');
    assert.equal(online.calls.length, 0);
  });
}

test('offline success uses dirname(dbPath), releases claim, status reads back and leave uses the same owner', async t => {
  const rig = setup(t, { dbPath: '../elsewhere/store.db' });
  fs.mkdirSync(path.join(rig.dataDir, 'data'), { recursive: true });
  successfulOwner(t, rig);
  const response = await invoke(rig, 'join');
  assert.equal(response.code, 'next_start');
  const directory = path.join(rig.root, 'elsewhere');
  assert.ok(fs.existsSync(path.join(directory, 'device-link.json')), 'link record belongs next to configured db');
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'device-link.json'), 'utf8')).name, '测试成员');
  assert.ok(!fs.existsSync(path.join(rig.dataDir, '.server-starting.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'hub-device-key.json'), 'utf8')).token, 'k'.repeat(43));
  const status = await invoke(rig, 'status');
  assert.equal(status.exitCode, 0);
  assert.match(status.lines[0], /主设备.*测试成员.*关联时刻.*一致/);
  for (const privateValue of [rig.code, 'k'.repeat(43), 'v'.repeat(43), rig.root, rig.tokenFile]) {
    assert.ok(!status.lines.join('\n').includes(privateValue));
  }
  assert.equal((await invoke(rig, 'leave')).code, 'next_start');
  assert.equal((await invoke(rig, 'status')).code, 'unlinked');
  assert.equal((await invoke(rig, 'leave')).code, 'unlinked');
});

test('offline status is read-only even when another start owns the claim', async t => {
  const rig = setup(t);
  const release = claimStartup(rig.dataDir);
  t.after(release);
  const before = fs.readdirSync(rig.dataDir);
  assert.equal((await invoke(rig, 'status')).code, 'unlinked');
  assert.deepEqual(fs.readdirSync(rig.dataDir), before);
});

test('online status and leave go through the backend; not-linked never restarts', async t => {
  const rig = setup(t);
  const online = await backend(t, rig, { value: { linked: false, needsRestart: false } });
  const service = { runningPid: async () => assert.fail('no restart for not-linked') };
  assert.equal((await invoke(rig, 'status', '', service)).code, 'unlinked');
  assert.equal((await invoke(rig, 'leave', '', service)).code, 'unlinked');
  assert.deepEqual(online.calls.map(call => [call.method, call.route]), [
    ['GET', '/api/device-link'], ['POST', '/api/device-link/leave'],
  ]);
});
