const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { build } = require('../src/server');
const DevicePairing = require('../src/lib/device-pairing');
const DeviceKeyStore = require('../src/lib/device-keys');
const perms = require('./permission-fixture');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');

const TOKEN = 'device-pair-test-server-token';

async function fixture(t, reuseDir) {
  const dir = reuseDir || fs.mkdtempSync(path.join(os.tmpdir(), 'device-pair-'));
  const tokenFile = path.join(dir, 'auth.json');
  if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : null;
  const ctx = build({ config: {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'store.db'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'), tokenFile,
    notify: { type: 'none' }, delivery: {}, nudge: { enabled: false },
    contextWatch: { enabled: false }, crewMcp: true, workspaces: [],
  }, agents: [] }, privateFiles ? { privateFiles } : {});
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let stopped = false;
  const stop = async (keepDir = false) => {
    if (stopped) return;
    stopped = true;
    ctx.homeBridge?.destroy(); ctx.login.destroy(); ctx.projectDocuments.detach(); ctx.meetings.detach();
    ctx.hub.detach(); ctx.dispatcher.detach(); ctx.threadWatcher.stop(); ctx.lifetick.stop();
    ctx.watchdogFollowup.stop(); ctx.manager.destroyAll(); ctx.logbook.close(); await ctx.store.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    if (!keepDir) fs.rmSync(dir, { recursive: true, force: true });
  };
  t.after(() => stop());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body, token = TOKEN) => {
    const res = await fetch(base + route, { method, headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    let value; try { value = JSON.parse(text); } catch { value = null; }
    return { status: res.status, value, text, headers: res.headers };
  };
  const code = async () => {
    const res = await call('POST', '/api/device-pair/codes');
    assert.equal(res.status, 200); assert.equal(res.headers.get('cache-control'), 'no-store');
    return res.value.code;
  };
  const pair = (c, name = 'member') => call('POST', '/api/device-pair/pair', { code: c, name }, null);
  return { dir, file: DeviceKeyStore.deviceKeysFile(tokenFile), ctx, call, code, pair, stop, base };
}

test('real endpoints issue both keys, apply phone scope, and revoke both live streams', async t => {
  const h = await fixture(t);
  const code = await h.code();
  const result = await h.pair(code);
  assert.equal(result.status, 200); assert.equal(result.headers.get('cache-control'), 'no-store');
  const { device, viewKey } = result.value;
  assert.notEqual(device.key, viewKey);
  const list = await h.call('GET', '/api/device-keys');
  assert.ok(list.value.devices.some(d => d.id === device.id));
  assert.ok(!list.text.includes(device.key) && !list.text.includes(viewKey));
  const roster = { device: 'member', entries: [{ id: 'b', mouse: 'b', name: 'B鼠', kind: 'main', thread: null, collected: false }] };
  assert.equal((await h.call('POST', '/api/group/roster', roster, device.key)).status, 200);
  assert.equal((await h.call('POST', '/api/agents/presence', { agents: { b: { state: 'online' } } }, device.key)).status, 200);
  assert.equal((await h.call('POST', '/api/group/post', { sender: 'b', content: 'pair test' }, device.key)).status, 200);
  assert.equal((await h.call('GET', '/api/phone/phones')).value.phones.length, 0);
  assert.equal((await h.call('GET', '/api/group/history', undefined, viewKey)).status, 200);
  assert.equal((await h.call('GET', '/api/login/providers', undefined, viewKey)).status, 403);
  assert.equal((await h.call('POST', '/api/device-pair/codes', undefined, viewKey)).status, 403);
  assert.equal((await h.call('POST', '/api/device-keys', {}, viewKey)).status, 403);
  assert.equal((await h.call('POST', '/api/device-pair/codes', undefined, device.key)).status, 403);
  assert.equal((await h.call('POST', '/api/device-keys', {}, device.key)).status, 403);
  const stream = await fetch(h.base + '/api/group/events', { headers: { Authorization: `Bearer ${viewKey}` } });
  assert.equal(stream.status, 200); const reader = stream.body.getReader(); await reader.read();
  assert.equal((await h.call('DELETE', `/api/device-keys/${device.id}`)).status, 200);
  assert.equal(await reader.read().then(v => v.done, () => true), true);
  assert.equal((await h.call('GET', '/api/group/history', undefined, viewKey)).status, 401);
  assert.equal((await h.call('GET', '/api/group/history', undefined, device.key)).status, 401);
});

for (const revoked of [false, true]) {
  for (const action of ['device speaks', 'view reads', 'view forbidden', 'both issue', 'view stream']) {
    test(`device ${revoked ? 'revoked' : 'active'}: ${action}`, async t => {
      const h = await fixture(t), result = await h.pair(await h.code());
      assert.equal(result.status, 200);
      const { device, viewKey } = result.value;
      let reader;
      if (action === 'view stream') {
        const stream = await fetch(h.base + '/api/group/events', { headers: { Authorization: `Bearer ${viewKey}` } });
        assert.equal(stream.status, 200); reader = stream.body.getReader(); await reader.read();
      }
      if (revoked) assert.equal((await h.call('DELETE', `/api/device-keys/${device.id}`)).status, 200);
      if (action === 'device speaks') {
        const roster = { device: 'member', entries: [{ id: 'b', mouse: 'b', name: 'B鼠', kind: 'main', thread: null, collected: false }] };
        assert.equal((await h.call('POST', '/api/group/roster', roster, device.key)).status, revoked ? 401 : 200);
        assert.equal((await h.call('POST', '/api/agents/presence', { agents: { b: { state: 'online' } } }, device.key)).status, revoked ? 401 : 200);
        assert.equal((await h.call('POST', '/api/group/post', { sender: 'b', content: 'matrix' }, device.key)).status, revoked ? 401 : 200);
      } else if (action === 'view reads') {
        assert.equal((await h.call('GET', '/api/group/history', undefined, viewKey)).status, revoked ? 401 : 200);
        assert.equal((await h.call('GET', '/api/agents/status', undefined, viewKey)).status, revoked ? 401 : 200);
      } else if (action === 'view forbidden') {
        assert.equal((await h.call('GET', '/api/login/providers', undefined, viewKey)).status, revoked ? 401 : 403);
      } else if (action === 'both issue') {
        for (const token of [device.key, viewKey]) {
          assert.equal((await h.call('POST', '/api/device-pair/codes', undefined, token)).status, revoked ? 401 : 403);
          assert.equal((await h.call('POST', '/api/device-keys', {}, token)).status, revoked ? 401 : 403);
        }
      } else {
        if (revoked) assert.equal(await reader.read().then(v => v.done, () => true), true);
        else {
          assert.equal(await Promise.race([reader.closed.then(() => false, () => false), new Promise(resolve => setTimeout(() => resolve(true), 50))]), true);
          await reader.cancel();
        }
      }
    });
  }
}

test('only the server token can issue codes, including scoped and phone identities', async t => {
  const h = await fixture(t);
  const phone = h.ctx.phoneKeys.pair(h.ctx.phoneKeys.createCode().code, 'phone').token;
  const scoped = h.ctx.scopedTokens.create('mouse');
  for (const token of [phone, scoped]) assert.equal((await h.call('POST', '/api/device-pair/codes', undefined, token)).status, 403);
  for (const token of [null, 'wrong']) assert.equal((await h.call('POST', '/api/device-pair/codes', undefined, token)).status, 401);
  assert.equal(typeof await h.code(), 'string');
});

test('invalid, used, replaced, restarted and cross-kind codes return the same 401 without writing', async t => {
  const h = await fixture(t);
  const bad = await h.pair('wrong');
  assert.equal(bad.status, 401); assert.equal(fs.existsSync(h.file), false);
  const old = await h.code(); const current = await h.code();
  assert.deepEqual((await h.pair(old)).value, bad.value);
  const phoneCode = h.ctx.phoneKeys.createCode().code;
  assert.deepEqual((await h.pair(phoneCode)).value, bad.value);
  assert.equal((await h.call('POST', '/api/phone/pair', { code: current }, null)).status, 401);
  assert.equal(fs.existsSync(h.file), false);
  assert.equal((await h.pair(current)).status, 200);
  const before = fs.readFileSync(h.file);
  assert.deepEqual((await h.pair(current)).value, bad.value);
  assert.deepEqual(fs.readFileSync(h.file), before);
  const restartCode = await h.code(); await h.stop(true);
  const h2 = await fixture(t, h.dir);
  assert.deepEqual((await h2.pair(restartCode)).value, bad.value);
  assert.deepEqual(fs.readFileSync(h2.file), before);
});

test('valid code with invalid name returns 400 without consuming it; bad code wins over name', async t => {
  const h = await fixture(t), code = await h.code();
  for (const name of ['', '  ', 'x\ny', 'a'.repeat(201), null]) {
    const res = await h.pair(code, name); assert.equal(res.status, 400); assert.ok(!res.text.includes(code));
  }
  assert.equal((await h.pair('wrong', '')).status, 401);
  assert.equal(fs.existsSync(h.file), false);
  assert.equal((await h.pair(code, 'valid')).status, 200);
});

test('expired code, including invalid names and concurrent attempts, is uniform and never writes', async t => {
  let now = 0; let writes = 0;
  const pairing = new DevicePairing({ deviceKeys: { issue() { writes++; } }, now: () => now });
  const code = pairing.createCode().code; now = 24 * 60 * 60 * 1000;
  for (const name of ['good', '']) {
    await assert.rejects(pairing.pair(code, name), { code: 'invalid_pairing_code' });
  }
  const results = await Promise.allSettled([pairing.pair(code, 'good'), pairing.pair(code, 'good')]);
  assert.ok(results.every(r => r.reason.code === 'invalid_pairing_code')); assert.equal(writes, 0);
});

test('joining code remains usable just before 24 hours and expires at 24 hours', async () => {
  let now = 0;
  const pairing = new DevicePairing({ deviceKeys: { issue: () => ({ id: 'device' }) }, now: () => now });
  const first = pairing.createCode().code;
  now = 24 * 60 * 60 * 1000 - 1;
  assert.equal((await pairing.pair(first, 'member')).device.id, 'device');
  now = 0;
  const second = pairing.createCode().code;
  now = 24 * 60 * 60 * 1000;
  await assert.rejects(pairing.pair(second, 'member'), { code: 'invalid_pairing_code' });
});

test('concurrent HTTP exchanges of a live code issue exactly one device', async t => {
  const h = await fixture(t), code = await h.code();
  const results = await Promise.all([h.pair(code, 'one'), h.pair(code, 'two')]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 401]);
  assert.equal((await h.call('GET', '/api/device-keys')).value.devices.length, 1);
});

test('HTTP exchange after a failed write is a new allowed attempt', async t => {
  const h = await fixture(t), code = await h.code();
  const original = fs.fsyncSync; let fail = true;
  fs.fsyncSync = function (...args) {
    if (fail) { fail = false; throw Object.assign(new Error('forced failure'), { code: 'EIO' }); }
    return original.apply(this, args);
  };
  let first;
  try { first = await h.pair(code, 'one'); } finally { fs.fsyncSync = original; }
  assert.equal(first.status, 503);
  assert.equal(fs.existsSync(h.file), false);
  assert.equal((await h.pair(code, 'retry')).status, 200);
});

test('HTTP exchange arriving while a failing write is in flight is rejected, then retry succeeds', async t => {
  const h = await fixture(t), code = await h.code();
  let started, release;
  const inWrite = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const original = DeviceKeyStore.prototype.issue;
  DeviceKeyStore.prototype.issue = async function () {
    started();
    await gate;
    throw Object.assign(new Error('forced failure'), { code: 'EIO' });
  };
  let first, second;
  try {
    first = h.pair(code, 'one');
    await inWrite;
    second = await h.pair(code, 'two');
    assert.equal(second.status, 401);
  } finally {
    release();
    if (first) first = await first;
    DeviceKeyStore.prototype.issue = original;
  }
  assert.equal(first.status, 503);
  assert.equal(fs.existsSync(h.file), false);
  assert.equal((await h.pair(code, 'retry')).status, 200);
});

test('same code concurrently: only one succeeds, including after failure', async () => {
  let fail = false;
  const pairing = new DevicePairing({ deviceKeys: { async issue() {
    if (fail) throw new Error('write failure');
    return { id: 'device', key: 'key' };
  } } });
  let code = pairing.createCode().code;
  let pair = await Promise.allSettled([pairing.pair(code, 'one'), pairing.pair(code, 'two')]);
  assert.equal(pair.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(pair.find(r => r.status === 'rejected').reason.code, 'invalid_pairing_code');
  code = pairing.createCode().code; fail = true;
  pair = await Promise.allSettled([pairing.pair(code, 'one'), pairing.pair(code, 'two')]);
  assert.equal(pair[0].reason.message, 'write failure');
  assert.equal(pair[1].reason.code, 'invalid_pairing_code');
  fail = false; assert.equal((await pairing.pair(code, 'retry')).device.id, 'device');
});

test('write failure before rename preserves file bytes and code', async t => {
  const h = await fixture(t);
  assert.equal((await h.pair(await h.code(), 'seed')).status, 200);
  const before = fs.readFileSync(h.file), code = await h.code();
  const fsync = fs.fsyncSync; let fail = true;
  fs.fsyncSync = function (...args) { if (fail) { fail = false; throw Object.assign(new Error('failure'), { code: 'EIO' }); } return fsync.apply(this, args); };
  let result;
  try { result = await h.pair(code, 'pre'); } finally { fs.fsyncSync = fsync; }
  assert.equal(result.status, 503); assert.deepEqual(fs.readFileSync(h.file), before);
  assert.equal((await h.pair(code, 'retry')).status, 200);
});

test('write failure after rename preserves code and leaves revocable unclaimed record', async t => {
  const h = await fixture(t), code = await h.code();
  const rename = fs.renameSync;
  fs.renameSync = function (...args) {
    if (args[1] === h.file) { rename.apply(this, args); throw Object.assign(new Error('post-rename'), { code: 'EIO' }); }
    return rename.apply(this, args);
  };
  let result;
  try { result = await h.pair(code, 'post'); } finally { fs.renameSync = rename; }
  assert.equal(result.status, 503); assert.deepEqual(result.value, { error: 'device pairing is unavailable' });
  const list = await h.call('GET', '/api/device-keys');
  const orphan = list.value.devices.find(device => device.name === 'post'); assert.ok(orphan);
  assert.equal((await h.call('DELETE', `/api/device-keys/${orphan.id}`)).status, 200);
  assert.equal((await h.pair(code, 'retry post')).status, 200);
});

test('indeterminate key file refuses pairing without changing file or consuming code', async t => {
  const h = await fixture(t); assert.equal((await h.pair(await h.code())).status, 200);
  const code = await h.code(), bytes = fs.readFileSync(h.file), stat = fs.statSync;
  fs.statSync = function (file, ...args) {
    if (file === h.file) throw Object.assign(new Error('indeterminate'), { code: 'EACCES' });
    return stat.call(this, file, ...args);
  };
  let result;
  try { result = await h.pair(code, 'indeterminate'); } finally { fs.statSync = stat; }
  assert.equal(result.status, 503); assert.deepEqual(fs.readFileSync(h.file), bytes);
  assert.equal((await h.pair(code, 'recovered')).status, 200);
});

test('unreadable and corrupt key file refuses pairing without changing file or consuming code', async t => {
  const h = await fixture(t); assert.equal((await h.pair(await h.code())).status, 200);
  const code = await h.code(), bytes = fs.readFileSync(h.file);
  await perms.restrictingAsync(h.file, 0, 0o600, async () => {
    assert.equal((await h.pair(code, 'unreadable')).status, 503);
  });
  assert.deepEqual(fs.readFileSync(h.file), bytes);
  fs.writeFileSync(h.file, Buffer.from('{'));
  assert.equal((await h.pair(code, 'corrupt')).status, 503);
  assert.equal(fs.readFileSync(h.file, 'utf8'), '{');
  fs.writeFileSync(h.file, bytes);
  assert.equal((await h.pair(code, 'recovered')).status, 200);
});

test('duplicate view hash or malformed view hash rejects entire device key store', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-hash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'device-keys.json');
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : null;
  const store = new DeviceKeyStore({ file, privateFiles });
  const key = store.issue('member', crypto.randomUUID(), crypto.randomBytes(32).toString('base64url'));
  const value = JSON.parse(fs.readFileSync(file));
  for (const invalid of [value.devices[0].tokenHash, 'bad']) {
    value.devices[0].viewTokenHash = invalid; fs.writeFileSync(file, JSON.stringify(value));
    assert.equal(store.authenticate(key.key), null); assert.throws(() => store.list(), /unavailable/);
  }
});
