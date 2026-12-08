const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { format } = require('node:util');
const DeviceLinkService = require('../desktop/main/DeviceLinkService');

function fixture({ status = { linked: false, address: null }, door = 'ready', enable = 'ready', offline = false } = {}) {
  const calls = [], doors = [];
  const service = new DeviceLinkService({
    server: { connection: () => { if (offline) throw Error('stopped'); return { baseUrl: 'http://127.0.0.1:1234', token: 'local-only' }; } },
    phoneServe: {
      status: async () => { doors.push('status'); return { state: door, url: 'https://main.example/m/', detail: door === 'conflict' ? '443 被其他服务占着，未改动' : null }; },
      enable: async () => { doors.push('enable'); return { state: enable, url: 'https://main.example/m/', detail: '开门失败，未出码' }; },
    },
    fetch: async (url, init) => {
      calls.push({ route: new URL(url).pathname, method: init.method, body: init.body, headers: init.headers });
      return { ok: true, json: async () => url.endsWith('/api/device-link') ? status : { code: 'short-not-for-ui', linkCode: 'mc-link-v1.private-one-time-value', expiresAt: 172800000 } };
    },
  });
  return { service, calls, doors };
}

test('出码格：门已开只查状态并出整段码及到期时刻，不重开门', async () => {
  const h = fixture();
  assert.deepEqual(await h.service.createCode(), { ok: true, value: { linkCode: 'mc-link-v1.private-one-time-value', expiresAt: 172800000 } });
  assert.deepEqual(h.doors, ['status']);
  assert.deepEqual(h.calls.map(call => [call.method, call.route]), [['GET', '/api/device-link'], ['POST', '/api/device-pair/codes']]);
  assert.deepEqual(JSON.parse(h.calls[1].body), { address: 'https://main.example' });
  assert.equal(h.calls[1].headers.Authorization, 'Bearer local-only');
});

for (const state of ['off', 'stale']) test(`出码格：门${state}先开成再出码`, async () => {
  const h = fixture({ door: state });
  assert.equal((await h.service.createCode()).ok, true);
  assert.deepEqual(h.doors, ['status', 'enable']);
  assert.equal(h.calls.filter(call => call.method === 'POST').length, 1);
});

for (const state of ['conflict', 'error', 'not-installed', 'not-running']) test(`出码格：门${state}不动、不出码且给人话`, async () => {
  const h = fixture({ door: state });
  const result = await h.service.createCode();
  assert.equal(result.ok, false); assert.equal(result.error.code, 'door_unavailable');
  assert.match(result.error.message, state === 'conflict' ? /443.*未改动/ : /Tailscale/);
  assert.deepEqual(h.doors, ['status']); assert.equal(h.calls.filter(call => call.method === 'POST').length, 0);
});

test('出码格：开门失败不得调用出码', async () => {
  const h = fixture({ door: 'off', enable: 'error' });
  assert.match((await h.service.createCode()).error.message, /开门失败/);
  assert.deepEqual(h.doors, ['status', 'enable']); assert.equal(h.calls.filter(call => call.method === 'POST').length, 0);
});

for (const linked of [true, false]) test(`C-001：有关联address、linked=${linked}（含半截）均拒，不碰门或出码`, async () => {
  const h = fixture({ status: { linked, address: 'https://main.example' } });
  const result = await h.service.createCode();
  assert.equal(result.error.code, 'member_cannot_issue');
  assert.equal(result.error.message, '这台已关联到主设备，已关联设备不能再出码；要让这台当主设备，先退出连接。');
  assert.deepEqual(h.doors, []); assert.equal(h.calls.filter(call => call.method === 'POST').length, 0);
});

test('C-001：查状态失败/本机后台没起不出码，不动门', async () => {
  const h = fixture({ offline: true });
  assert.equal((await h.service.createCode()).error.code, 'local_unavailable');
  assert.deepEqual(h.doors, []); assert.deepEqual(h.calls, []);
});

test('C-001：旧手写家桥无关联记录照样出码；码不落盘、不记日志', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'link-code-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'home-bridge.json'), JSON.stringify({ enabled: true, address: 'https://old.example' }));
  const before = fs.readFileSync(path.join(root, 'home-bridge.json'));
  const h = fixture(), logs = [], original = {};
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) { original[level] = console[level]; console[level] = (...args) => logs.push(format(...args)); }
  t.after(() => { for (const level of Object.keys(original)) console[level] = original[level]; });
  const result = await h.service.createCode();
  assert.equal(result.ok, true);
  assert.equal(logs.join('\n').includes(result.value.linkCode), false);
  assert.deepEqual(fs.readdirSync(root), ['home-bridge.json']);
  assert.deepEqual(fs.readFileSync(path.join(root, 'home-bridge.json')), before);
  assert.equal(JSON.stringify(h.calls).includes(result.value.linkCode), false);
  assert.equal(Object.values(h.service).includes(result.value.linkCode), false);
});

for (const operation of ['join', 'leave']) test(`C-001：${operation}进行中直接busy、不查状态不出码`, async () => {
  const h = fixture(); h.service.operation = operation;
  assert.equal((await h.service.createCode()).error.code, 'busy');
  assert.deepEqual(h.calls, []); assert.deepEqual(h.doors, []);
});

test('出码的锁覆盖查状态与开门，不能同时关联、退出或出第二段', async () => {
  const h = fixture(); let release;
  h.service.phoneServe.status = () => new Promise(resolve => { release = () => resolve({ state: 'ready', url: 'https://main.example/m/' }); });
  const first = h.service.createCode();
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal((await h.service.join('code', 'member')).error.code, 'busy');
  assert.equal((await h.service.leave()).error.code, 'busy');
  assert.equal((await h.service.createCode()).error.code, 'busy');
  release(); assert.equal((await first).ok, true);
  assert.equal(h.calls.filter(call => call.method === 'POST').length, 1);
});
