'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const fixture = require('./fixtures/workspace-hooks.cjs');

const ROOT = '/api/workspaces/ws/hooks';
const PREVIEW = `${ROOT}/claude`;
const MOVE = `${PREVIEW}/move`;
const SETTINGS = '.claude/settings.json';
const group = command => ({ matcher: '', hooks: [{ type: 'command', command }] });
const opaque = body => assert.equal(JSON.stringify(body).includes(fixture.secret), false);

function snapshot(files) {
  return files.map(file => ({ file, bytes: fs.readFileSync(file), mtime: fs.statSync(file).mtimeMs }));
}

test('真实后台鉴权：桌面三口200，视图只读200搬403，手机/小机/设备403，MCP没有Hook工具', async t => {
  const h = await fixture(t);
  h.json(SETTINGS, fixture.source({ Stop: [group('echo managed')] }));
  const original = fs.readFileSync(h.file(SETTINGS));
  assert.ok(original.toString('utf8').includes(fixture.secret));
  const planned = await h.call('GET', PREVIEW);
  assert.equal(planned.status, 200); opaque(planned.body);
  const fingerprint = planned.body.fingerprint;
  const phoneCode = await h.call('POST', '/api/phone/codes');
  assert.equal(phoneCode.status, 200);
  const phone = await h.call('POST', '/api/phone/pair', { code: phoneCode.body.code }, null);
  assert.equal(phone.status, 200);
  const deviceCode = await h.call('POST', '/api/device-pair/codes');
  assert.equal(deviceCode.status, 200);
  const pair = await h.call('POST', '/api/device-pair/pair', { code: deviceCode.body.code, name: 'Hook测试设备' }, null);
  assert.equal(pair.status, 200);
  const scoped = h.ctx.scopedTokens.create('a');
  const roles = [['phone', phone.body.token], ['view', pair.body.viewKey], ['scoped', scoped], ['device', pair.body.device.key]];
  for (const [role, key] of roles) {
    for (const route of [ROOT, PREVIEW]) {
      const result = await h.call('GET', route, undefined, key);
      assert.equal(result.status, role === 'view' ? 200 : 403, `${role} ${route}`);
      opaque(result.body);
    }
    for (const route of [MOVE, '/API/WORKSPACES/ws/HOOKS/CLAUDE/MOVE/']) {
      const result = await h.call('POST', route, { fingerprint }, key);
      assert.equal(result.status, 403, `${role} ${route}`); opaque(result.body);
    }
  }
  assert.deepEqual(fs.readFileSync(h.file(SETTINGS)), original);
  assert.equal(fs.existsSync(h.file('.mousecrew/hooks-backup')), false);
  const client = new Client({ name: 'hook-boundary-test', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${h.base}/mcp/crew`), {
      requestInit: { headers: { Authorization: `Bearer ${scoped}`, 'X-Mousecrew-Agent': 'a' } },
    }));
    const tools = (await client.listTools()).tools;
    assert.ok(tools.some(tool => tool.name === 'roster_list'), '真实工具目录不是空的');
    assert.equal(tools.some(tool => /hook|claude.*move/i.test(tool.name)), false);
  } finally { await client.close(); }
  assert.equal((await h.call('GET', ROOT)).status, 200);
  const moved = await h.call('POST', MOVE, { fingerprint });
  assert.equal(moved.status, 200); opaque(moved.body);
  assert.notDeepEqual(fs.readFileSync(h.file(SETTINGS)), original, '允许的同批输入真能推进写入');
  assert.equal(fs.existsSync(h.file('.mousecrew/hooks-backup')), true);
});

test('新三口无钥匙401、未知工作区404，迁移只接一个合法fingerprint字段', async t => {
  const h = await fixture(t);
  h.json(SETTINGS, fixture.source({ Stop: [group('echo managed')] }));
  const planned = (await h.call('GET', PREVIEW)).body;
  const before = fs.readFileSync(h.file(SETTINGS));
  for (const [method, route] of [['GET', ROOT], ['GET', PREVIEW], ['POST', MOVE]]) {
    assert.equal((await h.call(method, route, method === 'POST' ? { fingerprint: planned.fingerprint } : undefined, null)).status, 401);
    const missing = await h.call(method, route.replace('/ws/', '/missing/'), method === 'POST' ? { fingerprint: planned.fingerprint } : undefined);
    assert.equal(missing.status, 404); assert.equal(missing.body.code, 'workspace_not_found');
  }
  for (const body of [{}, [], { fingerprint: 1 }, { fingerprint: 'not-a-fingerprint' },
    { fingerprint: planned.fingerprint, env: fixture.secret }]) {
    const result = await h.call('POST', MOVE, body);
    assert.equal(result.status, 400); assert.equal(result.body.code, 'invalid_request'); opaque(result.body);
  }
  assert.deepEqual(fs.readFileSync(h.file(SETTINGS)), before);
  assert.equal(fs.existsSync(h.file('.mousecrew/hooks-backup')), false);
});

test('全局按实际Claude目录去重只统计，插件只列开着的名字和来源，三口不漏env且不动全局/插件目录', async t => {
  const globals = [], pluginDirectories = [];
  const h = await fixture(t, ({ root, windows }) => {
    for (const name of ['global-a', 'global-b']) {
      const home = path.join(root, name);
      const pluginDirectory = path.join(home, 'plugins');
      fs.mkdirSync(pluginDirectory, { recursive: true });
      pluginDirectories.push(pluginDirectory);
      const file = path.join(home, 'settings.json');
      globals.push(file);
      fs.writeFileSync(file, JSON.stringify({ ...fixture.source({ Stop: [group(`echo ${name}`)], Notification: [group('echo notify')] }),
        enabledPlugins: { [`${name}@enabled`]: true, [`${name}@off`]: false } }));
    }
    Object.assign(windows[0], { claudeHomeExplicit: true, claudeHome: path.dirname(globals[0]) });
    windows.push({ ...windows[0], id: 'same-home', displayName: '同目录窗口' });
    windows.push({ ...windows[0], id: 'other-home', displayName: '另一目录窗口', claudeHome: path.dirname(globals[1]) });
  });
  h.json(SETTINGS, { ...fixture.source({ Stop: [group('echo project')] }), enabledPlugins: { 'project@enabled': true, off: false } });
  h.json('.claude/settings.local.json', { ...fixture.source({}), enabledPlugins: { 'local@enabled': true } });
  assert.ok(fs.readFileSync(globals[0], 'utf8').includes(fixture.secret));
  const initial = snapshot(globals);
  fs.appendFileSync(globals[0], ' ');
  assert.notDeepEqual(snapshot(globals), initial, '全局快照在已知有写时真会变');
  const before = snapshot(globals);
  const reads = [];
  const interfaces = [[fs, 'readdirSync'], [fs.promises, 'readdir'], [fs, 'readFileSync'], [fs.promises, 'readFile'],
    [fs, 'openSync'], [fs.promises, 'open'], [fs, 'opendirSync'], [fs.promises, 'opendir']];
  for (const [owner, method] of interfaces) {
    const original = owner[method].bind(owner);
    t.mock.method(owner, method, (target, ...args) => {
      if (typeof target === 'string' && pluginDirectories.some(directory =>
        path.relative(directory, path.resolve(target)) === '' || path.resolve(target).startsWith(`${directory}${path.sep}`))) reads.push(target);
      return original(target, ...args);
    });
  }
  await fs.promises.readdir(pluginDirectories[0]);
  assert.equal(reads.length, 1, '同批路径确实会被IO观测点记到');
  reads.length = 0;
  const result = await h.call('GET', PREVIEW);
  assert.equal(result.status, 200); opaque(result.body);
  assert.deepEqual(result.body.global, globals.map(file => ({ path: file, counts: { Stop: 1, Notification: 1 }, status: 'ready' })));
  assert.deepEqual(result.body.plugins, [
    { name: 'project@enabled', from: SETTINGS }, { name: 'local@enabled', from: '.claude/settings.local.json' },
    { name: 'global-a@enabled', from: globals[0] }, { name: 'global-b@enabled', from: globals[1] },
  ]);
  const moved = await h.call('POST', MOVE, { fingerprint: result.body.fingerprint });
  assert.equal(moved.status, 200); opaque(moved.body);
  opaque((await h.call('GET', ROOT)).body);
  assert.deepEqual(reads, []);
  assert.deepEqual(snapshot(globals), before);
});
