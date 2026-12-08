const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const crypto = require('node:crypto');
const { Agent, fetch } = require('undici');
const PhonePush = require('../src/lib/phone-push');
const { bootV1, pair } = require('./api-v1-fixture.cjs');
const { until } = require('./phone-webhook-fixture.cjs');
const { setImmediate: immediate } = require('node:timers/promises');

const ROUTE = '/api/v1/phone/push/webhook';

async function receiver(t, tls, handler) {
  const server = https.createServer(tls, (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => handler(req, res, body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  return { server, url: `https://127.0.0.1:${server.address().port}/push` };
}

async function retries(t, push, count, attempts, settled) {
  for (const delay of [2000, 10000, 30000]) {
    await until(() => attempts.length === count && push.webhooks.inflight.size === 1, '真实HTTPS本次已起');
    await until(() => settled() === attempts.length, '本次真实请求已结束');
    await immediate();
    t.mock.timers.tick(delay);
    count += 1;
  }
  await until(() => push.webhooks.inflight.size === 0, '真实HTTPS四次后清空');
  assert.equal(attempts.length, count);
}

test('真HTTPS：v1手机登记、reply独立验签；302不跟、关端口四次后清空；撤销后不发', { timeout: 60000 }, async t => {
  const h = await bootV1(t), phone = await pair(h), entries = [], received = [], redirected = [];
  const { root } = temporaryRoot(t);
  const keyFile = path.join(root, 'key.pem'), certFile = path.join(root, 'cert.pem');
  const openssl = process.platform === 'win32'
    ? path.join(process.env.ProgramFiles, 'Git', 'usr', 'bin', 'openssl.exe') : 'openssl';
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile,
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  const tls = { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
  const endpoint = await receiver(t, tls, (req, res, body) => {
    received.push({ headers: req.headers, body });
    res.writeHead(204).end();
  });
  const destination = await receiver(t, tls, (req, res, body) => {
    redirected.push(body);
    res.writeHead(200).end();
  });
  const redirect = await receiver(t, tls, (req, res) => res.writeHead(302, { Location: destination.url }).end());
  await assert.rejects(fetch(endpoint.url, { method: 'POST', body: 'untrusted' }));
  assert.equal(received.length, 0);
  const dispatcher = new Agent({ connect: { ca: tls.cert } });
  t.after(() => dispatcher.destroy());
  const attempts = [];
  let settled = 0;
  const push = new PhonePush({ tokenFile: h.ctx.phonePush.tokenFile, phoneKeys: h.ctx.phoneKeys,
    logbook: { append: entry => entries.push(entry) },
    fetch: async (url, options) => {
      attempts.push({ url, method: options.method });
      try { return await fetch(url, { ...options, dispatcher }); }
      finally { settled += 1; }
    },
  });
  const register = async url => {
    const result = await h.call('PUT', ROUTE, { url }, { token: phone.token });
    assert.equal(result.status, 200);
    return result.body;
  };
  const notify = () => push.notify('reply', 'window-tls', '本机TLS', '真实接收正文');
  const first = await register(endpoint.url);
  assert.deepEqual(await notify(), { targets: 0 });
  await until(() => push.webhooks.inflight.size === 0, '接收端真实收到并结束');
  assert.equal(received.length, 1);
  const delivery = received[0], timestamp = delivery.headers['x-mousecrew-timestamp'];
  assert.match(timestamp, /^\d+$/);
  assert.ok(Math.abs(Number(timestamp) - Math.floor(Date.now() / 1000)) < 10);
  const sign = (time, body) => `sha256=${crypto.createHmac('sha256', first.secret).update(`${time}.${body}`).digest('hex')}`;
  assert.equal(delivery.headers['x-mousecrew-signature'], sign(timestamp, delivery.body));
  assert.notEqual(delivery.headers['x-mousecrew-signature'], sign(timestamp, `${delivery.body} `));
  assert.notEqual(delivery.headers['x-mousecrew-signature'], sign(String(Number(timestamp) + 1), delivery.body));
  const payload = JSON.parse(delivery.body);
  assert.equal(payload.phoneId, phone.phone.id);
  assert.equal(payload.kind, 'reply');
  assert.equal(payload.windowId, 'window-tls');
  assert.equal(delivery.headers['content-type'], 'application/json');
  assert.equal(attempts[0].method, 'POST');
  await register(destination.url);
  await notify();
  await until(() => push.webhooks.inflight.size === 0, '跳转落点正对照');
  assert.equal(redirected.length, 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  await register(redirect.url);
  const before = attempts.length;
  await notify();
  await until(() => settled === attempts.length, '302首发已结束');
  await immediate();
  assert.equal(redirected.length, 1);
  await retries(t, push, before + 1, attempts, () => settled);
  assert.equal(attempts.length - before, 4);
  assert.equal(redirected.length, 1);
  assert.equal(entries.length, 1);
  assert.match(entries[0].text, /attempts=4 status=302$/);
  endpoint.server.closeAllConnections();
  await new Promise(resolve => endpoint.server.close(resolve));
  await register(endpoint.url);
  const closed = attempts.length;
  await notify();
  await retries(t, push, closed + 1, attempts, () => settled);
  assert.equal(attempts.length - closed, 4);
  assert.equal(entries.length, 2);
  assert.match(entries[1].text, /attempts=4 status=unreachable$/);
  assert.equal((await h.call('DELETE', `/api/phone/phones/${phone.phone.id}`)).status, 200);
  const revoked = attempts.length;
  await notify();
  await immediate();
  assert.equal(attempts.length, revoked);
  assert.equal(push.webhooks.inflight.size, 0);
  assert.equal((await h.call('PUT', ROUTE, { url: endpoint.url }, { token: phone.token })).status, 401);
  for (const entry of entries) {
    assert.equal(entry.kind, 'phone-push');
    assert.ok(!entry.text.includes(endpoint.url) && !entry.text.includes(first.secret) && !entry.text.includes(delivery.body));
  }
});
