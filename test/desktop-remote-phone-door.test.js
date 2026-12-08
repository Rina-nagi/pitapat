const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const RemotePhoneDoor = require('../desktop/main/RemotePhoneDoor');

function fixture(t) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-door-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const state = { config: {}, target: 3000, ports: '', calls: [], status: {
    BackendState: 'Running', Self: { DNSName: 'server.example.ts.net.' }, CertDomains: ['server.example.ts.net'],
  } };
  const ssh = {
    hubRuntime: () => ({ port: state.target }),
    async listeningPorts() { state.calls.push('listen'); return state.listeningResult || { code: 0, stdout: state.ports }; },
    async tailscale(action, port, target) {
      state.calls.push([action, port, target]);
      if (action === 'status') return state.statusResult || { code: 0, stdout: JSON.stringify(state.status) };
      if (action === 'serve-status') return { code: 0, stdout: JSON.stringify(state.config) };
      if (state.openResult) return state.openResult;
      state.config.TCP ||= {};
      state.config.Web ||= {};
      state.config.TCP[port] = { HTTPS: true };
      state.config.Web[`server.example.ts.net:${port}`] = { Handlers: { '/': { Proxy: `http://127.0.0.1:${target}` } } };
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const devices = { hubSsh(id) { if (id !== 'one' || state.offline) throw new Error('offline'); return ssh; } };
  let nextPort = 4000;
  const door = new RemotePhoneDoor({ userData, devices, findOpenPort: async () => nextPort++ });
  return { state, door, userData };
}

test('remote phone door returns states and persists a confirmed door', async t => {
  const { state, door, userData } = fixture(t);
  assert.equal((await door.get('local')).state, 'error');
  assert.equal((await door.get('one')).state, 'none');
  const opened = await door.open('one');
  assert.equal(opened.state, 'ready');
  assert.equal(opened.url, 'https://server.example.ts.net:4000');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(userData, 'remote-phone-doors.json'))).one, { port: 4000, targetPort: 3000 });
  state.calls = [];
  assert.equal((await door.get('one')).state, 'ready');
  assert.equal(state.calls.includes('listen'), false);
  state.status.CertDomains = [];
  assert.equal((await door.get('one')).state, 'no-https');
  state.status.BackendState = 'Stopped';
  assert.equal((await door.get('one')).state, 'no-tailscale');
  state.offline = true;
  assert.equal((await door.get('one')).state, 'unreachable');
});

test('remote listener conflicts and foreign Serve are left untouched', async t => {
  const { state, door } = fixture(t);
  state.ports = 'LISTEN 0 128 100.1.2.3:4000 0.0.0.0:*\n';
  state.config = { TCP: { 4001: { HTTPS: true } }, Web: { 'other:4001': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } } } };
  const foreign = JSON.stringify(state.config);
  assert.equal((await door.open('one')).url, 'https://server.example.ts.net:4002');
  assert.deepEqual(state.config.TCP[4001], JSON.parse(foreign).TCP[4001]);
  assert.deepEqual(state.config.Web['other:4001'], JSON.parse(foreign).Web['other:4001']);
});

test('listener failure never opens; operator and occupied ports are reported', async t => {
  const { state, door } = fixture(t);
  state.listeningResult = { code: 1, stdout: '', stderr: 'unavailable' };
  assert.equal((await door.open('one')).state, 'error');
  assert.equal(state.calls.some(item => item[0] === 'on'), false);
  state.listeningResult = null;
  state.openResult = { code: 1, stderr: 'permission denied', stdout: '' };
  assert.equal((await door.open('one')).state, 'no-operator');
  state.openResult = null;
  state.ports = Array.from({ length: 10 }, (_, n) => `LISTEN 0 128 127.0.0.1:${4000 + n} 0.0.0.0:*`).join('\n');
  assert.equal((await door.open('one')).state, 'conflict');
});

test('reconnect updates an owned door without testing its listener and deletion leaves it open', async t => {
  const { state, door, userData } = fixture(t);
  await door.open('one');
  state.target = 3001;
  state.calls = [];
  door.changed([{ id: 'one', kind: 'ssh', state: 'ready' }]);
  await door.operations.get('one');
  assert.equal(state.calls.includes('listen'), false);
  assert.equal((await door.get('one')).state, 'ready');
  assert.equal(state.config.Web['server.example.ts.net:4000'].Handlers['/'].Proxy, 'http://127.0.0.1:3001');
  await door.remove('one');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(userData, 'remote-phone-doors.json'))), {});
  assert.ok(state.config.TCP[4000]);
});
