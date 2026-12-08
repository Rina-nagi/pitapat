const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const TailscalePeers = require('../desktop/main/TailscalePeers');
const { COMMAND_TIMEOUT_MS } = require('../kit/core/tailnet/TailscaleCommand');

function fixture(t, status) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tailscale-peers-'));
  const commandPath = path.join(root, 'tailscale');
  fs.writeFileSync(commandPath, '#!/bin/sh\nexit 91\n', { mode: 0o700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const service = new TailscalePeers({ commandPath, env: {}, execFile(command, args, options, callback) {
    calls.push({ command, args, options });
    callback(null, typeof status === 'string' ? status : JSON.stringify(status));
  } });
  return { root, calls, service, commandPath };
}

test('peers are read once per call, whitelist fields, exclude self, use MagicDNS or first IPv4', async t => {
  const peer = { ID: 'remote', HostName: 'server', DNSName: 'server.example.', OS: 'linux', Online: false, TailscaleIPs: ['2001:db8::1', '192.0.2.2', '192.0.2.3'], PublicKey: 'not-for-renderer', UserID: 100 };
  for (const magic of [true, false]) {
    const h = fixture(t, { BackendState: 'Running', CurrentTailnet: { MagicDNSEnabled: magic }, Self: { ID: 'self' }, Peer: { self: { ...peer, ID: 'self' }, remote: peer, other: { ...peer, ID: 'other', HostName: 'laptop', Online: true } } });
    const result = await h.service.list();
    assert.equal(result.state, 'ok');
    assert.equal(result.peers.length, 2);
    assert.deepEqual(result.peers[0], { name: 'server', os: 'linux', online: false, address: magic ? 'server.example' : '192.0.2.2' });
    assert.equal(result.peers[1].online, true);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0].args, ['status', '--json']);
    assert.equal(h.calls[0].options.timeout, COMMAND_TIMEOUT_MS);
    assert.equal(h.calls[0].options.maxBuffer, 1024 * 1024);
    assert.equal(fs.readdirSync(h.root).length, 1, 'no status file is persisted');
  }
});
for (const [raw, state] of [[{ BackendState: 'NeedsLogin' }, 'not-running'], [{ BackendState: 'Stopped' }, 'not-running'], ['broken{', 'error'], [null, 'error'], [{ BackendState: 'Running', Peer: [] }, 'error'], [{ BackendState: 'Running', Peer: {} }, 'ok']]) {
  test(`peers classify ${JSON.stringify(raw)}`, async t => {
    const h = fixture(t, raw);
    const result = await h.service.list();
    assert.equal(result.state, state);
    if (state === 'ok') assert.deepEqual(result.peers, []);
    else assert.deepEqual(Object.keys(result), ['state']);
  });
}
test('missing executable and command failure are values, and execFile is read at invocation time', async t => {
  const h = fixture(t, { BackendState: 'Running' });
  h.service.execFile = (_file, _args, _options, callback) => callback(Object.assign(new Error('private-output'), { code: 'EIO' }), 'private-stdout', 'private-stderr');
  assert.deepEqual(await h.service.list(), { state: 'error' });
  assert.equal(h.calls.length, 0);
  h.service.commandPath = path.join(h.root, 'not-installed');
  assert.deepEqual(await h.service.list(), { state: 'not-installed' });
});
test('preload invokes only the app-level peers channel', async () => {
  let api;
  const calls = [];
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../desktop/preload/index.js'), 'utf8'), {
    process: { argv: [] }, require: () => ({ contextBridge: { exposeInMainWorld(_name, value) { api = value; } }, ipcRenderer: { invoke(...args) { calls.push(args); return { ok: true, value: { state: 'not-installed' } }; } } }),
  });
  assert.deepEqual(await api.listTailscalePeers(), { ok: true, value: { state: 'not-installed' } });
  assert.deepEqual(calls, [['tailscale:peers']]);
});
