'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { KEY, fixture, call, addCommand, connect } = require('./fixtures/external-mcp-harness.cjs');

function rows(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}

test('合法外部名字 __proto__ 在Claude和pi配置原文中都是自己的条目', async t => {
  const h = await fixture(t);
  const names = ['ordinary', '__proto__', 'constructor', 'toString'];
  for (const name of names) assert.equal((await addCommand(h, { name })).status, 200);
  const mcp = h.openSession();
  const args = mcp.claude().args;
  const claude = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers;
  const pi = JSON.parse(fs.readFileSync(mcp.pi().path, 'utf8')).mcpServers;
  for (const servers of [claude, pi]) {
    assert.deepEqual(Object.keys(servers).sort(), names.toSorted());
    for (const name of names) {
      assert.equal(Object.hasOwn(servers, name), true);
      assert.match(servers[name].url, /\/mcp\/ext\//);
      assert.equal(servers[name].headers.Authorization, `Bearer ${h.token}`);
    }
  }
});

test('旧会话调原工具不启动新增项，下次会话才带上', async t => {
  const h = await fixture(t);
  const first = await addCommand(h, { name: 'existing' });
  h.id = first.json.entries[0].id;
  assert.deepEqual(h.openSession().pi().serverNames, ['existing']);
  const { client } = await connect(h);
  h.cleanups.push(() => client.close());
  assert.ok((await client.listTools()).tools.length);
  const laterLog = path.join(h.work, 'later.jsonl');
  const second = await addCommand(h, { name: 'later', env: { EXTERNAL_MCP_LOG: laterLog } });
  const later = second.json.entries.find(entry => entry.name === 'later');
  assert.equal(fs.existsSync(laterLog), false);
  const reply = await client.callTool({ name: 'echo', arguments: { text: 'old-session' } });
  assert.equal(reply.isError, undefined);
  if ([...h.hub.records.values()].some(record => record.entry.id === later.id)) {
    const deadline = Date.now() + 10000;
    while (!rows(laterLog).some(row => row.kind === 'start') && Date.now() < deadline) await delay(15);
  }
  assert.equal(fs.existsSync(laterLog), false, '旧会话调用已有工具时提前启动了新增项');
  const nextToken = h.scopedTokens.create(h.cfg.id);
  assert.deepEqual(h.openSession(nextToken).pi().serverNames.sort(), ['existing', 'later']);
  const next = await connect(h, nextToken, later.id);
  h.cleanups.push(() => next.client.close());
  assert.ok((await next.client.listTools()).tools.length);
  assert.ok(rows(laterLog).some(row => row.kind === 'start'), '新会话应真实启动新增项，证明启动记录可观察');
});

test('清单项跟 Claude Code 配置同名照样带上：四种配置都带清单那项、不带本机那份、不记同名', async t => {
  const lines = [];
  const h = await fixture(t, { logbook: { append: line => lines.push(line) } });
  h.cfg.claudeHomeExplicit = true;
  fs.mkdirSync(h.cfg.claudeHome, { recursive: true });
  const local = { command: '/fixture/local-foo', args: ['local'] };
  fs.writeFileSync(path.join(h.cfg.claudeHome, '.claude.json'), JSON.stringify({ mcpServers: { foo: local } }), { mode: 0o600 });
  fs.writeFileSync(path.join(h.work, '.mcp.json'), JSON.stringify({ mcpServers: { foo: local } }), { mode: 0o600 });
  const added = await addCommand(h, { name: 'foo' });
  h.id = added.json.entries[0].id;
  const current = h.openSession();
  const args = current.claude().args;
  assert.equal(args[0], '--strict-mcp-config');
  const claude = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers;
  const pi = JSON.parse(fs.readFileSync(current.pi().path, 'utf8')).mcpServers;
  const acp = Object.fromEntries(current.acp().map(server => [server.name, server]));
  for (const servers of [claude, pi, acp]) {
    assert.deepEqual(Object.keys(servers), ['foo']);
    assert.match(servers.foo.url, new RegExp(`/mcp/ext/${h.id}$`));
    assert.equal(servers.foo.command, undefined);
  }
  const { client } = await connect(h);
  h.cleanups.push(() => client.close());
  assert.ok((await client.listTools()).tools.length);
  assert.equal(lines.some(line => line.text.includes('同名')), false);
});

test('批量发现遵从逐项实时停用：只连A不启动已停用的B', async t => {
  const h = await fixture(t);
  const first = await addCommand(h, { name: 'active' });
  const otherLog = path.join(h.work, 'disabled.jsonl');
  const second = await addCommand(h, { name: 'disabled', env: { EXTERNAL_MCP_LOG: otherLog } });
  const other = second.json.entries.find(entry => entry.name === 'disabled');
  h.openSession();
  assert.equal((await call(h, 'PUT', `/api/mcp/external/${other.id}/enabled`, { enabled: false })).status, 200);
  assert.equal(h.store.get(other.id).entry.enabled, false);
  const a = await connect(h, h.token, first.json.entries[0].id);
  h.cleanups.push(() => a.client.close());
  assert.ok((await a.client.listTools()).tools.length);
  await Promise.allSettled([...h.hub.prepareWindow(h.token).values()]);
  assert.ok(rows(h.log).some(row => row.kind === 'start'));
  assert.equal(fs.existsSync(otherLog), false, '只访问A时不应真实启动已停用的B');
  assert.equal((await call(h, 'PUT', `/api/mcp/external/${other.id}/enabled`, { enabled: true })).status, 200);
  const nextToken = h.scopedTokens.create(h.cfg.id);
  const b = await connect(h, nextToken, other.id);
  h.cleanups.push(() => b.client.close());
  assert.ok((await b.client.listTools()).tools.length);
  assert.ok(rows(otherLog).some(row => row.kind === 'start'), '允许启动时同一记录必须可观察');
});

test('Claude Code 配置坏了不再挡开窗：四种配置照常拼', async t => {
  const h = await fixture(t);
  h.cfg.claudeHomeExplicit = true;
  fs.mkdirSync(h.cfg.claudeHome, { recursive: true });
  fs.writeFileSync(path.join(h.cfg.claudeHome, '.claude.json'), '{broken', { mode: 0o600 });
  fs.writeFileSync(path.join(h.work, '.mcp.json'), '{broken', { mode: 0o600 });
  for (const runner of ['claude', 'pi', 'acp']) {
    const mcp = h.external.createMcpConfig({ ...h.cfg, runner }, {
      processAccess: { token: h.token, configDirectory: path.join(h.root, `${runner}-mcp`) },
    });
    assert.deepEqual(mcp.claude().args, ['--strict-mcp-config']);
    assert.deepEqual(mcp.pi().serverNames, []);
    assert.deepEqual(mcp.acp(), []);
  }
});

test('会话先登记但外端未起，首次启动读取改后的配置', async t => {
  const h = await fixture(t);
  const added = await addCommand(h);
  h.id = added.json.entries[0].id;
  h.openSession();
  assert.equal(fs.existsSync(h.log), false);
  const nextKey = `${KEY}-updated`;
  const patched = await call(h, 'PATCH', `/api/mcp/external/${h.id}`, { env: { EXTERNAL_MCP_KEY: nextKey } });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(h.store.get(h.id).entry.env.EXTERNAL_MCP_KEY, nextKey);
  assert.equal(fs.existsSync(h.log), false);
  const { client } = await connect(h);
  h.cleanups.push(() => client.close());
  const reply = await client.callTool({ name: 'echo', arguments: { text: 'first' } });
  assert.equal(reply.content[0].text, `echo:first:${nextKey}`);
  assert.equal(rows(h.log).find(row => row.kind === 'start').key, nextKey);
});

test('同一窗口改配置后旧实例退出，重连调用后列工具返回当前实例名单', async t => {
  const h = await fixture(t);
  const added = await addCommand(h);
  h.id = added.json.entries[0].id;
  const { client } = await connect(h);
  h.cleanups.push(() => client.close());
  const oldNames = ['echo', 'picture', 'die'];
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), oldNames);
  const control = path.join(h.work, 'release-call');
  fs.writeFileSync(control, 'ready');
  const patched = await call(h, 'PATCH', `/api/mcp/external/${h.id}`, {
    env: { EXTERNAL_MCP_CALL_CONTROL: control },
  });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(h.store.get(h.id).entry.env.EXTERNAL_MCP_CALL_CONTROL, control);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), oldNames);
  assert.equal((await client.callTool({ name: 'die', arguments: {} })).isError, true);
  const next = await client.callTool({ name: 'wait', arguments: {} });
  assert.deepEqual(next.content, [{ type: 'text', text: 'wait-finished' }]);
  assert.equal(rows(h.log).filter(row => row.kind === 'start').length, 2);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name),
    [...oldNames, 'rpc-error', 'wait'], '重连调用成功后 tools/list 必须返回当前实例的新名单');
});

test('同一会话串行列两项不回的工具表，共用首次并行的十秒而不再排第二轮', async t => {
  const h = await fixture(t);
  const items = [];
  for (const name of ['slow_one', 'slow_two']) {
    const log = path.join(h.work, `${name}.jsonl`);
    const posted = await addCommand(h, { name, env: { EXTERNAL_MCP_LOG: log, EXTERNAL_MCP_HANG_LIST: 'yes' } });
    items.push({ id: posted.json.entries.find(entry => entry.name === name).id, log });
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const a = await connect(h, h.token, items[0].id);
    const b = await connect(h, h.token, items[1].id);
    h.cleanups.push(() => a.client.close(), () => b.client.close());
    const deadline = Date.now() + 10000;
    while (!items.every(item => rows(item.log).some(row => row.kind === 'list')) && Date.now() < deadline) await delay(15);
    assert.ok(items.every(item => rows(item.log).some(row => row.kind === 'list')), '两项应在同一预算内并行收到列工具请求');
    const list = h.hub.listTools;
    let entered, finished = false;
    t.mock.method(h.hub, 'listTools', function (...args) {
      const result = list.apply(this, args);
      entered();
      return result.then(value => { finished = true; return value; }, error => { finished = true; throw error; });
    });
    const hitA = new Promise(resolve => { entered = resolve; });
    const pendingA = a.client.listTools();
    await hitA;
    t.mock.timers.tick(10000);
    assert.deepEqual((await pendingA).tools, []);
    assert.equal(h.hub.statusFor(items[1].id).state, 'failed');
    finished = false;
    const hitB = new Promise(resolve => { entered = resolve; });
    const pendingB = b.client.listTools();
    await hitB;
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    const finishedWithinWindowBudget = finished;
    t.mock.timers.tick(10000);
    assert.deepEqual((await pendingB).tools, []);
    assert.equal(finishedWithinWindowBudget, true, '串行列第二项又要一个十秒预算');
  } finally {
    t.mock.timers.reset();
  }
});
