'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { fixture, call, addCommand, connect } = require('./fixtures/external-mcp-harness.cjs');

test('首轮失败后修好并调用接通，下一次 tools/list 返回当前实例名单', async t => {
  const h = await fixture(t);
  const added = await addCommand(h, { command: path.join(h.root, 'missing-command') });
  h.id = added.json.entries[0].id;
  const { client } = await connect(h);
  h.cleanups.push(() => client.close());
  assert.deepEqual((await client.listTools()).tools, []);
  assert.equal(h.hub.statusFor(h.id).state, 'failed');
  assert.equal((await call(h, 'PATCH', `/api/mcp/external/${h.id}`, { command: process.execPath })).status, 200);
  assert.equal((await client.callTool({ name: 'picture', arguments: {} })).content[0].type, 'image');
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['echo', 'picture', 'die']);
});
