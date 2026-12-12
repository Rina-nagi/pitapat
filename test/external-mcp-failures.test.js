'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const CommandProcesses = require('./command-processes');
const { fixture, addCommand, connect, KEY } = require('./fixtures/external-mcp-harness.cjs');

function rows(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}

test('握手正常但工具表不回：中转十秒后回空表，状态记失败', async t => {
  const h = await fixture(t);
  const log = path.join(h.root, 'hung-list.jsonl');
  const added = await addCommand(h, { env: { EXTERNAL_MCP_LOG: log, EXTERNAL_MCP_HANG_LIST: 'hang-list-fixture' } });
  h.id = added.json.entries[0].id;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client } = await connect(h);
  const deadline = Date.now() + 10000;
  while (!rows(log).some(row => row.kind === 'list') && Date.now() < deadline) await delay(20);
  assert.ok(rows(log).some(row => row.kind === 'list'), '假 MCP 已握手并收到 tools/list');
  let entered;
  const onList = new Promise(resolve => { entered = resolve; });
  const listTools = h.hub.listTools;
  t.mock.method(h.hub, 'listTools', function (...args) { entered(); return listTools.apply(this, args); });
  const pending = client.listTools();
  await onList;
  t.mock.timers.tick(10000);
  assert.deepEqual((await pending).tools, []);
  assert.deepEqual(h.hub.statusFor(h.id), { state: 'failed', reason: '10 秒没回' });
  t.mock.timers.reset();
  await client.close();
});

test('外面中途死了：该次返回错误，下次调用重起并把工具原样返回', async t => {
  const h = await fixture(t);
  const added = await addCommand(h);
  h.id = added.json.entries[0].id;
  const { client } = await connect(h);
  assert.equal((await client.listTools()).tools.length, 3);
  const failed = await client.callTool({ name: 'die', arguments: {} });
  assert.equal(failed.isError, true);
  assert.ok(failed.content[0].text);
  assert.equal(failed.content[0].text.includes(KEY), false);
  const next = await client.callTool({ name: 'echo', arguments: { text: 'after-restart' } });
  assert.deepEqual(next.content, [{ type: 'text', text: `echo:after-restart:${KEY}` }]);
  const calls = rows(h.log);
  assert.equal(calls.filter(row => row.kind === 'start').length, 2);
  assert.equal(calls.filter(row => row.kind === 'call' && row.name === 'echo').length, 1);
  await client.close();
  h.scopedTokens.revoke(h.token);
  await h.hub.close();
  assert.equal(h.hub.closing.size, 0);
});

test('没勾的口子拒绝请求，真实命令没有启动', async t => {
  const h = await fixture(t);
  const log = path.join(h.root, 'unchecked.jsonl');
  const added = await addCommand(h, { workspaceId: undefined, env: { EXTERNAL_MCP_LOG: log } });
  h.id = added.json.entries[0].id;
  await assert.rejects(connect(h), { code: 403 });
  assert.equal(fs.existsSync(log), false);
  await CommandProcesses.waitFor(() => h.hub.records.size === 0, 1000);
});
