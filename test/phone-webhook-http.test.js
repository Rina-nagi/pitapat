const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const PhoneKeyStore = require('../src/lib/phone-keys');
const { bootV1, pair } = require('./api-v1-fixture.cjs');
const { rig } = require('./phone-webhook-fixture.cjs');

const ROUTE = '/api/v1/phone/push/webhook';

test('v1地址登记/读取/替换/删除：secret只回PUT，权威重新开店读回且桌面白名单不变', async t => {
  const h = await bootV1(t), phone = await pair(h);
  const call = (method, body) => h.call(method, ROUTE, body, { token: phone.token });
  const internal = (method, body) => h.call(method, '/api/phone/push/webhook', body, { token: phone.token });
  assert.deepEqual(await call('GET'), { status: 200, body: { url: null } });
  assert.deepEqual(await internal('GET'), { status: 403, body: { error: 'forbidden' } });
  const before = (await h.call('GET', '/api/phone/phones')).body;
  const first = await call('PUT', { url: 'https://receiver.example/first' });
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.body).sort(), ['secret', 'url']);
  assert.equal(Buffer.from(first.body.secret, 'base64url').length, 32);
  assert.deepEqual(await call('GET'), { status: 200, body: { url: first.body.url } });
  const reread = () => new PhoneKeyStore({ file: h.ctx.phoneKeys.file, privateFiles: h.ctx.phoneKeys.privateFiles });
  assert.deepEqual(reread().pushWebhook(phone.phone.id), first.body);
  if (process.platform !== 'win32') assert.equal(fs.statSync(h.ctx.phoneKeys.file).mode & 0o777, 0o600);
  assert.deepEqual(await internal('PUT', { url: 'https://receiver.example/second' }),
    { status: 403, body: { error: 'forbidden' } });
  assert.deepEqual(reread().pushWebhook(phone.phone.id), first.body);
  const replacement = await call('PUT', { url: 'https://receiver.example/second' });
  assert.equal(replacement.status, 200);
  assert.notEqual(replacement.body.secret, first.body.secret);
  assert.deepEqual(reread().pushWebhook(phone.phone.id), replacement.body);
  assert.deepEqual((await h.call('GET', '/api/phone/phones')).body, before);
  assert.deepEqual(await call('GET'), { status: 200, body: { url: replacement.body.url } });
  assert.deepEqual(await internal('GET'), { status: 403, body: { error: 'forbidden' } });
  assert.deepEqual(await call('DELETE'), { status: 204, body: null });
  assert.deepEqual(await internal('DELETE'), { status: 403, body: { error: 'forbidden' } });
  assert.deepEqual(await call('DELETE'), { status: 204, body: null });
  assert.deepEqual(await call('GET'), { status: 200, body: { url: null } });
  assert.equal(reread().pushWebhook(phone.phone.id), null);
});

test('登记http/相对/带凭据/超长/缺url均400，原地址和secret原字节不动', async t => {
  const h = await bootV1(t), phone = await pair(h);
  const call = body => h.call('PUT', ROUTE, body, { token: phone.token });
  assert.equal((await call({ url: 'https://receiver.example/kept' })).status, 200);
  const before = fs.readFileSync(h.ctx.phoneKeys.file);
  for (const body of [{ url: 'http://receiver.example' }, { url: '/relative' },
    { url: 'https://user:pass@receiver.example' }, { url: `https://receiver.example/${'x'.repeat(2048)}` }, {}]) {
    assert.equal((await call(body)).status, 400);
    assert.deepEqual(fs.readFileSync(h.ctx.phoneKeys.file), before);
  }
});

test('写盘失败返回503，原记录经权威GET仍可读且secret不泄露', async t => {
  const h = await bootV1(t), phone = await pair(h);
  const call = (method, body) => h.call(method, ROUTE, body, { token: phone.token });
  const first = await call('PUT', { url: 'https://receiver.example/kept' });
  assert.equal(first.status, 200);
  const before = fs.readFileSync(h.ctx.phoneKeys.file);
  t.mock.method(h.ctx.phoneKeys, 'write', () => { throw Object.assign(new Error('EIO private url'), { code: 'EIO' }); });
  for (const [method, body] of [['PUT', { url: 'https://receiver.example/new' }], ['DELETE']]) {
    assert.deepEqual(await call(method, body), { status: 503, body: { error: 'phone push storage is unavailable' } });
    assert.deepEqual(fs.readFileSync(h.ctx.phoneKeys.file), before);
  }
  assert.deepEqual(await call('GET'), { status: 200, body: { url: first.body.url } });
});

test('reload坏地址或坏secret只丢地址项：手机钥匙仍有效、不产生出口目标', t => {
  const r = rig(t);
  const phone = r.pair('手机');
  const webhook = r.store.savePushWebhook(phone.phone.id, 'https://receiver.example');
  const valid = JSON.parse(fs.readFileSync(r.file, 'utf8'));
  for (const broken of [{ ...webhook, url: 'http://receiver.example' }, { ...webhook, secret: 'short' },
    { ...webhook, secret: '!'.repeat(43) }]) {
    const document = structuredClone(valid);
    document.phones[0].webhook = broken;
    fs.writeFileSync(r.file, JSON.stringify(document), { mode: 0o600 });
    const reloaded = new PhoneKeyStore({ file: r.file, privateFiles: r.privateFiles });
    assert.equal(reloaded.authenticate(phone.token).id, phone.phone.id);
    assert.equal(reloaded.pushWebhook(phone.phone.id), null);
    assert.deepEqual(reloaded.webhookTargets(), []);
  }
});
