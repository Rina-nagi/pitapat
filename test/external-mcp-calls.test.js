'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, addCommand, connect, KEY } = require('./fixtures/external-mcp-harness.cjs');

function records(h) {
  try { return fs.readFileSync(h.log, 'utf8').trim().split('\n').map(JSON.parse); }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return [];
    throw error;
  }
}

async function until(check, message) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function setup(t) {
  const h = await fixture(t);
  h.control = path.join(h.root, 'release-call');
  const added = await addCommand(h, { env: {
    EXTERNAL_MCP_KEY: KEY, EXTERNAL_MCP_LOG: h.log, EXTERNAL_MCP_CALL_CONTROL: h.control,
  } });
  h.id = added.json.entries[0].id;
  const { client } = await connect(h);
  h.cleanups.push(() => client.close());
  await client.listTools();
  return { ...h, client };
}

test('普通JSON-RPC调用错误洗key后原样回，只错这次且不收进程、不改状态', async t => {
  const h = await setup(t);
  const before = { ...h.hub.statusFor(h.id) };
  await assert.rejects(h.client.callTool({ name: 'rpc-error', arguments: {} }), error => {
    assert.equal(error.code, -32042);
    assert.equal(error.message, 'MCP error -32042: ordinary:***');
    const data = JSON.parse('{"__proto__":{"kept":"yes"}}');
    data.details = [{ secret: '***', kept: 'unchanged' }];
    assert.deepEqual(error.data, data);
    return true;
  });
  assert.deepEqual(h.hub.statusFor(h.id), before);
  const next = await h.client.callTool({ name: 'echo', arguments: { text: 'after-error' } });
  assert.equal(next.content[0].text, `echo:after-error:${KEY}`);
  assert.equal(records(h).filter(row => row.kind === 'start').length, 1);
});

test('工具调用跨过60秒仍等外面结果，中转不另加SDK限时', async t => {
  const h = await setup(t);
  const before = { ...h.hub.statusFor(h.id) };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settled = { done: false, result: null, error: null };
  const pending = h.client.callTool({ name: 'wait', arguments: {} }, undefined, { timeout: 120_000 })
    .then(result => { settled.done = true; settled.result = result; }, error => { settled.done = true; settled.error = error; });
  await until(() => records(h).some(row => row.kind === 'call' && row.name === 'wait'), '外面没收到等待调用');
  t.mock.timers.tick(61_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled.done, false, '超过60秒不能自己结束调用');
  assert.deepEqual(h.hub.statusFor(h.id), before);
  fs.writeFileSync(h.control, 'release');
  await pending;
  assert.equal(settled.error, null);
  assert.deepEqual(settled.result.content, [{ type: 'text', text: 'wait-finished' }]);
  assert.equal(records(h).some(row => row.kind === 'cancelled'), false);
  assert.equal(records(h).filter(row => row.kind === 'start').length, 1);
});

test('窗口取消通知传给外面，原进程仍在且状态不变', async t => {
  const h = await setup(t);
  const before = { ...h.hub.statusFor(h.id) };
  const abort = new AbortController();
  const pending = h.client.callTool({ name: 'wait', arguments: {} }, undefined, { signal: abort.signal });
  const rejected = assert.rejects(pending);
  await until(() => records(h).some(row => row.kind === 'call' && row.name === 'wait'), '外面没收到待取消的调用');
  abort.abort();
  await rejected;
  await until(() => records(h).some(row => row.kind === 'cancelled'), '窗口取消没有传到外面');
  assert.deepEqual(h.hub.statusFor(h.id), before);
  const next = await h.client.callTool({ name: 'echo', arguments: { text: 'after-cancel' } });
  assert.equal(next.content[0].text, `echo:after-cancel:${KEY}`);
  assert.equal(records(h).filter(row => row.kind === 'start').length, 1);
});
