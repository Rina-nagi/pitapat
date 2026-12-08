const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { setImmediate: immediate } = require('node:timers/promises');
const { rig, subscription, until, response } = require('./phone-webhook-fixture.cjs');

async function advance(t, ms) {
  await immediate();
  t.mock.timers.tick(ms);
  await immediate();
}

function signed(secret, timestamp, body) {
  return `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

test('notify六种kind：出口去掉phoneId与同次网页payload逐字段相同，独立验签绑定时戳和正文', async t => {
  const calls = [];
  const r = rig(t, async (url, options) => { calls.push({ url, ...options }); return response(204); });
  const phone = r.pair('两路手机');
  const webhook = r.store.savePushWebhook(phone.phone.id, 'https://receiver.example/push');
  r.store.savePushSubscription(phone.phone.id, subscription());
  for (const kind of ['reply', 'approval', 'login', 'report', 'order_review', 'ask']) {
    assert.deepEqual(await r.push.notify(kind, 'window-or-order', '鼠名', '**正文**', [], 'notice-id'), { targets: 1 });
    await until(() => r.push.webhooks.inflight.size === 0, 'webhook success cleanup');
    const call = calls.at(-1), { phoneId, ...payload } = JSON.parse(call.body);
    assert.equal(phoneId, phone.phone.id);
    assert.deepEqual(payload, r.web.at(-1).body);
    assert.equal(call.redirect, 'manual');
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['Content-Type'], 'application/json');
    const timestamp = call.headers['X-Mousecrew-Timestamp'];
    assert.match(timestamp, /^\d+$/);
    assert.equal(call.headers['X-Mousecrew-Signature'], signed(webhook.secret, timestamp, call.body));
    assert.notEqual(call.headers['X-Mousecrew-Signature'], signed(webhook.secret, `${timestamp}0`, call.body));
    assert.notEqual(call.headers['X-Mousecrew-Signature'], signed(webhook.secret, timestamp, `${call.body} `));
  }
  assert.equal(calls.length, 6);
});

test('只有出口没有网页订阅也发；App连着时非report都不发，report照发', async t => {
  const calls = [];
  const r = rig(t, async (_url, options) => { calls.push(options); return response(200); });
  const phone = r.pair('手机');
  r.store.savePushWebhook(phone.phone.id, 'https://receiver.example/push');
  assert.deepEqual(await r.push.notify('reply', 'w', '鼠名', '离线'), { targets: 0 });
  await until(() => r.push.webhooks.inflight.size === 0, 'offline delivery');
  assert.equal(calls.length, 1);
  const connection = new EventEmitter();
  connection.destroy = () => connection.emit('close');
  r.store.trackConnection(phone.phone.id, connection);
  for (const kind of ['reply', 'approval', 'login', 'order_review', 'ask']) {
    await r.push.notify(kind, 'w', '鼠名', '在线', [], 'notice');
  }
  await immediate();
  assert.equal(calls.length, 1);
  await r.push.notify('report', 'w', '鼠名', '通知', [], 'notice');
  await until(() => r.push.webhooks.inflight.size === 0, 'connected report');
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(calls[1].body).kind, 'report');
});

for (const failure of [302, 400, 503, 'timeout', 'unreachable']) {
  test(`投递${failure}：首发加三次后停，间隔2/10/30秒，日志一笔且无私密内容`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = [];
    const r = rig(t, async (url, options) => {
      calls.push({ url, ...options });
      if (failure === 'unreachable') throw new Error('private address must not be logged');
      if (failure === 'timeout') return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      return response(failure);
    });
    const phone = r.pair('手机');
    const webhook = r.store.savePushWebhook(phone.phone.id, 'https://private.example/private-path');
    await r.push.notify('reply', 'w', '鼠名', 'private body');
    for (let index = 0; index < 4; index += 1) {
      await until(() => calls.length === index + 1, 'next delivery attempt');
      if (failure === 'timeout') await advance(t, 10000);
      if (index < 3) {
        await advance(t, [2000, 10000, 30000][index] - 1);
        assert.equal(calls.length, index + 1);
        await advance(t, 1);
      }
    }
    await immediate();
    const logs = r.logs.filter(entry => entry.kind === 'phone-push');
    assert.equal(logs.length, 1);
    assert.match(logs[0].text, /attempts=4/);
    assert.ok(logs[0].text.includes(`status=${failure}`));
    for (const secret of [webhook.url, webhook.secret, 'private body', 'private-path']) assert.ok(!logs[0].text.includes(secret));
    await until(() => r.push.webhooks.inflight.size === 0, 'exhausted delivery cleanup');
    await advance(t, 60000);
    assert.equal(calls.length, 4);
    assert.ok(calls.every(call => call.redirect === 'manual'));
    assert.ok(calls.every(call => call.signal.aborted));
  });
}

for (const change of ['revoke', 'url', 'secret', 'delete', 'unreadable']) {
  test(`等第二次重试时${change}：重读权威记录后作废，不发旧地址或旧secret`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let calls = 0;
    const r = rig(t, async () => { calls += 1; return response(503); });
    const phone = r.pair('手机');
    r.store.savePushWebhook(phone.phone.id, 'https://receiver.example/old');
    await r.push.notify('reply', 'w', '鼠名', '正文');
    await advance(t, 2000);
    assert.equal(calls, 2);
    if (change === 'revoke') r.store.revoke(phone.phone.id);
    if (change === 'url') r.store.savePushWebhook(phone.phone.id, 'https://receiver.example/new');
    if (change === 'secret') r.store.savePushWebhook(phone.phone.id, 'https://receiver.example/old');
    if (change === 'delete') r.store.clearPushWebhook(phone.phone.id);
    if (change === 'unreadable') {
      const read = fs.readFileSync;
      t.mock.method(fs, 'readFileSync', (file, ...args) => {
        if (file === r.file) throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
        return read(file, ...args);
      });
    }
    await advance(t, 10000);
    assert.equal(calls, 2);
    await until(() => r.push.webhooks.inflight.size === 0, 'cancelled delivery cleanup');
    await advance(t, 60000);
    assert.equal(calls, 2);
    const logs = r.logs.filter(entry => entry.kind === 'phone-push');
    assert.equal(logs.length, change === 'unreadable' ? 1 : 0);
    if (change === 'unreadable') assert.match(logs[0].text, /attempts=2 status=record_unavailable/);
  });
}

test('同地址含等待重试最多20条；第21条直接放弃，不挤掉旧项；名额完成后释放', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const r = rig(t, async () => { calls += 1; return response(503); });
  const phone = r.pair('手机');
  const url = 'https://receiver.example/shared';
  r.store.savePushWebhook(phone.phone.id, url);
  const other = r.pair('同地址另一手机');
  const equivalentUrl = 'https://%72ECEIVER.EXAMPLE:443/shared';
  r.store.savePushWebhook(other.phone.id, equivalentUrl);
  assert.equal(r.store.pushWebhook(other.phone.id).url, equivalentUrl);
  for (let index = 0; index < 10; index += 1) await r.push.notify('reply', 'w', '鼠名', `${index}`);
  await immediate();
  assert.equal(calls, 20);
  assert.equal(r.push.webhooks.inflight.get(url), 20);
  await r.push.notify('reply', 'w', '鼠名', '不得挤掉在途');
  await immediate();
  assert.equal(calls, 20);
  assert.equal(r.logs.filter(entry => /status=capacity/.test(entry.text)).length, 2);
  for (const ms of [2000, 10000, 30000]) await advance(t, ms);
  await until(() => r.push.webhooks.inflight.size === 0, 'all original deliveries finish');
  assert.equal(calls, 80);
  assert.equal(r.logs.filter(entry => /attempts=4 status=503/.test(entry.text)).length, 20);
  await r.push.notify('reply', 'w', '鼠名', '名额已释放');
  await immediate();
  assert.equal(calls, 82);
  r.store.revoke(phone.phone.id);
  r.store.revoke(other.phone.id);
  await advance(t, 2000);
  await until(() => r.push.webhooks.inflight.size === 0, 'final cancelled deliveries');
});

for (const [label, firstUrl, secondUrl] of [
  ['路径末斜杠', 'https://receiver.example/shared', 'https://receiver.example/shared/'],
  ['查询串顺序', 'https://receiver.example/shared?a=1&b=2', 'https://receiver.example/shared?b=2&a=1'],
  ['域名与IP', 'https://localhost/shared', 'https://127.0.0.1/shared'],
]) {
  test(`不同href（${label}）各自20条；满额拒新不挤旧，结清各自释放`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = [];
    const r = rig(t, async url => { calls.push(url); return response(503); });
    const first = r.pair('第一地址'), second = r.pair('第二地址');
    r.store.savePushWebhook(first.phone.id, firstUrl);
    r.store.savePushWebhook(second.phone.id, secondUrl);
    for (let index = 0; index < 20; index += 1) await r.push.notify('reply', 'w', '鼠名', `${index}`);
    await immediate();
    assert.equal(calls.filter(url => url === firstUrl).length, 20);
    assert.equal(calls.filter(url => url === secondUrl).length, 20);
    assert.equal(r.logs.filter(entry => /status=capacity/.test(entry.text)).length, 0);
    await r.push.notify('reply', 'w', '鼠名', '两边分别满额');
    await immediate();
    assert.equal(calls.length, 40);
    assert.equal(r.logs.filter(entry => /status=capacity/.test(entry.text)).length, 2);
    for (const ms of [2000, 10000, 30000]) await advance(t, ms);
    await until(() => r.push.webhooks.inflight.size === 0, 'distinct receivers finish');
    assert.equal(calls.filter(url => url === firstUrl).length, 80);
    assert.equal(calls.filter(url => url === secondUrl).length, 80);
    await r.push.notify('reply', 'w', '鼠名', '两边名额已释放');
    await immediate();
    assert.equal(calls.length, 162);
    r.store.revoke(first.phone.id);
    r.store.revoke(second.phone.id);
    await advance(t, 2000);
    await until(() => r.push.webhooks.inflight.size === 0, 'distinct final deliveries cancelled');
  });
}

test('一个出口挂着不回：notify、网页发送、另一个出口都独立完成，targets仍只数网页', async t => {
  const calls = [];
  let release;
  const r = rig(t, async (url, options) => {
    calls.push({ url, ...options });
    if (url.endsWith('/stuck')) return new Promise(resolve => { release = () => resolve(response(204)); });
    return response(204);
  });
  const first = r.pair('慢手机'), second = r.pair('快手机');
  r.store.savePushWebhook(first.phone.id, 'https://receiver.example/stuck');
  r.store.savePushWebhook(second.phone.id, 'https://receiver.example/fast');
  r.store.savePushSubscription(first.phone.id, subscription());
  t.after(async () => { release?.(); await until(() => !r.push.webhooks.inflight.size, 'release hung receiver'); });
  let outcome;
  const notified = r.push.notify('reply', 'w', '鼠名', '正文').then(value => { outcome = value; });
  await until(() => r.web.length === 1 && calls.length === 2, '网页完成且两个出口都已起');
  await immediate();
  assert.deepEqual(outcome, { targets: 1 });
  assert.equal(r.web.length, 1);
  assert.equal(calls.length, 2);
  await until(() => r.push.webhooks.inflight.size === 1, 'other receiver completes');
  assert.equal(r.push.webhooks.inflight.get('https://receiver.example/stuck'), 1);
  assert.equal(calls[0].signal.aborted, false);
  release();
  await notified;
  await until(() => !r.push.webhooks.inflight.size, 'released receiver cleanup');
});
