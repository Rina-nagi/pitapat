'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { oauthFixture, authPath, begin, browserCode, complete, call, hold } = require('./fixtures/external-mcp-oauth-harness.cjs');

function read(h) { return JSON.parse(fs.readFileSync(h.store.file, 'utf8')).entries.find(entry => entry.id === h.id); }

test('正确 state：真实换码、私有文件读回令牌，静态页不含 code 或令牌', async t => {
  const h = await oauthFixture(t);
  const result = await complete(h);
  assert.equal(result.response.status, 200);
  assert.match(result.text, /授权好了.*Pitapat/);
  assert.equal(h.remote.seen.exchanges.length, 1);
  assert.equal(read(h).oauth.tokens.access_token, h.remote.state.access);
  assert.equal(read(h).oauth.tokens.refresh_token, h.remote.state.refresh);
  for (const value of [h.remote.state.access, h.remote.state.refresh, result.callback.searchParams.get('code')]) {
    assert.equal(result.text.includes(value), false);
  }
  assert.deepEqual((await call(h, 'GET', authPath(h))).json.links, []);
});

test('state 不认识：无外发请求、无换码，正确 state 对照确实能换码', async t => {
  const h = await oauthFixture(t);
  const location = await browserCode(await begin(h));
  const wrong = new URL(location);
  wrong.searchParams.set('state', 'unknown-state');
  const before = h.remote.seen.requests.length;
  const response = await fetch(wrong);
  assert.match(await response.text(), /无效|重新授权/);
  assert.equal(h.remote.seen.requests.length, before);
  assert.equal(h.remote.seen.exchanges.length, 0);
  assert.equal(read(h).oauth.tokens, undefined);
  assert.match(await (await fetch(location)).text(), /授权好了/);
  assert.equal(h.remote.seen.exchanges.length, 1);
});

test('state 超过十分钟：拨钟后拒绝，不去换码，状态原因是十分钟没回', async t => {
  const h = await oauthFixture(t);
  const location = await browserCode(await begin(h));
  const before = h.remote.seen.requests.length;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 600001 });
  assert.match(await (await fetch(location)).text(), /超过 10 分钟/);
  assert.equal(h.remote.seen.requests.length, before);
  assert.equal(h.remote.seen.exchanges.length, 0);
  assert.match(h.hub.statusFor(h.id).reason, /10 分钟/);
});

test('state 第二次使用：只换过一次令牌，第二次不连外面', async t => {
  const h = await oauthFixture(t);
  const result = await complete(h);
  assert.equal(h.remote.seen.exchanges.length, 1);
  const before = h.remote.seen.requests.length;
  assert.match(await (await fetch(result.callback)).text(), /已经使用|无效/);
  assert.equal(h.remote.seen.requests.length, before);
  assert.equal(h.remote.seen.exchanges.length, 1);
});

test('带 access_denied：即使同时带 code 也不连外面，原因区分用户拒绝', async t => {
  const h = await oauthFixture(t);
  const started = await begin(h);
  const state = new URL(started.url).searchParams.get('state');
  const callback = `${h.base}/oauth/mcp/callback?state=${state}&error=access_denied&code=private-code-denied`;
  const before = h.remote.seen.requests.length;
  const text = await (await fetch(callback)).text();
  assert.match(text, /没有完成授权/);
  assert.equal(text.includes('private-code-denied'), false);
  assert.equal(h.remote.seen.requests.length, before);
  assert.equal(h.remote.seen.exchanges.length, 0);
  assert.match(h.hub.statusFor(h.id).reason, /拒绝/);
  assert.deepEqual((await call(h, 'GET', authPath(h))).json.links, []);
  assert.match((await complete(h)).text, /授权好了/);
  assert.equal(h.remote.seen.exchanges.length, 1);
});

test('query 塞 script：回调页不回显任何 query 值', async t => {
  const h = await oauthFixture(t);
  const script = '<script>alert("private-query")</script>';
  const response = await fetch(`${h.base}/oauth/mcp/callback?state=unknown&note=${encodeURIComponent(script)}`);
  const text = await response.text();
  assert.equal(text.includes('<script>'), false);
  assert.equal(text.includes('private-query'), false);
  assert.equal(text.includes('unknown'), false);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(h.remote.seen.requests.length, 0);
});

test('换码失败：回人话并区分原因，不把服务端回的 code 带出去', async t => {
  const h = await oauthFixture(t);
  h.remote.state.refuseExchange = true;
  const result = await complete(h);
  assert.match(result.text, /换取令牌失败/);
  assert.equal(result.text.includes(result.callback.searchParams.get('code')), false);
  assert.match(h.hub.statusFor(h.id).reason, /换取令牌失败/);
  assert.equal(read(h).oauth.tokens, undefined);
  assert.deepEqual((await call(h, 'GET', authPath(h))).json.links, []);
});

for (const change of ['cancel', 'restart', 'url', 'delete']) {
  test(`换码途中 ${change}：迟到的结果不复活旧授权或写回旧令牌`, async t => {
    const h = await oauthFixture(t);
    const location = await browserCode(await begin(h));
    h.remote.state.holdExchange = hold();
    const pending = fetch(location);
    await h.remote.state.holdExchange.entered.promise;
    if (change === 'cancel') await call(h, 'DELETE', authPath(h));
    if (change === 'restart') await begin(h);
    if (change === 'url') await call(h, 'PATCH', `/api/mcp/external/${h.id}`, { url: `${h.remote.base}/other` });
    if (change === 'delete') await call(h, 'DELETE', `/api/mcp/external/${h.id}`);
    h.remote.state.holdExchange.release.resolve();
    assert.match(await (await pending).text(), /取消|改变/);
    assert.equal(read(h)?.oauth?.tokens, undefined);
    if (change === 'url' || change === 'delete') assert.equal(read(h)?.oauth, undefined);
    else if (change === 'cancel') assert.deepEqual((await call(h, 'GET', authPath(h))).json.links, []);
    else assert.equal((await call(h, 'GET', authPath(h))).json.links.length, 1);
  });
}
