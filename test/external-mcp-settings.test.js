'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { TOKEN, KEY, FIXTURE, fixture, call, addCommand, connect, rpc, initializeBody } = require('./fixtures/external-mcp-harness.cjs');
const posix = process.platform !== 'win32';

test('设置接口：名字和网址规则、改值不填保留原值、只放主令牌', async (t) => {
  const h = await fixture(t);
  const added = await addCommand(h, { name: 'A-b', env: { EXTERNAL_MCP_KEY: KEY } });
  assert.equal(added.status, 200, added.text);
  const id = added.json.entries[0].id;
  assert.equal(added.text.includes(KEY), false);

  const patched = await call(h, 'PATCH', `/api/mcp/external/${id}`, { env: { EXTERNAL_MCP_KEY: '' } });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.text.includes(KEY), false);
  assert.equal(JSON.parse(fs.readFileSync(h.store.file, 'utf8')).entries[0].env.EXTERNAL_MCP_KEY, KEY);
  assert.deepEqual(patched.json.entries[0].env, [{ name: 'EXTERNAL_MCP_KEY', filled: true }]);

  for (const name of ['a_B', 'mousecrew_x', 'MouseCrewX', 'kimi-cu']) {
    const bad = await addCommand(h, { name });
    assert.equal(bad.status, 400, `${name}: ${bad.text}`);
  }
  for (const url of ['http://example.com/mcp', 'https://user:pass@example.com/mcp', 'file:///tmp/x']) {
    const bad = await call(h, 'POST', '/api/mcp/external', {
      name: 'remote', type: 'url', url, headers: { Authorization: KEY }, workspaceId: 'desk',
    });
    assert.equal(bad.status, 400, `${url}: ${bad.text}`);
  }
  const local = await call(h, 'POST', '/api/mcp/external', {
    name: 'local', type: 'url', url: 'http://127.0.0.1:3456/mcp', headers: { Authorization: KEY }, workspaceId: 'desk',
  });
  assert.equal(local.status, 200, local.text);
  assert.equal(local.text.includes(KEY), false);
  assert.deepEqual(local.json.entries.find(entry => entry.name === 'local').headers, [
    { name: 'Authorization', filled: true },
  ]);

  for (const token of ['phone-key', 'device-key', 'view-key', 'linked-key', h.token]) {
    const refused = await call(h, 'GET', '/api/mcp/external', undefined, token);
    assert.equal(refused.status, 403, token);
  }
  const listed = await call(h, 'GET', '/api/mcp/external');
  assert.equal(listed.status, 200);
  assert.equal(listed.text.includes(KEY), false, 'GET清单不能回key原值');
  assert.deepEqual(listed.json.entries.find(entry => entry.name === 'A-b').env, [{ name: 'EXTERNAL_MCP_KEY', filled: true }]);
});

test('中转口：主令牌、设备和手机钥匙进不来，伪造窗口头 401，勾选和停用逐请求生效', async (t) => {
  const h = await fixture(t);
  const added = await addCommand(h);
  h.id = added.json.entries[0].id;
  const body = initializeBody();
  assert.equal((await rpc(h, h.id, body, TOKEN)).status, 401, '主令牌');
  assert.equal((await rpc(h, h.id, body, 'device-key')).status, 403, '设备钥匙');
  assert.equal((await rpc(h, h.id, body, 'phone-key')).status, 403, '手机钥匙');
  const other = h.scopedTokens.create('window-b');
  assert.equal((await rpc(h, h.id, body, other, 'window-a')).status, 401, '别窗令牌伪造头');

  const unchecked = await call(h, 'POST', '/api/mcp/external', {
    name: 'unchecked', type: 'command', command: process.execPath, args: [FIXTURE],
  });
  const uncheckedId = unchecked.json.entries.find(entry => entry.name === 'unchecked').id;
  assert.equal((await rpc(h, uncheckedId, body)).status, 403);

  const initialized = await rpc(h, h.id, body);
  assert.equal(initialized.status, 200, await initialized.text());
  const disabled = await call(h, 'PUT', `/api/mcp/external/${h.id}/enabled`, { enabled: false });
  assert.equal(disabled.status, 200, disabled.text);
  assert.equal((await rpc(h, h.id, body)).status, 403, '停用后下一次请求就拒');
  await call(h, 'PUT', `/api/mcp/external/${h.id}/enabled`, { enabled: true });
  assert.equal((await rpc(h, h.id, body)).status, 200);
  await call(h, 'PUT', `/api/mcp/external/${h.id}/workspaces/desk`, { enabled: false });
  assert.equal((await rpc(h, h.id, body)).status, 403, '取消勾后下一次请求就拒');
  await call(h, 'PUT', `/api/mcp/external/${h.id}/workspaces/desk`, { enabled: true });
  assert.equal((await rpc(h, h.id, body)).status, 200);
  await call(h, 'DELETE', `/api/mcp/external/${h.id}`);
  assert.equal((await rpc(h, h.id, body)).status, 404, '删除后下一次请求就拒');

  h.scopedTokens.revoke(h.token);
  assert.equal((await rpc(h, h.id, body)).status, 401);
});
test('改 key：已经开着的窗口照旧，下一次开会话用新值', async (t) => {
  const h = await fixture(t);
  const added = await addCommand(h);
  h.id = added.json.entries[0].id;
  const first = await connect(h);
  const before = await first.client.callTool({ name: 'echo', arguments: { text: 'old' } });
  assert.equal(before.content[0].text, `echo:old:${KEY}`);

  const nextKey = ['sk', 'external', 'new-0123456789'].join('-');
  const patched = await call(h, 'PATCH', `/api/mcp/external/${h.id}`, {
    env: { EXTERNAL_MCP_KEY: nextKey },
  });
  assert.equal(patched.status, 200, patched.text);
  const oldAgain = await first.client.callTool({ name: 'echo', arguments: { text: 'old2' } });
  assert.equal(oldAgain.content[0].text, `echo:old2:${KEY}`, '已起的那份不被改掉');

  const nextToken = h.scopedTokens.create('window-a');
  const second = await connect(h, nextToken);
  const fresh = await second.client.callTool({ name: 'echo', arguments: { text: 'new' } });
  assert.equal(fresh.content[0].text, `echo:new:${nextKey}`);
  await first.client.close();
  await second.client.close();
  h.scopedTokens.revoke(nextToken);
});

test('私有文件权限松了就当没配，不能拿里面的 key 去连', { skip: posix ? false : 'Windows 走 ACL，chmod 造不出松权限' }, async (t) => {
  const h = await fixture(t);
  const added = await addCommand(h);
  assert.equal(added.status, 200, added.text);
  fs.chmodSync(h.store.file, 0o644);
  const got = await call(h, 'GET', '/api/mcp/external');
  assert.deepEqual(got.json, { entries: [], error: 'external_mcp_file_unsafe' });
  assert.equal(got.text.includes(KEY), false);
  const refused = await addCommand(h, { name: 'another' });
  assert.equal(refused.status, 409);
  fs.chmodSync(h.store.file, 0o600);
  assert.equal((await call(h, 'GET', '/api/mcp/external')).json.entries.length, 1);
});
