const test = require('node:test');
const assert = require('node:assert/strict');
const DeviceLinkService = require('../desktop/main/DeviceLinkService');
const tailnetMessage = require('../kit/core/tailnet/tailnetMessage');

function fixture(options = {}) {
  let now = 0, restarts = 0;
  const calls = [];
  const server = {
    connection: () => ({ baseUrl: 'http://127.0.0.1:8000', token: 'local-token' }),
    deviceStatus: () => ({ state: options.state || 'ready' }),
    async restart() { restarts++; if (options.restartError) throw new Error('failed'); },
  };
  const service = new DeviceLinkService({ server, timeoutMs: 500, now: () => now,
    delay: async ms => { now += ms; }, fetch: options.fetch || (async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/api/device-link/join') && options.joinError) {
        return { ok: false, json: async () => ({ error: options.joinError }) };
      }
      if (url.endsWith('/api/device-link/leave') && options.leaveError) {
        return { ok: false, json: async () => ({ error: options.leaveError }) };
      }
      if (url.endsWith('/api/home-group')) return { ok: true, json: async () => ({ connected: !!options.connected }) };
      return { ok: true, json: async () => ({ needsRestart: true }) };
    }) });
  service.setMemberOffer({ join: async () => ({ code: 'offered', message: '卡递到了。' }) });
  return { service, calls, restarts: () => restarts };
}

test('join restarts once and waits until the local home group connects', async () => {
  const h = fixture({ connected: true });
  assert.equal((await h.service.join('link-code', 'member')).ok, true);
  assert.equal(h.restarts(), 1);
  assert.deepEqual(h.calls.map(call => new URL(call.url).pathname), ['/api/device-link/join', '/api/home-group']);
  assert.equal(h.calls[0].init.headers.Authorization, 'Bearer local-token');
});

test('each tailnet code reaches the join result with its own sentence and no restart', async () => {
  for (const code of ['tailnet_not_installed', 'tailnet_not_running', 'tailnet_not_found', 'tailnet_offline', 'tailnet_error']) {
    const h = fixture({ joinError: code });
    const result = await h.service.join('link-code', 'member');
    assert.equal(result.ok, false);
    assert.equal(result.error.code, code);
    assert.ok(result.error.message.startsWith(tailnetMessage(code)));
    assert.match(result.error.message, /这台后台没有重起/);
    assert.equal(h.restarts(), 0);
  }
});

test('join rejection reports the same category without restarting', async () => {
  for (const code of ['invalid_code', 'invalid_name', 'unreachable', 'already_configured', 'main_device', 'own_code', 'write_failed']) {
    const h = fixture({ joinError: code });
    const result = await h.service.join('link-code', 'member');
    assert.equal(result.ok, false); assert.equal(result.error.code, code);
    assert.match(result.error.message, /没有重起/); assert.equal(h.restarts(), 0);
  }
});

test('connection timeout allows retry without another join or another restart', async () => {
  const h = fixture();
  const first = await h.service.join('link-code', 'member');
  assert.equal(first.error.code, 'not_connected');
  const second = await h.service.retry();
  assert.equal(second.error.code, 'not_connected');
  assert.equal(h.restarts(), 1);
  assert.equal(h.calls.filter(call => call.url.endsWith('/api/device-link/join')).length, 1);
  assert.equal(h.calls.filter(call => call.url.endsWith('/api/home-bridge/retry')).length, 1);
});

test('retry can connect without using the code again', async () => {
  let connected = false;
  const calls = [];
  const h = fixture({ fetch: async url => {
    calls.push(new URL(url).pathname);
    if (url.endsWith('/api/home-bridge/retry')) connected = true;
    return { ok: true, json: async () => url.endsWith('/api/home-group') ? { connected } : { needsRestart: true } };
  } });
  assert.equal((await h.service.join('link-code', 'member')).error.code, 'not_connected');
  assert.equal((await h.service.retry()).ok, true);
  assert.equal(calls.filter(route => route === '/api/device-link/join').length, 1);
  assert.equal(h.restarts(), 1);
});

test('leave restarts after removal, and restart failure is distinct', async () => {
  const rejected = fixture({ leaveError: 'files_changed' });
  assert.equal((await rejected.service.leave()).error.code, 'files_changed');
  assert.equal(rejected.restarts(), 0);
  const h = fixture();
  assert.equal((await h.service.leave()).ok, true);
  assert.equal(h.restarts(), 1);
  const failed = fixture({ restartError: true });
  assert.equal((await failed.service.leave()).error.code, 'restart_failed');
  const unhealthy = fixture({ state: 'error' });
  assert.equal((await unhealthy.service.join('link-code', 'member')).error.code, 'restart_failed');
});

test('other device-link routes keep the 5 second answer deadline', async () => {
  const answer = (afterMs, body, init) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ ok: false, json: async () => body }), afterMs);
    init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal.reason); });
  });
  const h = fixture({ fetch: (url, init) => answer(5400, { error: 'unreachable' }, init) });
  const error = await h.service.request('GET', '/api/device-link').catch(reason => reason);
  assert.equal(error.code, 'local_backend_unavailable');
});

test('an operation in progress returns busy instead of starting a second one', async () => {
  let release, entered;
  const called = new Promise(resolve => { entered = resolve; });
  const h = fixture({ fetch: async () => {
    entered(); await new Promise(resolve => { release = resolve; });
    return { ok: false, json: async () => ({ error: 'invalid_code' }) };
  } });
  const first = h.service.join('link-code', 'member');
  await called;
  assert.equal((await h.service.leave()).error.code, 'busy');
  assert.equal((await h.service.retry()).error.code, 'busy');
  release(); assert.equal((await first).error.code, 'invalid_code');
});

for (const action of ['status', 'leave', 'join']) {
  test(`local backend unavailable during ${action} reports local failure without restarting`, async () => {
    const h = fixture({ fetch: async () => { throw new Error('local connection lost'); } });
    const result = await h.service[action]('link-code', 'member');
    assert.equal(result.error.code, 'local_backend_unavailable');
    assert.match(result.error.message, /这台.*后台.*没有回话/);
    assert.doesNotMatch(result.error.message, /Tailscale/);
    assert.equal(h.restarts(), 0);
  });
}

test('status reports in-flight join without requesting the local backend', async () => {
  let release, entered;
  const called = new Promise(resolve => { entered = resolve; });
  const calls = [];
  const h = fixture({ fetch: async url => {
    calls.push(new URL(url).pathname);
    if (url.endsWith('/api/device-link/join')) {
      entered(); await new Promise(resolve => { release = resolve; });
      return { ok: true, json: async () => ({ needsRestart: true }) };
    }
    return { ok: true, json: async () => ({ connected: true }) };
  } });
  const joining = h.service.join('link-code', 'member');
  await called;
  assert.deepEqual(await h.service.status(), { ok: true, value: { operation: 'join', completedSteps: 0 } });
  assert.deepEqual(calls, ['/api/device-link/join']);
  release();
  assert.equal((await joining).ok, true);
  assert.equal(h.restarts(), 1);
});

for (const action of ['retry', 'leave']) {
  test(`status reports in-flight ${action} without requesting the local backend`, async () => {
    let release, entered;
    const called = new Promise(resolve => { entered = resolve; });
    const calls = [];
    const h = fixture({ fetch: async url => {
      calls.push(new URL(url).pathname);
      if (calls.length === 1) { entered(); await new Promise(resolve => { release = resolve; }); }
      return { ok: true, json: async () => url.endsWith('/api/home-group') ? { connected: true } : { needsRestart: false } };
    } });
    const running = h.service[action]();
    await called;
    assert.deepEqual(await h.service.status(), { ok: true, value: { operation: action,
      ...(action === 'retry' ? { completedSteps: 2 } : {}) } });
    assert.equal(calls.length, 1);
    release();
    assert.equal((await running).ok, true);
  });
}

test('C-003 progress follows actual join, restart, connection and offer boundaries', async () => {
  const gate = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
  const joined = gate(), restarting = gate(), connecting = gate(), offering = gate();
  const joinEntered = gate(), restartEntered = gate(), connectionEntered = gate(), offerEntered = gate();
  const h = fixture({ fetch: async url => {
    if (url.endsWith('/api/device-link/join')) { joinEntered.resolve(); await joined.promise; return { ok: true, json: async () => ({ needsRestart: true }) }; }
    if (url.endsWith('/api/home-group')) { connectionEntered.resolve(); await connecting.promise; return { ok: true, json: async () => ({ connected: true }) }; }
    return { ok: true, json: async () => ({ address: 'https://fixture-main.test' }) };
  } });
  h.service.server.restart = async () => { restartEntered.resolve(); await restarting.promise; };
  h.service.setMemberOffer({ join: async () => { offerEntered.resolve(); await offering.promise; return { message: '已递卡' }; } });
  const running = h.service.join('fixture-code', '这台');
  await joinEntered.promise; assert.equal((await h.service.status()).value.completedSteps, 0);
  joined.resolve(); await restartEntered.promise; assert.equal((await h.service.status()).value.completedSteps, 2);
  restarting.resolve(); await connectionEntered.promise; assert.equal((await h.service.status()).value.completedSteps, 2);
  connecting.resolve(); await offerEntered.promise; assert.deepEqual((await h.service.status()).value, { operation: 'join', completedSteps: 3 });
  assert.equal((await h.service.leave()).error.code, 'busy');
  offering.resolve(); assert.equal((await running).ok, true);
  assert.equal((await h.service.status()).value.operation, undefined);
});

test('preload resolves link IPC errors as ordinary objects', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  let api;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../desktop/preload/index.js'), 'utf8'), {
    require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
      ipcRenderer: { invoke: async () => { throw new Error('system path /private/secret'); } } }),
  });
  for (const call of [() => api.createDeviceLinkCode(), () => api.cancelMemberDevice('member'),
    () => api.getDeviceLink(), () => api.joinDeviceLink('code', 'name'),
    () => api.retryDeviceLink(), () => api.leaveDeviceLink()]) {
    const result = await call();
    assert.equal(result.ok, false); assert.equal(result.error.code, 'ipc_unavailable');
    assert.equal(result.error.message.includes('/private/secret'), false);
  }
});

test('lost local join response is not mistaken for upstream refusal or retried', async () => {
  let calls = 0;
  const h = fixture({ fetch: async () => { calls++; throw new Error('local connection lost'); } });
  const result = await h.service.join('link-code', 'member');
  assert.equal(result.error.code, 'local_backend_unavailable');
  assert.match(result.error.message, /检查连接状态/);
  assert.equal(calls, 1); assert.equal(h.restarts(), 0);
});
