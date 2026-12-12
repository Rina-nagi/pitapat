'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CLIENT_ID, clientMetadata } = require('../src/lib/external-mcp-oauth-protocol');
const { oauthFixture, authPath, begin, browserCode, complete, call } = require('./fixtures/external-mcp-oauth-harness.cjs');

const saved = h => JSON.parse(fs.readFileSync(h.store.file, 'utf8')).entries.find(entry => entry.id === h.id);

test('CIMD 开始：client_id、动态回调端口、S256 和随机 state，等待网址只读口同一来源', async t => {
  const h = await oauthFixture(t);
  const result = await begin(h);
  const url = new URL(result.url);
  assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(url.searchParams.get('redirect_uri'), `${h.base}/oauth/mcp/callback`);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.match(url.searchParams.get('code_challenge'), /^[\w-]{43}$/);
  assert.match(url.searchParams.get('state'), /^[\w-]{43}$/);
  assert.equal(url.searchParams.get('resource'), h.remote.url);
  assert.deepEqual((await call(h, 'GET', authPath(h))).json.links, [result.url]);
  assert.equal(h.hub.statusFor(h.id).state, 'auth_pending');
  assert.equal(h.remote.seen.registrations.length, 0);
  assert.deepEqual(h.remote.seen.requests.slice(0, 2).map(request => request.path), [
    '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server',
  ]);
});

test('DCR 开始：假服务收到当时端口的 redirect_uris，登记结果持久化且下次重新登记', async t => {
  const h = await oauthFixture(t, { cimd: false, dcr: true });
  const first = await begin(h);
  assert.deepEqual(h.remote.seen.registrations[0].redirect_uris, [`${h.base}/oauth/mcp/callback`]);
  assert.equal(new URL(first.url).searchParams.get('client_id'), 'registered-1');
  assert.equal(saved(h).oauth.clientInformation.client_id, 'registered-1');
  assert.equal(saved(h).oauth.clientInformation.client_secret, 'fixture-client-secret-private');
  assert.match((await complete(h)).text, /授权好了/);
  assert.equal(h.remote.seen.registrations.length, 2);
  assert.equal(saved(h).oauth.clientInformation.client_id, 'registered-2');
});

test('没有 CIMD 也没有登记口：回明确人话，不生成待授权网址', async t => {
  const h = await oauthFixture(t, { cimd: false });
  const result = await call(h, 'POST', authPath(h));
  assert.equal(result.status, 400);
  assert.match(result.json.reason, /既不支持.*也没有自动登记/);
  assert.deepEqual((await call(h, 'GET', authPath(h))).json.links, []);
  assert.equal(h.remote.seen.authorizations.length, 0);
});

test('外网 HTTP 授权端点：拒绝生成浏览器链接', async t => {
  const h = await oauthFixture(t, { unsafeEndpoint: true });
  const result = await call(h, 'POST', authPath(h));
  assert.equal(result.status, 400);
  assert.match(result.json.reason, /HTTPS|不安全/);
  assert.deepEqual((await call(h, 'GET', authPath(h))).json.links, []);
  assert.equal(h.remote.seen.authorizations.length, 0);
});

test('主令牌门：开始、取消、读等待链接均拒小机、设备、手机、视图、关联钥匙', async t => {
  const h = await oauthFixture(t);
  for (const token of [h.token, 'device-key', 'phone-key', 'view-key', 'linked-key']) {
    for (const method of ['POST', 'DELETE', 'GET']) {
      const result = await call(h, method, authPath(h), undefined, token);
      assert.equal(result.status, 403, `${token} ${method}`);
    }
  }
  assert.equal(h.remote.seen.requests.length, 0);
  assert.equal((await call(h, 'POST', authPath(h))).status, 200);
});

test('重开、取消：旧 state 都失效，取消后状态复位，正确新 state 是正对照', async t => {
  const h = await oauthFixture(t);
  const first = await browserCode(await begin(h));
  const second = await browserCode(await begin(h));
  assert.notEqual(first.searchParams.get('state'), second.searchParams.get('state'));
  let before = h.remote.seen.requests.length;
  assert.match(await (await fetch(first)).text(), /无效/);
  assert.equal(h.remote.seen.requests.length, before);
  assert.equal((await call(h, 'DELETE', authPath(h))).status, 200);
  assert.equal(h.hub.statusFor(h.id).state, 'auth_required');
  assert.deepEqual((await call(h, 'GET', authPath(h))).json.links, []);
  before = h.remote.seen.requests.length;
  assert.match(await (await fetch(second)).text(), /无效/);
  assert.equal(h.remote.seen.requests.length, before);
  assert.equal(h.remote.seen.exchanges.length, 0);
  assert.match((await complete(h)).text, /授权好了/);
  assert.equal(h.remote.seen.exchanges.length, 1);
});

for (const change of ['url', 'delete']) {
  test(`${change === 'url' ? '改网址' : '删除项'}：从权威私有文件读回，令牌和登记一起消失`, async t => {
    const h = await oauthFixture(t, { cimd: false, dcr: true });
    assert.match((await complete(h)).text, /授权好了/);
    assert.ok(saved(h).oauth.tokens.access_token);
    assert.ok(saved(h).oauth.clientInformation.client_secret);
    if (change === 'url') await call(h, 'PATCH', `/api/mcp/external/${h.id}`, { url: `${h.remote.base}/different` });
    else await call(h, 'DELETE', `/api/mcp/external/${h.id}`);
    assert.equal(saved(h)?.oauth, undefined);
    const raw = fs.readFileSync(h.store.file, 'utf8');
    for (const secret of [h.remote.state.access, h.remote.state.refresh, 'fixture-client-secret-private', 'registered-1']) {
      assert.equal(raw.includes(secret), false);
    }
  });
}

test('存盘及洗秘密：0600/0700，重读后配置保留凭据，设置、状态、日志无秘密', async t => {
  const h = await oauthFixture(t, { cimd: false, dcr: true });
  const result = await complete(h);
  const secrets = [h.remote.state.access, h.remote.state.refresh, 'fixture-client-secret-private',
    result.callback.searchParams.get('code'), h.remote.seen.exchanges[0].code_verifier];
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(h.store.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(h.store.file)).mode & 0o777, 0o700);
  }
  assert.equal((await call(h, 'PATCH', `/api/mcp/external/${h.id}`, { name: 'renamed' })).status, 200);
  assert.equal(saved(h).oauth.tokens.access_token, h.remote.state.access);
  const setting = await call(h, 'GET', '/api/mcp/external');
  const visible = `${setting.text}\n${JSON.stringify(h.hub.statusFor(h.id))}\n${JSON.stringify(h.logs)}\n${result.text}`;
  for (const secret of secrets) assert.equal(visible.includes(secret), false);
});

test('说明 JSON 与代码一致，Pages 只在公开仓 main push，且只发说明目录', () => {
  const root = path.join(__dirname, '..');
  const metadata = JSON.parse(fs.readFileSync(path.join(root, 'src/oauth-site/oauth/client.json'), 'utf8'));
  assert.equal(metadata.client_id, CLIENT_ID);
  assert.deepEqual(metadata, { client_id: CLIENT_ID, ...clientMetadata });
  assert.equal(metadata.client_name, 'Pitapat');
  assert.deepEqual(metadata.redirect_uris, ['http://127.0.0.1/oauth/mcp/callback']);
  assert.deepEqual(metadata.grant_types, ['authorization_code', 'refresh_token']);
  assert.deepEqual(metadata.response_types, ['code']);
  assert.equal(metadata.token_endpoint_auth_method, 'none');
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/oauth-client-pages.yml'), 'utf8');
  assert.match(workflow, /if: github\.repository == 'Rina-nagi\/pitapat'/);
  assert.match(workflow, /on:\s+push:\s+branches: \[main\]/);
  assert.match(workflow, /actions\/upload-pages-artifact@[^\n]+\s+with:\s+path: src\/oauth-site\s/);
  assert.doesNotMatch(workflow, /workflow_dispatch|pull_request|enablement:\s*true/);
});
