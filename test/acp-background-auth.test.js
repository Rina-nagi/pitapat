'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeAgent } = require('../src/config');
const { createRequireToken } = require('../src/lib/require-token');
const createBackgroundMcpRouter = require('../src/routes/background-mcp');
const Fixture = require('./acp-background-fixture.cjs');

test('App后台令牌门：真requireToken拒无钥匙、手机/设备/后台、pi/Claude、委派、分叉钥匙与头冒名', { timeout: 30000 }, async t => {
  const r = await Fixture.setup(t);
  const manager = r.ctx.manager;
  for (const runner of ['pi', 'claude']) manager.add(normalizeAgent({
    id: runner, runner, transport: 'local', workDir: r.runtime.cfg.workDir,
    ...(runner === 'pi' ? { pi: { provider: 'provider-a', model: 'fixture' } } : {}),
  }));
  const registry = r.ctx.scopedTokens;
  const credential = r.runtime.runner.token;
  const gate = createRequireToken({ loadToken: () => 'server-fixture', scopedTokens: registry,
    deviceKeys: { authenticate: token => token === 'device-fixture' ? { id: 'device' } : null, trackConnection() {} },
    phoneKeys: { authenticate: token => token === 'phone-fixture' ? { id: 'phone' } : null, trackConnection() {} },
  });
  const app = express();
  app.use(express.json());
  app.use(createBackgroundMcpRouter({ manager, requireToken(req, res, next) { if (gate(req, res)) next(); } }));
  const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}/mcp/background`;
  const file = path.join(r.root, 'auth-side-effect');
  const command = r.command('auth-side-effect', `require('node:fs').writeFileSync(${JSON.stringify(file)},'ran');`);
  const request = (token, claimed) => fetch(url, { method: 'POST', headers: {
    Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
    'X-Mousecrew-Agent': claimed, ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'background_run', arguments: { command, waitSeconds: 0 } } }) });
  const good = await request(credential, 'window-0');
  assert.equal(good.status, 200);
  const content = await good.text();
  assert.match(content, /logPath/);
  await Fixture.until(() => r.runtime.backgroundTaskCount() === 0 && fs.existsSync(file)
    && fs.readFileSync(file, 'utf8') === 'ran', 'authorized command actually finished');
  assert.equal(fs.readFileSync(file, 'utf8'), 'ran');
  fs.unlinkSync(file);
  for (const [label, token, claimed] of [
    ['no token', null, 'window-0'], ['server', 'server-fixture', 'window-0'],
    ['phone', 'phone-fixture', 'window-0'], ['device', 'device-fixture', 'window-0'],
    ['pi process', registry.create('pi'), 'pi'], ['Claude process', registry.create('claude'), 'claude'],
    ['delegated', registry.delegate(credential), 'window-0'],
    ['prewrite process', registry.create('window-0'), 'window-0'],
    ['header impersonation', credential, 'claude'],
  ]) {
    const response = await request(token, claimed);
    assert.ok([401, 403].includes(response.status), `${label}: ${response.status}`);
    await response.body?.cancel();
    assert.equal(fs.existsSync(file), false, label);
  }
  const get = manager.get.bind(manager);
  const currentKind = t.mock.method(manager, 'get', id => {
    const cfg = get(id);
    return id === r.runtime.cfg.id ? { ...cfg, runner: 'pi' } : cfg;
  });
  try {
    const response = await request(credential, 'window-0');
    await response.body?.cancel();
    assert.equal(response.status, 403, 'pi当前种类门不能认残留ACP对象和真钥匙');
    assert.equal(fs.existsSync(file), false);
  } finally {
    currentKind.mock.restore();
  }
});

for (const name of ['background_output', 'background_input', 'background_stop']) test(`App后台任务：另一个真实ACP窗口不能按任务号${name}本窗任务`, { timeout: 30000 }, async t => {
  const r = await Fixture.setup(t, { count: 2 });
  const other = r.runtimes[1];
  other.start();
  await Fixture.until(() => other.runner.currentSessionId, 'second ACP ready');
  const command = r.command('owner-task', `console.log('owner-only-output');process.stdin.resume();`);
  const task = r.decode(await r.call('background_run', { command, waitSeconds: 0 }));
  const own = r.decode(await r.call('background_list', {}));
  assert.equal(own[0].id, task.id);
  const result = await r.call(name, { taskId: task.id, ...(name === 'background_input' ? { text: 'not-owner' } : {}) }, other);
  assert.equal(result.isError, true, name);
  assert.match(result.content[0].text, /Unknown background task|not started|没有|未知|Unknown task/i);
  assert.equal(r.runtime.backgroundTaskCount(), 1, name);
  const list = r.decode(await r.call('background_list', {}, other));
  assert.deepEqual(list, []);
  r.decode(await r.call('background_stop', { taskId: task.id }));
  await Fixture.until(() => r.runtime.backgroundTaskCount() === 0, 'owner stop succeeded');
});
