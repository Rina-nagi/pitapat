'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ExternalMcpStore = require('../src/lib/ExternalMcpStore');
const { oauthFixture, authPath, begin, browserCode, complete, hold, call, connect } = require('./fixtures/external-mcp-oauth-harness.cjs');

const invoke = (client, text) => client.callTool({ name: 'authorized_echo', arguments: { text } });
const calls = h => h.remote.seen.mcp.filter(request => request.body?.method === 'tools/call');
const read = h => new ExternalMcpStore({ file: h.store.file }).get(h.id).entry;

async function windows(h) {
  const first = await connect(h);
  const otherToken = h.createWindow('window-b');
  const second = await connect(h, otherToken, h.id, 'window-b');
  h.cleanups.push(() => first.client.close(), () => second.client.close());
  return [first.client, second.client];
}

test('首轮 401 发现授权需要，授权后下一次 tools/list 恢复；真进程令牌调用带 Bearer，拨钟后用新令牌', async t => {
  const h = await oauthFixture(t);
  const { client } = await connect(h);
  h.cleanups.push(() => client.close());
  assert.deepEqual((await client.listTools()).tools, []);
  assert.equal(h.hub.statusFor(h.id).state, 'auth_required');
  assert.match((await complete(h)).text, /授权好了/);
  const firstAccess = h.remote.state.access;
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['authorized_echo']);
  assert.deepEqual((await invoke(client, 'first')).content, [{ type: 'text', text: 'first' }]);
  assert.equal(calls(h).at(-1).authorization, `Bearer ${firstAccess}`);
  assert.equal(read(h).oauth.tokens.access_token, firstAccess, '从新建存储对象的权威读口读回');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120001 });
  assert.deepEqual((await invoke(client, 'after-expiry')).content, [{ type: 'text', text: 'after-expiry' }]);
  assert.equal(h.remote.seen.refreshes.length, 1);
  assert.notEqual(h.remote.state.access, firstAccess);
  assert.equal(calls(h).at(-1).authorization, `Bearer ${h.remote.state.access}`);
  assert.equal(read(h).oauth.tokens.access_token, h.remote.state.access);
});

test('401 只在提示公布说明地址：沿该地址发现并开始授权，窗口调用本身不发起授权', async t => {
  const h = await oauthFixture(t, { metadataPath: '/oauth/resource-description' });
  const { client } = await connect(h);
  h.cleanups.push(() => client.close());
  assert.deepEqual((await client.listTools()).tools, []);
  assert.equal(h.hub.statusFor(h.id).state, 'auth_required');
  assert.deepEqual((await call(h, 'GET', authPath(h))).json.links, []);
  assert.equal(h.remote.seen.authorizations.length, 0);
  assert.equal(h.remote.seen.registrations.length, 0);
  assert.match((await complete(h)).text, /授权好了/);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['authorized_echo']);
  assert.equal((await invoke(client, 'hint-only')).content[0].text, 'hint-only');
  assert.equal(calls(h).at(-1).authorization, `Bearer ${h.remote.state.access}`);
  assert.equal(read(h).oauth.server.resourceMetadataUrl, `${h.remote.base}/oauth/resource-description`);
  assert.match((await complete(h)).text, /授权好了/, '完成后重新授权沿私有文件保存的说明入口');
  assert.equal(h.remote.seen.requests.filter(request => request.path === '/oauth/resource-description').length, 3);
  assert.equal(h.remote.seen.requests.some(request => request.path.startsWith('/.well-known/oauth-protected-resource')), false);
});

test('普通 401 没有授权提示：即使默认说明可读也不误报浏览器授权，不发起发现', async t => {
  const h = await oauthFixture(t, { challenge: false });
  const { client } = await connect(h);
  h.cleanups.push(() => client.close());
  assert.deepEqual((await client.listTools()).tools, []);
  assert.equal(h.hub.statusFor(h.id).state, 'failed');
  assert.equal(h.remote.seen.requests.some(request => request.path.startsWith('/.well-known/')), false);
  assert.deepEqual((await call(h, 'GET', authPath(h))).json.links, []);
  assert.equal(h.remote.seen.authorizations.length, 0);
});

test('授权完成后迟到和重复取消：等待为空，持久凭据不变，下一次真实工具调用仍带原 Bearer', async t => {
  const h = await oauthFixture(t);
  assert.match((await complete(h)).text, /授权好了/);
  const { client } = await connect(h);
  h.cleanups.push(() => client.close());
  assert.equal((await invoke(client, 'before-cancel')).content[0].text, 'before-cancel');
  assert.deepEqual((await call(h, 'GET', authPath(h))).json.links, []);
  const credentials = read(h).oauth;
  for (let repeat = 0; repeat < 2; repeat++) {
    assert.equal((await call(h, 'DELETE', authPath(h))).status, 200);
  }
  assert.deepEqual(read(h).oauth, credentials);
  const result = await invoke(client, 'after-cancel');
  assert.deepEqual(result.content, [{ type: 'text', text: 'after-cancel' }]);
  assert.equal(result.isError, undefined);
  assert.equal(h.hub.statusFor(h.id).state, 'connected');
  assert.equal(calls(h).at(-1).authorization, `Bearer ${h.remote.state.access}`);
  assert.equal(h.remote.seen.authorizations.length, 1);
});

test('并发续期：两扇真实窗口过期同时调，只一次轮换且两边成功', async t => {
  const h = await oauthFixture(t);
  assert.match((await complete(h)).text, /授权好了/);
  const clients = await windows(h);
  await Promise.all(clients.map((client, index) => invoke(client, `before-${index}`)));
  const previous = h.remote.state.refresh;
  h.remote.state.holdRefresh = hold();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120001 });
  const pending = Promise.all(clients.map((client, index) => invoke(client, `concurrent-${index}`)));
  await h.remote.state.holdRefresh.entered.promise;
  h.remote.state.holdRefresh.release.resolve();
  const results = await pending;
  assert.equal(h.remote.seen.refreshes.length, 1);
  assert.equal(h.remote.seen.refreshes[0].refresh_token, previous);
  assert.notEqual(h.remote.state.refresh, previous);
  assert.deepEqual(results.map(result => result.content[0].text), ['concurrent-0', 'concurrent-1']);
  assert.ok(results.every(result => !result.isError));
  assert.notEqual(h.hub.statusFor(h.id).state, 'auth_invalid');
  assert.ok(calls(h).slice(-2).every(request => request.authorization === `Bearer ${h.remote.state.access}`));
});

test('401 续期：后来到的旧令牌 401 直接用已换的新令牌重试，不重复续期', async t => {
  const h = await oauthFixture(t);
  await complete(h);
  const [first, second] = await windows(h);
  await Promise.all([invoke(first, 'before-one'), invoke(second, 'before-two')]);
  const old = h.remote.state.access;
  h.remote.state.deniedAccess.add(old);
  h.remote.state.hold401 = hold();
  const late = invoke(second, 'late-401');
  await h.remote.state.hold401.entered.promise;
  const renewed = await invoke(first, 'first-401');
  assert.equal(renewed.content[0].text, 'first-401');
  assert.equal(h.remote.seen.refreshes.length, 1);
  h.remote.state.hold401.release.resolve();
  assert.equal((await late).content[0].text, 'late-401');
  assert.equal(h.remote.seen.refreshes.length, 1);
  assert.equal(calls(h).at(-1).authorization, `Bearer ${h.remote.state.access}`);
});

for (const denial of ['续期被拒', '续期401 invalid_client被拒']) {
  test(`${denial}：本次人话错误且授权失效，没有授权请求或新等待网址`, async t => {
    const h = await oauthFixture(t);
    await complete(h);
    const { client } = await connect(h);
    h.cleanups.push(() => client.close());
    assert.equal((await invoke(client, 'positive-control')).content[0].text, 'positive-control');
    const before = { authorize: h.remote.seen.authorizations.length, register: h.remote.seen.registrations.length };
    if (denial === '续期被拒') h.remote.state.refuseRefresh = true;
    else h.remote.state.refreshResponse = { status: 401, body: { error: 'invalid_client' } };
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120001 });
    const result = await invoke(client, 'expired');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /授权.*失效.*重新/);
    assert.equal(h.hub.statusFor(h.id).state, 'auth_invalid');
    assert.equal(read(h).oauth.invalid, true);
    assert.equal(h.remote.seen.refreshes.length, 1);
    assert.equal(h.remote.seen.authorizations.length, before.authorize);
    assert.equal(h.remote.seen.registrations.length, before.register);
    assert.deepEqual((await call(h, 'GET', authPath(h))).json.links, []);
    const visible = `${JSON.stringify(result)}${(await call(h, 'GET', '/api/mcp/external')).text}${JSON.stringify(h.logs)}`;
    for (const secret of [h.remote.state.access, h.remote.state.refresh]) assert.equal(visible.includes(secret), false);
  });
}

for (const [failure, response] of [
  ['服务器关掉', null],
  ['令牌端点503', { status: 503, body: { error: 'temporarily_unavailable' } }],
  ['令牌端点503带invalid_grant', { status: 503, body: { error: 'invalid_grant' } }],
  ['令牌端点429带invalid_grant', { status: 429, body: { error: 'invalid_grant' } }],
]) {
  test(`续期暂时失败 ${failure}：私有文件不变，恢复后下一次调用续上`, async t => {
    const h = await oauthFixture(t);
    await complete(h);
    const { client } = await connect(h);
    h.cleanups.push(() => client.close());
    assert.equal((await invoke(client, 'positive-control')).content[0].text, 'positive-control');
    const before = fs.readFileSync(h.store.file);
    const oldAccess = h.remote.state.access;
    const port = h.remote.server.address().port;
    if (failure === '服务器关掉') {
      h.remote.server.closeAllConnections();
      await new Promise(resolve => h.remote.server.close(resolve));
    } else {
      h.remote.state.refreshResponse = response;
    }
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120001 });
    const failed = await invoke(client, 'offline');
    assert.equal(failed.isError, true);
    assert.equal(fs.readFileSync(h.store.file).equals(before), true, '临时续期失败不能改私有文件字节');
    assert.match(failed.content[0].text, /续期/);
    assert.equal(read(h).oauth.invalid, false);
    assert.notEqual(h.hub.statusFor(h.id).state, 'auth_invalid');
    if (failure === '服务器关掉') {
      await new Promise(resolve => h.remote.server.listen(port, '127.0.0.1', resolve));
    } else {
      h.remote.state.refreshResponse = null;
    }
    const restored = await invoke(client, 'restored');
    assert.equal(restored.isError, undefined);
    assert.equal(restored.content[0].text, 'restored');
    assert.notEqual(h.remote.state.access, oldAccess);
    assert.equal(calls(h).at(-1).authorization, `Bearer ${h.remote.state.access}`);
    assert.equal(read(h).oauth.tokens.access_token, h.remote.state.access);
    assert.equal(h.remote.seen.refreshes.length, failure === '服务器关掉' ? 1 : 2);
  });
}

test('续期在途关闭：close掐掉请求但不写失效，私有文件字节不变', async t => {
  const h = await oauthFixture(t);
  await complete(h);
  const { client } = await connect(h);
  h.cleanups.push(() => client.close());
  assert.equal((await invoke(client, 'positive-control')).content[0].text, 'positive-control');
  const before = fs.readFileSync(h.store.file);
  h.remote.state.holdRefresh = hold();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120001 });
  const pending = invoke(client, 'closing');
  await h.remote.state.holdRefresh.entered.promise;
  h.external.tokens.close();
  assert.equal((await pending).isError, true);
  assert.deepEqual(fs.readFileSync(h.store.file), before);
  assert.equal(read(h).oauth.invalid, false);
  assert.notEqual(h.hub.statusFor(h.id).state, 'auth_invalid');
});

for (const change of ['url', 'delete', 'reauthorize']) {
  test(`续期途中 ${change}：迟到的令牌不能盖回旧网址或新授权`, async t => {
    const h = await oauthFixture(t);
    await complete(h);
    const { client } = await connect(h);
    h.cleanups.push(() => client.close());
    await invoke(client, 'before');
    h.remote.state.holdRefresh = hold();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120001 });
    const pending = invoke(client, 'stale-refresh');
    await h.remote.state.holdRefresh.entered.promise;
    if (change === 'url') await call(h, 'PATCH', `/api/mcp/external/${h.id}`, { url: `${h.remote.base}/different` });
    else if (change === 'delete') await call(h, 'DELETE', `/api/mcp/external/${h.id}`);
    else {
      const callback = await browserCode(await begin(h));
      assert.match(await (await fetch(callback)).text(), /授权好了/);
    }
    const newCredentials = read(h)?.oauth;
    h.remote.state.holdRefresh.release.resolve();
    assert.equal((await pending).isError, true);
    assert.deepEqual(read(h)?.oauth, newCredentials);
    if (change !== 'reauthorize') assert.equal(read(h)?.oauth, undefined);
    else assert.equal(read(h).oauth.invalid, false);
  });
}
